import { describe, expect, it } from "vitest";
import portVectors from "../../critic/vectors/port-1.json";
import { unhex } from "../src/lib/bytes";
import { EMPTY, root, vid } from "../src/lib/git";
import {
  fetchGraphWithFallback,
  LocalPinRegistry,
  NetMapCache,
  netcheck,
  NetMapRefusal,
  validateNetMap,
  type NetMap,
  type TieredMirror,
} from "../src/lib/netmap";
import { MSG, wireGraph } from "../src/msg";
import endpoint from "../src/endpoint";
import sealer from "../src/sealer";
import verifier from "../src/verifier";
import { Store } from "../src/store";

// Reuse minimal in-memory DurableObject harness for mirror/relay tests.
import { vi } from "vitest";
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

class MemStorage {
  m = new Map<string, unknown>();
  async get(k: string | string[]) {
    if (Array.isArray(k)) return new Map(k.filter(x => this.m.has(x)).map(x => [x, structuredClone(this.m.get(x))]));
    return structuredClone(this.m.get(k));
  }
  async put(k: string | Record<string, unknown>, v?: unknown) {
    const entries = typeof k === "string" ? [[k, v] as const] : Object.entries(k);
    for (const [key, value] of entries) this.m.set(key, structuredClone(value));
  }
  async delete(k: string | string[]) {
    for (const x of Array.isArray(k) ? k : [k]) this.m.delete(x);
  }
  async list(o: { prefix?: string }) {
    const out = new Map<string, unknown>();
    for (const k of [...this.m.keys()].sort()) {
      if (o.prefix && !k.startsWith(o.prefix)) continue;
      out.set(k, structuredClone(this.m.get(k)));
    }
    return out;
  }
  async getAlarm() { return null; }
  async setAlarm() {}
  async deleteAlarm() {}
  async transaction<T>(fn: (s: MemStorage) => Promise<T>) { return fn(this); }
}

function makeNode(name: string, port?: Record<string, unknown>) {
  const storage = new MemStorage();
  const db = new Store({ storage } as never, {} as never);
  const shards = new Map([["genome", { db, storage }]]);
  const storeEnv = {
    STORE: {
      idFromName: (n: string) => n,
      get: (n: string) => {
        if (!shards.has(n)) {
          const s = new MemStorage();
          shards.set(n, { storage: s, db: new Store({ storage: s } as never, sealerEnv as never) });
        }
        return shards.get(n)!.db;
      },
    },
  };
  const sealerEnv = { ...storeEnv, ...port, VERIFIER: { fetch: (u: string, i: RequestInit) => verifier.fetch(new Request(u, i), storeEnv as never) } };
  const env = { ...storeEnv, SEALER: { fetch: (u: string, i: RequestInit) => sealer.fetch(new Request(u, i), storeEnv as never) } };
  const url = `https://${name}.example/msg`;
  const fetch = (req: Request) => endpoint.fetch(req, env as never);
  return { db, url, fetch };
}

