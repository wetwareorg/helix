/// <reference types="node" />

import { describe, expect, it, vi } from "vitest";
import Ajv2020 from "ajv/dist/2020";
import requestSpec from "../src/msg-request.schema.json";
import replySpec from "../src/msg-reply.schema.json";
import portVectors from "../../critic/vectors/port-1.json";
import engram from "../../critic/vectors/engram-1.json";
import { spawnSync } from "node:child_process";
import { env as processEnv } from "node:process";
import { URL as NodeURL } from "node:url";
import { serialize } from "node:v8";
import endpoint from "../src/endpoint";
import sealer from "../src/sealer";
import verifier from "../src/verifier";
import { challengeStore, scopeOf, Store } from "../src/store";
import { appendPayload, project } from "../src/lib/claim-git";
import { EMPTY, eid, root, step, vid } from "../src/lib/git";
import { mint } from "../src/lib/bit";
import { hex } from "../src/lib/bytes";
import type { Claim, Locus } from "../src/lib/model";
import { pinDigest } from "../src/lib/pins";
import { encodePort, portId, type PortEdge } from "../src/lib/port";
import { fetchGraph, reconcile, reconcileIndex } from "../src/mirror";
import { INDEX, MSG, stamped, wireGraph, type Append, type GraphAppend, type PortAppend, type Reply, type Want } from "../src/msg";
import sealConfig from "../wrangler.sealer.jsonc?raw";
import verifyConfig from "../wrangler.verifier.jsonc?raw";
import endpointConfig from "../wrangler.jsonc?raw";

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

class FakeStorage {
  m = new Map<string, unknown>();
  alarm: number | null = null;
  constructor(private maxValueBytes = Infinity) {}
  async get(k: string | string[]) {
    if (Array.isArray(k)) return new Map(k.filter((x) => this.m.has(x)).map((x) => [x, structuredClone(this.m.get(x))]));
    return structuredClone(this.m.get(k));
  }
  async put(k: string | Record<string, unknown>, v?: unknown) {
    const entries = typeof k === "string" ? [[k, v] as const] : Object.entries(k);
    for (const [key, value] of entries) {
      if (this.maxValueBytes !== Infinity && serialize(value).byteLength > this.maxValueBytes)
        throw new RangeError(`Durable Object value too large: ${key}`);
    }
    for (const [key, value] of entries) this.m.set(key, structuredClone(value));
  }
  async delete(k: string | string[]) {
    for (const x of Array.isArray(k) ? k : [k]) this.m.delete(x);
  }
  async list(o: { prefix?: string; start?: string; startAfter?: string; end?: string; limit?: number }) {
    const out = new Map<string, unknown>();
    for (const k of [...this.m.keys()].sort()) {
      if (o.prefix && !k.startsWith(o.prefix)) continue;
      if (o.start && k < o.start) continue;
      if (o.startAfter && k <= o.startAfter) continue;
      if (o.end && k >= o.end) continue;
      out.set(k, structuredClone(this.m.get(k)));
      if (o.limit && out.size >= o.limit) break;
    }
    return out;
  }
  async getAlarm() { return this.alarm; }
  async setAlarm(t: number) { this.alarm = t; }
  async deleteAlarm() { this.alarm = null; }
  async transaction<T>(fn: (store: FakeStorage) => Promise<T>) { return fn(this); }
}

const id = "hgnc:3236";
const scratch = (lit: string): Claim => ({ subject: id, predicate: "length", object: { lit },
  strand: "scratch", pin: null, read: "unread" });

it.runIf(!!processEnv.STACK_TRANSCRIPT)("runs the pinned cross-repo stack and exports the live transcript", async () => {
  const python = (operation: string, input?: unknown) => {
    const args = [processEnv.STACK_WEB_STEP!, operation];
    if (operation === "canonicalize") args.push(processEnv.STACK_TRANSCRIPT!);
    const run = spawnSync(processEnv.WEB_PYTHON!, args, {
      encoding: "utf8", input: input === undefined ? undefined : JSON.stringify(input),
      maxBuffer: 16 * 1024 * 1024,
    });
    if (run.error || run.status !== 0) throw new Error(run.error?.message ?? run.stderr);
    return run.stdout;
  };
  const web = JSON.parse(python("fixture")) as {
    deltas: Record<"A" | "B" | "tampered", GraphAppend["delta"]>;
    root: string;
    port: { edge: PortEdge; pin: string; levels: string; id: string; root: string };
  };
  const pins = { PORT_PINS: { [web.port.edge.iface]: web.port.pin }, PORT_LEVELS: { [web.port.id]: web.port.levels } };
  const mirrors = { A: mirror("stack-a", pins), B: mirror("stack-b", pins) };
  type Name = keyof typeof mirrors;
  const id = "git:astronaut-64";
  const events: object[] = [];
  const challenge = async (name: Name) => {
    const reply = await mirrors[name].post({ helix: MSG, type: "challenge", id });
    if (reply.type !== "challenge") throw new Error(JSON.stringify(reply));
    return reply;
  };
  const proposal = async (name: Name, delta: GraphAppend["delta"], weak = false) => {
    const issued = await challenge(name);
    const stamp: unknown = JSON.parse(python("mint", { challenge: issued, delta, bits: issued.bits - Number(weak) }));
    return { delta, stamp, challenge: issued.challenge };
  };
  const post = (name: Name, { delta, stamp }: Awaited<ReturnType<typeof proposal>>) =>
    mirrors[name].post({ helix: MSG, type: "append", id, delta, stamp });
  const [first, second] = await Promise.all([proposal("A", web.deltas.A), proposal("B", web.deltas.B)]);
  const heads = { A: root(EMPTY), B: root(EMPTY) };
  const accept = (name: Name, submitted: typeof first, reply: Reply) => {
    if (reply.type !== "joined") throw new Error(JSON.stringify(reply));
    expect(reply.result.previous).toBe(heads[name]);
    heads[name] = reply.result.root;
    events.push({ kind: "append", mirror: name, ...submitted, previous_root: reply.result.previous,
      delta_root: reply.result.delta, root: reply.result.root, step: reply.result.step });
  };
  const [a, b] = await Promise.all([post("A", first), post("B", second)]);
  accept("A", first, a);
  accept("B", second, b);
  expect(heads.A).not.toBe(heads.B);
  const refuse = async (submitted: typeof first, code: string) => {
    expect(await post("A", submitted)).toMatchObject({ type: "refuse", code });
    events.push({ kind: "refuse", mirror: "A", code, ...submitted });
  };
  await refuse(first, "stale_challenge");
  await refuse(await proposal("A", web.deltas.A, true), "weak_stamp");
  await refuse({ ...await proposal("A", web.deltas.A), delta: web.deltas.tampered }, "stamp_mismatch");

  const portChallenge = await challenge("A");
  const stamp: unknown = JSON.parse(python("mint", { challenge: portChallenge, port_id: web.port.id, bits: portChallenge.bits }));
  expect(await mirrors.A.post({ helix: MSG, type: "append", id, edge: web.port.edge, stamp }))
    .toMatchObject({ type: "port", result: { root: web.port.root, edge: web.port.id } });

  const local = Object.fromEntries(Object.entries((await mirrors.A.db.genome()).loci).map(([id, locus]) => [id, locus.root]));
  for (const [from, to] of [["A", "B"], ["B", "A"]] as const) {
    const source = mirrors[from], destination = mirrors[to];
    let slices = 0;
    const observed = { ...source, fetch: async (request: Request) => {
      const message = await request.clone().json() as Want;
      if (message.id === INDEX && message.branch) slices++;
      return source.fetch(request);
    } };
    const previous_root = heads[to];
    const changed = await reconcileIndex({ ...local, [id]: previous_root }, [observed, destination]);
    expect(changed.get(id)).toEqual(new Set([heads[from]]));
    expect(slices).toBeGreaterThan(0);
    const delta = await fetchGraph(id, heads[from], observed);
    const synced = await destination.db.graphJoin(id, delta);
    expect(synced).toMatchObject({ previous: previous_root, root: web.root });
    if ("code" in synced) throw new Error(synced.code);
    heads[to] = synced.root;
    events.push({ kind: "sync", from, to, previous_root, root: synced.root });
  }
  for (const mirror of Object.values(mirrors)) {
    expect(await mirror.post({ helix: MSG, type: "want", id, root: web.root }))
      .toMatchObject({ type: "same", root: web.root });
  }
  python("canonicalize", {
    format: "git1-transcript/1", catalog: processEnv.STACK_CATALOG_SHA,
    scope: portChallenge.scope, min_bits: portChallenge.bits, mirrors: heads, events,
  });
}, 30_000);

