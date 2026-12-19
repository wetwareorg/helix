import { DurableObject } from "cloudflare:workers";
import { buildIndex } from "./lib/og";
import { GENOME_SEED } from "./generated/static";
import { isId, type Claim, type Code, type Genome, type Locus } from "./lib/model";
import { isStamp, verifyStamp } from "./lib/bit";
import { hex, unhex } from "./lib/bytes";
import { checkClaims, locusRoot, project, unionClaims, MAX_CLAIMS } from "./lib/claim-git";
import { EMPTY, eid, GitRefusal, join, root, step, vid, type Edge, type Graph, type Vertex } from "./lib/git";
import { jcs, type Json } from "./lib/jcs";
import { joinCut, PortRefusal, portId, samePortEdge, verifyPin, type PortEdge } from "./lib/port";
import { KlineRefusal, replayKline, type KlineUse } from "./lib/kline";
import { applyStageUnpacked, exactDecodeUnpacked, unpackWeb1, WebRefusal } from "./lib/web";
import { sha256 } from "@noble/hashes/sha2.js";
import { INDEX, answerGraphIndexed, answerIndex, answerWant, indexGraph, indexHeads, isGraphId, type GraphIndex, type Want } from "./msg";

export const INDEX_PAGES = 5000;
const INDEX_CACHE_PAGES = 4;
const LOCUS_CACHE_PAGES = 8;
const GRAPH_CACHE_PAGES = 4;
const CHALLENGE_LIFETIME = 60_000;
const MAX_CHALLENGES = 1024;
const STAMP_BITS = 12;
const CHALLENGES = "bit:challenges";
const PROMOTIONS = "promotions";
const MAX_PROMOTIONS = 128;
const MAX_ATTEMPTS = 4;
const PROMOTION_TTL = 15 * 60_000;
const PROMOTION_RETRY = 60_000;

export type Env = { STORE: DurableObjectNamespace<Store> };
type SealerEnv = Env & {
  VERIFIER: Fetcher;
  PORT_PINS?: Record<string, string>;
  PORT_CANDIDATES?: Record<string, string>;
  PORT_LEVELS?: Record<string, string>;
  PORT_SRC_LEVELS?: Record<string, string>;
  PORT_COMBINE?: Record<string, 0 | 1 | 2 | 3>;
  PORT_TRUST_CONE?: Record<string, string[]>;
  PORT_WEBS?: Record<string, string>;
  PORT_KLINES?: Record<string, PortKline[]>;
};
/** A locally pinned K-line for an iface's cut: its kline1 text and, per use, input web1 roots and target levels. */
export type PortKline = { kline: string; uses: { inputs: string[]; target: string; shape?: number[] }[] };
type Source = { levels: Uint8Array; d: number };
const HEXBYTES = /^(?:[0-9a-f]{2})*$/;
export type PortResult = { root: string; edge: string } | { code: Code };
export type Promotion = { id: string; claims: Claim[]; delta: string };
type PromotionSchedule = Record<string, { due: number; expires?: number; attempts: number }>;
export type JoinResult = { code: Code } | {
  root: string; previous: string; delta: string; step: string; count: number;
};
type StoredPage = Locus & { format: "git/1" };
type ChallengeRecord = [challenge: string, expires: number];
type Challenge = { scope: string; challenge: string; expires: number; bits: number };

export function scopeOf(id: string): string { return "append:" + id.toLowerCase(); }

export class Store extends DurableObject<SealerEnv> {
  private initialized?: Promise<void>;
  private readonly active = new Map<string, Promise<unknown>>();
  private readonly loci = new Map<string, Promise<Locus | null>>();
  private readonly graphCache = new Map<string, { head: string; indexed: GraphIndex }>();
  private webs?: Map<string, Uint8Array>;
  private readonly decoded = new Map<string, Uint8Array>();
  private readonly cones = new Map<string, Map<string, Source> | undefined>();
  private dahCache?: Promise<{ format: "git/1"; root: string; vertices: number; edges: number; max_rank: number }>;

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

  private cacheGraph(key: string, entry: { head: string; indexed: GraphIndex }) {
    if (this.graphCache.size >= GRAPH_CACHE_PAGES && !this.graphCache.has(key)) {
      this.graphCache.delete(this.graphCache.keys().next().value!);
    }
    this.graphCache.set(key, entry);
  }

  private async readLocus(id: string): Promise<Locus | null> {
    await this.init();
    const row = await this.ctx.storage.get<Locus | StoredPage>("locus:" + id);
    if (!row) return null;
    return { claims: row.claims, root: "format" in row ? row.root : locusRoot(row.claims) };
  }