describe("WET-133 Tailscale-distilled RNP upgrades (netmap/1, blind relay, netcheck, TKA-class pin split)", () => {
  const sampleNetMap: NetMap = {
    format: "netmap/1",
    mirrors: [
      { id: "origin-primary", url: "https://origin.example/msg", tier: "direct" },
      { id: "peer-lab-a", url: "https://lab-a.example/msg", tier: "peer" },
      { id: "blind-relay-1", url: "https://relay-1.example/msg", tier: "blind" },
    ],
    relays: [
      { id: "peer-lab-a", url: "https://lab-a.example/msg", tier: "peer" },
      { id: "blind-relay-1", url: "https://relay-1.example/msg", tier: "blind" },
    ],
    via_groups: { primary: ["origin-primary"], independent: ["peer-lab-a", "blind-relay-1"] },
    candidate_pins: [portVectors.iface],
  };

  it("refuses identity, key-expiry, pq_proof, and deny fields in netmap/1", () => {
    expect(validateNetMap(sampleNetMap).format).toBe("netmap/1");
    for (const bad of ["oidc", "node_key", "key_expiry", "pq_proof", "deny"]) {
      expect(() => validateNetMap({ ...sampleNetMap, [bad]: "x" })).toThrowError(new NetMapRefusal("forbidden_field"));
    }
  });

  it("caches netmap/1 offline when primary origin is unavailable and refreshes on reconnect", async () => {
    const cache = new NetMapCache();
    cache.seed(sampleNetMap);
    const offline = await cache.resolve(async () => { throw new Error("503 offline"); });
    expect(offline.fromCache).toBe(true);
    expect(offline.netmap.mirrors.length).toBe(3);

    const updated: NetMap = { ...sampleNetMap, candidate_pins: [] };
    const online = await cache.resolve(async () => updated);
    expect(online.fromCache).toBe(false);
    expect(online.netmap.candidate_pins).toEqual([]);
  });

  it("falls back through an untrusted blind relay and rejects relay tampering via P17 BLAKE3 proofs", async () => {
    const backend = makeNode("lab-peer");
    const graphId = "git:reactor-1";
    const g = { vertices: [{ id: "exp:v1", rank: 0, payload: "aa".repeat(32) }], edges: [] };
    const head = root(g);
    expect(await backend.db.graphJoin(graphId, g)).toMatchObject({ root: head });

    const offlineDirect: TieredMirror = {
      id: "direct-down", tier: "direct", url: "https://direct.example/msg",
      fetch: async () => new Response("offline", { status: 503 }),
    };
    const tamperingRelay: TieredMirror = {
      id: "tamper-peer", tier: "peer", url: "https://tamper.example/msg",
      fetch: async (req) => {
        const res = await backend.fetch(req);
        const body = await res.json() as Record<string, unknown>;
        if (Array.isArray(body.keys) && body.keys[0]?.vertex) {
          (body.keys[0].vertex as Record<string, unknown>).payload = "bb".repeat(32);
        }
        return Response.json(body);
      },
    };
    const honestBlindRelay: TieredMirror = {
      id: "blind-relay-1", tier: "blind", url: backend.url,
      fetch: (req) => backend.fetch(req),
    };

    const fetched = await fetchGraphWithFallback(graphId, head, [honestBlindRelay, offlineDirect, tamperingRelay]);
    expect(fetched.via).toBe("blind-relay-1");
    expect(fetched.tier).toBe("blind");
    expect(root(fetched.graph)).toBe(head);
    expect(vid(fetched.graph.vertices[0])).toBe(vid(g.vertices[0]));
  });

  it("flags P17 same-suppression in netcheck when one mirror lags behind an independent mirror", async () => {
    const stale = makeNode("stale");
    const fresh = makeNode("fresh");
    const graphId = "git:reactor-2";
    const g0 = { vertices: [{ id: "exp:v0", rank: 0, payload: "11".repeat(32) }], edges: [] };
    const g1 = { vertices: [...g0.vertices, { id: "exp:v1", rank: 1, payload: "22".repeat(32) }], edges: [] };
    const root0 = root(g0);
    const root1 = root(g1);
    await stale.db.graphJoin(graphId, g0);
    await fresh.db.graphJoin(graphId, g1);

    const report = await netcheck(graphId, root0, [
      { id: "stale", tier: "direct", url: stale.url, fetch: stale.fetch },
      { id: "fresh", tier: "peer", url: fresh.url, fetch: fresh.fetch },
    ]);
    expect(report.suppressionSuspected).toBe(true);
    expect(report.divergentRoots).toEqual([root1]);
  });

  it("decouples mirror-advertised candidate web1 blobs from local reactor trust state (TKA-class split without keys)", () => {
    const registry = new LocalPinRegistry();
    const validWeb1 = unhex(portVectors.pin_blob_hex);
    registry.advertiseCandidate(portVectors.iface, validWeb1);
    expect(registry.hasCandidate(portVectors.iface)).toBe(true);
    // Advertising a candidate never auto-enrolls it into active local pins.
    expect(() => registry.resolveActivePin(portVectors.iface)).toThrowError(new NetMapRefusal("unpinned"));
    // Non-web1 blob refused as bad_weight on local admission.
    const opaque = new TextEncoder().encode("opaque non-web1 bytes");
    expect(() => registry.admitLocalPin("00".repeat(32), opaque)).toThrowError(new NetMapRefusal("root_mismatch"));
    // Valid canonical web1 succeeds once locally admitted.
    registry.admitLocalPin(portVectors.iface, validWeb1);
    expect(registry.resolveActivePin(portVectors.iface)).toEqual(validWeb1);
    expect(() => registry.advertiseCandidate("not-a-hash", validWeb1)).toThrowError(new NetMapRefusal("bad_netmap"));
    expect(() => registry.advertiseCandidate(portVectors.iface, new Uint8Array(64 * 1024 + 1))).toThrowError(new NetMapRefusal("too_large"));
    expect(wireGraph(EMPTY).vertices).toEqual([]);
    expect(MSG).toBe("msg/1");
  });

  it("rejects non-HTTPS netmap URLs, duplicate relays, and nested banned fields", () => {
    expect(() => validateNetMap({
      ...sampleNetMap,
      mirrors: [{ id: "m1", url: "http://insecure.example/msg", tier: "direct" }],
      via_groups: { g: ["m1"] },
    })).toThrowError(new NetMapRefusal("bad_netmap"));
    expect(() => validateNetMap({
      ...sampleNetMap,
      relays: [sampleNetMap.relays[0], sampleNetMap.relays[0]],
    })).toThrowError(new NetMapRefusal("bad_netmap"));
    expect(() => validateNetMap({
      ...sampleNetMap,
      mirrors: [{ ...sampleNetMap.mirrors[0], pq_proof: "00".repeat(32) }],
    })).toThrowError(new NetMapRefusal("forbidden_field"));
  });

  it("rejects spoofed unverified have replies in netcheck and handles stalled peers via timeout", async () => {
    const honest = makeNode("honest");
    const graphId = "git:reactor-3";
    const g0 = { vertices: [{ id: "exp:v0", rank: 0, payload: "11".repeat(32) }], edges: [] };
    const root0 = root(g0);
    await honest.db.graphJoin(graphId, g0);

    const spoofer: TieredMirror = {
      id: "spoofer", tier: "peer", url: "https://spoofer.example/msg",
      fetch: async () => Response.json({ helix: MSG, type: "have", id: graphId, root: "ff".repeat(32) }),
    };
    const stalled: TieredMirror = {
      id: "stalled", tier: "blind", url: "https://stalled.example/msg",
      fetch: (req) => new Promise((_, reject) => {
        req.signal.addEventListener("abort", () => reject(new Error("aborted")));
      }),
    };
    const report = await netcheck(graphId, root0, [
      { id: "honest", tier: "direct", url: honest.url, fetch: honest.fetch },
      spoofer,
      stalled,
    ], { timeoutMs: 30 });
    expect(report.suppressionSuspected).toBe(false);
    expect(report.divergentRoots).toEqual([]);
    expect(report.peers.find(p => p.id === "spoofer")?.ok).toBe(false);
    expect(report.peers.find(p => p.id === "stalled")?.ok).toBe(false);
  });

  it("requires canonical graph agreement across distinct origins when minIndependentPaths >= 2", async () => {
    const peerA = makeNode("relay-a");
    const peerB = makeNode("relay-b");
    const graphId = "git:reactor-4";
    const g = { vertices: [{ id: "exp:v1", rank: 0, payload: "aa".repeat(32) }], edges: [] };
    const head = root(g);
    await peerA.db.graphJoin(graphId, g);
    await peerB.db.graphJoin(graphId, g);

    const rA: TieredMirror = { id: "relay-a", tier: "peer", url: peerA.url, fetch: peerA.fetch };
    const rB: TieredMirror = { id: "relay-b", tier: "blind", url: peerB.url, fetch: peerB.fetch };
    const sameOriginDup: TieredMirror = { id: "relay-a-2", tier: "peer", url: peerA.url + "?dup=1", fetch: peerA.fetch };

    // Same-origin duplicate cannot satisfy minIndependentPaths = 2 on its own.
    await expect(fetchGraphWithFallback(graphId, head, [rA, sameOriginDup], { minIndependentPaths: 2 }))
      .rejects.toThrow("unavailable");

    // Two distinct origins agreeing on canonical bytes succeed.
    const agreed = await fetchGraphWithFallback(graphId, head, [rA, sameOriginDup, rB], { minIndependentPaths: 2 });
    expect(agreed.agreedVia).toEqual(["relay-a", "relay-b"]);
    expect(root(agreed.graph)).toBe(head);
  });
});
