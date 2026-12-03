// Frozen wetwareorg/catalog %og-dah/1 compatibility codec.
import { hex, utf8 } from "./bytes";
import { cid, HEX64, type Claim, type Locus } from "./model";

export const DAH_VERSION = 2;

export type DahVertex = {
  id: string;
  rank: number;
  payload_hash: string;
};

/** Directed hyperedge `sources → targets`: one edge joining two non-empty vertex sets. */
export type DahHyperedge = {
  label: string;
  sources: string[];
  targets: string[];
  proof_hash: string;
};

export type DahDelta = {
  vertices: DahVertex[];
  edges: DahHyperedge[];
};

export type DahState = {
  vertices: Record<string, number>; // vid hex -> rank
  edges: string[]; // sorted unique eid hexes
};

export type DahRefusal =
  | "rank_violation"
  | "empty_sources"
  | "empty_targets"
  | "unknown_vertex"
  | "unsorted_or_dup"
  | "bad_version"
  | "root_mismatch"
  | "invalid_vkey"
  | "invalid_proof";

function u32be(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, false);
  return b;
}

function u64be(n: number | bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), false);
  return b;
}

function fromHex(s: string): Uint8Array {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", copy));
}

function lp(b: Uint8Array): Uint8Array {
  return concat(u32be(b.length), b);
}

// Built in place: spreading every item into concat() overflows the stack on large graphs.
function lpList32(hexItems: string[]): Uint8Array {
  let len = 4;
  for (const h of hexItems) len += h.length / 2;
  const out = new Uint8Array(len);
  out.set(u32be(hexItems.length));
  let off = 4;
  for (const h of hexItems) {
    const b = fromHex(h);
    out.set(b, off);
    off += b.length;
  }
  return out;
}

export async function vertexId(v: DahVertex): Promise<string> {
  const pre = concat(
    utf8("og-dah-v/1\0"),
    lp(utf8(v.id)),
    u64be(v.rank),
    fromHex(v.payload_hash),
  );
  return hex(await sha256(pre));
}

export async function edgeId(e: DahHyperedge): Promise<string> {
  const pre = concat(
    utf8("og-dah-e/1\0"),
    lp(utf8(e.label)),
    lpList32(e.sources),
    lpList32(e.targets),
    fromHex(e.proof_hash),
  );
  return hex(await sha256(pre));
}

export function emptyDah(): DahState {
  return { vertices: {}, edges: [] };
}

function strictlyAscendingHex(xs: string[]): boolean {
  for (let i = 0; i < xs.length; i++) {
    if (!HEX64.test(xs[i])) return false;
    if (i > 0 && xs[i - 1] >= xs[i]) return false;
  }
  return true;
}

export async function buildDah(delta: DahDelta): Promise<{ ok: true; state: DahState } | { ok: false; code: DahRefusal }> {
  const vertices: Record<string, number> = {};
  for (const v of delta.vertices) {
    if (!Number.isSafeInteger(v.rank) || v.rank < 0 || !HEX64.test(v.payload_hash)) {
      return { ok: false, code: "rank_violation" };
    }
    vertices[await vertexId(v)] = v.rank;
  }
  const edgeSet = new Set<string>();
  for (const e of delta.edges) {
    if (e.sources.length === 0) return { ok: false, code: "empty_sources" };
    if (e.targets.length === 0) return { ok: false, code: "empty_targets" };
    if (!HEX64.test(e.proof_hash)) return { ok: false, code: "invalid_proof" };
    if (!strictlyAscendingHex(e.sources) || !strictlyAscendingHex(e.targets)) {
      return { ok: false, code: "unsorted_or_dup" };
    }
    let maxSrc = -1;
    for (const s of e.sources) {
      const r = vertices[s];
      if (r === undefined) return { ok: false, code: "unknown_vertex" };
      if (r > maxSrc) maxSrc = r;
    }
    for (const t of e.targets) {
      const r = vertices[t];
      if (r === undefined) return { ok: false, code: "unknown_vertex" };
      if (r <= maxSrc) return { ok: false, code: "rank_violation" };
    }
    edgeSet.add(await edgeId(e));
  }
  return { ok: true, state: { vertices, edges: [...edgeSet].sort() } };
}

