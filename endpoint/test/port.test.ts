import { expect, it } from "vitest";
import vectors from "../../critic/vectors/port-1.json";
import { hex, unhex } from "../src/lib/bytes";
import { encodePort, isPortEdge, joinCut, portId, replayCut, type PortEdge } from "../src/lib/port";

it("reproduces catalog port/1 using receiver data only", () => {
  const pin = new Map([[vectors.iface, unhex(vectors.pin_blob_hex)]]);
  const flat = vectors.edges.cat[0] as PortEdge;
  expect(hex(encodePort(flat))).toBe(vectors.edge_bytes_hex);
  expect(portId(flat)).toBe(vectors.edge_id);
  expect(isPortEdge({ ...flat, weights: vectors.pin_blob_hex })).toBe(false);
  for (const kind of ["cat", "max"] as const) {
    const edges = vectors.edges[kind] as PortEdge[];
    const levels = new Map(vectors.levels_raw[kind].map(row => [row.edge_id, unhex(row.levels_hex)]));
    const result = joinCut([...edges, edges[0]].reverse(), levels, pin);
    expect(result.head).toBe(vectors.heads[kind].head);
    expect(hex(result.levels)).toBe(vectors.heads[kind].levels_hex);
    expect(() => joinCut(edges, levels, new Map())).toThrow("unpinned");
    expect(() => joinCut(edges, levels, new Map([[vectors.iface, new Uint8Array()]]))).toThrow("root_mismatch");
  }
});

it("refuses portId collisions, fails closed on max without a trust cone, and replays by edge.src", () => {
  const pin = new Map([[vectors.iface, unhex(vectors.pin_blob_hex)]]);
  const maxEdges = vectors.edges.max as PortEdge[];
  const levels = new Map(vectors.levels_raw.max.map(row => [row.edge_id, unhex(row.levels_hex)]));
  expect(() => joinCut(maxEdges, levels, pin, { identify: () => "aa".repeat(32) })).toThrow("collision");
  expect(() => joinCut(maxEdges, levels, pin, { requireTrustConeForMax: true })).toThrow("unpinned");
  const bySrc = new Map(maxEdges.map((edge, i) => [edge.src, unhex(vectors.src_levels_raw.max[i].levels_hex)]));
  const replayed = replayCut(maxEdges, bySrc, pin, {
    expectedCombine: 3,
    trustCone: new Set(maxEdges.map(edge => edge.src)),
    requireTrustConeForMax: true,
  });
  expect(replayed.head).toBe(vectors.heads.max.head);
});