it("admits root-stamped raw graphs, verifies IDs and D1–D6, and serves lossless graph proofs", async () => {
  const a = mirror("raw");
  const id = "git:raw";
  const base = { vertices: [{ id, rank: 1n << 63n, payload: "01".repeat(32) }], edges: [] };
  const delta = wireGraph(base);
  const append: GraphAppend = { helix: MSG, type: "append", id, delta, stamp: null };
  const stamp = await a.postage(id, root(base));
  expect(await a.post(stamped({ ...append, id: "hgnc:99999999" }, stamp)))
    .toMatchObject({ type: "refuse", code: "bad_id" });
  const send = (delta: GraphAppend["delta"], stamp: Awaited<ReturnType<typeof a.postage>>) =>
    a.post(stamped({ ...append, delta }, stamp));
  const joined = await send(delta, stamp);
  expect(joined).toMatchObject({ type: "joined", result: { root: root(base), step: step(EMPTY, base).bytes } });
  expect(await send(delta, stamp)).toMatchObject({ type: "refuse", code: "stale_challenge" });
  expect(await fetchGraph(id, root(base), a)).toEqual(base);

  const badId = wireGraph(base);
  badId.vertices[0].vid = "00".repeat(32);
  expect(await send(badId, await a.postage(id, root(base)))).toMatchObject({ type: "refuse", code: "root_mismatch" });
  const badEdge = { vertices: [], edges: [{ label: "empty", src: [], tgt: [], proof: "00".repeat(32) }] };
  expect(await send(wireGraph(badEdge), await a.postage(id, root(badEdge))))
    .toMatchObject({ type: "refuse", code: "empty_sources" });
  const next = { id: "surf:next", rank: (1n << 63n) + 1n, payload: "02".repeat(32) };
  const increment = { vertices: [next], edges: [{ label: "next", proof: "00".repeat(32),
    src: [{ rank: base.vertices[0].rank, vid: vid(base.vertices[0]) }], tgt: [{ rank: next.rank, vid: vid(next) }],
  }] };
  expect(await send(wireGraph(increment), await a.postage(id, root(increment))))
    .toMatchObject({ type: "joined", result: { step: step(base, increment).bytes } });
});

it("keeps accepting and serving a raw graph larger than the SQLite DO value limit", async () => {
  const maxValueBytes = 8 * 1024 * 1024;
  const a = mirror("large-graph", undefined, new FakeStorage(maxValueBytes));
  const id = "git:large";
  const vertices = [0, 1].map(rank => ({ id: `vertex:${rank}`, rank, payload: "01".repeat(32) }));
  const edge = (i: number) => ({
    label: `${i}:${"x".repeat(200 * 1024)}`,
    src: [{ vid: vid(vertices[0]), rank: 0 }], tgt: [{ vid: vid(vertices[1]), rank: 1 }], proof: "02".repeat(32),
  });
  const prior = { vertices, edges: Array.from({ length: 40 }, (_, i) => edge(i)) };
  const delta = { vertices: [], edges: [edge(40)] };
  const graph = { vertices, edges: [...prior.edges, ...delta.edges] };
  const previous = root(prior), head = root(graph);
  expect(serialize({ graph: prior, root: previous }).byteLength).toBeLessThan(maxValueBytes);
  expect(serialize({ graph, root: head }).byteLength).toBeGreaterThan(maxValueBytes);
  expect(await a.db.graphJoin(id, prior)).toMatchObject({ root: previous });
  const input: GraphAppend = { helix: MSG, type: "append", id, delta: wireGraph(delta), stamp: null };
  const submitted = stamped(input, await a.postage(id, root(delta)));
  expect(new TextEncoder().encode(submitted).byteLength).toBeLessThan(256 * 1024);
  expect(await a.post(submitted)).toMatchObject({ type: "joined", result: { previous, root: head } });
  const fresh = new Store({ storage: a.storage } as never, {} as never);
  expect(await fresh.want({ helix: MSG, type: "want", id, root: head })).toMatchObject({ type: "same", root: head });
  expect(await fresh.want({ helix: MSG, type: "want", id, at: head, limit: 1 }))
    .toMatchObject({ type: "have", root: head, keys: [{ edge: expect.anything() }], next: expect.any(String) });
}, 30_000);

