// The store: one Durable Object instance is the genome and its single lock
// (systems/seal-page.md "one store lock"). Pages, receipts, spent nonces and
// legacy offers are separate keys, so no single value has to hold the whole genome.
import { DurableObject } from "cloudflare:workers";
import { buildIndex } from "./lib/og";
import { GENOME_SEED } from "./generated/static";
import {
  cid, foldRoot, isExpired, rootEmpty, type Chain, type Claim, type Genome, type Locus, type Receipt, type Roles,
} from "./lib/model";
import {
  accAdd, accRoot, buildDah, claimsToDah, dahRoot, dahRootsStream, dahRootStream, emptyAcc, encodeOxRoots, joinDah,
  lociToDah, verifyCriticReceipt, type CriticReceipt, type DahAcc, type DahDelta, type DahState,
} from "./lib/dah";

const DAH_PAGE = 10_000;
const ACC_KEY = "dah:acc";
const MIGRATE_KEYS = 5000;
const MIGRATE_LOCI = 200;
const SWEEP_PAGE = 128;
const SWEEP_PREFIXES = ["offer:", "spent:"];
const INDEX_CACHE_PAGES = 4;

/**
 * The `og-dah-acc/1` accumulator over every `dah:v:`/`dah:e:` key, kept beside them. A store sealed before
 * it existed builds it from the alarm: `scan` is the last key folded in so far ("" for none, null once every
 * key is) and `reproject` the last `locus:` key re-projected through `claimsToDah` (null once every page is).
 */
type AccRecord = DahAcc & { scan: string | null; reproject: string | null };

const covered = (rec: AccRecord, key: string) => rec.scan === null || key <= rec.scan;

export type SettleInput = {
  id: string;
  editor: string;
  verifier: string;
  sealer: string;
  parent: string;
  nonce: string;
  expires: string;
  key: string;
  rnaDigest: string;
  append: Claim[];
  /** The sealer's receipt and signed SettleResponse, stored with the append in one put. */
  receipt: Receipt;
  response: Record<string, unknown>;
};

export type SettleOutcome =
  | { state: "sealed" | "receipt"; receipt: Receipt; response?: Record<string, unknown> }
  | { state: "fail"; code: string };

export const INDEX_PAGES = 5000;

export type Env = { STORE: DurableObjectNamespace<Store>; HELIX_SEED?: string };

export class Store extends DurableObject {
  async init(): Promise<void> {
    if (await this.ctx.storage.get("helix")) return;
    // One put is atomic, so a store is either fully seeded or not seeded at all.
    const seed: Record<string, unknown> = {
      helix: 2,
      roles: GENOME_SEED.roles,
      chain: GENOME_SEED.chain,
      ids: Object.keys(GENOME_SEED.loci),
      updated: new Date().toISOString().slice(0, 10),
    };
    for (const [id, locus] of Object.entries(GENOME_SEED.loci)) seed["locus:" + id] = locus;
    seed[ACC_KEY] = { ...emptyAcc(), scan: null, reproject: null } satisfies AccRecord;
    await this.ctx.storage.put(seed);
    await this.putDahDelta(await lociToDah(GENOME_SEED.loci));
    await this.ctx.storage.put("dah:seeded", true);
  }

  private async accRecord(): Promise<AccRecord> {
    const rec = await this.ctx.storage.get<AccRecord>(ACC_KEY);
    if (rec) return rec;
    const fresh: AccRecord = { ...emptyAcc(), scan: "", reproject: "" };
    await this.ctx.storage.put(ACC_KEY, fresh);
    await this.ctx.storage.setAlarm(Date.now());
    return fresh;
  }

  /** Writes only the keys the graph lacks, and folds those into the accumulator in the same batch: O(|Δ|). */
  private async putDahDelta(delta: DahState): Promise<void> {
    const rec = await this.accRecord();
    const entries: [string, number][] = [
      ...Object.entries(delta.vertices).map(([vid, rank]): [string, number] => ["dah:v:" + vid, rank]),
      ...delta.edges.map((eid): [string, number] => ["dah:e:" + eid, 1]),
    ];
    const have = new Set<string>();
    for (let i = 0; i < entries.length; i += 128) {
      for (const k of (await this.ctx.storage.get(entries.slice(i, i + 128).map(([k]) => k))).keys()) have.add(k);
    }
    const added = entries.filter(([k]) => !have.has(k));
    const fold = added.filter(([k]) => covered(rec, k));
    const next: AccRecord = {
      ...rec,
      ...accAdd(
        rec,
        fold.filter(([k]) => k.startsWith("dah:v:")).map(([k, r]): [string, number] => [k.slice(6), r]),
        fold.filter(([k]) => k.startsWith("dah:e:")).map(([k]) => k.slice(6)),
      ),
    };
    // No await between the puts, so the new keys and the accumulator land in one atomic batch.
    const writes: Promise<void>[] = [];
    for (let i = 0; i < added.length; i += 127) writes.push(this.ctx.storage.put(Object.fromEntries(added.slice(i, i + 127))));
    writes.push(this.ctx.storage.put(ACC_KEY, next));
    await Promise.all(writes);
  }

