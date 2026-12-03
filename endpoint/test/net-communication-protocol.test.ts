/// <reference types="node" />

import { describe, expect, it, vi } from "vitest";
import Ajv2020 from "ajv/dist/2020";
import requestSpec from "../src/msg-request.schema.json";
import { spawnSync } from "node:child_process";
import { URL as NodeURL } from "node:url";
import endpoint from "../src/endpoint";
import sealer from "../src/sealer";
import verifier from "../src/verifier";
import { challengeStore, scopeOf, Store } from "../src/store";
import { appendPayload, project } from "../src/lib/claim-git";
import { EMPTY, eid, root, step, vid } from "../src/lib/git";
import { mint } from "../src/lib/bit";
import type { Claim, Locus } from "../src/lib/model";
import { pinDigest } from "../src/lib/pins";
import { reconcile } from "../src/mirror";
import { MSG, stamped, type Append, type Reply, type Want } from "../src/msg";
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
  async get(k: string | string[]) {
    if (Array.isArray(k)) return new Map(k.filter((x) => this.m.has(x)).map((x) => [x, structuredClone(this.m.get(x))]));
    return structuredClone(this.m.get(k));
  }
  async put(k: string | Record<string, unknown>, v?: unknown) {
    if (typeof k === "string") this.m.set(k, structuredClone(v));
    else for (const [a, b] of Object.entries(k)) this.m.set(a, structuredClone(b));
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
}

const id = "hgnc:3236";
const scratch = (lit: string): Claim => ({ subject: id, predicate: "length", object: { lit },
  strand: "scratch", pin: null, read: "unread" });

function mirror(name: string) {
  const storage = new FakeStorage();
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
  const sealerEnv = { ...storeEnv,
    VERIFIER: { fetch: (url: string, init: RequestInit) => verifier.fetch(new Request(url, init), verifyEnv as never) },
  };
  const env = { ...storeEnv,
    SEALER: { fetch: (url: string, init: RequestInit) => sealer.fetch(new Request(url, init), storeEnv as never) },
  };
  const promotion = (claims: Claim[]) => {
    const row = shards.get("promotion:" + root(project(claims)));
    if (!row || row.storage.alarm === null) throw new Error("promotion alarm not persisted");
    return { db: new Store({ storage: row.storage } as never, sealerEnv as never), storage: row.storage };
  };
  const url = "https://" + name + ".example/msg";
  const fetch = (request: Request) => endpoint.fetch(request, env as never);
  const post = async (message: string | object): Promise<Reply> => (await fetch(new Request(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: typeof message === "string" ? message : JSON.stringify(message),
  }))).json();
  async function stamp(claims: Claim[], bits?: number) {
    const reply = await post({ helix: MSG, type: "challenge", id });
    if (reply.type !== "challenge") throw new Error(JSON.stringify(reply));
    return mint(reply.scope, appendPayload(id, claims), reply.challenge, bits ?? reply.bits);
  }
  async function append(claims: Claim[], delta?: string): Promise<Reply> {
    const message: Append = { helix: MSG, type: "append", id, claims, stamp: null, ...(delta && { delta }) };
    return post(stamped(message, await stamp(claims)));
  }
  return { append, fetch, post, stamp, storage, db, url, promotion, storeEnv,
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
      expect(await challengeStore(a.storeEnv as never, other).admit(other, otherClaims, otherStamp)).toBeNull();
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
    try {
      const claim: Claim = { subject: id, predicate: "label", object: { lit }, strand: "template", read: "metadata-only",
        pin: { source: "hgnc", url, release: "test", field: "/response/docs/0/name", digest: await pinDigest(lit) } };
      const expected = a.append([claim]);
      expect(await expected).toMatchObject({ type: "pending" });
      expect((await a.locus()).claims).not.toContainEqual(claim);
      expect(await a.append([scratch("2777")])).toMatchObject({ type: "joined" });
      const first = a.promotion([claim]);
      const initialAlarm = first.storage.alarm!;
      await first.db.alarm();
      expect(source.mock.calls.map(([request]) => new URL(request).hostname)).toEqual(["pins-one.example", "pins-two.example"]);
      expect(first.storage.alarm).toBeGreaterThan(initialAlarm);
      expect((await a.locus()).claims).not.toContainEqual(claim);
      transient = false;
      await a.promotion([claim]).db.alarm();
      expect((await a.locus()).claims).toEqual(expect.arrayContaining([claim, scratch("2777")]));
      expect(first.storage.m.size).toBe(0);
    } finally {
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
      await a.promotion([template]).db.alarm();
      expect(source).toHaveBeenCalledTimes(2);
      expect(immediately).toContainEqual(draft);
      expect((await a.locus()).claims).not.toContainEqual(template);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("publishes strict schemas, preserves the wiki read binding and leaves internal workers unadvertised", async () => {
    const a = mirror("a"), origin = new URL(a.url);
    const get = async (path: string) => a.fetch(new Request(new URL(path, origin)));
    const discovery: { request: { schema: string }; reply: { schema: string } } = await (await get("/.well-known/agent-card.json")).json();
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
  });
});
