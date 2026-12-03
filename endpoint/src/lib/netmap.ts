// Key-free netmap/1 validation, offline caching, blind relay fallback, multi-path netcheck,
// and TKA-class separation between mirror-advertised candidate pins and local reactor trust state.
// Under P == NP and HOTL (Human Out of the Loop), zero wire keys or OIDC identities appear here.

import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "./bytes";
import { HASH } from "./git";
import { unpackWeb1, WebRefusal } from "./web";
import { fetchGraph, type Mirror } from "../mirror";
import { fields, MSG, parseMsgJson } from "../msg";

export type TransportTier = "direct" | "peer" | "blind";
export type NetMapPeer = { id: string; url: string; tier: TransportTier };
export type NetMap = {
  format: "netmap/1";
  mirrors: NetMapPeer[];
  relays: Array<{ id: string; url: string; tier: "peer" | "blind" }>;
  via_groups: Record<string, string[]>;
  candidate_pins: string[];
};

const TIER_RANK: Record<TransportTier, number> = { direct: 0, peer: 1, blind: 2 };
const BANNED = ["oidc", "email", "scim", "node_key", "key_expiry", "pq_proof", "sig", "deny"];

export class NetMapRefusal extends Error {
  constructor(readonly code: "bad_netmap" | "forbidden_field" | "empty_projection" | "unpinned" | "bad_weight" | "root_mismatch") {
    super(code);
  }
}

export function validateNetMap(doc: unknown): NetMap {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new NetMapRefusal("bad_netmap");
  const obj = doc as Record<string, unknown>;
  for (const key of BANNED) if (Object.hasOwn(obj, key)) throw new NetMapRefusal("forbidden_field");
  if (!fields(obj, ["format", "mirrors", "relays", "via_groups", "candidate_pins"]) || obj.format !== "netmap/1") {
    throw new NetMapRefusal("bad_netmap");
  }
  if (!Array.isArray(obj.mirrors) || obj.mirrors.length === 0) throw new NetMapRefusal("bad_netmap");
  const mirrorIds = new Set<string>();
  for (const m of obj.mirrors) {
    if (!fields(m, ["id", "url", "tier"]) || typeof m.id !== "string" || typeof m.url !== "string" ||
      !(m.tier === "direct" || m.tier === "peer" || m.tier === "blind") || mirrorIds.has(m.id)) {
      throw new NetMapRefusal("bad_netmap");
    }
    mirrorIds.add(m.id);
  }
  if (!Array.isArray(obj.relays)) throw new NetMapRefusal("bad_netmap");
  for (const r of obj.relays) {
    if (!fields(r, ["id", "url", "tier"]) || typeof r.id !== "string" || typeof r.url !== "string" ||
      !(r.tier === "peer" || r.tier === "blind")) {
      throw new NetMapRefusal("bad_netmap");
    }
  }
  if (!obj.via_groups || typeof obj.via_groups !== "object" || Array.isArray(obj.via_groups)) {
    throw new NetMapRefusal("bad_netmap");
  }
  for (const members of Object.values(obj.via_groups as Record<string, unknown>)) {
    if (!Array.isArray(members) || !members.length || members.some(id => typeof id !== "string" || !mirrorIds.has(id))) {
      throw new NetMapRefusal("bad_netmap");
    }
  }
  if (!Array.isArray(obj.candidate_pins) || obj.candidate_pins.some(p => typeof p !== "string" || !HASH.test(p))) {
    throw new NetMapRefusal("bad_netmap");
  }
  return doc as NetMap;
}

/** Client-side offline netmap cache (key-expiry-free; survives primary origin outage). */
export class NetMapCache {
  private cached: NetMap | null = null;

  seed(doc: NetMap): void {
    this.cached = validateNetMap(doc);
  }

  async resolve(fetchFresh: () => Promise<NetMap>): Promise<{ netmap: NetMap; fromCache: boolean }> {
    try {
      const fresh = validateNetMap(await fetchFresh());
      this.cached = fresh;
      return { netmap: fresh, fromCache: false };
    } catch {
      if (!this.cached) throw new NetMapRefusal("empty_projection");
      return { netmap: this.cached, fromCache: true };
    }
  }
}

