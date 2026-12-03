import { describe, expect, it } from "vitest";
import git from "../../critic/vectors/git-1.json";
import bit from "../../critic/vectors/bit-1.json";
import { hex, unhex } from "../src/lib/bytes";
import { mint, verifyStamp, work } from "../src/lib/bit";
import { EMPTY, eid, join, root, step, trie, verifyProof, vid, type Edge, type Graph, type Vertex } from "../src/lib/git";

const zero = "00".repeat(32);
const vertices: Vertex[] = ["alpha:1", "beta:2", "gamma:3", "delta:4", "epsilon:5"].map((id, rank) =>
  ({ id, rank, payload: ("0" + rank).slice(-1).repeat(64) }));
const refs = vertices.map(v => ({ vid: vid(v), rank: v.rank }));
const edges: Edge[] = refs.slice(1).map((t, i) =>
  ({ label: i ? "supports" : "links", src: [refs[i]], tgt: [t], proof: ("0" + i).repeat(32) }));

describe("catalog git/1", () => {
  it("reproduces identities, roots, proofs and the 108-byte step including prior refs", () => {
    expect(vid(vertices[0])).toBe(git.vid);
    expect(eid(edges[0])).toBe(git.eid);
    for (const v of git.trie_roots) {
      const keys = refs.slice(0, v.key_count).map(r => r.vid);
      const t = trie(keys);
      expect(t.root).toBe(v.root);
      for (const key of keys) expect(verifyProof(key, t.prove(key)!, t.root)).toBe(true);
    }
    expect(root({ vertices, edges })).toBe(git.root);
    const previous = { vertices: vertices.slice(0, 2), edges: edges.slice(0, 1) };
    const delta = { vertices: vertices.slice(2), edges: edges.slice(1) };
    const result = step(previous, delta);
    expect(result.bytes).toBe(git.step.hex);
    expect(result.bytes.length / 2).toBe(git.step.length);
    expect(result.previousRoot).toBe(git.step.previous_root);
    expect(result.nextRoot).toBe(git.step.next_root);
    expect(result.deltaRoot).toBe(git.step.delta_root);
    expect(refs[1].vid).toBe(git.delta_prev_reference.previous_vid);
    expect(delta.vertices.some(v => vid(v) === refs[1].vid)).toBe(git.delta_prev_reference.delta_contains_previous_vertex);
    expect(result.nextRoot).toBe(git.delta_prev_reference.joined_root);
  });

  it("reproduces union laws and D1–D6 refusals", async () => {
    const { blake3 } = await import("@noble/hashes/blake3.js");
    const [a, b, c] = vertices.slice(2).map(v => ({ vertices: [v], edges: [] }));
    expect([a, b, c].map(g => root(g))).toEqual(git.join_laws.delta_roots);
    expect(root(join(join(a, b), c)) === root(join(a, join(b, c)))).toBe(git.join_laws.associative);
    expect(root(join(a, b)) === root(join(b, a))).toBe(git.join_laws.commutative);
    expect(root(join(a, a)) === root(a)).toBe(git.join_laws.idempotent);
    const edge = (src: Edge["src"], tgt: Edge["tgt"]): Graph => ({ vertices, edges: [{ label: "test", src, tgt, proof: zero }] });
    const sortedPair = refs.slice(0, 2).sort((x, y) => x.vid < y.vid ? -1 : 1);
    const unsorted = [...sortedPair].reverse();
    const edgeCollisionDigest = (bytes: Uint8Array) =>
      bytes[0] === 0x67 && bytes[4] === 0x65 ? unhex("ee".repeat(32)) : blake3(bytes);
    const cases: Record<string, () => Graph> = {
      D1_rank_violation: () => join(EMPTY, edge([refs[0]], [refs[0]])),
      D2_empty_sources: () => join(EMPTY, edge([], [refs[0]])),
      D2_empty_targets: () => join(EMPTY, edge([refs[0]], [])),
      D3_unknown_vertex: () => join(EMPTY, edge([{ vid: "77".repeat(32), rank: 0 }], [refs[1]])),
      D4_unsorted_or_dup: () => join(EMPTY, edge(unsorted, [refs[2]])),
      D4_unsorted_duplicate_before_join: () => join(
        { vertices: vertices.slice(0, 3), edges: [{ label: "same-eid", src: unsorted, tgt: [refs[2]], proof: zero }] },
        { vertices: [], edges: [{ label: "same-eid", src: sortedPair, tgt: [refs[2]], proof: zero }] },
      ),
      D5_rank_mismatch: () => join(EMPTY, edge([refs[0]], [{ ...refs[1], rank: 7 }])),
      D6_collision: () => join(EMPTY, { vertices, edges: [] }, () => unhex("cc".repeat(32))),
      D6_edge_collision: () => join(
        { vertices: vertices.slice(0, 2), edges: [{ label: "supports", src: [refs[0]], tgt: [refs[1]], proof: zero }] },
        { vertices: [], edges: [{ label: "refutes", src: [refs[0]], tgt: [refs[1]], proof: zero }] },
        edgeCollisionDigest,
      ),
    };
    for (const v of git.refusals) expect(cases[v.case]).toThrow(v.code);
  });

  it("refuses edge-ID collisions in join() and claimPayload collisions in unionClaims()", async () => {
    const { unionClaims } = await import("../src/lib/claim-git");
    const base = { vertices: vertices.slice(0, 2), edges: [] };
    const edgeA: Edge = { label: "links", src: [refs[0]], tgt: [refs[1]], proof: zero };
    const edgeB: Edge = { label: "supports", src: [refs[0]], tgt: [refs[1]], proof: zero };
    const collideEdgeOnly = (bytes: Uint8Array) =>
      bytes[0] === 0x67 && bytes[4] === 0x65 ? unhex("ee".repeat(32)) : undefined;
    const { blake3 } = await import("@noble/hashes/blake3.js");
    const digest = (bytes: Uint8Array) => collideEdgeOnly(bytes) ?? blake3(bytes);
    expect(() => join({ ...base, edges: [edgeA] }, { ...base, edges: [edgeB] }, digest)).toThrow("collision");
    expect(() => join({ ...base, edges: [edgeA] }, { ...base, edges: [edgeA] }, digest)).not.toThrow();

    const c1 = { subject: "uniprot:P00533", predicate: "length", object: { lit: "1210" }, strand: "scratch" as const, pin: null, read: "unread" as const };
    const c2 = { ...c1, object: { lit: "9999" } };
    expect(() => unionClaims([c1], [c2], () => "aa".repeat(32))).toThrow("collision");
    expect(unionClaims([c1], [c1], () => "aa".repeat(32))).toEqual([c1]);
  });
});