/** `⊔`: set union by content address. Associative, commutative, idempotent; preserves acyclicity. */
export function joinDah(a: DahState, b: DahState): DahState {
  const vertices: Record<string, number> = { ...a.vertices, ...b.vertices };
  const edges = [...new Set([...a.edges, ...b.edges])].sort();
  return { vertices, edges };
}

export function maxRank(s: DahState): number {
  let m = 0;
  for (const r of Object.values(s.vertices)) if (r > m) m = r;
  return m;
}

export async function dahRoot(s: DahState): Promise<string> {
  const sv = Object.keys(s.vertices).sort();
  const se = [...new Set(s.edges)].sort();
  const pre = concat(utf8("og-dah-root/1\0"), lpList32(sv), lpList32(se));
  return hex(await sha256(pre));
}

/** Incremental SHA-256: WebCrypto only digests a whole buffer, and the graph outgrows one. */
const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export class Sha256 {
  private h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  private w = new Uint32Array(64);
  private buf = new Uint8Array(64);
  private fill = 0;
  private bytes = 0;

  update(data: Uint8Array): this {
    this.bytes += data.length;
    let i = 0;
    if (this.fill) {
      const take = Math.min(64 - this.fill, data.length);
      this.buf.set(data.subarray(0, take), this.fill);
      this.fill += take;
      i = take;
      if (this.fill < 64) return this;
      this.block(this.buf, 0);
      this.fill = 0;
    }
    for (; i + 64 <= data.length; i += 64) this.block(data, i);
    this.buf.set(data.subarray(i), 0);
    this.fill = data.length - i;
    return this;
  }

  digest(): Uint8Array {
    const bits = this.bytes * 8;
    const pad = new Uint8Array((this.fill < 56 ? 56 : 120) - this.fill + 8);
    pad[0] = 0x80;
    const dv = new DataView(pad.buffer);
    dv.setUint32(pad.length - 8, Math.floor(bits / 2 ** 32), false);
    dv.setUint32(pad.length - 4, bits >>> 0, false);
    this.update(pad);
    const out = new Uint8Array(32);
    const ov = new DataView(out.buffer);
    for (let j = 0; j < 8; j++) ov.setUint32(j * 4, this.h[j], false);
    return out;
  }

  private block(d: Uint8Array, o: number): void {
    const w = this.w;
    for (let t = 0; t < 16; t++) w[t] = (d[o + 4 * t] << 24) | (d[o + 4 * t + 1] << 16) | (d[o + 4 * t + 2] << 8) | d[o + 4 * t + 3];
    for (let t = 16; t < 64; t++) {
      const a = w[t - 15], b = w[t - 2];
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
    }
    let [a, b, c, d2, e, f, g, h] = this.h;
    for (let t = 0; t < 64; t++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (h + S1 + ((e & f) ^ (~e & g)) + K256[t] + w[t]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d2 + t1) | 0; d2 = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    const H = this.h;
    H[0] += a; H[1] += b; H[2] += c; H[3] += d2; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
  }
}

/**
 * `dahRoot` over a graph streamed in pages of already sorted, distinct ids, so the whole graph is never
 * held in memory. `vertexPages`/`edgePages` are called once each and must yield `nv`/`ne` ids in total.
 */
export async function dahRootStream(
  nv: number,
  vertexPages: () => AsyncIterable<string[]>,
  ne: number,
  edgePages: () => AsyncIterable<string[]>,
): Promise<string> {
  const h = new Sha256().update(utf8("og-dah-root/1\0"));
  for (const [n, pages] of [[nv, vertexPages], [ne, edgePages]] as const) {
    h.update(u32be(n));
    let seen = 0;
    for await (const page of pages()) {
      for (const id of page) h.update(fromHex(id));
      seen += page.length;
    }
    if (seen !== n) throw new Error(`dahRootStream: expected ${n} ids, got ${seen}`);
  }
  return hex(h.digest());
}

export async function encodeOx(
  observerTag: number,
  prev: DahState,
  delta: DahState,
): Promise<{ oxHex: string; oxSha256: string; prevRoot: string; deltaRoot: string; nextRoot: string; maxRank: number }> {
  const next = joinDah(prev, delta);
  const [prevRoot, deltaRoot, nextRoot] = await Promise.all([dahRoot(prev), dahRoot(delta), dahRoot(next)]);
  return encodeOxRoots(observerTag, prevRoot, deltaRoot, nextRoot, maxRank(next));
}

export async function encodeOxRoots(
  observerTag: number,
  prevRoot: string,
  deltaRoot: string,
  nextRoot: string,
  mr: number,
): Promise<{ oxHex: string; oxSha256: string; prevRoot: string; deltaRoot: string; nextRoot: string; maxRank: number }> {
  const raw = concat(
    u32be(DAH_VERSION),
    u32be(observerTag),
    fromHex(prevRoot),
    fromHex(deltaRoot),
    fromHex(nextRoot),
    u64be(mr),
  );
  return {
    oxHex: hex(raw),
    oxSha256: hex(await sha256(raw)),
    prevRoot,
    deltaRoot,
    nextRoot,
    maxRank: mr,
  };
}
const ZERO_HASH = "0".repeat(64);

/**
 * Project Helix claims into a rank-monotone DAH delta. Every claim is a `predicate` edge from its subject
 * (rank 0) to the claim (rank 1). A claim whose object names another node also gets a rank-2 link vertex
 * and one hyperedge `{claim@1, object} → {link@2}`: the object locus at rank 0 for an `id` object
 * (`same-as`, `transcribed-to`, `translated-to`, `part-of`, `binds`, `cites`), or the target claim at rank 1
 * for a `cid` object (`supports`, `refutes`). Loci shared between such links chain multi-hop paths.
 */
export async function claimsToDah(claims: readonly Claim[]): Promise<DahState> {
  const vertices: Record<string, number> = {};
  const edges = new Set<string>();
  const vertex = async (id: string, rank: number, payload_hash: string) => {
    const vid = await vertexId({ id, rank, payload_hash });
    vertices[vid] = rank;
    return vid;
  };
  for (const c of claims) {
    const claimId = await cid(c);
    const claimHash = claimId.startsWith("cid:") ? claimId.slice(4) : claimId;
    const subjVid = await vertex(c.subject, 0, ZERO_HASH);
    const claimVid = await vertex(claimId, 1, claimHash);
    edges.add(await edgeId({ label: c.predicate, sources: [subjVid], targets: [claimVid], proof_hash: claimHash }));
    const o = c.object as Record<string, unknown>;
    let objVid: string | null = null;
    if (typeof o.id === "string") objVid = await vertex(o.id, 0, ZERO_HASH);
    else if (typeof o.cid === "string" && /^cid:[0-9a-f]{64}$/.test(o.cid)) objVid = await vertex(o.cid, 1, o.cid.slice(4));
    if (objVid === null || objVid === claimVid) continue;
    const linkVid = await vertex(claimId, 2, claimHash);
    edges.add(await edgeId({ label: c.predicate, sources: [claimVid, objVid].sort(), targets: [linkVid], proof_hash: claimHash }));
  }
  return { vertices, edges: [...edges].sort() };
}

/** Seed a DAH state from all loci in `genome.json`. */
export async function lociToDah(loci: Record<string, Locus>): Promise<DahState> {
  let state = emptyDah();
  for (const locus of Object.values(loci)) {
    state = joinDah(state, await claimsToDah(locus.claims));
  }
  return state;
}
