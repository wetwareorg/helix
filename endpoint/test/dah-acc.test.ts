import { describe, expect, it, vi } from "vitest";
import ACC from "../../critic/vectors/dah-acc-1.json";
import VECTORS from "../../critic/vectors/dah-2.json";
import {
  accAdd, accRoot, buildDah, claimsToDah, dahAcc, dahRoot, dahRootsStream, emptyAcc, emptyDah, joinDah, maxRank,
  type DahState,
} from "../src/lib/dah";
import type { Claim } from "../src/lib/model";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    constructor(ctx: unknown) {
      this.ctx = ctx;
    }
  },
}));

const g1 = async () => (await buildDah({ vertices: VECTORS.vertices.slice(0, 2), edges: [VECTORS.edges[0]] })) as { ok: true; state: DahState };
const delta = async () => (await buildDah({ vertices: VECTORS.vertices, edges: [VECTORS.edges[1]] })) as { ok: true; state: DahState };

/** Adds `d` to an accumulator over `have`, folding in only the ids `have` lacks, as the store does. */
function accJoin(a: ReturnType<typeof emptyAcc>, have: DahState, d: DahState) {
  const edges = new Set(have.edges);
  return accAdd(
    a,
    Object.entries(d.vertices).filter(([v]) => !(v in have.vertices)),
    [...new Set(d.edges)].filter((e) => !edges.has(e)),
  );
}

describe("og-dah-acc/1 (critic/vectors/dah-acc-1.json, critic/ref/dah_acc.py)", () => {
  it("matches the reference bottom and join-transition accumulators", async () => {
    const [a, d] = [(await g1()).state, (await delta()).state];
    expect(await accRoot(emptyAcc())).toBe(ACC.bottom_acc);
    expect(await accRoot(dahAcc(emptyDah()))).toBe(ACC.bottom_acc);
    expect(await accRoot(dahAcc(a))).toBe(ACC.join_transition.prev_acc);
    expect(await accRoot(dahAcc(d))).toBe(ACC.join_transition.delta_acc);
    expect(await accRoot(dahAcc(joinDah(a, d)))).toBe(ACC.join_transition.next_acc);
  });

  it("incremental joins are commutative, associative and idempotent", async () => {
    const [a, d] = [(await g1()).state, (await delta()).state];
    const want = ACC.join_transition.next_acc;
    const ad = accJoin(dahAcc(a), a, d);
    const da = accJoin(dahAcc(d), d, a);
    expect(await accRoot(ad)).toBe(want);
    expect(await accRoot(da)).toBe(want);
    const ab = joinDah(a, d);
    expect(await accRoot(accJoin(ad, ab, ab))).toBe(want);
    expect(await accRoot(accJoin(ad, ab, emptyDah()))).toBe(want);
    expect(accJoin(ad, ab, ab)).toEqual(ad);
  });

  it("projects id and cid objects into rank-2 hyperedges", async () => {
    const p = ACC.projection;
    const s = await claimsToDah(p.claims as Claim[]);
    expect(s.vertices).toEqual(p.vertices);
    expect(s.edges).toEqual(p.edges);
    expect(maxRank(s)).toBe(2);
    expect(p.max_rank).toBe(2);
    expect(await dahRoot(s)).toBe(p.root);
    expect(await accRoot(dahAcc(s))).toBe(p.acc);

    const [x, y] = [await claimsToDah(p.claims.slice(0, 2) as Claim[]), await claimsToDah(p.claims.slice(2) as Claim[])];
    expect([await accRoot(dahAcc(x)), await accRoot(dahAcc(y))]).toEqual(p.halves_acc);
    expect(await accRoot(accJoin(dahAcc(x), x, y))).toBe(p.acc);
    expect(await accRoot(accJoin(dahAcc(y), y, x))).toBe(p.acc);
  });

  it("dahRootsStream gives the frozen prev and next roots without materialising the join", async () => {
    const [a, d] = [(await g1()).state, (await delta()).state];
    const pages = (ids: string[]) => async function* () { for (let i = 0; i < ids.length; i += 1) yield ids.slice(i, i + 1); };
    const sv = Object.keys(a.vertices).sort();
    const vp = (each?: (r: number) => void) => (async function* () {
      for (const v of sv) { each?.(a.vertices[v]); yield [v]; }
    })();
    const got = await dahRootsStream(vp, pages(a.edges), d);
    expect(got.prevRoot).toBe(VECTORS.join_transition.prev_root);
    expect(got.nextRoot).toBe(VECTORS.join_transition.next_root);
    expect(got.maxRank).toBe(VECTORS.join_transition.max_rank);
  });
});