describe("catalog bit/1", () => {
  it("reproduces the first counters, work bytes, successes and refusals", () => {
    const known = new Set([bit.challenge]);
    for (const { stamp, work: expected, bits, ok } of bit.minted) {
      expect(mint(stamp.scope, bit.payload, bit.challenge, bits)).toEqual(stamp);
      expect(hex(work(stamp.scope, bit.payload, bit.challenge, stamp.counter))).toBe(expected);
      expect(verifyStamp(stamp, bits, known, new Set()) === null).toBe(ok);
    }
    const [zero, eight, twelve] = bit.minted.map(v => v.stamp);
    const used = new Set<string>();
    expect(verifyStamp(zero, 0, known, used)).toBeNull();
    const results = {
      bad_stamp: verifyStamp({ ...zero, extra: true }, 0, known, new Set()),
      weak_stamp: verifyStamp(eight, 9, known, new Set()),
      stamp_mismatch: verifyStamp({ ...twelve, counter: twelve.counter + 1 }, 12, known, new Set()),
      stale_challenge: verifyStamp(zero, 0, known, used),
      stamp_mismatch_scope: verifyStamp(zero, 0, known, new Set(), { scope: "edge.other", payload: bit.payload }),
      stamp_mismatch_payload: verifyStamp(zero, 0, known, new Set(), { scope: zero.scope, payload: "00".repeat(32) }),
    };
    for (const v of bit.refusals) expect(results[v.case as keyof typeof results]).toBe(v.code);
  });
});
