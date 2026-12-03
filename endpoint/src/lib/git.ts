import { blake3 } from "@noble/hashes/blake3.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { hex, unhex, utf8 } from "./bytes";

export type U64 = number | bigint;
export type Vertex = { id: string; rank: U64; payload: string };
export type Ref = { vid: string; rank: U64 };
export type Edge = { label: string; src: Ref[]; tgt: Ref[]; proof: string };
export type Graph = { vertices: Vertex[]; edges: Edge[] };
export type Digest = (bytes: Uint8Array) => Uint8Array;
export type GitCode = "empty_sources" | "empty_targets" | "unknown_vertex" | "unsorted_or_dup"
  | "rank_mismatch" | "rank_violation" | "collision" | "root_mismatch";

export class GitRefusal extends Error {
  constructor(readonly code: GitCode) { super(code); }
}

export const EMPTY: Graph = { vertices: [], edges: [] };
export const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9_.:/-]{1,128}$/;
const ZERO = "0".repeat(64);
export const U64_MAX = (1n << 64n) - 1n;

export function isU64(value: unknown): value is U64 {
  return typeof value === "number" ? Number.isSafeInteger(value) && value >= 0
    : typeof value === "bigint" && value >= 0n && value <= U64_MAX;
}

export function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
}

export function u64(value: U64): Uint8Array {
  if (!isU64(value)) throw new RangeError("not a u64");
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value));
  return bytes;
}

export function lp(bytes: Uint8Array): Uint8Array {
  return concatBytes(u32(bytes.length), bytes);
}

function hash32(s: string): Uint8Array {
  if (!HASH.test(s)) throw new TypeError("not a 32-byte hex digest");
  return unhex(s);
}

function tagged(digest: Digest, tag: string, ...bytes: Uint8Array[]): string {
  const result = digest(concatBytes(utf8(tag + "\0"), ...bytes));
  if (result.length !== 32) throw new TypeError("digest must be 32 bytes");
  return hex(result);
}

export function vid(v: Vertex, digest: Digest = blake3): string {
  if (!ID.test(v.id)) throw new TypeError("invalid vertex id");
  return tagged(digest, "git-v/1", lp(utf8(v.id)), u64(v.rank), hash32(v.payload));
}

export function eid(e: Edge, digest: Digest = blake3): string {
  const refs = (values: Ref[]) => concatBytes(u32(values.length), ...[...values]
    .sort((a, b) => a.vid < b.vid ? -1 : a.vid > b.vid ? 1 : 0)
    .map(r => concatBytes(hash32(r.vid), u64(r.rank))));
  return tagged(digest, "git-e/1", lp(utf8(e.label)), refs(e.src), refs(e.tgt), hash32(e.proof));
}

function vertices(values: Vertex[], digest: Digest): Map<string, Vertex> {
  const indexed = new Map<string, Vertex>();
  for (const v of values) {
    const key = vid(v, digest);
    const prior = indexed.get(key);
    if (prior && (prior.id !== v.id || BigInt(prior.rank) !== BigInt(v.rank) || prior.payload !== v.payload))
      throw new GitRefusal("collision");
    indexed.set(key, v);
  }
  return indexed;
}

function validateEdge(e: Edge, indexed: Map<string, Vertex>): void {
  if (!e.src.length) throw new GitRefusal("empty_sources");
  if (!e.tgt.length) throw new GitRefusal("empty_targets");
  if ([e.src, e.tgt].some(refs => refs.some((r, i) => i > 0 && refs[i - 1].vid >= r.vid)))
    throw new GitRefusal("unsorted_or_dup");
  const all = [...e.src, ...e.tgt];
  if (all.some(r => !indexed.has(r.vid))) throw new GitRefusal("unknown_vertex");
  if (all.some(r => BigInt(indexed.get(r.vid)!.rank) !== BigInt(r.rank))) throw new GitRefusal("rank_mismatch");
  const max = e.src.reduce((n, r) => BigInt(r.rank) > n ? BigInt(r.rank) : n, 0n);
  if (e.tgt.some(t => BigInt(t.rank) <= max)) throw new GitRefusal("rank_violation");
}

function sameRefs(left: Ref[], right: Ref[]): boolean {
  return left.length === right.length &&
    left.every((ref, i) => ref.vid === right[i].vid && BigInt(ref.rank) === BigInt(right[i].rank));
}

function sameEdge(left: Edge, right: Edge): boolean {
  return left.label === right.label && left.proof === right.proof &&
    sameRefs(left.src, right.src) && sameRefs(left.tgt, right.tgt);
}

