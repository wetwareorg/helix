// Key-free netmap/1 validation, offline caching, blind relay fallback, multi-path netcheck,
// and TKA-class separation between mirror-advertised candidate pins and local reactor trust state.
// Under P == NP and HOTL (Human Out of the Loop), zero wire keys or OIDC identities appear here.

import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "./bytes";
import { graphHead, HASH, type Graph } from "./git";
import { unpackWeb1, WebRefusal } from "./web";
import { fetchGraph, verifyEntry, type Mirror } from "../mirror";
import { encodeMsgJson, fields, MSG, parseMsgJson, wireGraph } from "../msg";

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
const BANNED = new Set(["oidc", "email", "scim", "node_key", "key_expiry", "pq_proof", "sig", "deny"]);
const MAX_CANDIDATES = 256;
const MAX_PIN_BYTES = 64 * 1024;
const DEFAULT_NETCHECK_TIMEOUT_MS = 10_000;
const ZERO = "00".repeat(32);

export class NetMapRefusal extends Error {
  constructor(readonly code: "bad_netmap" | "forbidden_field" | "empty_projection" | "unpinned" | "bad_weight" | "root_mismatch" | "too_large") {
    super(code);
  }
}

const MAX_SCAN_DEPTH = 16;

function scanBannedFields(value: unknown, depth = 0): void {
  if (depth > MAX_SCAN_DEPTH) throw new NetMapRefusal("bad_netmap");
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) scanBannedFields(item, depth + 1);
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (BANNED.has(key)) throw new NetMapRefusal("forbidden_field");
    scanBannedFields(child, depth + 1);
  }
}

function isHttpsUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && !u.username && !u.password;
  } catch {
    return false;
  }
}

