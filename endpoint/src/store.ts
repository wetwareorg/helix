import { DurableObject } from "cloudflare:workers";
import { buildIndex } from "./lib/og";
import { GENOME_SEED } from "./generated/static";
import { isId, type Claim, type Code, type Genome, type Locus } from "./lib/model";
import { isStamp, verifyStamp } from "./lib/bit";
import { hex } from "./lib/bytes";
import { appendPayload, checkClaims, locusRoot, project, unionClaims, MAX_CLAIMS } from "./lib/claim-git";
import { eid, GitRefusal, join, root, step, vid } from "./lib/git";
import { answerWant, type Want } from "./msg";

export const INDEX_PAGES = 5000;
const INDEX_CACHE_PAGES = 4;
const LOCUS_CACHE_PAGES = 8;
const CHALLENGE_LIFETIME = 60_000;
const RATE_WINDOW = 10_000;
const RATE_LIMIT = 128;
const STAMP_BITS = 12;
const SWEEP_PAGE = 128;

export type Env = { STORE: DurableObjectNamespace<Store> };
export type JoinResult = { code: Code } | {
  root: string; previous: string; delta: string; step: string; count: number;
};
type StoredPage = Locus & { format: "git/1" };
type ChallengeRecord = { id: string; expires: number };
type Challenge = { scope: string; challenge: string; expires: number; bits: number };

export function scopeOf(id: string): string { return "append:" + id.toLowerCase(); }

export class Store extends DurableObject {
  private initialized?: Promise<void>;
  private readonly active = new Map<string, Promise<unknown>>();
  private readonly loci = new Map<string, Promise<Locus | null>>();

  async init(): Promise<void> {
    if (!this.initialized) this.initialized = this.seed().catch(error => {
      this.initialized = undefined;
      throw error;
    });
    await this.initialized;
  }

  private async seed(): Promise<void> {
    if (await this.ctx.storage.get("helix")) return;
    const storage: Record<string, unknown> = {
      helix: 2, ids: Object.keys(GENOME_SEED.loci), updated: new Date().toISOString().slice(0, 10),
    };
    for (const [id, locus] of Object.entries(GENOME_SEED.loci))
      storage["locus:" + id] = { ...locus, format: "git/1", root: locusRoot(locus.claims) };
    await this.ctx.storage.put(storage);
  }

  async locus(id: string): Promise<Locus | null> {
    const cached = this.loci.get(id);
    if (cached) return cached;
    const pending = this.readLocus(id);
    this.cacheLocus(id, pending);
    try { return await pending; } catch (e) {
      if (this.loci.get(id) === pending) this.loci.delete(id);
      throw e;
    }
  }

  private cacheLocus(id: string, pending: Promise<Locus | null>) {
    if (this.loci.size >= LOCUS_CACHE_PAGES) this.loci.delete(this.loci.keys().next().value!);
    this.loci.set(id, pending);
  }

  private async readLocus(id: string): Promise<Locus | null> {
    await this.init();
    const row = await this.ctx.storage.get<Locus | StoredPage>("locus:" + id);
    if (!row) return null;
    return { claims: row.claims, root: "format" in row ? row.root : locusRoot(row.claims) };
  }

  async want(message: Want) {
    return answerWant(message, await this.locus(message.id));
  }

  private async pageIds(after: string | null, limit: number): Promise<{ ids: string[]; more: boolean }> {
    const legacy = (await this.ctx.storage.get<string[]>("ids")) ?? [];
    const at = after === null ? 0 : legacy.indexOf(after) + 1;
    const ids = after === null || at > 0 ? legacy.slice(at, at + limit + 1) : [];
    if (ids.length <= limit) {
      const startAfter = after !== null && at === 0 ? "idx:" + after : undefined;
      const rest = limit + 1 - ids.length;
      const rows = await this.ctx.storage.list({ prefix: "idx:", startAfter, ...(Number.isFinite(rest) ? { limit: rest } : {}) });
      for (const k of rows.keys()) ids.push(k.slice("idx:".length));
    }
    return { ids: ids.slice(0, limit), more: ids.length > limit };
  }

  async genome(): Promise<Genome> {
    await this.init();
    return this.genomeOf((await this.pageIds(null, Infinity)).ids);
  }

  private async genomeOf(ids: string[]): Promise<Genome> {
    await this.init();
    const loci: Record<string, Locus> = {};
    for (const id of ids) {
      const locus = await this.locus(id);
      if (locus) loci[id] = locus;
    }
    return { ...GENOME_SEED, loci };
  }

  /** The index, at most INDEX_PAGES pages at a time; `next` is the cursor for the rest. */
  async index(after: string | null = null): Promise<string> {
    const cached = this.indexCache.get(after);
    if (cached) return cached;
    const pending = this.buildIndexPage(after);
    if (this.indexCache.size >= INDEX_CACHE_PAGES) {
      this.indexCache.delete(this.indexCache.keys().next().value!);
    }
    this.indexCache.set(after, pending);
    try {
      return await pending;
    } catch (error) {
      if (this.indexCache.get(after) === pending) this.indexCache.delete(after);
      throw error;
    }
  }

  private indexCache = new Map<string | null, Promise<string>>();

  private async buildIndexPage(after: string | null): Promise<string> {
    await this.init();
    const { ids, more } = await this.pageIds(after, INDEX_PAGES);
    const genome = await this.genomeOf(ids);
    const updated = (await this.ctx.storage.get<string>("updated"))!;
    const next = more ? "/index?after=" + encodeURIComponent(ids[ids.length - 1]) : undefined;
    return buildIndex(genome, updated, next);
  }