export function join(left: Graph, delta: Graph, digest: Digest = blake3): Graph {
  const indexed = vertices([...left.vertices, ...delta.vertices], digest);
  const edges = new Map<string, Edge>();
  for (const edge of [...left.edges, ...delta.edges]) {
    validateEdge(edge, indexed);
    const key = eid(edge, digest);
    const prior = edges.get(key);
    if (prior && !sameEdge(prior, edge)) throw new GitRefusal("collision");
    edges.set(key, edge);
  }
  return {
    vertices: [...indexed.keys()].sort().map(key => indexed.get(key)!),
    edges: [...edges.keys()].sort().map(key => edges.get(key)!),
  };
}

export type Proof = { side: 0 | 1; sibling: string }[];
type Branch = { key: string } | { left: string; right: string };
export type Trie = {
  root: string;
  prove(key: string): Proof | undefined;
  branch(path: string): Branch | undefined;
  hasRoot(subroot: string): boolean;
  keysFor(subroot: string): string[] | undefined;
};

export function branchHash(left: string, right: string): string {
  return tagged(blake3, "git-node/1", hash32(left), hash32(right));
}

export function trie(keys: readonly string[], digest: Digest = blake3): Trie {
  type Node = { root: string; key?: string; depth?: number; left?: Node; right?: Node };
  const sorted = [...new Set(keys)].sort();
  const byRoot = new Map<string, Node>();
  for (const key of sorted) hash32(key);
  const bit = (key: string, depth: number) => (parseInt(key[depth >> 2], 16) >> (3 - (depth & 3))) & 1;
  function tree(start: number, end: number, depth: number): Node {
    if (start === end) return { root: ZERO };
    if (start + 1 === end) return { key: sorted[start], root: tagged(digest, "git-leaf/1", hash32(sorted[start])) };
    while (bit(sorted[start], depth) === bit(sorted[end - 1], depth)) depth++;
    let lo = start + 1, hi = end;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (bit(sorted[mid], depth)) hi = mid;
      else lo = mid + 1;
    }
    const left = tree(start, lo, depth + 1), right = tree(lo, end, depth + 1);
    return { depth, left, right, root: tagged(digest, "git-node/1", unhex(left.root), unhex(right.root)) };
  }
  const head = tree(0, sorted.length, 0);
  function index(node: Node) {
    byRoot.set(node.root, node);
    if (node.left) index(node.left);
    if (node.right) index(node.right);
  }
  index(head);
  return {
    root: head.root,
    branch(path) {
      let node: Node | undefined = head;
      for (const side of path) node = side === "0" ? node?.left : node?.right;
      if (node?.key) return { key: node.key };
      if (node?.left && node.right) return { left: node.left.root, right: node.right.root };
    },
    hasRoot: subroot => byRoot.has(subroot),
    keysFor(subroot) {
      const node = byRoot.get(subroot);
      if (!node) return;
      const keys: string[] = [];
      function collect(n: Node) {
        if (n.key) keys.push(n.key);
        if (n.left) collect(n.left);
        if (n.right) collect(n.right);
      }
      collect(node);
      return keys;
    },
    prove(key) {
      if (!HASH.test(key)) return;
      const path: Proof = [];
      let node = head;
      while (node.depth !== undefined) {
        if (bit(key, node.depth)) {
          path.push({ side: 1, sibling: node.left!.root });
          node = node.right!;
        } else {
          path.push({ side: 0, sibling: node.right!.root });
          node = node.left!;
        }
      }
      if (node.key === key) return path.reverse();
    },
  };
}

export function verifyProof(key: string, proof: Proof, expected: string): boolean {
  if (!HASH.test(key) || proof.length > 256) return false;
  let root = tagged(blake3, "git-leaf/1", unhex(key));
  for (const { side, sibling } of proof) {
    if ((side !== 0 && side !== 1) || !HASH.test(sibling)) return false;
    const pair = side === 0 ? [root, sibling] : [sibling, root];
    root = tagged(blake3, "git-node/1", ...pair.map(unhex));
  }
  return root === expected;
}

export function graphHead(vertices: string, edges: string, digest: Digest = blake3): string {
  return tagged(digest, "git-root/1", hash32(vertices), hash32(edges));
}

export function root(g: Graph, digest: Digest = blake3): string {
  return graphHead(trie(g.vertices.map(v => vid(v, digest)), digest).root,
    trie(g.edges.map(e => eid(e, digest)), digest).root, digest);
}

export function step(previous: Graph, delta: Graph, digest: Digest = blake3) {
  join(EMPTY, previous, digest);
  const graph = join(previous, delta, digest);
  const previousRoot = root(previous, digest), deltaRoot = root(delta, digest), nextRoot = root(graph, digest);
  const rank = graph.vertices.reduce((n, v) => BigInt(v.rank) > n ? BigInt(v.rank) : n, 0n);
  const bytes = hex(concatBytes(utf8("git1"), unhex(previousRoot), unhex(deltaRoot), unhex(nextRoot), u64(rank)));
  return { graph, previousRoot, deltaRoot, nextRoot, bytes, rank };
}