/** Just enough of DurableObjectStorage for the Store's DAH paths. */
class FakeStorage {
  m = new Map<string, unknown>();
  alarm: number | null = null;
  async get(k: string | string[]) {
    if (Array.isArray(k)) return new Map(k.filter((x) => this.m.has(x)).map((x) => [x, structuredClone(this.m.get(x))]));
    return structuredClone(this.m.get(k));
  }
  async put(k: string | Record<string, unknown>, v?: unknown) {
    if (typeof k === "string") this.m.set(k, structuredClone(v));
    else for (const [a, b] of Object.entries(k)) this.m.set(a, structuredClone(b));
  }
  async delete(k: string | string[]) {
    for (const x of Array.isArray(k) ? k : [k]) this.m.delete(x);
  }
  async list(o: { prefix?: string; start?: string; startAfter?: string; end?: string; limit?: number }) {
    const out = new Map<string, unknown>();
    for (const k of [...this.m.keys()].sort()) {
      if (o.prefix && !k.startsWith(o.prefix)) continue;
      if (o.start && k < o.start) continue;
      if (o.startAfter && k <= o.startAfter) continue;
      if (o.end && k >= o.end) continue;
      out.set(k, structuredClone(this.m.get(k)));
      if (o.limit && out.size >= o.limit) break;
    }
    return out;
  }
  async getAlarm() { return this.alarm; }
  async setAlarm(t: number) { this.alarm = t; }
}

describe("Store og-dah-acc/1", async () => {
  const { Store } = await import("../src/store");
  const { GENOME_SEED } = await import("../src/generated/static");
  const make = () => {
    const storage = new FakeStorage();
    return { storage, store: new (Store as unknown as new (ctx: unknown) => InstanceType<typeof Store>)({ storage }) };
  };

  it("a fresh store keeps the accumulator equal to the whole graph's", async () => {
    const { store } = make();
    const s = await store.dahSummary(true);
    const want = await lociToState(GENOME_SEED.loci);
    expect(s.ready).toBe(true);
    expect(s.acc).toBe(await accRoot(dahAcc(want)));
    expect(s.root).toBe(await dahRoot(want));
    expect(s.max_rank).toBe(maxRank(want));
  });

  it("an older store builds it from the alarm, folding in keys sealed while it runs exactly once", async () => {
    const { storage, store } = make();
    await store.dahSummary();
    // Rewind to a store sealed before og-dah-acc/1: only the rank-1 star, no accumulator.
    for (const k of [...storage.m.keys()]) if (k.startsWith("dah:")) storage.m.delete(k);
    const legacy = await legacyStar(GENOME_SEED.loci);
    for (const [v, r] of Object.entries(legacy.vertices)) storage.m.set("dah:v:" + v, r);
    for (const e of legacy.edges) storage.m.set("dah:e:" + e, 1);
    storage.m.set("dah:seeded", true);

    const first = await store.dahSummary();
    expect(first.ready).toBe(false);
    expect(storage.alarm).not.toBeNull();
    const extra = (await buildDah({ vertices: VECTORS.vertices, edges: VECTORS.edges.slice(0, 2) })) as { ok: true; state: DahState };
    let steps = 0;
    while (!(await store.dahSummary()).ready) {
      await store.alarm();
      if (++steps === 1) expect((await store.dahJoin({ vertices: VECTORS.vertices, edges: VECTORS.edges.slice(0, 2) })).ok).toBe(true);
      expect(steps).toBeLessThan(1000);
    }
    const want = joinDah(await lociToState(GENOME_SEED.loci), joinDah(legacy, extra.state));
    const s = await store.dahSummary(true);
    expect(s.acc).toBe(await accRoot(dahAcc(want)));
    expect(s.root).toBe(await dahRoot(want));
    expect([s.vertices, s.edges, s.max_rank]).toEqual([Object.keys(want.vertices).length, want.edges.length, 2]);
  });
});

async function lociToState(loci: Record<string, { claims: Claim[] }>): Promise<DahState> {
  let s = emptyDah();
  for (const l of Object.values(loci)) s = joinDah(s, await claimsToDah(l.claims));
  return s;
}

/** The pre-rank-2 projection: only `subject@0 → claim@1`. */
async function legacyStar(loci: Record<string, { claims: Claim[] }>): Promise<DahState> {
  const full = await lociToState(loci);
  return { vertices: Object.fromEntries(Object.entries(full.vertices).filter(([, r]) => r < 2)), edges: await starEdges(loci) };
}

async function starEdges(loci: Record<string, { claims: Claim[] }>): Promise<string[]> {
  const { cid } = await import("../src/lib/model");
  const { edgeId, vertexId } = await import("../src/lib/dah");
  const z = "0".repeat(64);
  const out = new Set<string>();
  for (const l of Object.values(loci)) {
    for (const c of l.claims) {
      const id = await cid(c);
      const h = id.slice(4);
      const s = await vertexId({ id: c.subject, rank: 0, payload_hash: z });
      const k = await vertexId({ id, rank: 1, payload_hash: h });
      out.add(await edgeId({ label: c.predicate, sources: [s], targets: [k], proof_hash: h }));
    }
  }
  return [...out].sort();
}
