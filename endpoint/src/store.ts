// The store: one Durable Object instance is the genome and its single lock
// (systems/seal-page.md "one store lock"). Pages, receipts, spent nonces and
// live offers are separate keys, so no single value has to hold the whole genome.
import { DurableObject } from "cloudflare:workers";
import { buildIndex } from "./lib/og";
import { GENOME_SEED } from "./generated/static";
import {
  cid, foldRoot, isExpired, rootEmpty, type Chain, type Claim, type Genome, type Locus, type Receipt, type Roles,
} from "./lib/model";
import {
  buildDah, claimsToDah, dahRootStream, emptyDah, encodeOx, joinDah, lociToDah, maxRank, verifyCriticReceipt,
  type CriticReceipt, type DahDelta, type DahState,
} from "./lib/dah";

const DAH_PAGE = 10_000;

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
    await this.ctx.storage.put(seed);
    await this.putDahDelta(await lociToDah(GENOME_SEED.loci));
    await this.ctx.storage.put("dah:seeded", true);
  }

  private async putDahDelta(delta: DahState): Promise<void> {
    const entries: [string, unknown][] = [
      ...Object.entries(delta.vertices).map(([vid, rank]): [string, number] => ["dah:v:" + vid, rank]),
      ...delta.edges.map((eid): [string, number] => ["dah:e:" + eid, 1]),
    ];
    for (let i = 0; i < entries.length; i += 128) {
      await this.ctx.storage.put(Object.fromEntries(entries.slice(i, i + 128)));
    }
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
    await this.init();
    const { ids, more } = await this.pageIds(after, INDEX_PAGES);
    const genome = await this.genomeOf(ids);
    const updated = (await this.ctx.storage.get<string>("updated"))!;
    const next = more ? "/index?after=" + encodeURIComponent(ids[ids.length - 1]) : undefined;
    return buildIndex(genome, updated, next);
  }

  async putOffer(nonce: string, offer: Record<string, unknown>, expires: string): Promise<void> {
    await this.ctx.storage.put("offer:" + nonce, { offer, expires });
    await this.sweepAt(Date.parse(expires));
  }

  /** Abandoned offers and spent nonces are dropped once their offer has expired. */
  async alarm(): Promise<void> {
    const now = Date.now();
    let next = Infinity;
    for (const prefix of ["offer:", "spent:"]) {
      const rows = await this.ctx.storage.list<{ expires: string } | string>({ prefix });
      const stale: string[] = [];
      for (const [k, v] of rows) {
        const at = Date.parse(typeof v === "string" ? v : v.expires);
        if (at <= now) stale.push(k);
        else next = Math.min(next, at);
      }
      for (let i = 0; i < stale.length; i += 128) await this.ctx.storage.delete(stale.slice(i, i + 128));
    }
    if (next !== Infinity) await this.ctx.storage.setAlarm(next + 1000);
  }

  private async sweepAt(at: number): Promise<void> {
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
    // Hashing awaits between the reads and the put; chain settles so two edits never interleave.
    const run = this.settling.then(() => this.settleOnce(input));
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
   * Same root as `dahRoot(await this.dahState())`, streamed in pages: one pass counts (the root
   * length-prefixes each list), a second hashes. Only storage is awaited, so no write lands between passes.
   */
  async dahSummary(): Promise<{ helix: 2; root: string; vertices: number; edges: number; max_rank: number }> {
    await this.ensureDahSeeded();
    let vertices = 0, edges = 0, max_rank = 0;
    for await (const p of this.dahKeys("dah:v:", (r) => { if (r > max_rank) max_rank = r; })) vertices += p.length;
    for await (const p of this.dahKeys("dah:e:")) edges += p.length;
    const root = await dahRootStream(vertices, () => this.dahKeys("dah:v:"), edges, () => this.dahKeys("dah:e:"));
    return { helix: 2, root, vertices, edges, max_rank };
  }

  /** Monotone join-semilattice DAH merge (`G_next = G_prev ⊔ Δ`); no `stale_parent` lock contention. */
  async dahJoin(
    delta: DahDelta,
    observerTag = 1,
    receipt?: CriticReceipt,
    allowedVkeys: readonly string[] = [],
  ): Promise<
    | { ok: true; oxHex: string; oxSha256: string; prevRoot: string; deltaRoot: string; nextRoot: string; maxRank: number }
    | { ok: false; code: string }
  > {
    const built = await buildDah(delta);
    if (!built.ok) return built;
    const prev = await this.dahState();
    const ox = await encodeOx(observerTag, prev, built.state);
    if (receipt) {
      const err = verifyCriticReceipt(receipt, ox.oxHex, allowedVkeys);
      if (err) return { ok: false, code: err };
    }
    await this.putDahDelta(built.state);
    return { ok: true, ...ox };
  }
}

export function store(env: Env): DurableObjectStub<Store> {
  return env.STORE.get(env.STORE.idFromName("genome"));
}