  async want(message: Want) {
    if (message.id === INDEX) return answerIndex(message, await this.indexSnapshot());
    if (isGraphId(message.id)) {
      const key = "graph:" + message.id;
      return this.serial(key, async () => {
        let cached = this.graphCache.get(key);
        if (!cached) {
          const { head, vertices, edges } = await this.graphRows(message.id, key);
          const graph = { vertices: [...vertices.values()], edges: [...edges.values()] };
          cached = { head: head ?? root(EMPTY), indexed: indexGraph(graph) };
          this.cacheGraph(key, cached);
        }
        return answerGraphIndexed(message, cached.head, cached.indexed);
      });
    }
    return answerWant(message, await this.locus(message.id));
  }

  private syncIndex?: Promise<ReturnType<typeof indexHeads>>;

  private async indexSnapshot(): Promise<ReturnType<typeof indexHeads>> {
    const pending = this.syncIndex ??= (async () => {
      const { loci } = await this.genome();
      const heads = Object.fromEntries(Object.entries(loci).map(([id, locus]) => [id, locus.root]));
      for (const [key, root] of await this.ctx.storage.list<string>({ prefix: "graph-index:" }))
        heads[key.slice("graph-index:".length)] = root;
      return indexHeads(heads);
    })();
    try { return await pending; } catch (e) {
      if (this.syncIndex === pending) this.syncIndex = undefined;
      throw e;
    }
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

  /** The index, at most `limit` pages at a time (default INDEX_PAGES); `next` is the cursor for the rest. */
  async index(after: string | null = null, limit: number = INDEX_PAGES): Promise<string> {
    const safeLimit = Math.max(1, Math.min(INDEX_PAGES, Math.floor(limit)));
    const cacheKey = `${after ?? ""}:${safeLimit}`;
    const cached = this.indexCache.get(cacheKey);
    if (cached) return cached;
    const pending = this.buildIndexPage(after, safeLimit);
    if (this.indexCache.size >= INDEX_CACHE_PAGES) {
      this.indexCache.delete(this.indexCache.keys().next().value!);
    }
    this.indexCache.set(cacheKey, pending);
    try {
      return await pending;
    } catch (error) {
      if (this.indexCache.get(cacheKey) === pending) this.indexCache.delete(cacheKey);
      throw error;
    }
  }

  private indexCache = new Map<string, Promise<string>>();

  private async buildIndexPage(after: string | null, limit: number): Promise<string> {
    await this.init();
    const { ids, more } = await this.pageIds(after, limit);
    const genome = await this.genomeOf(ids);
    const updated = (await this.ctx.storage.get<string>("updated"))!;
    const qs = limit !== INDEX_PAGES ? `&limit=${limit}` : "";
    const next = more ? "/index?after=" + encodeURIComponent(ids[ids.length - 1]) + qs : undefined;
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
    if (!isId(id) && !isGraphId(id)) return { code: "bad_id" };
    return this.serial("edge", async () => {
      const now = Date.now();
      const outstanding = await this.challenges(now);
      let challenge: string;
      do { challenge = hex(crypto.getRandomValues(new Uint8Array(32))); }
      while (outstanding.some(([issued]) => issued === challenge));
      const expires = now + CHALLENGE_LIFETIME;
      if (outstanding.length === MAX_CHALLENGES) outstanding.shift();
      outstanding.push([challenge, expires]);
      const alarm = await this.ctx.storage.getAlarm();
      if (alarm === null || alarm > expires) await this.ctx.storage.setAlarm(expires);
      await this.ctx.storage.put(CHALLENGES, outstanding);
      return { scope: scopeOf(id), challenge, expires, bits: STAMP_BITS };
    });
  }

  async admit(id: string, payload: string, input: unknown): Promise<Code | null> {
    if (!isStamp(input)) return "bad_stamp";
    return this.serial("edge", async () => {
      const outstanding = await this.challenges(Date.now());
      const key = outstanding.findIndex(([challenge]) => challenge === input.challenge);
      const known = new Set(key < 0 ? [] : [input.challenge]);
      const code = verifyStamp(input, STAMP_BITS, known, new Set(),
        { scope: scopeOf(id), payload });
      if (!code) {
        outstanding.splice(key, 1);
        await this.saveChallenges(outstanding);
      }
      return code;
    });
  }

  async alarm(): Promise<void> {
    const schedule = await this.ctx.storage.get<PromotionSchedule>(PROMOTIONS);
    if (schedule) {
      await this.runPromotion(schedule);
      return;
    }
    await this.serial("edge", async () => {
      const outstanding = await this.challenges(Date.now());
      if (outstanding.length) await this.ctx.storage.setAlarm(Math.min(...outstanding.map(([, expires]) => expires)));
      await this.saveChallenges(outstanding);
    });
  }

  private async challenges(now: number): Promise<ChallengeRecord[]> {
    return ((await this.ctx.storage.get<ChallengeRecord[]>(CHALLENGES)) ?? []).filter(([, expires]) => expires > now);
  }

  private async saveChallenges(outstanding: ChallengeRecord[]): Promise<void> {
    if (outstanding.length) await this.ctx.storage.put(CHALLENGES, outstanding);
    else await this.ctx.storage.delete(CHALLENGES);
  }

  async enqueuePromotion(job: Promotion): Promise<"promotion_full" | "collision" | null> {
    return this.ctx.storage.transaction(async txn => {
      const schedule = await txn.get<PromotionSchedule>(PROMOTIONS) ?? {};
      if (Object.hasOwn(schedule, job.delta)) {
        const existing = await txn.get<Promotion>("promotion:" + job.delta);
        if (existing && jcs(existing as unknown as Json) !== jcs(job as unknown as Json)) return "collision";
        return null;
      }
      if (Object.keys(schedule).length >= MAX_PROMOTIONS) return "promotion_full";
      const now = Date.now();
      schedule[job.delta] = { due: now, attempts: 0 };
      await txn.put({ [PROMOTIONS]: schedule, ["promotion:" + job.delta]: job });
      await schedulePromotions(txn, schedule);
      return null;
    });
  }

  private async runPromotion(schedule: PromotionSchedule): Promise<void> {
    const next = Object.entries(schedule).sort(([, a], [, b]) => a.due - b.due)[0];
    if (!next || next[1].due > Date.now()) {
      await this.ctx.storage.transaction(async txn => {
        await schedulePromotions(txn, await txn.get<PromotionSchedule>(PROMOTIONS) ?? {});
      });
      return;
    }
    const [delta] = next;
    const key = "promotion:" + delta;
    const { expires, attempts } = await this.ctx.storage.transaction(async txn => {
      const pending = await txn.get<PromotionSchedule>(PROMOTIONS) ?? {};
      const scheduled = pending[delta];
      if (!scheduled) return { expires: 0, attempts: 0 };
      if (scheduled.expires !== undefined) return { expires: scheduled.expires, attempts: scheduled.attempts };
      const expires = Date.now() + PROMOTION_TTL;
      scheduled.expires = expires;
      await txn.put(PROMOTIONS, pending);
      return { expires, attempts: scheduled.attempts };
    });
    const job = expires > Date.now() ? await this.ctx.storage.get<Promotion>(key) : undefined;
    const retry = job ? await this.promote(job, expires) : false;
    const delay = PROMOTION_RETRY * 2 ** attempts;
    await this.ctx.storage.transaction(async txn => {
      const pending = await txn.get<PromotionSchedule>(PROMOTIONS) ?? {};
      if (retry && attempts + 1 < MAX_ATTEMPTS && Date.now() + delay < expires) {
        pending[delta] = { due: Date.now() + delay, expires, attempts: attempts + 1 };
      } else {
        delete pending[delta];
        await txn.delete(key);
      }
      if (Object.keys(pending).length) await txn.put(PROMOTIONS, pending);
      else await txn.delete(PROMOTIONS);
      await schedulePromotions(txn, pending);
    });
  }

  private async promote(job: Promotion, expires: number): Promise<boolean> {
    try {
      const checked = await this.env.VERIFIER.fetch("https://verifier.invalid/check", {
        method: "POST", body: JSON.stringify(job),
      });
      if (!checked.ok) return checked.status !== 422;
      if (Date.now() < expires) {
        const joined = await store(this.env).dahJoin(job.id, job.claims, job.delta);
        if ("code" in joined && joined.code === "unavailable") return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  /** PORT_WEBS entries whose bytes hash to their key and parse as canonical web1; anything else is not pinned. */
  private localWebs(): Map<string, Uint8Array> {
    if (this.webs) return this.webs;
    const out = new Map<string, Uint8Array>();
    for (const [root, raw] of Object.entries(this.env.PORT_WEBS ?? {})) {
      if (typeof raw !== "string" || !HEXBYTES.test(raw)) continue;
      const blob = unhex(raw);
      if (hex(sha256(blob)) !== root) continue;
      try {
        unpackWeb1(blob);
      } catch (e) {
        if (e instanceof WebRefusal) continue;
        throw e;
      }
      out.set(root, blob);
    }
    return this.webs = out;
  }

  /** A pinned web1 root as a port source: its exact_decode levels. */
  private webSource(root: string): Source | undefined {
    const blob = this.localWebs().get(root);
    if (!blob) return undefined;
    const w = unpackWeb1(blob);
    let levels = this.decoded.get(root);
    if (!levels) {
      try {
        levels = exactDecodeUnpacked(w);
      } catch (e) {
        if (e instanceof WebRefusal) return undefined;
        throw e;
      }
      this.decoded.set(root, levels);
    }
    return { levels, d: w.dOut };
  }

  /** The cone derived for an iface from PORT_KLINES: every %use deep1 head of each K-line this reactor replays
   *  from PORT_WEBS and finds recalled, with that deep net's output levels. Undefined when none is configured. */
  private klineCone(iface: string): Map<string, Source> | undefined {
    if (this.cones.has(iface)) return this.cones.get(iface);
    const list = this.env.PORT_KLINES?.[iface];
    let cone: Map<string, Source> | undefined;
    if (Array.isArray(list)) {
      cone = new Map();
      const webs = this.localWebs();
      for (const k of list) {
        if (!k || typeof k.kline !== "string" || !Array.isArray(k.uses)) continue;
        try {
          const uses: KlineUse[] = k.uses.map(u => {
            if (!u || !Array.isArray(u.inputs) || typeof u.target !== "string" || !HEXBYTES.test(u.target)
              || (u.shape !== undefined && !(Array.isArray(u.shape) && u.shape.every(Number.isInteger))))
              throw new KlineRefusal("bad_kline", "use");
            return { inputs: u.inputs.map(r => {
              const b = typeof r === "string" ? webs.get(r) : undefined;
              if (!b) throw new KlineRefusal("unpinned", String(r));
              return b;
            }), target: unhex(u.target), shape: u.shape };
          });
          const replayed = replayKline(k.kline, r => webs.get(r), uses, this.decoded);
          if (!replayed.recalled) continue;
          for (const u of replayed.uses) cone.set(u.deep, { levels: u.levels, d: u.d });
        } catch (e) {
          if (e instanceof KlineRefusal || e instanceof WebRefusal) continue;
          throw e;
        }
      }
    }
    this.cones.set(iface, cone);
    return cone;
  }

  async portJoin(edge: PortEdge): Promise<PortResult> {
    return this.serial("port", async () => {
      const key = portId(edge);
      const storage = this.ctx.storage;
      const current = await storage.list<PortEdge>({ prefix: "port:" });
      const edges = new Map<string, PortEdge>();
      for (const [stored, value] of current) edges.set(stored.slice("port:".length), value);
      const prior = edges.get(key);
      if (prior && !samePortEdge(prior, edge)) return { code: "collision" };
      edges.set(key, edge);

      const expectedCombine = this.env.PORT_COMBINE?.[edge.iface];
      const list = [...edges.values()];
      const combine = expectedCombine ?? list[0].combine;
      if (list.some(e => e.combine !== combine)) return { code: "combine_conflict" };
      if (list.some(e => e.iface !== edge.iface)) return { code: "root_mismatch" };

      // Only locally provisioned PORT_PINS are admitted; PORT_CANDIDATES are discovery-only.
      const pinHex = this.env.PORT_PINS?.[edge.iface];
      const pins = new Map<string, Uint8Array>();
      if (typeof pinHex === "string" && /^(?:[0-9a-f]{2})*$/.test(pinHex)) {
        pins.set(edge.iface, unhex(pinHex));
      }
      let unpacked;
      try {
        ({ unpacked } = verifyPin(edge.iface, pins));
      } catch (e) {
        if (e instanceof PortRefusal) return { code: e.code };
        throw e;
      }

      // The cone is the static PORT_TRUST_CONE plus the replayed %use heads of locally recalled K-lines.
      const coneList = this.env.PORT_TRUST_CONE?.[edge.iface];
      const derived = this.klineCone(edge.iface);
      const trustCone = Array.isArray(coneList) || derived
        ? new Set([...(Array.isArray(coneList) ? coneList : []), ...(derived?.keys() ?? [])]) : undefined;
      if (combine === 3 && !trustCone) return { code: "unpinned" };
      if (trustCone && list.some(e => !trustCone.has(e.src))) return { code: "unpinned" };

      const levels = new Map<string, Uint8Array>();
      for (const [id, item] of edges) {
        const srcHex = this.env.PORT_SRC_LEVELS?.[id] ?? this.env.PORT_SRC_LEVELS?.[item.src];
        let src: Uint8Array | undefined;
        if (typeof srcHex === "string" && HEXBYTES.test(srcHex)) src = unhex(srcHex);
        else {
          const local = derived?.get(item.src) ?? this.webSource(item.src);
          if (local && local.d !== unpacked.grid.length) return { code: "mismatch" };
          src = local?.levels;
        }
        if (src) {
          try {
            levels.set(id, applyStageUnpacked(unpacked, src));
            continue;
          } catch (e) {
            if (e instanceof WebRefusal) return { code: e.code === "bad_stage" ? "mismatch" : "bad_weight" };
            throw e;
          }
        }
        const raw = this.env.PORT_LEVELS?.[id];
        if (typeof raw === "string" && /^(?:[0-9a-f]{2})*$/.test(raw)) levels.set(id, unhex(raw));
      }
      try {
        const { head } = joinCut(list, levels, pins, { expectedCombine, trustCone, requireTrustConeForMax: true });
        if (!current.has("port:" + key)) await storage.put("port:" + key, edge);
        return { root: head, edge: key };
      } catch (e) {
        if (e instanceof PortRefusal) return { code: e.code };
        throw e;
      }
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
          this.syncIndex = undefined;
          this.dahCache = undefined;
        }
        return { root: joined.nextRoot, previous: joined.previousRoot, delta: joined.deltaRoot, step: joined.bytes, count: next.length };
      } catch (e) {
        if (e instanceof GitRefusal) return { code: e.code };
        throw e;
      }
    });
  }

  async graphJoin(id: string, delta: Graph): Promise<JoinResult> {
    if (!isGraphId(id)) return { code: "bad_id" };
    const key = "graph:" + id;
    return this.serial(key, async () => {
      const { head, vertices, edges } = await this.graphRows(id, key);
      try {
        const current = { vertices: [...vertices.values()], edges: [...edges.values()] };
        const { graph, previousRoot, deltaRoot, nextRoot, bytes } = step(current, delta);
        const writes = new Map<string, Vertex | Edge | string>();
        for (const vertex of delta.vertices) {
          const row = key + ":v:" + vid(vertex);
          if (!vertices.has(row)) writes.set(row, vertex);
        }
        for (const edge of delta.edges) {
          const row = key + ":e:" + eid(edge);
          if (!edges.has(row)) writes.set(row, edge);
        }
        if (writes.size || head !== nextRoot) {
          writes.set("graph-index:" + id, nextRoot);
          const entries = [...writes];
          await this.ctx.storage.transaction(async txn => {
            for (let i = 0; i < entries.length; i += 128)
              await txn.put(Object.fromEntries(entries.slice(i, i + 128)));
          });
          this.syncIndex = undefined;
          this.graphCache.delete(key);
        }
        return { root: nextRoot, previous: previousRoot, delta: deltaRoot, step: bytes, count: graph.vertices.length };
      } catch (e) {
        if (e instanceof GitRefusal) return { code: e.code };
        throw e;
      }
    });
  }

  private async graphRows(id: string, key: string) {
    const storage = this.ctx.storage;
    const [head, vertices, edges] = await Promise.all([
      storage.get<string>("graph-index:" + id),
      storage.list<Vertex>({ prefix: key + ":v:" }),
      storage.list<Edge>({ prefix: key + ":e:" }),
    ]);
    return { head, vertices, edges };
  }

  async dahSummary() {
    const pending = this.dahCache ??= (async () => {
      const genome = await this.genome();
      const graph = project(Object.values(genome.loci).flatMap(locus => locus.claims));
      return { format: "git/1" as const, root: root(graph), vertices: graph.vertices.length, edges: graph.edges.length,
        max_rank: graph.vertices.length ? 1 : 0 };
    })();
    try { return await pending; } catch (e) {
      if (this.dahCache === pending) this.dahCache = undefined;
      throw e;
    }
  }
}

async function schedulePromotions(txn: DurableObjectTransaction, schedule: PromotionSchedule) {
  const due = Object.values(schedule).map(job => job.due);
  if (due.length) await txn.setAlarm(Math.min(...due));
  else await txn.deleteAlarm();
}

export function store(env: Env): DurableObjectStub<Store> {
  return env.STORE.get(env.STORE.idFromName("genome"));
}

export function challengeStore(env: Env, id: string): DurableObjectStub<Store> {
  return env.STORE.get(env.STORE.idFromName(scopeOf(id)));
}

export function promotionStore(env: Env): DurableObjectStub<Store> {
  return env.STORE.get(env.STORE.idFromName(PROMOTIONS));
}

export function portStore(env: Env, id: string, iface: string): DurableObjectStub<Store> {
  return env.STORE.get(env.STORE.idFromName("port:" + id + ":" + iface));
}
