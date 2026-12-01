// join-semilattice::DAH (directed acyclic hypergraph) codec & Critic receipt verifier.
// Frozen byte contract: wetwareorg/catalog systems/dah-2.md (%og-dah/1).
// Workers never bundle sp1-sdk or WASM BN254 pairing; they verify schema, rank-monotone
// DAH invariants, 112-byte O(x) roots, and pinned (vkey, oxSha256, proofDigest) receipts.
import { hex, utf8 } from "./bytes";
import { cid, HEX64, type Claim, type Locus } from "./model";

export const DAH_VERSION = 2;
export const OX_LEN = 112;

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

export type CriticReceipt = {
  vkey: string;
  ox_hex: string;
  proof_digest: string;
  anchored_tx?: string;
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

export async function encodeOx(
  observerTag: number,
  prev: DahState,
  delta: DahState,
): Promise<{ oxHex: string; oxSha256: string; prevRoot: string; deltaRoot: string; nextRoot: string; maxRank: number }> {
  const next = joinDah(prev, delta);
  const [prevRoot, deltaRoot, nextRoot] = await Promise.all([dahRoot(prev), dahRoot(delta), dahRoot(next)]);
  const mr = maxRank(next);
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

export function verifyCriticReceipt(
  receipt: CriticReceipt,
  expectedOxHex: string,
  allowedVkeys: readonly string[],
): DahRefusal | null {
  if (!HEX64.test(receipt.vkey) || !allowedVkeys.includes(receipt.vkey)) return "invalid_vkey";
  if (!HEX64.test(receipt.proof_digest)) return "invalid_proof";
  if (receipt.ox_hex.length !== OX_LEN * 2 || receipt.ox_hex !== expectedOxHex) return "root_mismatch";
  const version = parseInt(receipt.ox_hex.slice(0, 8), 16);
  if (version !== DAH_VERSION) return "bad_version";
  return null;
}

const ZERO_HASH = "0".repeat(64);

/** Project a set of Helix claims into a rank-monotone DAH delta (subject@rank 0 → claim@rank 1). */
export async function claimsToDah(claims: readonly Claim[]): Promise<DahState> {
  const vertices: Record<string, number> = {};
  const edges = new Set<string>();
  for (const c of claims) {
    const claimId = await cid(c);
    const claimHash = claimId.startsWith("cid:") ? claimId.slice(4) : claimId;
    const subjVid = await vertexId({ id: c.subject, rank: 0, payload_hash: ZERO_HASH });
    const claimVid = await vertexId({ id: claimId, rank: 1, payload_hash: claimHash });
    vertices[subjVid] = 0;
    vertices[claimVid] = 1;
    edges.add(
      await edgeId({
        label: c.predicate,
        sources: [subjVid],
        targets: [claimVid],
        proof_hash: claimHash,
      }),
    );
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