function mirror(name: string, port?: {
  PORT_PINS: Record<string, string>;
  PORT_LEVELS?: Record<string, string>;
  PORT_SRC_LEVELS?: Record<string, string>;
  PORT_COMBINE?: Record<string, 0 | 1 | 2 | 3>;
  PORT_TRUST_CONE?: Record<string, string[]>;
  PORT_WEBS?: Record<string, string>;
  PORT_KLINES?: Record<string, { kline: string; uses: { inputs: string[]; target: string }[] }[]>;
  PORT_CANDIDATES?: Record<string, string>;
},
  storage = new FakeStorage()) {
  const db = new Store({ storage } as never, {} as never);
  const shards = new Map([["genome", { db, storage }]]);
  const storeEnv = { STORE: { idFromName: (name: string) => name, get: (name: string) => {
    if (!shards.has(name)) {
      const storage = new FakeStorage();
      shards.set(name, { storage, db: new Store({ storage } as never, sealerEnv as never) });
    }
    return shards.get(name)!.db;
  } } };
  const verifyEnv = { ...storeEnv, AUTHORITY_MIRRORS: "https://pins-one.example/read,https://pins-two.example/read" };
  const sealerEnv = { ...storeEnv, ...port,
    VERIFIER: { fetch: (url: string, init: RequestInit) => verifier.fetch(new Request(url, init), verifyEnv as never) },
  };
  const env = { ...storeEnv,
    SEALER: { fetch: (url: string, init: RequestInit) => sealer.fetch(new Request(url, init), storeEnv as never) },
  };
  const promotion = () => {
    const row = shards.get("promotions");
    if (!row || row.storage.alarm === null) throw new Error("promotion alarm not persisted");
    return { db: new Store({ storage: row.storage } as never, sealerEnv as never), storage: row.storage };
  };
  const url = "https://" + name + ".example/msg";
  const fetch = (request: Request) => endpoint.fetch(request, env as never);
  const post = async (message: string | object): Promise<Reply> => (await fetch(new Request(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: typeof message === "string" ? message : JSON.stringify(message),
  }))).json();
  async function postage(page: string, payload: string, bits?: number) {
    const reply = await post({ helix: MSG, type: "challenge", id: page });
    if (reply.type !== "challenge") throw new Error(JSON.stringify(reply));
    return mint(reply.scope, payload, reply.challenge, bits ?? reply.bits);
  }
  const stamp = (claims: Claim[], bits?: number) => postage(id, appendPayload(id, claims), bits);
  async function append(claims: Claim[], delta?: string, page = id): Promise<Reply> {
    const message: Append = { helix: MSG, type: "append", id: page, claims, stamp: null, ...(delta && { delta }) };
    return post(stamped(message, await postage(page, appendPayload(page, claims))));
  }
  return { append, fetch, post, postage, stamp, storage, db, url, promotion, storeEnv,
    locus: async () => (await (await fetch(new Request(new URL("/wiki/" + id, url),
      { headers: { Accept: "application/json" } }))).json()) as Locus };
}

