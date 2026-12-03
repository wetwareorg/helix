import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { hex, unhex, utf8 } from "./bytes";
import { HASH, u32 } from "./git";
import { applyStageUnpacked, unpackWeb1, type UnpackedWeb1, WebRefusal } from "./web";

export type PortEdge = { src: string; dst: string; out: string; iface: string; combine: 0 | 1 | 2 | 3 };
export type PortCode = "unpinned" | "root_mismatch" | "combine_conflict" | "no_head" | "mismatch" | "bad_head" | "bad_weight" | "collision";
export class PortRefusal extends Error {
  constructor(readonly code: PortCode) { super(code); }
}
const tag = utf8("port1\0");
const digest = (bytes: Uint8Array) => hex(sha256(bytes));

export function isPortEdge(x: unknown): x is PortEdge {
  if (!x || typeof x !== "object") return false;
  const e = x as Record<string, unknown>;
  return Object.keys(e).length === 5 && ["src", "dst", "out", "iface"].every(k =>
    Object.hasOwn(e, k) && typeof e[k] === "string" && HASH.test(e[k])) &&
    Object.hasOwn(e, "combine") && [0, 1, 2, 3].some(n => n === e.combine);
}

export function samePortEdge(a: PortEdge, b: PortEdge): boolean {
  return a.src === b.src && a.dst === b.dst && a.out === b.out && a.iface === b.iface && a.combine === b.combine;
}

export function encodePort(e: PortEdge): Uint8Array {
  if (!isPortEdge(e)) throw new TypeError("bad_edge");
  return concatBytes(unhex(e.src), unhex(e.dst), unhex(e.out), unhex(e.iface), Uint8Array.of(e.combine));
}

export function portId(e: PortEdge): string {
  return digest(concatBytes(tag, encodePort(e)));
}

function dst(e: Omit<PortEdge, "dst">): string {
  return digest(concatBytes(tag, unhex(e.src), unhex(e.iface), Uint8Array.of(e.combine), unhex(e.out)));
}

export function verifyPin(iface: string, pins: ReadonlyMap<string, Uint8Array>): { raw: Uint8Array; unpacked: UnpackedWeb1 } {
  const pin = pins.get(iface);
  if (!pin) throw new PortRefusal("unpinned");
  if (digest(pin) !== iface) throw new PortRefusal("root_mismatch");
  try {
    return { raw: pin, unpacked: unpackWeb1(pin) };
  } catch (e) {
    if (e instanceof WebRefusal) throw new PortRefusal("bad_weight");
    throw e;
  }
}

export type JoinOptions = {
  expectedCombine?: 0 | 1 | 2 | 3;
  trustCone?: ReadonlySet<string>;
  requireTrustConeForMax?: boolean;
  identify?: (edge: PortEdge) => string;
};

export function joinCut(edges: PortEdge[], levels: ReadonlyMap<string, Uint8Array>,
  pins: ReadonlyMap<string, Uint8Array>, options: JoinOptions = {}): { head: string; levels: Uint8Array } {
  if (!edges.length) throw new PortRefusal("no_head");
  const identify = options.identify ?? portId;
  const unique = new Map<string, PortEdge>();
  for (const edge of edges) {
    const id = identify(edge);
    const prior = unique.get(id);
    if (prior && !samePortEdge(prior, edge)) throw new PortRefusal("collision");
    unique.set(id, edge);
  }
  const order = [...unique.keys()].sort();
  const first = unique.get(order[0])!;
  const combine = options.expectedCombine ?? first.combine;
  if (edges.some(e => e.combine !== combine)) throw new PortRefusal("combine_conflict");
  if (edges.some(e => e.iface !== first.iface)) throw new PortRefusal("root_mismatch");
  verifyPin(first.iface, pins);
  if (combine === 3 && options.requireTrustConeForMax && !options.trustCone) {
    throw new PortRefusal("unpinned");
  }
  if (options.trustCone && edges.some(e => !options.trustCone!.has(e.src))) {
    throw new PortRefusal("unpinned");
  }
  const rows = order.map(id => {
    const row = levels.get(id);
    const edge = unique.get(id)!;
    if (!row || digest(row) !== edge.out) throw new PortRefusal("mismatch");
    if (dst(edge) !== edge.dst) throw new PortRefusal("bad_head");
    return row;
  });
  let joined: Uint8Array;
  if (combine === 0 || combine === 1) {
    if (rows.length > 1) throw new PortRefusal("no_head");
    joined = rows[0];
  } else if (combine === 2) {
    joined = concatBytes(...rows);
  } else {
    joined = rows[0].slice();
    for (const row of rows) {
      if (row.length !== joined.length) throw new PortRefusal("mismatch");
      for (let i = 0; i < row.length; i++) joined[i] = Math.max(joined[i], row[i]);
    }
  }
  const head = digest(concatBytes(utf8("port1-join\0"), Uint8Array.of(combine),
    u32(order.length), ...order.map(unhex), sha256(joined)));
  return { head, levels: joined };
}

export function replayCut(edges: PortEdge[], srcLevels: ReadonlyMap<string, Uint8Array>,
  pins: ReadonlyMap<string, Uint8Array>, options: JoinOptions = {}): { head: string; levels: Uint8Array } {
  if (!edges.length) throw new PortRefusal("no_head");
  const { unpacked } = verifyPin(edges[0].iface, pins);
  const replayed = new Map<string, Uint8Array>();
  for (const edge of edges) {
    const id = portId(edge);
    const src = srcLevels.get(id) ?? srcLevels.get(edge.src);
    if (!src) throw new PortRefusal("mismatch");
    try {
      replayed.set(id, applyStageUnpacked(unpacked, src));
    } catch (e) {
      if (e instanceof WebRefusal) throw new PortRefusal("mismatch");
      throw e;
    }
  }
  return joinCut(edges, replayed, pins, options);
}