  private serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const result = (this.active.get(key) ?? Promise.resolve()).then(fn);
    const tail = result.catch(() => {});
    this.active.set(key, tail);
    void tail.then(() => { if (this.active.get(key) === tail) this.active.delete(key); });
    return result;
  }

  async issue(id: string): Promise<Challenge | { code: Code }> {
    if (!isId(id)) return { code: "bad_id" };
    return this.serial("edge", async () => {
      const now = Date.now();
      const window = Math.floor(now / RATE_WINDOW);
      const rate = await this.ctx.storage.get<{ window: number; count: number }>("bit:rate");
      const count = rate?.window === window ? rate.count + 1 : 1;
      if (count > RATE_LIMIT) return { code: "rate_limited" };
      const challenge = hex(crypto.getRandomValues(new Uint8Array(32)));
      const expires = now + CHALLENGE_LIFETIME;
      await this.ctx.storage.put({
        "bit:rate": { window, count },
        ["bit:challenge:" + challenge]: { id, expires } satisfies ChallengeRecord,
        [expiryKey(expires, challenge)]: challenge,
      });
      const alarm = await this.ctx.storage.getAlarm();
      if (alarm === null || alarm > expires) await this.ctx.storage.setAlarm(expires);
      return { scope: scopeOf(id), challenge, expires, bits: STAMP_BITS };
    });
  }

  async admit(id: string, claims: Claim[], input: unknown): Promise<Code | null> {
    if (!isStamp(input)) return "bad_stamp";
    return this.serial("edge", async () => {
      const key = "bit:challenge:" + input.challenge;
      const record = await this.ctx.storage.get<ChallengeRecord>(key);
      const known = new Set<string>();
      if (record?.id === id && record.expires > Date.now()) known.add(input.challenge);
      const code = verifyStamp(input, STAMP_BITS, known, new Set(),
        { scope: scopeOf(id), payload: appendPayload(id, claims) });
      if (!code) await this.ctx.storage.delete([key, expiryKey(record!.expires, input.challenge)]);
      return code;
    });
  }

  async alarm(): Promise<void> {
    await this.serial("edge", async () => {
      const entries = await this.ctx.storage.list<string>({ prefix: "bit:expiry:", limit: SWEEP_PAGE });
      const now = Date.now();
      const expired: string[] = [];
      let next: number | undefined;
      for (const [key, challenge] of entries) {
        const expires = Number(key.split(":")[2]);
        if (expires > now) { next = expires; break; }
        expired.push(key, "bit:challenge:" + challenge);
      }
      for (let i = 0; i < expired.length; i += 128) await this.ctx.storage.delete(expired.slice(i, i + 128));
      if (next !== undefined) await this.ctx.storage.setAlarm(next);
      else if (entries.size === SWEEP_PAGE) await this.ctx.storage.setAlarm(now + 1);
    });
  }

  async dahJoin(id: string, claims: Claim[], expected?: string): Promise<JoinResult> {
    if (!isId(id)) return { code: "bad_id" };
    if (claims.length > MAX_CLAIMS) return { code: "too_large" };
    return this.serial("locus:" + id, async () => {
      const current = await this.locus(id);
      const prior = current?.claims ?? [];
      const code = await checkClaims(id, claims, prior);
      if (code) return { code };
      try {
        const previous = project(prior);
        const vertexKeys = new Set(previous.vertices.map(v => vid(v)));
        const edgeKeys = new Set(previous.edges.map(e => eid(e)));
        const candidate = project(claims);
        if (expected !== undefined && expected !== root(candidate)) return { code: "root_mismatch" };
        join(previous, candidate);
        const delta = {
          vertices: candidate.vertices.filter(v => !vertexKeys.has(vid(v))),
          edges: candidate.edges.filter(e => !edgeKeys.has(eid(e))),
        };
        const joined = step(previous, delta);
        const next = unionClaims(prior, claims);
        if (delta.vertices.length || delta.edges.length) {
          const page: Locus = { claims: next, root: joined.nextRoot };
          await this.ctx.storage.put({
            ["locus:" + id]: { format: "git/1", ...page } satisfies StoredPage,
            ...(!current ? { ["idx:" + id]: 1 } : {}),
            updated: new Date().toISOString().slice(0, 10),
          });
          this.cacheLocus(id, Promise.resolve(page));
          this.indexCache.clear();
        }
        return { root: joined.nextRoot, previous: joined.previousRoot, delta: joined.deltaRoot, step: joined.bytes, count: next.length };
      } catch (e) {
        if (e instanceof GitRefusal) return { code: e.code };
        throw e;
      }
    });
  }

  async dahSummary() {
    const genome = await this.genome();
    const graph = project(Object.values(genome.loci).flatMap(locus => locus.claims));
    return { format: "git/1", root: root(graph), vertices: graph.vertices.length, edges: graph.edges.length,
      max_rank: graph.vertices.length ? 1 : 0 };
  }
}

function expiryKey(expires: number, challenge: string): string {
  return "bit:expiry:" + expires.toString().padStart(16, "0") + ":" + challenge;
}

export function store(env: Env): DurableObjectStub<Store> {
  return env.STORE.get(env.STORE.idFromName("genome"));
}