describe("git/1 and bit/1 endpoint integration", () => {
  it("accepts concurrent stamped deltas, cross-checks mirrors, and independently replays both orders in Rust", async () => {
    const a = mirror("a"), b = mirror("b");
    const seed = project((await a.locus()).claims);
    const alpha = scratch("1337"), beta = scratch("1338");
    const [aa, bb] = await Promise.all([a.append([alpha]), b.append([beta])]);
    if (aa.type !== "joined" || bb.type !== "joined") throw new Error(JSON.stringify([aa, bb]));
    expect(aa.result.previous).toBe(bb.result.previous);
    expect(aa.result.root).not.toBe(bb.result.root);

    const want: Want = { helix: MSG, type: "want", id, root: aa.result.root, limit: 2 };
    const page = await b.post(want);
    expect(page).toMatchObject({ type: "have", root: bb.result.root, keys: [expect.anything(), expect.anything()], next: expect.any(String) });
    expect(await a.post(want)).toMatchObject({ type: "same", root: aa.result.root });
    const [pullA, pullB] = await Promise.all([
      reconcile(id, (await a.locus()).claims, [a, b]),
      reconcile(id, (await b.locus()).claims, [b, a]),
    ]);
    expect(pullA.missing).toEqual([beta]);
    expect(pullB.missing).toEqual([alpha]);
    const [ab, ba] = await Promise.all([a.append(pullA.missing), b.append(pullB.missing)]);
    if (ab.type !== "joined" || ba.type !== "joined") throw new Error(JSON.stringify([ab, ba]));
    expect(ab.result.root).toBe(ba.result.root);
    expect(ab.result.root).toBe(pullA.root);
    expect(await a.locus()).toEqual(await b.locus());

    function newKeys(claim: Claim, prior: typeof seed) {
      const g = project([claim]);
      const vertices = new Set(prior.vertices.map(v => vid(v)));
      const edges = new Set(prior.edges.map(e => eid(e)));
      return { vertices: g.vertices.filter(v => !vertices.has(vid(v))), edges: g.edges.filter(e => !edges.has(eid(e))) };
    }
    for (const [first, second, f, s] of [[alpha, beta, aa, ab], [beta, alpha, bb, ba]] as const) {
      const delta = newKeys(first, seed);
      const next = newKeys(second, step(seed, delta).graph);
      const replay = spawnSync("cargo", ["run", "--quiet", "-p", "dah-core", "--example", "git-replay"], {
        cwd: new NodeURL("../../critic/", import.meta.url), encoding: "utf8", input: JSON.stringify([seed, delta, next]),
      });
      expect(replay.status, replay.error?.message ?? replay.stderr).toBe(0);
      expect(replay.stdout.trim().split("\n")).toEqual([step(EMPTY, seed).bytes, f.result.step, s.result.step]);
    }
  }, 60_000);

  it("discovers changed page heads across mirrors using pinned index slices", async () => {
    const a = mirror("a"), b = mirror("b"), other = "ensembl:ENSG00000146648";
    const initial = await a.db.genome();
    const heads = Object.fromEntries(Object.entries(initial.loci).map(([id, locus]) => [id, locus.root]));
    const index = { helix: MSG, type: "want", id: INDEX, limit: 1 };
    const before = await a.post(index);
    if (before.type !== "have") throw new Error(JSON.stringify(before));
    expect(before.keys).toHaveLength(1);
    const second = await a.post({ ...index, at: before.root, after: before.next });
    expect(second).toMatchObject({ type: "have", root: before.root, keys: [{ key: expect.any(String) }] });
    if (second.type !== "have") throw new Error(JSON.stringify(second));
    expect(second.keys[0].key).not.toBe(before.keys[0].key);
    expect(await b.post({ ...index, root: before.root })).toMatchObject({ type: "same", root: before.root });
    const left = scratch("1668"), right = { ...scratch("1669"), subject: other };
    const awaiting = await Promise.all([a.append([left]), b.append([right], undefined, other)]);
    const [aa, bb] = awaiting;
    if (aa.type !== "joined" || bb.type !== "joined") throw new Error(JSON.stringify(awaiting));
    expect(await a.post({ ...index, at: before.root })).toMatchObject({ code: "root_mismatch" });
    const changed = await reconcileIndex(heads, [a, b]);
    expect(changed).toEqual(new Map([[id, new Set([aa.result.root])], [other, new Set([bb.result.root])]]));
    expect((await reconcile(id, initial.loci[id].claims, [a, b])).missing).toEqual([left]);
    expect((await reconcile(other, initial.loci[other].claims, [a, b])).missing).toEqual([right]);
    const corrupt = { ...b, fetch: async (request: Request) => {
      const reply: Reply = await (await b.fetch(request)).json();
      if (reply.type === "branch" && "left" in reply) reply.left = "00".repeat(32);
      return Response.json(reply);
    } };
    await expect(reconcileIndex(heads, [a, corrupt])).rejects.toThrow("root_mismatch");
  });

  it("converges stamped flat port messages to the catalog head without shipping levels or weights", async () => {
    const edges = portVectors.edges.cat as PortEdge[];
    const config = { PORT_PINS: { [portVectors.iface]: portVectors.pin_blob_hex },
      PORT_LEVELS: Object.fromEntries(portVectors.levels_raw.cat.map(row => [row.edge_id, row.levels_hex])) };
    const a = mirror("a", config), b = mirror("b", config), noPin = mirror("no-pin");
    const ajv = new Ajv2020(), request = ajv.compile(requestSpec), reply = ajv.compile(replySpec);
    const post = async (target: typeof a, edge: PortEdge) => {
      const message: PortAppend = { helix: MSG, type: "append", id, edge, stamp: null };
      const stamp = await target.postage(id, portId(edge));
      expect(request({ ...message, stamp })).toBe(true);
      const result = await target.post(stamped(message, stamp));
      expect(reply(result), JSON.stringify(reply.errors)).toBe(true);
      return result;
    };
    expect(hex(encodePort(edges[0]))).toBe(portVectors.edge_bytes_hex);
    expect(portId(edges[0])).toBe(portVectors.edge_id);
    await Promise.all([post(a, edges[0]), post(b, edges[1])]);
    const [ab, ba] = await Promise.all([post(a, edges[1]), post(b, edges[0])]);
    expect(ab).toEqual({ helix: MSG, type: "port", id, result: { root: portVectors.heads.cat.head, edge: portId(edges[1]) } });
    expect(ba).toEqual({ helix: MSG, type: "port", id, result: { root: portVectors.heads.cat.head, edge: portId(edges[0]) } });
    expect(await post(a, edges[0])).toEqual(ba);
    expect(await post(noPin, edges[0])).toMatchObject({ type: "refuse", code: "unpinned" });
    const weights = { helix: MSG, type: "append", id, edge: { ...edges[0], weights: portVectors.pin_blob_hex },
      stamp: await a.postage(id, portId(edges[0])) };
    expect(request(weights)).toBe(false);
    expect(await a.post(weights)).toMatchObject({ code: "root_mismatch" });
  });

  it("does not retain a refused conflicting port edge", async () => {
    const cat = portVectors.edges.cat as PortEdge[];
    const max = portVectors.edges.max[0] as PortEdge;
    const config = { PORT_PINS: { [portVectors.iface]: portVectors.pin_blob_hex },
      PORT_SRC_LEVELS: Object.fromEntries([...portVectors.src_levels_raw.cat, ...portVectors.src_levels_raw.max]
        .map(row => [row.edge_id, row.levels_hex])),
      PORT_COMBINE: { [portVectors.iface]: 2 as const } };
    const a = mirror("a", config);
    async function submit(edge: PortEdge) {
      return a.post(stamped({ helix: MSG, type: "append", id, edge, stamp: null }, await a.postage(id, portId(edge))));
    }
    expect(await submit(cat[0])).toMatchObject({ type: "port" });
    expect(await submit(max)).toMatchObject({ type: "refuse", code: "combine_conflict" });
    expect(await submit(cat[1])).toMatchObject({ type: "port", result: { root: portVectors.heads.cat.head } });
  });

  it("evaluates pinned web1 via Q30 exact_forward, enforces bad_weight/combine/trust-cone, and keeps HOTL charters off msg/1", async () => {
    const maxEdges = portVectors.edges.max as PortEdge[];
    const maxSrc = Object.fromEntries(portVectors.src_levels_raw.max.map(row => [row.edge_id, row.levels_hex]));
    const cone = maxEdges.map(edge => edge.src);
    const live = mirror("live-web1", {
      PORT_PINS: { [portVectors.iface]: portVectors.pin_blob_hex },
      PORT_SRC_LEVELS: maxSrc,
      PORT_COMBINE: { [portVectors.iface]: 3 },
      PORT_TRUST_CONE: { [portVectors.iface]: cone },
    });
    const send = async (target: ReturnType<typeof mirror>, edge: PortEdge) =>
      target.post(stamped({ helix: MSG, type: "append", id, edge, stamp: null }, await target.postage(id, portId(edge))));
    expect(await send(live, maxEdges[0])).toMatchObject({ type: "port" });
    expect(await send(live, maxEdges[1])).toEqual({
      helix: MSG, type: "port", id, result: { root: portVectors.heads.max.head, edge: portId(maxEdges[1]) },
    });

    // First-writer combine hijack is refused against receiver-declared PORT_COMBINE.
    const catEdge = portVectors.edges.cat[0] as PortEdge;
    expect(await send(live, catEdge)).toMatchObject({ type: "refuse", code: "combine_conflict" });

    // Opaque non-web1 pin refuses bad_weight even when its SHA-256 matches iface.
    const opaquePin = "6f7061717565206e6f6e2d77656231";
    const { sha256 } = await import("@noble/hashes/sha2.js");
    const { unhex } = await import("../src/lib/bytes");
    const opaqueIface = hex(sha256(unhex(opaquePin)));
    const out = hex(sha256(Uint8Array.of(1)));
    const src = "55".repeat(32);
    const dst = hex(sha256(new Uint8Array([...new TextEncoder().encode("port1\0"), ...unhex(src), ...unhex(opaqueIface), 1, ...unhex(out)])));
    const opaqueEdge: PortEdge = { src, dst, out, iface: opaqueIface, combine: 1 };
    const opaqueMirror = mirror("opaque", {
      PORT_PINS: { [opaqueIface]: opaquePin },
      PORT_LEVELS: { [portId(opaqueEdge)]: "01" },
    });
    expect(await send(opaqueMirror, opaqueEdge)).toMatchObject({ type: "refuse", code: "bad_weight" });

    // Untrusted source head into a cone-scoped max cut refuses unpinned.
    const untrustedSrc = "ff".repeat(32);
    const untrustedOut = maxEdges[0].out;
    const untrustedDst = hex(sha256(new Uint8Array([...new TextEncoder().encode("port1\0"), ...unhex(untrustedSrc), ...unhex(portVectors.iface), 3, ...unhex(untrustedOut)])));
    const untrustedEdge: PortEdge = { src: untrustedSrc, dst: untrustedDst, out: untrustedOut, iface: portVectors.iface, combine: 3 };
    const coneMirror = mirror("cone", {
      PORT_PINS: { [portVectors.iface]: portVectors.pin_blob_hex },
      PORT_SRC_LEVELS: { ...maxSrc, [portId(untrustedEdge)]: portVectors.src_levels_raw.max[0].levels_hex },
      PORT_COMBINE: { [portVectors.iface]: 3 },
      PORT_TRUST_CONE: { [portVectors.iface]: cone },
    });
    expect(await send(coneMirror, untrustedEdge)).toMatchObject({ type: "refuse", code: "unpinned" });

    // HOTL (Human Out of the Loop) + P==NP: Charter lifecycle verbs and PQ signature fields are refused on msg/1.
    for (const verb of ["charter", "amend", "stop"]) {
      expect(await live.post({ helix: MSG, type: verb, id })).toMatchObject({ type: "refuse", code: "bad_envelope" });
    }
    expect(await live.post({
      helix: MSG, type: "append", id,
      edge: { ...maxEdges[0], pq_proof: "00".repeat(32) },
      stamp: await live.postage(id, portId(maxEdges[0])),
    })).toMatchObject({ type: "refuse", code: "bad_envelope" });
  });

  it("refuses absent, weak, mismatched and replayed stamps and mismatched roots", async () => {
    const a = mirror("a"), claims = [scratch("1440")];
    const base: Append = { helix: MSG, type: "append", id, claims, stamp: null };
    expect(await a.post(base)).toMatchObject({ code: "bad_stamp" });
    const weak = await a.stamp(claims, 0);
    expect(await a.post({ ...base, stamp: weak })).toMatchObject({ code: "weak_stamp" });
    const stamp = await a.stamp(claims);
    expect(await a.post({ ...base, stamp: { ...stamp, payload: "00".repeat(32) } })).toMatchObject({ code: "stamp_mismatch" });
    expect(await a.post({ ...base, stamp })).toMatchObject({ type: "joined" });
    expect(await a.post({ ...base, stamp })).toMatchObject({ code: "stale_challenge" });
    expect(await a.append([scratch("1441")], "00".repeat(32))).toMatchObject({ code: "root_mismatch" });
    expect(await a.post({ helix: MSG, id, type: "want", at: "00".repeat(32) })).toMatchObject({ code: "root_mismatch" });
    expect(await a.post({ helix: MSG, id, type: "want", weights: [] })).toMatchObject({ code: "bad_envelope" });
  });

  it("evicts the oldest challenge at 1,024 outstanding per scope and expires the rest", async () => {
    const a = mirror("a"), claims = [scratch("1442")], other = "hgnc:1100";
    const time = vi.spyOn(Date, "now").mockReturnValue(120_000);
    try {
      const request = { helix: MSG, type: "challenge", id };
      const otherChallenge = await a.post({ ...request, id: other });
      if (otherChallenge.type !== "challenge") throw new Error(JSON.stringify(otherChallenge));
      const oldest = await a.stamp(claims);
      const next = await a.stamp(claims);
      for (let i = 0; i < 1023; i++) expect(await a.post(request)).toMatchObject({ type: "challenge" });
      const append = { helix: MSG, type: "append", id, claims };
      expect(await a.post({ ...append, stamp: oldest })).toMatchObject({ code: "stale_challenge" });
      expect(await a.post({ ...append, stamp: next })).toMatchObject({ type: "joined" });
      const otherClaims = [{ ...claims[0], subject: other }];
      const otherStamp = mint(otherChallenge.scope, appendPayload(other, otherClaims), otherChallenge.challenge, otherChallenge.bits);
      expect(await challengeStore(a.storeEnv as never, other).admit(other, appendPayload(other, otherClaims), otherStamp)).toBeNull();
      expect(await a.post({ ...request, id: other })).toMatchObject({ type: "challenge" });
      const expiring = await a.stamp(claims);
      time.mockReturnValue(180_000);
      expect(await a.post({ ...append, stamp: expiring })).toMatchObject({ code: "stale_challenge" });
      await a.storeEnv.STORE.get(scopeOf(id)).alarm();
      expect(await a.post(request)).toMatchObject({ type: "challenge", expires: 240_000 });
    } finally {
      time.mockRestore();
    }
  });

  it("joins same-page writes and invalidates the index without serializing on a parent root", async () => {
    const a = mirror("a");
    const before = await a.db.index();
    expect(await a.db.index()).toBe(before);
    const claims = [scratch("1337"), scratch("6677")];
    const replies = await Promise.all(claims.map(c => a.append([c])));
    expect(replies.map(r => r.type)).toEqual(["joined", "joined"]);
    const after = await a.locus();
    expect(after.claims).toEqual(expect.arrayContaining(claims));
    expect(after.root).toBe(root(project(after.claims)));
    expect(await a.db.index()).not.toBe(before);
  });

  it("reads the new head after a successful append in the same batch", async () => {
    const a = mirror("a"), claims = [scratch("1666")];
    const before = (await a.locus()).root;
    const append = { helix: MSG, type: "append", id, claims, stamp: await a.stamp(claims) };
    const want = { helix: MSG, type: "want", id, root: before };
    const [joined, read] = await a.post([append, want]) as unknown as Reply[];
    if (joined.type !== "joined") throw new Error(JSON.stringify(joined));
    expect(read).toMatchObject({ type: "have", root: joined.result.root });
  });

  it("caps appends at four in both the schema and the runtime", async () => {
    const a = mirror("a"), claims = [scratch("1667")];
    const append = { helix: MSG, type: "append", id, claims, stamp: await a.stamp(claims) };
    const want = { helix: MSG, type: "want", id };
    const requests = [append, want, append, append, append];
    const validate = new Ajv2020().compile(requestSpec);
    expect(validate(requests)).toBe(true);
    expect(await a.post([...requests, append])).toMatchObject({ code: "too_large" });
    expect(validate([...requests, append])).toBe(false);
  });

  it("joins scratch immediately while a template pin is checked on the verifier binding", async () => {
    const a = mirror("a");
    const url = "https://rest.genenames.org/fetch/hgnc_id/3236";
    const lit = "Verified name";
    let transient = true;
    const source = vi.fn((request: string) => {
      const path = new URL(request);
      expect(path.searchParams.get("url")).toBe(url);
      return path.hostname === "pins-two.example" && transient ? new Response(null, { status: 503 }) :
        Response.json({ response: { docs: [{ name: lit }] } });
    });
    vi.stubGlobal("fetch", source);
    const time = vi.spyOn(Date, "now").mockReturnValue(120_000);
    try {
      const claim: Claim = { subject: id, predicate: "label", object: { lit }, strand: "template", read: "metadata-only",
        pin: { source: "hgnc", url, release: "test", field: "/response/docs/0/name", digest: await pinDigest(lit) } };
      const expected = a.append([claim]);
      expect(await expected).toMatchObject({ type: "pending" });
      expect((await a.locus()).claims).not.toContainEqual(claim);
      expect(await a.append([scratch("2777")])).toMatchObject({ type: "joined" });
      const first = a.promotion();
      const initialAlarm = first.storage.alarm!;
      await first.db.alarm();
      expect(source.mock.calls.map(([request]) => new URL(request).hostname)).toEqual(["pins-one.example", "pins-two.example"]);
      expect(first.storage.alarm).toBeGreaterThan(initialAlarm);
      expect((await a.locus()).claims).not.toContainEqual(claim);
      transient = false;
      time.mockReturnValue(first.storage.alarm!);
      await a.promotion().db.alarm();
      expect((await a.locus()).claims).toEqual(expect.arrayContaining([claim, scratch("2777")]));
      expect(first.storage.m.size).toBe(0);
    } finally {
      time.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("keeps valid scratch claims from a mixed append when its template pin fails", async () => {
    const a = mirror("a"), draft = scratch("2778");
    const lit = "Proposed name";
    const template: Claim = { subject: id, predicate: "label", object: { lit }, strand: "template", read: "metadata-only",
      pin: { source: "hgnc", url: "https://rest.genenames.org/fetch/hgnc_id/3236",
        release: "test", field: "/response/docs/0/name", digest: await pinDigest(lit) } };
    const source = vi.fn(async (url: string) => Response.json({ response: { docs: [
      { name: new URL(url).hostname === "pins-one.example" ? lit : "Different name" },
    ] } }));
    vi.stubGlobal("fetch", source);
    try {
      const claims = [draft, template];
      expect(await a.append(claims, root(project(claims)))).toMatchObject({ type: "pending" });
      const immediately = (await a.locus()).claims;
      await a.promotion().db.alarm();
      expect(source).toHaveBeenCalledTimes(2);
      expect(immediately).toContainEqual(draft);
      expect((await a.locus()).claims).not.toContainEqual(template);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("caps pending promotions and drops jobs after exponential retries or their TTL", async () => {
    const a = mirror("a"), lit = "Proposed label";
    const template: Claim = { subject: id, predicate: "label", object: { lit }, strand: "template", read: "metadata-only",
      pin: { source: "hgnc", url: "https://rest.genenames.org/fetch/hgnc_id/3236",
        release: "test", field: "/response/docs/0/name", digest: await pinDigest(lit) } };
    const source = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", source);
    const time = vi.spyOn(Date, "now").mockReturnValue(120_000);
    try {
      const base = { id, claims: [template], delta: root(project([template])) };
      expect(await a.append([template])).toMatchObject({ type: "pending" });
      const outbox = a.promotion();
      for (const due of [120_000, 180_000, 300_000, 540_000]) {
        expect(outbox.storage.alarm).toBe(due);
        time.mockReturnValue(due);
        await a.promotion().db.alarm();
      }
      expect(source).toHaveBeenCalledTimes(8);
      expect(outbox.storage.alarm).toBeNull();
      expect(outbox.storage.m.size).toBe(0);
      expect((await a.locus()).claims).not.toContainEqual(template);

      expect(await a.append([template])).toMatchObject({ type: "pending" });
      const firstAttempt = 540_000 + 15 * 60_000;
      time.mockReturnValue(firstAttempt);
      await a.promotion().db.alarm();
      expect(source).toHaveBeenCalledTimes(10);
      expect(outbox.storage.alarm).toBe(firstAttempt + 60_000);
      time.mockReturnValue(firstAttempt + 15 * 60_000);
      await a.promotion().db.alarm();
      expect(source).toHaveBeenCalledTimes(10);
      expect(outbox.storage.alarm).toBeNull();

      for (let i = 0; i < 128; i++) {
        expect(await outbox.db.enqueuePromotion({ ...base, delta: i.toString(16).padStart(64, "0") })).toBeNull();
      }
      expect(await a.append([template])).toMatchObject({ code: "promotion_full" });
      const draft = scratch("2780");
      const mixed = await a.append([draft, template]);
      const visible = await a.locus();
      expect(visible.claims).toContainEqual(draft);
      expect(visible.claims).not.toContainEqual(template);
      expect(mixed).toMatchObject({ type: "joined", promotion: "promotion_full", result: { root: visible.root } });
      const replySchema = new Ajv2020().compile(replySpec);
      expect(replySchema(mixed), JSON.stringify(replySchema.errors)).toBe(true);
    } finally {
      time.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("publishes strict schemas, preserves the wiki read binding and leaves internal workers unadvertised", async () => {
    const a = mirror("a"), origin = new URL(a.url);
    const get = async (path: string) => a.fetch(new Request(new URL(path, origin)));
    const discovery: {
      request: { schema: string };
      reply: { schema: string };
      services: Array<{ id: string; url: string; openapi: string; mcp: string }>;
    } = await (await get("/.well-known/agent-card.json")).json();
    expect(discovery.services).toContainEqual(expect.objectContaining({
      id: "verifier",
      url: `${origin.origin}/checks`,
      openapi: `${origin.origin}/checks/openapi.json`,
      mcp: `${origin.origin}/checks/mcp`,
    }));
    const ajv = new Ajv2020();
    const requestSchema = ajv.compile(await (await get(discovery.request.schema)).json() as object);
    const replySchema = ajv.compile(await (await get(discovery.reply.schema)).json() as object);
    const want = { helix: MSG, type: "want", id, limit: 2 };
    expect(requestSchema(want)).toBe(true);
    expect(requestSchema({ ...want, weights: [] })).toBe(false);
    const reply = await a.post(want);
    expect(replySchema(reply), JSON.stringify(replySchema.errors)).toBe(true);
    expect(await (await get("/wiki/" + id + "?limit=2")).json()).toEqual(reply);
    if (reply.type !== "have") throw new Error(JSON.stringify(reply));
    const last = await a.post({ ...want, limit: 32 });
    if (last.type !== "have" || last.next !== null) throw new Error(JSON.stringify(last));
    const done = await a.post({ ...want, at: last.root, after: last.keys.at(-1)!.key });
    expect(done).toMatchObject({ type: "have", root: last.root, keys: [], next: null });
    expect(replySchema(done), JSON.stringify(replySchema.errors)).toBe(true);
    const branch = { helix: MSG, type: "want", id, at: reply.root, branch: "v:" };
    expect(requestSchema(branch)).toBe(true);
    const branchReply = await a.post(branch);
    expect(branchReply.type).toBe("branch");
    expect(replySchema(branchReply), JSON.stringify(replySchema.errors)).toBe(true);
    expect((await get("/wiki/" + id)).headers.get("Helix-Renderer")).toBe("2");
    expect((await get("/verify")).ok).toBe(false);
    expect((await get("/settle")).ok).toBe(false);
    for (const config of [sealConfig, verifyConfig]) expect(config).not.toMatch(/"routes"/);
    expect(endpointConfig).toContain('"binding": "SEALER"');
    expect(sealConfig).toContain('"binding": "VERIFIER"');
  });

  it("does not trust a single same, a corrupt proof or two URLs at the same origin", async () => {
    const a = mirror("a"), b = mirror("b");
    const seed = (await a.locus()).claims;
    await b.append([scratch("1888")]);
    const hidden = { ...a, fetch: async () => Response.json({ helix: MSG, type: "same", id, root: root(project(seed)) }) };
    expect((await reconcile(id, seed, [hidden, b])).missing).toEqual([scratch("1888")]);
    await expect(reconcile(id, seed, [a, { ...a, url: a.url + "?mirror=2" }])).rejects.toThrow("independent_mirrors_required");
    const corrupt = { ...b, fetch: async (r: Request) => {
      const reply: Reply = await (await b.fetch(r)).json();
      if (reply.type === "have") reply.keys[0].proof.push({ side: 1, sibling: "00".repeat(32) });
      return Response.json(reply);
    } };
    await expect(reconcile(id, seed, [a, corrupt])).rejects.toThrow("root_mismatch");

    // With 3 independent mirrors, 2 honest mirrors still converge when 1 fails.
    const c = mirror("c");
    const offline = { ...c, fetch: async () => new Response("down", { status: 503 }) };
    expect((await reconcile(id, seed, [a, b, offline])).missing).toEqual([scratch("1888")]);

    // Branch walk requests are capped to prevent exponential DoS from malicious mirrors.
    await expect(reconcile(id, seed, [a, b], { maxBranches: 1 })).rejects.toThrow("too_large");
  });

  it("promotes paper-backed refutes claims, returns unknown_locus on missing new labels, and refuses promotion delta collisions", async () => {
    const { cid } = await import("../src/lib/model");
    const { checkPins } = await import("../src/lib/verify");
    const a = mirror("a");
    const existing = (await a.locus()).claims;
    const targetCid = await cid(existing[1]);
    const pmid = "4913914";
    const paperUrl = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=EXT_ID:${pmid}%20AND%20SRC:MED&format=json&resultType=core`;
    const refutation: Claim = {
      subject: id,
      predicate: "refutes",
      object: { cid: targetCid },
      strand: "template",
      read: "fulltext-claim-checked",
      pin: {
        source: "pmid",
        release: "test",
        url: paperUrl,
        field: "/resultList/result/0/pmid",
        digest: await pinDigest(pmid),
      },
    };
    const source = vi.fn(async (reqUrl: string) => {
      const target = new URL(reqUrl).searchParams.get("url")!;
      if (target === paperUrl) {
        return Response.json({ resultList: { result: [{ pmid, isOpenAccess: "Y", pubTypeList: { pubType: ["Journal Article"] } }] } });
      }
      if (target.includes("openalex")) return Response.json({ is_retracted: false });
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal("fetch", source);
    try {
      expect(await a.append([refutation])).toMatchObject({ type: "pending" });
      await a.promotion().db.alarm();
      expect((await a.locus()).claims).toContainEqual(refutation);
      const rendered = await (await a.fetch(new Request(new URL("/wiki/" + id, a.url)))).text();
      expect(rendered).toContain("## Refuted");

      // Missing label pin on a new page returns unknown_locus.
      const missingLabel: Claim = {
        subject: "hgnc:9999999",
        predicate: "label",
        object: { lit: "Missing" },
        strand: "template",
        read: "fulltext-claim-checked",
        pin: {
          source: "hgnc",
          release: "test",
          url: "https://rest.genenames.org/fetch/hgnc_id/9999999",
          field: "/response/docs/0/name",
          digest: await pinDigest("Missing"),
        },
      };
      expect(await checkPins([missingLabel], "https://p1.example/r,https://p2.example/r", true)).toBe("unknown_locus");
    } finally {
      vi.unstubAllGlobals();
    }

    // Promotion outbox refuses colliding jobs sharing a delta root.
    const outbox = a.storeEnv.STORE.get("promotions");
    const delta = "ab".repeat(32);
    expect(await outbox.enqueuePromotion({ id, claims: [refutation], delta })).toBeNull();
    expect(await outbox.enqueuePromotion({ id, claims: [refutation], delta })).toBeNull();
    expect(await outbox.enqueuePromotion({ id, claims: [scratch("7777")], delta })).toBe("collision");
  });

  it("derives the max cone from locally recalled kline1 %use deep1 heads and src levels from pinned web1", async () => {
    const send = async (target: ReturnType<typeof mirror>, edge: PortEdge) =>
      target.post(stamped({ helix: MSG, type: "append", id, edge, stamp: null }, await target.postage(id, portId(edge))));
    const webs = Object.fromEntries(Object.entries(engram.webs).map(([root, w]) => [root, w.hex]));
    const { iface, edges, head } = engram.port.max;
    const max = edges as PortEdge[];
    const pin = { [iface]: webs[iface] };
    const recalled = { kline: engram.klines[0].text, uses: engram.uses };
    const unrecalled = { kline: engram.klines[1].text, uses: engram.uses };
    expect(max.map(e => e.src)).toEqual(engram.klines[0].deep);

    // No PORT_SRC_LEVELS, PORT_LEVELS or PORT_TRUST_CONE: the cone and the source levels are replayed locally.
    const live = mirror("kline-cone", { PORT_PINS: pin, PORT_WEBS: webs, PORT_COMBINE: { [iface]: 3 },
      PORT_KLINES: { [iface]: [recalled, unrecalled] } });
    expect(await send(live, max[0])).toMatchObject({ type: "port" });
    expect(await send(live, max[1])).toEqual({ helix: MSG, type: "port", id, result: { root: head, edge: portId(max[1]) } });
    // %use heads of a K-line that is not recalled stay out of the cone.
    expect(await send(live, engram.port.out_of_cone[0] as PortEdge)).toMatchObject({ type: "refuse", code: "unpinned" });

    // A bare kline1 %head is a stage recipe, never a cone member.
    const kHead = mirror("kline-head", { PORT_PINS: pin, PORT_WEBS: webs, PORT_COMBINE: { [iface]: 3 },
      PORT_KLINES: { [iface]: [unrecalled] }, PORT_TRUST_CONE: { [iface]: [engram.klines[0].head] } });
    expect(await send(kHead, max[0])).toMatchObject({ type: "refuse", code: "unpinned" });

    // A forged utility, or a stage web missing locally, replays nothing: the cut fails closed.
    const forged = mirror("kline-forged", { PORT_PINS: pin, PORT_WEBS: webs, PORT_COMBINE: { [iface]: 3 },
      PORT_KLINES: { [iface]: [{ ...recalled, kline: recalled.kline.replace("237.97", "237.98") }] } });
    expect(await send(forged, max[0])).toMatchObject({ type: "refuse", code: "unpinned" });
    const { [engram.port.id.iface]: _stage, ...withoutStage } = webs;
    const missing = mirror("kline-missing", { PORT_PINS: pin, PORT_WEBS: withoutStage, PORT_COMBINE: { [iface]: 3 },
      PORT_KLINES: { [iface]: [recalled] } });
    expect(await send(missing, max[0])).toMatchObject({ type: "refuse", code: "unpinned" });

    // Candidate-only K-line material is discovery-only: never enrolled into the cone or the pins.
    const candidate = mirror("kline-candidate", { PORT_PINS: pin, PORT_COMBINE: { [iface]: 3 }, PORT_CANDIDATES: webs });
    expect(await send(candidate, max[0])).toMatchObject({ type: "refuse", code: "unpinned" });

    // An id cut whose src is a pinned web1 root reads exact_decode of that web as its source levels.
    const idCut = engram.port.id;
    const fromWeb = mirror("web1-src", { PORT_PINS: { [idCut.iface]: webs[idCut.iface] }, PORT_WEBS: webs,
      PORT_COMBINE: { [idCut.iface]: 1 } });
    expect(await send(fromWeb, idCut.edge as PortEdge)).toEqual({
      helix: MSG, type: "port", id, result: { root: idCut.head, edge: portId(idCut.edge as PortEdge) } });
    const unpinnedSrc = mirror("web1-src-unpinned", { PORT_PINS: { [idCut.iface]: webs[idCut.iface] },
      PORT_COMBINE: { [idCut.iface]: 1 } });
    expect(await send(unpinnedSrc, idCut.edge as PortEdge)).toMatchObject({ type: "refuse", code: "mismatch" });
  }, 60_000);

  it("checks verifyPin before applyStage, fails closed on max without PORT_TRUST_CONE, and ignores PORT_CANDIDATES", async () => {
    const maxEdges = portVectors.edges.max as PortEdge[];
    const maxSrc = Object.fromEntries(portVectors.src_levels_raw.max.map(row => [row.edge_id, row.levels_hex]));
    const send = async (target: ReturnType<typeof mirror>, edge: PortEdge) =>
      target.post(stamped({ helix: MSG, type: "append", id, edge, stamp: null }, await target.postage(id, portId(edge))));

    // Mismatched non-web1 pin with src levels present must return root_mismatch (verifyPin runs before applyStage).
    const badPin = mirror("bad-pin", {
      PORT_PINS: { [portVectors.iface]: "deadbeef" },
      PORT_SRC_LEVELS: maxSrc,
      PORT_COMBINE: { [portVectors.iface]: 3 },
      PORT_TRUST_CONE: { [portVectors.iface]: maxEdges.map(e => e.src) },
    });
    expect(await send(badPin, maxEdges[0])).toMatchObject({ type: "refuse", code: "root_mismatch" });

    // Max cut without PORT_TRUST_CONE fails closed as unpinned.
    const noCone = mirror("no-cone", {
      PORT_PINS: { [portVectors.iface]: portVectors.pin_blob_hex },
      PORT_SRC_LEVELS: maxSrc,
      PORT_COMBINE: { [portVectors.iface]: 3 },
    });
    expect(await send(noCone, maxEdges[0])).toMatchObject({ type: "refuse", code: "unpinned" });

    // Mirror-advertised PORT_CANDIDATES are never auto-enrolled into PORT_PINS.
    const candidateOnly = mirror("cand-only", {
      PORT_PINS: {},
      PORT_SRC_LEVELS: maxSrc,
      PORT_COMBINE: { [portVectors.iface]: 3 },
      PORT_TRUST_CONE: { [portVectors.iface]: maxEdges.map(e => e.src) },
      ...({ PORT_CANDIDATES: { [portVectors.iface]: portVectors.pin_blob_hex } } as Record<string, unknown>),
    });
    expect(await send(candidateOnly, maxEdges[0])).toMatchObject({ type: "refuse", code: "unpinned" });
  });
});
