import { describe, expect, it } from "vitest";
import VECTORS from "../../critic/vectors/dah-2.json";
import {
  buildDah, claimsToDah, dahRoot, dahRootStream, edgeId, emptyDah, encodeOx, joinDah, Sha256, verifyCriticReceipt, vertexId,
} from "../src/lib/dah";
import { cid, HEX64 } from "../src/lib/model";
import { GENOME_SEED } from "../src/generated/static";

describe("helix: 2 join-semilattice::DAH (%og-dah/1)", () => {
  it("cuts genome.json directly over to helix: 2", () => {
    expect(GENOME_SEED.helix).toBe(2);
  });

  it("matches golden bottom_root, vertices, hyperedges, join, and 112-byte O(x)", async () => {
    expect(await dahRoot(emptyDah())).toBe(VECTORS.bottom_root);

    for (const v of VECTORS.vertices) {
      expect(await vertexId(v)).toBe(v.vid);
    }
    for (const e of VECTORS.edges) {
      expect(await edgeId(e)).toBe(e.eid);
    }

    const g1 = await buildDah({ vertices: VECTORS.vertices.slice(0, 2), edges: [VECTORS.edges[0]] });
    const delta = await buildDah({ vertices: VECTORS.vertices, edges: [VECTORS.edges[1]] });
    expect(g1.ok && delta.ok).toBe(true);
    if (!g1.ok || !delta.ok) return;

    const jt = VECTORS.join_transition;
    expect(await dahRoot(g1.state)).toBe(jt.prev_root);
    expect(await dahRoot(delta.state)).toBe(jt.delta_root);

    // Associativity, commutativity, idempotency
    const ab = joinDah(g1.state, delta.state);
    const ba = joinDah(delta.state, g1.state);
    expect(await dahRoot(ab)).toBe(jt.next_root);
    expect(await dahRoot(ba)).toBe(jt.next_root);
    expect(await dahRoot(joinDah(ab, ab))).toBe(jt.next_root);
    expect(await dahRoot(joinDah(ab, emptyDah()))).toBe(jt.next_root);

    const ox = await encodeOx(jt.observer_tag, g1.state, delta.state);
    expect(ox.oxHex).toBe(jt.ox_hex);
    expect(ox.oxSha256).toBe(jt.ox_sha256);
    expect(ox.maxRank).toBe(jt.max_rank);
  });

  it("treats a 2->2 hyperedge as one hyperedge, not four binary edges", async () => {
    const hm = VECTORS.hyperedge_many_to_many;
    const built = await buildDah({
      vertices: hm.vertices,
      edges: [{ label: hm.label, sources: hm.sources, targets: hm.targets, proof_hash: hm.proof_hash }],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const root = await dahRoot(built.state);
    expect(root).toBe(hm.root);
    expect(root).not.toBe(hm.not_pairwise.pairwise_root);
  });

  it("is not O_prof-saturated and refuses cycles/empty sets/unpinned vkeys", async () => {
    const z = "0".repeat(64);
    const ab = await buildDah({ vertices: [{ id: "ab", rank: 0, payload_hash: z }], edges: [] });
    const ba = await buildDah({ vertices: [{ id: "ba", rank: 0, payload_hash: z }], edges: [] });
    expect(ab.ok && ba.ok).toBe(true);
    if (!ab.ok || !ba.ok) return;
    expect(await dahRoot(ab.state)).toBe(VECTORS.o_prof_non_saturation.ab_root);
    expect(await dahRoot(ba.state)).toBe(VECTORS.o_prof_non_saturation.ba_root);
    expect(await dahRoot(ab.state)).not.toBe(await dahRoot(ba.state));

    const va = await vertexId({ id: "a", rank: 0, payload_hash: z });
    const vb = await vertexId({ id: "b", rank: 1, payload_hash: z });
    const cyc = await buildDah({
      vertices: [
        { id: "a", rank: 0, payload_hash: z },
        { id: "b", rank: 1, payload_hash: z },
      ],
      edges: [
        { label: "f", sources: [va], targets: [vb], proof_hash: z },
        { label: "back", sources: [vb], targets: [va], proof_hash: z },
      ],
    });
    expect(cyc).toEqual({ ok: false, code: "rank_violation" });

    const noSrc = await buildDah({
      vertices: [{ id: "b", rank: 1, payload_hash: z }],
      edges: [{ label: "f", sources: [], targets: [vb], proof_hash: z }],
    });
    expect(noSrc).toEqual({ ok: false, code: "empty_sources" });

    const oxHex = VECTORS.join_transition.ox_hex;
    const vkey = "a".repeat(64);
    expect(verifyCriticReceipt({ vkey, ox_hex: oxHex, proof_digest: z }, oxHex, [])).toBe("invalid_vkey");
    expect(verifyCriticReceipt({ vkey, ox_hex: oxHex, proof_digest: z }, oxHex, [vkey])).toBeNull();
  });

  it("projects Helix claims with valid 32-byte cid hashes that round-trip through buildDah", async () => {
    const firstLocus = Object.values(GENOME_SEED.loci)[0];
    const claim = firstLocus.claims[0];
    const projected = await claimsToDah([claim]);
    const claimId = await cid(claim);
    const claimHash = claimId.slice(4);
    expect(HEX64.test(claimHash)).toBe(true);
    const subjVid = await vertexId({ id: claim.subject, rank: 0, payload_hash: "0".repeat(64) });
    const claimVid = await vertexId({ id: claimId, rank: 1, payload_hash: claimHash });
    const built = await buildDah({
      vertices: [
        { id: claim.subject, rank: 0, payload_hash: "0".repeat(64) },
        { id: claimId, rank: 1, payload_hash: claimHash },
      ],
      edges: [{ label: claim.predicate, sources: [subjVid], targets: [claimVid], proof_hash: claimHash }],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(await dahRoot(projected)).toBe(await dahRoot(built.state));
  });

  it("roots a 200k-vertex graph without overflowing the stack", async () => {
    const vertices: Record<string, number> = {};
    for (let i = 0; i < 200_000; i++) vertices[i.toString(16).padStart(64, "0")] = 0;
    await expect(dahRoot({ vertices, edges: [] })).resolves.toMatch(HEX64);
  });

  it("Sha256 matches WebCrypto across block boundaries and split updates", async () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 4097]) {
      const data = new Uint8Array(n).map((_, i) => (i * 31 + n) & 255);
      const want = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
      expect(new Sha256().update(data).digest()).toEqual(want);
      const cut = Math.floor(n / 3);
      expect(new Sha256().update(data.subarray(0, cut)).update(data.subarray(cut)).digest()).toEqual(want);
    }
  });

  it("dahRootStream over sorted pages equals dahRoot", async () => {
    const vertices: Record<string, number> = {};
    for (let i = 0; i < 2500; i++) vertices[(i * 2654435761 >>> 0).toString(16).padStart(64, "a")] = i % 3;
    const edges = Array.from({ length: 1700 }, (_, i) => (i * 40503).toString(16).padStart(64, "e")).sort();
    const pages = (ids: string[]) => async function* () { for (let i = 0; i < ids.length; i += 333) yield ids.slice(i, i + 333); };
    const sv = Object.keys(vertices).sort();
    expect(await dahRootStream(sv.length, pages(sv), edges.length, pages(edges))).toBe(await dahRoot({ vertices, edges }));
    expect(await dahRootStream(0, pages([]), 0, pages([]))).toBe(await dahRoot({ vertices: {}, edges: [] }));
    await expect(dahRootStream(sv.length + 1, pages(sv), 0, pages([]))).rejects.toThrow();
  });
});