  /** One alarm's worth of building the accumulator for a store sealed before it; true while work remains. */
  private async migrateStep(): Promise<boolean> {
    await this.init();
    const rec = await this.accRecord();
    if (rec.scan !== null) {
      const rows = await this.ctx.storage.list<number>({
        ...(rec.scan ? { startAfter: rec.scan } : { start: "dah:e:" }),
        end: "dah:w",
        limit: MIGRATE_KEYS,
      });
      const vertices: [string, number][] = [];
      const edges: string[] = [];
      let last = rec.scan;
      for (const [k, v] of rows) {
        last = k;
        if (k.startsWith("dah:v:")) vertices.push([k.slice(6), v]);
        else if (k.startsWith("dah:e:")) edges.push(k.slice(6));
      }
      const scan = rows.size < MIGRATE_KEYS ? null : last;
      await this.ctx.storage.put(ACC_KEY, { ...rec, ...accAdd(rec, vertices, edges), scan } satisfies AccRecord);
    } else if (rec.reproject !== null) {
      const rows = await this.ctx.storage.list<Locus>({
        prefix: "locus:",
        ...(rec.reproject ? { startAfter: rec.reproject } : {}),
        limit: MIGRATE_LOCI,
      });
      let delta: DahState = { vertices: {}, edges: [] };
      let last = rec.reproject;
      for (const [k, locus] of rows) {
        last = k;
        delta = joinDah(delta, await claimsToDah(locus.claims));
      }
      await this.putDahDelta(delta);
      const after = (await this.ctx.storage.get<AccRecord>(ACC_KEY))!;
      await this.ctx.storage.put(ACC_KEY, { ...after, reproject: rows.size < MIGRATE_LOCI ? null : last } satisfies AccRecord);
    }
    const now = (await this.ctx.storage.get<AccRecord>(ACC_KEY))!;
    return now.scan !== null || now.reproject !== null;
  }

  private async ensureDahSeeded(): Promise<void> {
    await this.init();
    if (await this.ctx.storage.get<boolean>("dah:seeded")) return;
    const g = await this.genome();
    await this.putDahDelta(await lociToDah(g.loci));
    await this.ctx.storage.put("dah:seeded", true);
  }

  async roles(): Promise<Roles> {
    await this.init();
    return (await this.ctx.storage.get<Roles>("roles"))!;
  }

  async chain(): Promise<Chain> {
    await this.init();
    return (await this.ctx.storage.get<Chain>("chain")) ?? null;
  }

  async locus(id: string): Promise<Locus | null> {
    await this.init();
    return (await this.ctx.storage.get<Locus>("locus:" + id)) ?? null;
  }