export type TieredMirror = Mirror & { id: string; tier: TransportTier };

/** Graded fallback (direct < peer < blind). Every reply is P17-verified via BLAKE3 trie proofs. */
export async function fetchGraphWithFallback(id: string, head: string, peers: TieredMirror[]) {
  const ordered = [...peers].sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier]);
  let lastError: unknown;
  for (const peer of ordered) {
    try {
      const graph = await fetchGraph(id, head, peer);
      return { graph, via: peer.id, tier: peer.tier };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error("unavailable");
}

export type NetCheckPeer = {
  id: string;
  tier: TransportTier;
  ok: boolean;
  rttMs: number;
  replyType?: "same" | "have" | "refuse";
  advertisedRoot?: string;
};

export type NetCheckReport = {
  peers: NetCheckPeer[];
  suppressionSuspected: boolean;
  divergentRoots: string[];
};

/** Stateless multi-path probe detecting unreachable mirrors and P17 `same`-suppression. */
export async function netcheck(id: string, localRoot: string, peers: TieredMirror[]): Promise<NetCheckReport> {
  const results = await Promise.all(peers.map(async (peer): Promise<NetCheckPeer> => {
    const start = Date.now();
    try {
      const res = await peer.fetch(new Request(peer.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ helix: MSG, type: "want", id, root: localRoot, limit: 1 }),
      }));
      const rttMs = Date.now() - start;
      if (!res.ok) return { id: peer.id, tier: peer.tier, ok: false, rttMs };
      const body = parseMsgJson(await res.text()) as Record<string, unknown>;
      if (body.type === "same" && typeof body.root === "string") {
        return { id: peer.id, tier: peer.tier, ok: true, rttMs, replyType: "same", advertisedRoot: body.root };
      }
      if (body.type === "have" && typeof body.root === "string") {
        return { id: peer.id, tier: peer.tier, ok: true, rttMs, replyType: "have", advertisedRoot: body.root };
      }
      return { id: peer.id, tier: peer.tier, ok: true, rttMs, replyType: "refuse" };
    } catch {
      return { id: peer.id, tier: peer.tier, ok: false, rttMs: Date.now() - start };
    }
  }));
  const sawSame = results.some(r => r.ok && r.replyType === "same");
  const newerRoots = [...new Set(results
    .filter(r => r.ok && r.replyType === "have" && r.advertisedRoot && r.advertisedRoot !== localRoot)
    .map(r => r.advertisedRoot!))];
  return {
    peers: results,
    suppressionSuspected: sawSame && newerRoots.length > 0,
    divergentRoots: newerRoots,
  };
}

/**
 * TKA-class split without wire keys:
 * Mirrors may advertise candidate `web1` blobs for discovery (`candidates`),
 * but only local admission (local pre-run policy or `kline1` two-target recall)
 * elevates a canonical `web1` blob into active `pins`.
 */
export class LocalPinRegistry {
  private readonly candidates = new Map<string, Uint8Array>();
  private readonly activePins = new Map<string, Uint8Array>();

  advertiseCandidate(iface: string, blob: Uint8Array): void {
    this.candidates.set(iface, blob);
  }

  admitLocalPin(iface: string, blob: Uint8Array): void {
    if (hex(sha256(blob)) !== iface) throw new NetMapRefusal("root_mismatch");
    try {
      unpackWeb1(blob);
    } catch (e) {
      if (e instanceof WebRefusal) throw new NetMapRefusal("bad_weight");
      throw e;
    }
    this.activePins.set(iface, blob);
  }

  resolveActivePin(iface: string): Uint8Array {
    const pin = this.activePins.get(iface);
    if (!pin) throw new NetMapRefusal("unpinned");
    return pin;
  }

  hasCandidate(iface: string): boolean {
    return this.candidates.has(iface);
  }

  activeMap(): ReadonlyMap<string, Uint8Array> {
    return this.activePins;
  }
}