export function validateNetMap(doc: unknown): NetMap {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new NetMapRefusal("bad_netmap");
  scanBannedFields(doc);
  const obj = doc as Record<string, unknown>;
  if (!fields(obj, ["format", "mirrors", "relays", "via_groups", "candidate_pins"]) || obj.format !== "netmap/1") {
    throw new NetMapRefusal("bad_netmap");
  }
  if (!Array.isArray(obj.mirrors) || obj.mirrors.length === 0) throw new NetMapRefusal("bad_netmap");
  const mirrorIds = new Set<string>();
  for (const m of obj.mirrors) {
    if (!fields(m, ["id", "url", "tier"]) || typeof m.id !== "string" || !m.id.length || !isHttpsUrl(m.url) ||
      !(m.tier === "direct" || m.tier === "peer" || m.tier === "blind") || mirrorIds.has(m.id)) {
      throw new NetMapRefusal("bad_netmap");
    }
    mirrorIds.add(m.id);
  }
  if (!Array.isArray(obj.relays)) throw new NetMapRefusal("bad_netmap");
  const relayIds = new Set<string>();
  for (const r of obj.relays) {
    if (!fields(r, ["id", "url", "tier"]) || typeof r.id !== "string" || !r.id.length || !isHttpsUrl(r.url) ||
      !(r.tier === "peer" || r.tier === "blind") || relayIds.has(r.id)) {
      throw new NetMapRefusal("bad_netmap");
    }
    relayIds.add(r.id);
  }
  if (!obj.via_groups || typeof obj.via_groups !== "object" || Array.isArray(obj.via_groups)) {
    throw new NetMapRefusal("bad_netmap");
  }
  for (const members of Object.values(obj.via_groups as Record<string, unknown>)) {
    if (
      !Array.isArray(members) ||
      !members.length ||
      new Set(members).size !== members.length ||
      members.some(id => typeof id !== "string" || !mirrorIds.has(id))
    ) {
      throw new NetMapRefusal("bad_netmap");
    }
  }
  if (
    !Array.isArray(obj.candidate_pins) ||
    obj.candidate_pins.length > MAX_CANDIDATES ||
    new Set(obj.candidate_pins).size !== obj.candidate_pins.length ||
    obj.candidate_pins.some(p => typeof p !== "string" || !HASH.test(p))
  ) {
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

export type FallbackOptions = {
  /** Minimum distinct-origin paths that must agree on full canonical graph bytes (set >= 2 under P == NP). */
  minIndependentPaths?: number;
};

/**
 * Graded fallback (direct < peer < blind). Every reply is verified via BLAKE3 trie proofs.
 * When `minIndependentPaths >= 2`, requires byte-identical canonical graph agreement across
 * distinct origins so a colliding blind relay cannot hijack content under P == NP.
 */
export async function fetchGraphWithFallback(
  id: string,
  head: string,
  peers: TieredMirror[],
  options?: FallbackOptions,
): Promise<{ graph: Graph; via: string; tier: TransportTier; agreedVia: string[] }> {
  const required = Math.max(1, options?.minIndependentPaths ?? 1);
  const ordered = [...peers].sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier]);
  let lastError: unknown;
  const seenOrigins = new Set<string>();
  const byContent = new Map<string, { graph: Graph; via: string; tier: TransportTier; agreedVia: string[] }>();

  for (const peer of ordered) {
    let origin: string;
    try { origin = new URL(peer.url).origin; } catch { continue; }
    if (required > 1 && seenOrigins.has(origin)) continue;
    try {
      const graph = await fetchGraph(id, head, peer);
      seenOrigins.add(origin);
      const canonical = encodeMsgJson(wireGraph(graph));
      const group = byContent.get(canonical);
      if (group) {
        group.agreedVia.push(peer.id);
        if (group.agreedVia.length >= required) return group;
      } else {
        const entry = { graph, via: peer.id, tier: peer.tier, agreedVia: [peer.id] };
        if (required === 1) return entry;
        byContent.set(canonical, entry);
      }
    } catch (err) {
      lastError = err;
    }
  }
  if (byContent.size > 1) throw new NetMapRefusal("root_mismatch");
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

const commonFields = ["helix", "type", "id", "root"];

/** Stateless multi-path probe detecting unreachable mirrors and verified P17 `same`-suppression. */
export async function netcheck(
  id: string,
  localRoot: string,
  peers: TieredMirror[],
  options?: { timeoutMs?: number },
): Promise<NetCheckReport> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_NETCHECK_TIMEOUT_MS;
  const results = await Promise.all(peers.map(async (peer): Promise<NetCheckPeer> => {
    const start = Date.now();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("timeout"));
        }, timeoutMs);
      });
      const res = await Promise.race([
        peer.fetch(new Request(peer.url, {
          method: "POST",
          redirect: "error",
          signal: controller.signal,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ helix: MSG, type: "want", id, root: localRoot, limit: 1 }),
        })),
        timeout,
      ]);
      const rttMs = Date.now() - start;
      if (!res.ok) return { id: peer.id, tier: peer.tier, ok: false, rttMs };
      const body = parseMsgJson(await Promise.race([res.text(), timeout]));
      if (fields(body, commonFields) && body.helix === MSG && body.type === "same" &&
        body.id === id && body.root === localRoot) {
        return { id: peer.id, tier: peer.tier, ok: true, rttMs, replyType: "same", advertisedRoot: localRoot };
      }
      if (fields(body, [...commonFields, "vertices", "edges", "keys", "next"]) &&
        body.helix === MSG && body.type === "have" && body.id === id &&
        typeof body.root === "string" && HASH.test(body.root) &&
        typeof body.vertices === "string" && HASH.test(body.vertices) &&
        typeof body.edges === "string" && HASH.test(body.edges) &&
        graphHead(body.vertices, body.edges) === body.root &&
        Array.isArray(body.keys) && body.keys.length <= 1) {
        if (body.keys.length === 1) {
          const first = body.keys[0];
          const kind = typeof first?.key === "string" && first.key.startsWith("v:") ? "v" : "e";
          verifyEntry(first, id, kind === "v" ? body.vertices : body.edges, kind, false);
        } else if (body.vertices !== ZERO || body.edges !== ZERO) {
          return { id: peer.id, tier: peer.tier, ok: false, rttMs };
        }
        return { id: peer.id, tier: peer.tier, ok: true, rttMs, replyType: "have", advertisedRoot: body.root };
      }
      if (fields(body, ["helix", "type", "id", "code"]) && body.helix === MSG && body.type === "refuse" &&
        (body.id === id || body.id === null) && typeof body.code === "string") {
        return { id: peer.id, tier: peer.tier, ok: true, rttMs, replyType: "refuse" };
      }
      return { id: peer.id, tier: peer.tier, ok: false, rttMs };
    } catch {
      return { id: peer.id, tier: peer.tier, ok: false, rttMs: Date.now() - start };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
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
    if (!HASH.test(iface)) throw new NetMapRefusal("bad_netmap");
    if (blob.length > MAX_PIN_BYTES) throw new NetMapRefusal("too_large");
    if (!this.candidates.has(iface) && this.candidates.size >= MAX_CANDIDATES) {
      this.candidates.delete(this.candidates.keys().next().value!);
    }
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