  /**
   * Page ids: the legacy `ids` array in seal order, then one `idx:` key per later page in id order, so a
   * settle writes one small key instead of rewriting a list that grows with the genome.
   */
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
    return this.genomeOf((await this.pageIds(null, Infinity)).ids);
  }

  private async genomeOf(ids: string[]): Promise<Genome> {
    await this.init();
    const loci: Record<string, Locus> = {};
    for (const id of ids) {
      const locus = await this.ctx.storage.get<Locus>("locus:" + id);
      if (locus) loci[id] = locus;
    }
    return {
      helix: 2,
      roles: await this.roles(),
      chain: await this.chain(),
      loci,
      receipts: {},
      spent: {},
    };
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

  /** Builds the DAH accumulator a page at a time if it is behind, then drops expired offers and spent nonces. */
  async alarm(): Promise<void> {
    await this.serial(() => this.sweep());
  }

  private async sweep(): Promise<void> {
    if (await this.migrateStep()) {
      await this.ctx.storage.setAlarm(Date.now() + 100);
      return;
    }
    const now = Date.now();
    const cursor = await this.ctx.storage.get<{ group: number; after?: string; next: number | null }>("sweep");
    const group = cursor?.group ?? 0;
    let next = cursor?.next ?? Infinity;
    const rows = await this.ctx.storage.list<{ expires: string } | string>({
      prefix: SWEEP_PREFIXES[group], startAfter: cursor?.after, limit: SWEEP_PAGE,
    });
    const stale: string[] = [];
    let after: string | undefined;
    for (const [k, v] of rows) {
      const at = Date.parse(typeof v === "string" ? v : v.expires);
      if (at <= now) stale.push(k);
      else if (Number.isFinite(at)) next = Math.min(next, at);
      after = k;
    }
    if (stale.length) await this.ctx.storage.delete(stale);
    const moreInGroup = rows.size === SWEEP_PAGE;
    const nextGroup = moreInGroup ? group : group + 1;
    if (nextGroup < SWEEP_PREFIXES.length) {
      await this.ctx.storage.put("sweep", {
        group: nextGroup, ...(moreInGroup && { after }), next: Number.isFinite(next) ? next : null,
      });
      await this.ctx.storage.setAlarm(now + 100);
    } else {
      await this.ctx.storage.delete("sweep");
      if (next !== Infinity) await this.ctx.storage.setAlarm(Math.max(now, next + 1000));
    }
  }

  private async sweepAt(at: number): Promise<void> {
    const cursor = await this.ctx.storage.get<{ group: number; after?: string; next: number | null }>("sweep");
    if (cursor && (cursor.next === null || at < cursor.next)) {
      await this.ctx.storage.put("sweep", { ...cursor, next: at });
    }
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at + 1000) await this.ctx.storage.setAlarm(at + 1000);
  }

  async getOffer(nonce: string): Promise<Record<string, unknown> | null> {
    const row = await this.ctx.storage.get<{ offer: Record<string, unknown>; expires: string }>(
      "offer:" + nonce,
    );
    if (!row) return null;
    if (isExpired(row.expires)) {
      await this.ctx.storage.delete("offer:" + nonce);
      return null;
    }
    return row.offer;
  }

  /** The stored receipt for an editor's idempotency key, with its signed response once issued. */
  async receipt(
    editor: string,
    key: string,
  ): Promise<{ rna: string; receipt: Receipt; response?: Record<string, unknown> } | null> {
    return (await this.ctx.storage.get("receipt:" + editor + ":" + key)) ?? null;
  }

  /**
   * systems/seal-page.md: the whole settle runs here, so the receipt lookup, nonce,
   * parent and duplicate checks and the append cannot interleave with another edit.
   * Signatures, roles and key separation are checked by the sealer before this call.
   */
  async settle(input: SettleInput): Promise<SettleOutcome> {
    return this.serial(() => this.settleOnce(input));
  }

  /** Hashing awaits between reads and puts; settles, joins and migration steps are chained so none interleave. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.settling.then(fn);
    this.settling = run.catch(() => undefined);
    return run;
  }

  private settling: Promise<unknown> = Promise.resolve();

  private async settleOnce(input: SettleInput): Promise<SettleOutcome> {
    await this.init();
    const receiptKey = "receipt:" + input.editor + ":" + input.key;
    const stored = await this.ctx.storage.get<{
      rna: string;
      receipt: Receipt;
      response?: Record<string, unknown>;
    }>(receiptKey);
    if (stored) {
      if (stored.rna === input.rnaDigest) {
        return { state: "receipt", receipt: stored.receipt, response: stored.response };
      }
      return { state: "fail", code: "replay" };
    }
    if (await this.ctx.storage.get("spent:" + input.nonce)) return { state: "fail", code: "expired" };
    if (isExpired(input.expires)) return { state: "fail", code: "expired" };

    const locus: Locus = (await this.locus(input.id)) ?? { claims: [], root: await rootEmpty() };
    if (input.parent !== locus.root) return { state: "fail", code: "stale_parent" };

    const have = new Set(await Promise.all(locus.claims.map(cid)));
    const adding = await Promise.all(input.append.map(cid));
    for (const c of adding) {
      if (have.has(c)) return { state: "fail", code: "duplicate" };
      have.add(c);
    }

    let root = locus.root;
    for (const c of input.append) root = await foldRoot(root, c);
    const next: Locus = { claims: [...locus.claims, ...input.append], root };

    const receipt = input.receipt;
    if (
      receipt.root !== root || receipt.rna !== input.rnaDigest || receipt.id !== input.id ||
      receipt.editor !== input.editor || receipt.verifier !== input.verifier || receipt.sealer !== input.sealer
    ) {
      return { state: "fail", code: "bad_envelope" };
    }

    const isNew = locus.claims.length === 0;
    const dahDelta = await claimsToDah(input.append);

    await this.ctx.storage.put({
      ["locus:" + input.id]: next,
      ...(isNew ? { ["idx:" + input.id]: 1 } : {}),
      updated: receipt.at.slice(0, 10),
      [receiptKey]: { rna: input.rnaDigest, receipt, response: input.response },
      ["spent:" + input.nonce]: input.expires,
    });
    this.indexCache.clear();
    await this.putDahDelta(dahDelta);
    await this.ctx.storage.delete("offer:" + input.nonce);
    await this.sweepAt(Date.parse(input.expires));
    return { state: "sealed", receipt, response: input.response };
  }

  async dahState(): Promise<DahState> {
    await this.ensureDahSeeded();
    const vertices: Record<string, number> = {};
    for (const [k, rank] of await this.ctx.storage.list<number>({ prefix: "dah:v:" })) {
      vertices[k.slice("dah:v:".length)] = rank;
    }
    const edges: string[] = [];
    for (const [k] of await this.ctx.storage.list<number>({ prefix: "dah:e:" })) {
      edges.push(k.slice("dah:e:".length));
    }
    return { vertices, edges: edges.sort() };
  }

  /** Sorted `prefix` keys, `DAH_PAGE` at a time, with the prefix stripped. */
  private async *dahKeys(prefix: string, each?: (v: number) => void): AsyncIterable<string[]> {
    let startAfter: string | undefined;
    for (;;) {
      const rows = await this.ctx.storage.list<number>({ prefix, startAfter, limit: DAH_PAGE });
      const ids: string[] = [];
      for (const [k, v] of rows) {
        ids.push(k.slice(prefix.length));
        each?.(v);
        startAfter = k;
      }
      if (ids.length) yield ids;
      if (rows.size < DAH_PAGE) return;
    }
  }

  /**
   * `/dah`: counts, max rank and the `og-dah-acc/1` root, read from the accumulator in O(1). `ready` is false
   * while an older store is still building it. `full` also streams the frozen `og-dah-root/1` root, O(V + E):
   * one pass counts (the root length-prefixes each list), a second hashes.
   */
  async dahSummary(full = false): Promise<{
    helix: 2; acc: string; vertices: number; edges: number; max_rank: number; ready: boolean;
    migrating?: { scan: string | null; reproject: string | null }; root?: string;
  }> {
    await this.ensureDahSeeded();
    const rec = await this.accRecord();
    const ready = rec.scan === null && rec.reproject === null;
    const out = {
      helix: 2 as const, acc: await accRoot(rec), vertices: rec.vertices, edges: rec.edges, max_rank: rec.max_rank, ready,
      ...(ready ? {} : { migrating: { scan: rec.scan, reproject: rec.reproject } }),
    };
    if (!full) return out;
    let vertices = 0, edges = 0;
    for await (const p of this.dahKeys("dah:v:")) vertices += p.length;
    for await (const p of this.dahKeys("dah:e:")) edges += p.length;
    const root = await dahRootStream(vertices, () => this.dahKeys("dah:v:"), edges, () => this.dahKeys("dah:e:"));
    return { ...out, root };
  }

  /**
   * Monotone join-semilattice DAH merge (`G_next = G_prev ⊔ Δ`); no `stale_parent` lock contention. The
   * accumulator moves in O(|Δ|); the frozen `og-dah-root/1` roots in `O(x)` are streamed, never held in memory.
   */
  async dahJoin(
    delta: DahDelta,
    observerTag = 1,
    receipt?: CriticReceipt,
    allowedVkeys: readonly string[] = [],
  ): Promise<
    | { ok: true; oxHex: string; oxSha256: string; prevRoot: string; deltaRoot: string; nextRoot: string; maxRank: number; acc: string }
    | { ok: false; code: string }
  > {
    const built = await buildDah(delta);
    if (!built.ok) return built;
    await this.ensureDahSeeded();
    return this.serial(async () => {
      const { prevRoot, nextRoot, maxRank } = await dahRootsStream(
        (each) => this.dahKeys("dah:v:", each), () => this.dahKeys("dah:e:"), built.state,
      );
      const ox = await encodeOxRoots(observerTag, prevRoot, await dahRoot(built.state), nextRoot, maxRank);
      if (receipt) {
        const err = verifyCriticReceipt(receipt, ox.oxHex, allowedVkeys);
        if (err) return { ok: false as const, code: err };
      }
      await this.putDahDelta(built.state);
      return { ok: true as const, ...ox, acc: await accRoot((await this.ctx.storage.get<AccRecord>(ACC_KEY))!) };
    });
  }
}

export function store(env: Env): DurableObjectStub<Store> {
  return env.STORE.get(env.STORE.idFromName("genome"));
}
