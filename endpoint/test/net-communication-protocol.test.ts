// [test]NET-communication-protocol (WET-169): msg/1 end to end over the endpoint's own
// handler, with the real Store on an in-memory storage, the HTTP routes, and the A2A binding.
import { describe, expect, it, vi } from "vitest";
import Ajv2020 from "ajv/dist/2020";
import { a2a, msgOf } from "../src/a2a";
import { MAX_CLAIMS_PER_REPLY, MAX_EDITS, MSG, answerWant, parseMsg, speak, type Deps } from "../src/msg";
import { cid, foldRoot, rootEmpty, rootOf, type Claim, type Locus } from "../src/lib/model";
import { b64url } from "../src/lib/bytes";
import { signObject, verifyObject } from "../src/lib/crypto";
import { b64json, unb64json, type Offer, type SettleResponse } from "../src/lib/x402";
import type { Json } from "../src/lib/jcs";
import sealConfig from "../wrangler.sealer.jsonc?raw";
import verifyConfig from "../wrangler.verifier.jsonc?raw";
import endpointConfig from "../wrangler.jsonc?raw";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    constructor(ctx: unknown) {
      this.ctx = ctx;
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

const ORIGIN = "https://getwetware.xyz";

async function net(overrides: Record<string, unknown> = {}) {
  const { Store } = await import("../src/store");
  const { default: handler } = await import("../src/endpoint");
  const storage = new FakeStorage();
  const db = new (Store as unknown as new (ctx: unknown) => InstanceType<typeof Store>)({ storage });
  const binding = { idFromName: () => "genome", get: () => db };
  const env = { STORE: binding, HELIX_SK: "", HELIX_KEY: "", ...overrides };
  const fetch = (r: Request) => handler.fetch(r, env as never);
  const post = async (body: unknown) =>
    (await fetch(new Request(`${ORIGIN}/msg`, { method: "POST", body: JSON.stringify(body) }))).json() as Promise<any>;
  return { binding, db, fetch, post, storage };
}

async function keypair() {
  const { publicKey, privateKey } = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as CryptoKeyPair;
  return {
    privateKey,
    key: b64url(new Uint8Array(await crypto.subtle.exportKey("raw", publicKey) as ArrayBuffer)),
    seed: b64url(new Uint8Array(await crypto.subtle.exportKey("pkcs8", privateKey) as ArrayBuffer).slice(-32)),
  };
}

async function pay(offer: Offer, editor: Awaited<ReturnType<typeof keypair>>, append: Claim[]) {
  const info = offer.extensions["helix-page"].info;
  const { id, parent, nonce, expires } = info;
  const key = crypto.randomUUID();
  const rna = { id, parent, nonce, expires, key, editor: editor.key, append };
  return {
    x402Version: 2, resource: offer.resource, accepted: offer.accepts[0],
    payload: { rna, sig: await signObject(editor.privateKey, rna as unknown as Json) },
    extensions: {
      "helix-page": { info: { ...info, key } },
      "payment-identifier": { info: { required: true, id: key } },
    },
  };
}

describe("store and worker boundaries", () => {
  it("sweeps legacy offers and spent nonces across bounded alarm invocations", async () => {
    const { db, storage } = await net();
    await db.init();
    const expired = "2000-01-01T00:00:00Z";
    const future = "2099-01-01T00:00:00Z";
    for (let i = 0; i < 129; i++) storage.m.set(`offer:${String(i).padStart(3, "0")}`, { expires: expired });
    storage.m.set("spent:old", expired);
    storage.m.set("spent:live", future);
    const list = vi.spyOn(storage, "list");
    await db.alarm();
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ prefix: "offer:", limit: 128 }));
    expect(storage.m.has("offer:128")).toBe(true);
    expect(storage.alarm).toBeLessThan(Date.now() + 1_000);
    await db.alarm();
    await db.alarm();
    expect([...storage.m.keys()].filter((k) => /^(offer|spent):/.test(k))).toEqual(["spent:live"]);
    expect(storage.alarm).toBe(Date.parse(future) + 1000);
  });

  it("reuses the built index until settle changes the genome", async () => {
    const { db, storage } = await net();
    const id = "hgnc:3236";
    const locus = (await db.locus(id))!;
    const original = await db.index();
    const read = vi.spyOn(storage, "get");
    expect(await db.index()).toBe(original);
    expect(read).not.toHaveBeenCalled();
    const claim: Claim = { subject: id, predicate: "length", object: { lit: "42" }, strand: "scratch", pin: null, read: "unread" };
    const root = await foldRoot(locus.root, claim);
    const at = new Date().toISOString();
    expect(await db.settle({
      id, parent: locus.root, nonce: "new", expires: new Date(Date.now() + 60_000).toISOString(), key: "key",
      editor: "editor", verifier: "verifier", sealer: "sealer", rnaDigest: "rna", append: [claim],
      receipt: { id, root, rna: "rna", editor: "editor", verifier: "verifier", sealer: "sealer", at }, response: {},
    })).toMatchObject({ state: "sealed" });
    expect(await db.index()).toContain(`root:${root}|claims:${locus.claims.length + 1}`);
  });

  it("reconstructs offers without writing a Store row and rejects a modified echo", async () => {
    const [endpoint, editor] = await Promise.all([keypair(), keypair()]);
    const verify = vi.fn(async (_: string, init: RequestInit) => {
      const request = JSON.parse(init.body as string);
      return Response.json({ isValid: false, invalidReason: "stale_parent", observed: request.offer });
    });
    const { fetch, storage } = await net({ HELIX_SK: endpoint.seed, HELIX_KEY: endpoint.key, VERIFIER: { fetch: verify } });
    const url = `${ORIGIN}/wiki/hgnc:3236`;
    const first = await fetch(new Request(url, { method: "POST" }));
    expect(first.status).toBe(402);
    const offer = await first.json() as Offer;
    const submit = async (p: Awaited<ReturnType<typeof pay>>) =>
      fetch(new Request(url, { method: "POST", headers: { "PAYMENT-SIGNATURE": b64json(p as unknown as Json) } }));
    const payment = await pay(offer, editor, []);
    const replacement = await (await submit(payment)).json() as Offer;
    expect(JSON.parse(verify.mock.calls[0][1].body as string).offer).toEqual(offer);
    expect(replacement.error).toBe("stale_parent");
    await submit(await pay(replacement, editor, []));
    expect(JSON.parse(verify.mock.calls[1][1].body as string).offer).toEqual(replacement);
    payment.extensions["helix-page"].info.count += 1;
    expect(await (await submit(payment)).json()).toMatchObject({ error: "expired" });
    expect(verify).toHaveBeenCalledTimes(2);
    expect([...storage.m.keys()].some((k) => k.startsWith("offer:"))).toBe(false);
  });

  it("exposes verifier and sealer only through endpoint service bindings", async () => {
    const parseConfig = (raw: string) => JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ""));
    const workers = [parseConfig(verifyConfig), parseConfig(sealConfig)];
    const route = parseConfig(endpointConfig);
    for (const worker of workers) {
      expect(worker).toMatchObject({ workers_dev: false, preview_urls: false });
      expect(worker.routes).toBeUndefined();
      expect(worker.route).toBeUndefined();
      expect(route.services).toContainEqual(expect.objectContaining({ service: worker.name }));
    }
    const { fetch } = await net();
    const card = await (await fetch(new Request(`${ORIGIN}/.well-known/agent-card.json`))).json() as { skills: { id: string }[] };
    expect(card.skills.map(({ id }) => id)).not.toContain("verify");
    expect(card.skills.map(({ id }) => id)).not.toContain("seal");
  });
});

async function prefixRoots(claims: Claim[]): Promise<string[]> {
  const roots = [await rootEmpty()];
  for (const c of claims) roots.push(await foldRoot(roots.at(-1)!, c));
  return roots;
}

async function fold(from: string, claims: Claim[]): Promise<string> {
  let r = from;
  for (const c of claims) r = await foldRoot(r, c);
  return r;
}

describe("[test]NET-communication-protocol: msg/1 laws", () => {
  it("answers want from every prefix with a delta that folds onto it", async () => {
    const { db, post } = await net();
    const locus = (await db.locus("hgnc:3236")) as Locus;
    const roots = await prefixRoots(locus.claims);
    for (let k = 0; k < roots.length; k++) {
      const r = await post({ helix: MSG, type: "want", id: "hgnc:3236", have: roots[k] });
      if (k === locus.claims.length) {
        expect(r).toEqual({ helix: MSG, type: "same", id: "hgnc:3236", root: locus.root, count: k });
        continue;
      }
      expect(r.type).toBe("have");
      expect(r.from).toBe(roots[k]);
      expect(r.claims).toHaveLength(locus.claims.length - k);
      expect(await fold(r.from, r.claims)).toBe(locus.root);
    }
  });

  it("composes deltas: have(p->q) then have(q->w) equals have(p->w)", async () => {
    const { db } = await net();
    const locus = (await db.locus("hgnc:3236")) as Locus;
    const roots = await prefixRoots(locus.claims);
    const pq = (await answerWant("hgnc:3236", locus, roots[0], roots[1])) as any;
    const qw = (await answerWant("hgnc:3236", locus, roots[1])) as any;
    const pw = (await answerWant("hgnc:3236", locus, roots[0])) as any;
    expect([...pq.claims, ...qw.claims]).toEqual(pw.claims);
    expect(await fold(await fold(roots[0], pq.claims), qw.claims)).toBe(pw.root);
  });

  it("binds a read to a revision with at, and refuses a root that is not a prefix", async () => {
    const { db, post } = await net();
    const locus = (await db.locus("uniprot:P00533")) as Locus;
    const roots = await prefixRoots(locus.claims);
    const at1 = await post({ helix: MSG, type: "want", id: "uniprot:P00533", at: roots[1] });
    expect(at1).toMatchObject({ type: "have", root: roots[1], count: 1, claims: locus.claims.slice(0, 1) });
    const bad = await post({ helix: MSG, type: "want", id: "uniprot:P00533", have: "0".repeat(64) });
    expect(bad).toEqual({ helix: MSG, type: "refuse", id: "uniprot:P00533", code: "unknown_root" });
    const back = await post({ helix: MSG, type: "want", id: "uniprot:P00533", have: roots[2], at: roots[1] });
    expect(back.code).toBe("unknown_root");
  });

  it("refuses, never guesses: version, id, unknown page, empty and oversized batches", async () => {
    const { post } = await net();
    expect((await post({ helix: "msg/0", type: "want", id: "hgnc:3236" })).code).toBe("bad_version");
    expect((await post({ helix: MSG, type: "want", id: "aa:1" })).code).toBe("bad_id");
    expect((await post({ helix: MSG, type: "want", id: "hgnc:1" })).code).toBe("unknown_locus");
    expect((await post({ helix: MSG, type: "gossip", id: "hgnc:3236" })).code).toBe("bad_envelope");
    expect((await post([])).code).toBe("empty");
    expect((await post(Array(33).fill({ helix: MSG, type: "want", id: "hgnc:3236" }))).code).toBe("too_large");
    expect(parseMsg({ helix: MSG, type: "want", id: "hgnc:3236", have: "xyz" })).toMatchObject({ code: "unknown_root" });
  });

  it("answers a batch in order", async () => {
    const { post } = await net();
    const r = await post([
      { helix: MSG, type: "want", id: "hgnc:3236" },
      { helix: MSG, type: "want", id: "hgnc:1" },
      { helix: MSG, type: "want", id: "pdb:1M17" },
    ]);
    expect(r.map((x: any) => x.type)).toEqual(["have", "refuse", "refuse"]);
    expect(r[0].id).toBe("hgnc:3236");
  });

  it("refuses unknown keys, invalid limits, and an edit batch over budget before applying it", async () => {
    const { post, storage } = await net();
    const base = { helix: MSG, id: "hgnc:3236" };
    expect(await post({ ...base, type: "want", from: await rootEmpty() })).toMatchObject({ code: "bad_envelope" });
    expect(await post({ ...base, type: "edit", unexpected: true })).toMatchObject({ code: "bad_envelope" });
    for (const limit of [0, 1.5, MAX_CLAIMS_PER_REPLY + 1]) {
      expect(await post({ ...base, type: "want", limit })).toMatchObject({ code: "bad_envelope" });
    }
    expect(await post(Array(MAX_EDITS + 1).fill({ ...base, type: "edit" }))).toMatchObject({ code: "too_large" });
    expect(storage.m.size).toBe(0);
  });

  it("caps a default want page even when no explicit limit is supplied", async () => {
    const claim: Claim = {
      subject: "hgnc:3236", predicate: "length", object: { lit: "42" }, strand: "scratch", pin: null, read: "unread",
    };
    const claims = Array.from({ length: MAX_CLAIMS_PER_REPLY + 1 }, (_, i) => ({ ...claim, object: { lit: String(i + 1) } }));
    const roots = await prefixRoots(claims);
    const locus = { root: roots.at(-1)!, claims };
    const first = await answerWant(claim.subject, locus);
    expect(first).toMatchObject({
      type: "have", root: roots[MAX_CLAIMS_PER_REPLY], count: MAX_CLAIMS_PER_REPLY, more: true, at: locus.root,
    });
    expect(first.type === "have" && first.claims.length).toBe(MAX_CLAIMS_PER_REPLY);
    expect(await answerWant(claim.subject, locus, first.type === "have" ? first.root : undefined, locus.root)).toMatchObject({
      type: "have", claims: claims.slice(MAX_CLAIMS_PER_REPLY), more: false, root: locus.root,
    });
  });
});

describe("[test]NET-communication-protocol: bindings", () => {
  it("advertises renderer 2 on Markdown that keeps a stronger refutation undisputed", async () => {
    const { db, fetch, storage } = await net();
    const id = "hgnc:3236";
    const locus = (await db.locus(id))!;
    const fact = locus.claims.find((claim) => claim.predicate === "label")!;
    const first = { ...fact, predicate: "refutes", object: { cid: await cid(fact) } };
    const weaker: Claim = { ...first, object: { cid: await cid(first) }, read: "abstract-read" };
    const claims = [fact, first, weaker];
    const root = await rootOf(claims);
    storage.m.set(`locus:${id}`, { root, claims });
    const response = await fetch(new Request(`${ORIGIN}/wiki/${id}`));
    expect(response.headers.get("Helix-Root")).toBe(root);
    expect(response.headers.get("Helix-Renderer")).toBe("2");
    expect(response.headers.get("Content-Type")).toMatch(/^text\/markdown/);
    const markdown = await response.text();
    expect(markdown).toContain("## Refuted");
    expect(markdown).not.toContain("## Disputed");
  });

  it("GET /wiki/{id}?have= is the same answer as POST /msg want", async () => {
    const { db, fetch, post } = await net();
    const locus = (await db.locus("hgnc:3236")) as Locus;
    const roots = await prefixRoots(locus.claims);
    const res = await fetch(new Request(`${ORIGIN}/wiki/hgnc:3236?have=${roots[1]}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("Helix-Root")).toBe(locus.root);
    expect(await res.json()).toEqual(await post({ helix: MSG, type: "want", id: "hgnc:3236", have: roots[1] }));
    const same = await fetch(new Request(`${ORIGIN}/wiki/hgnc:3236?have=${locus.root}`));
    expect(((await same.json()) as any).type).toBe("same");
    expect((await fetch(new Request(`${ORIGIN}/wiki/hgnc:3236?have=${"1".repeat(64)}`))).status).toBe(409);
    expect((await fetch(new Request(`${ORIGIN}/wiki/hgnc:9?at=${locus.root}`))).status).toBe(404);
  });

  it("a same reply is smaller than the full locus it replaces", async () => {
    const { db, post } = await net();
    const locus = (await db.locus("hgnc:3236")) as Locus;
    const same = await post({ helix: MSG, type: "want", id: "hgnc:3236", have: locus.root });
    expect(JSON.stringify(same).length * 3).toBeLessThan(JSON.stringify(locus).length);
  });

  it("answers a current root without hashing any claims or the empty root", async () => {
    const { db } = await net();
    const locus = (await db.locus("hgnc:3236"))!;
    const digest = vi.spyOn(crypto.subtle, "digest");
    try {
      expect(await answerWant("hgnc:3236", locus, locus.root, locus.root)).toMatchObject({ type: "same" });
      expect(digest).not.toHaveBeenCalled();
    } finally {
      digest.mockRestore();
    }
  });

  it("A2A: a msg/1 data part is answered by /msg, the reply as the data part", async () => {
    const { db, fetch } = await net();
    const locus = (await db.locus("hgnc:3236")) as Locus;
    const msg = {
      messageId: "m1", role: "ROLE_USER", contextId: "c1",
      parts: [{ data: { helix: MSG, type: "want", id: "hgnc:3236", have: locus.root } }],
    };
    expect(msgOf(msg)).toEqual(msg.parts[0].data);
    const req = new Request(`${ORIGIN}/a2a`, {
      method: "POST",
      headers: { "content-type": "application/json", "A2A-Version": "1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: { message: msg } }),
    });
    const res = (await (await fetch(req)).json()) as any;
    const reply = res.result.message;
    expect(reply.contextId).toBe("c1");
    expect(reply.parts[0]).toEqual({
      data: { helix: MSG, type: "same", id: "hgnc:3236", root: locus.root, count: locus.claims.length },
      mediaType: "application/json",
    });
  });

  it("edit without payment returns the offer; with one, the delta from its parent", async () => {
    const { db } = await net();
    const locus = (await db.locus("hgnc:3236")) as Locus;
    const roots = await prefixRoots(locus.claims);
    const offer = {
      x402Version: 2,
      extensions: { "helix-page": { info: { id: "hgnc:3236", parent: roots[2], count: 2, nonce: "n".repeat(64), expires: "2099-01-01T00:00:00Z" } } },
    } as Offer;
    const settle: SettleResponse = { success: true, transaction: locus.root, network: "helix:2", payer: "editor" };
    const offerFn = vi.fn(async () => offer);
    const edit = vi.fn(async (_: string, _payment: Json) => ({ locus, settle }));
    const deps: Deps = {
      locus: (id) => db.locus(id),
      offer: offerFn,
      edit,
    };
    const call = (body: unknown) =>
      speak(new Request(`${ORIGIN}/msg`, { method: "POST", body: JSON.stringify(body) }), deps).then((r) => r.json() as Promise<any>);
    const o = await call({ helix: MSG, type: "edit", id: "hgnc:3236" });
    expect(o).toMatchObject({ type: "offer", parent: roots[2], count: 2, x402: offer });
    expect(offerFn).toHaveBeenCalledWith("hgnc:3236");
    const payment = { payload: { rna: { parent: roots[2] }, sig: "s" } };
    const h = await call({ helix: MSG, type: "edit", id: "hgnc:3236", payment });
    expect(h).toMatchObject({ type: "have", from: roots[2], root: locus.root, claims: locus.claims.slice(2) });
    expect(edit).toHaveBeenCalledWith("hgnc:3236", payment);
    expect(h.settle).toEqual(settle);
    expect((await call({ helix: MSG, type: "edit", id: "hgnc:3236", payment: 7 })).code).toBe("bad_envelope");
    const wrapped = btoa(JSON.stringify(payment)).replace(/(.{20})/g, "$1\n");
    const w = await call([{ helix: MSG, type: "edit", id: "hgnc:3236", payment: wrapped }, { helix: MSG, type: "want", id: "hgnc:3236" }]);
    expect(w.map((x: any) => x.type)).toEqual(["have", "have"]);
    const large = { ...payment, fixture: "α".repeat(66_000) };
    expect(await call({ helix: MSG, type: "edit", id: "hgnc:3236", payment: large })).toMatchObject({ type: "have", settle });
    expect(edit).toHaveBeenLastCalledWith("hgnc:3236", large);
    expect(await call({
      helix: MSG, type: "edit", id: "hgnc:3236", payment: { payload: { rna: { parent: "0".repeat(64) } } },
    })).toMatchObject({ type: "refuse", code: "unknown_root" });
  });

  it("a refused signed edit answers refuse with the flow's code", async () => {
    const { db } = await net();
    const offer = vi.fn();
    const deps: Deps = {
      locus: (id) => db.locus(id),
      offer,
      edit: async () => ({ code: "stale_parent" }),
    };
    const r = await speak(
      new Request(`${ORIGIN}/msg`, { method: "POST", body: JSON.stringify({ helix: MSG, type: "edit", id: "hgnc:3236", payment: { payload: { rna: {} } } }) }),
      deps,
    ).then((x) => x.json() as Promise<any>);
    expect(r).toEqual({ helix: MSG, type: "refuse", id: "hgnc:3236", code: "stale_parent" });
    expect(offer).not.toHaveBeenCalled();
  });

  it("settles through both bound workers and returns the signed receipt on /msg, /a2a and /wiki", async () => {
    const [endpoint, verifier, sealer, editor] = await Promise.all([keypair(), keypair(), keypair(), keypair()]);
    const { default: verify } = await import("../src/verifier");
    const { default: seal } = await import("../src/sealer");
    const verifyFetch = vi.fn((url: string, init: RequestInit) =>
      verify.fetch(new Request(url, init), { STORE: binding as never, HELIX_SK: verifier.seed, HELIX_KEY: verifier.key })
    );
    const sealFetch = vi.fn((url: string, init: RequestInit) =>
      seal.fetch(new Request(url, init), { STORE: binding as never, HELIX_SK: sealer.seed, HELIX_KEY: sealer.key })
    );
    const { binding, db, storage, fetch, post } = await net({
      HELIX_SK: endpoint.seed, HELIX_KEY: endpoint.key, VERIFIER: { fetch: verifyFetch }, SEALER: { fetch: sealFetch },
    });
    await db.init();
    storage.m.set("roles", { endpoint: [endpoint.key], verifier: [verifier.key], sealer: [sealer.key], reader: [], oracle: [] });
    const id = "hgnc:3236";
    const edit = { helix: MSG, type: "edit", id };
    const offer = (await post(edit)).x402 as Offer;
    const claim: Claim = { subject: id, predicate: "length", object: { lit: "42" }, strand: "scratch", pin: null, read: "unread" };
    const payment = await pay(offer, editor, [claim]);
    const { parent } = payment.payload.rna;
    const root = await foldRoot(parent, claim);
    const settled = await post({ ...edit, payment });
    expect(settled).toMatchObject({ type: "have", from: parent, root, claims: [claim], settle: { success: true, transaction: root } });
    const { receipt, sig } = settled.settle.extensions["helix-receipt"].info;
    expect(await verifyObject(sealer.key, sig, receipt)).toBe(true);
    const wiki = await fetch(new Request(`${ORIGIN}/wiki/${id}`, {
      method: "POST", headers: { "PAYMENT-SIGNATURE": b64json(payment as unknown as Json) },
    }));
    expect(unb64json(wiki.headers.get("PAYMENT-RESPONSE")!)).toEqual(settled.settle);
    const a2a = await fetch(new Request(`${ORIGIN}/a2a`, {
      method: "POST", headers: { "A2A-Version": "1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: {
        message: { parts: [{ data: [{ ...edit, payment }, { helix: MSG, type: "want", id, have: root }] }] },
      } }),
    }));
    const batch = (await a2a.json() as any).result.message.parts[0].data;
    expect(batch).toEqual([settled, expect.objectContaining({ type: "same", root })]);
    expect(verifyFetch).toHaveBeenCalledTimes(1);
    expect(sealFetch).toHaveBeenCalledTimes(1);
    expect((await db.locus(id))?.root).toBe(root);
    expect(await post({ ...edit, payment: await pay(offer, editor, [{ ...claim, object: { lit: "43" } }]) }))
      .toMatchObject({ type: "refuse", code: "stale_parent" });
    expect([...storage.m.keys()].some((k) => k.startsWith("offer:"))).toBe(false);
  });

  it("A2A: an unsupported msg version is refused, not read", async () => {
    const { fetch } = await net();
    const msg = { messageId: "m2", role: "ROLE_USER", parts: [{ data: { helix: "msg/2", type: "want", id: "hgnc:3236" } }] };
    const req = new Request(`${ORIGIN}/a2a`, {
      method: "POST",
      headers: { "content-type": "application/json", "A2A-Version": "1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "SendMessage", params: { message: msg } }),
    });
    const res = (await (await fetch(req)).json()) as any;
    expect(res.result.message.parts[0].data).toMatchObject({ type: "refuse", code: "bad_version" });
  });

  it("A2A: a msg/1 part is answered even after an unsupported msg part", () => {
    const want = { helix: MSG, type: "want", id: "hgnc:3236" };
    expect(msgOf({ parts: [{ data: { helix: "msg/2", type: "want", id: "hgnc:3236" } }, { data: want }] })).toEqual(want);
  });

  it("the agent card advertises the speak skill", async () => {
    const { fetch } = await net();
    const card = (await (await fetch(new Request(`${ORIGIN}/.well-known/agent-card.json`))).json()) as any;
    expect(card.skills.map((s: any) => s.id)).toContain("speak");
  });

  it("a deterministic HTTP client discovers schemas and folds paged claims without A2A", async () => {
    const { db, fetch } = await net();
    const id = "hgnc:3236";
    const locus = (await db.locus(id))!;
    const target = await foldRoot(await foldRoot(await rootEmpty(), locus.claims[0]), locus.claims[1]);
    const discover = await (await fetch(new Request(`${ORIGIN}/msg`))).json() as any;
    const card = await (await fetch(new Request(`${ORIGIN}/.well-known/agent-card.json`))).json() as any;
    expect(card.capabilities.extensions[0].params).toEqual(discover);
    const schemas = await Promise.all([discover.request.schema, discover.reply.schema].map(async (url) => {
      const response = await fetch(new Request(url));
      expect(response.headers.get("content-type")).toBe("application/schema+json");
      return response.json() as Promise<any>;
    }));
    for (const [schema, variants] of [[schemas[0], ["want", "edit"]], [schemas[1], ["have", "same", "refuse", "offer"]]] as const) {
      expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
      for (const variant of variants) expect(schema.$defs[variant].additionalProperties).toBe(false);
    }
    expect(schemas[0].$defs.want.properties.limit.maximum).toBe(MAX_CLAIMS_PER_REPLY);
    expect(schemas[0].oneOf[1].maxContains).toBe(MAX_EDITS);
    const ajv = new Ajv2020({ validateFormats: false });
    const validRequest = ajv.compile(schemas[0]);
    const validReply = ajv.compile(schemas[1]);
    const frame = { helix: MSG, type: "want", id, at: target, limit: 1 };
    expect(validRequest({ ...frame, from: target })).toBe(false);
    expect(validRequest({ ...frame, limit: MAX_CLAIMS_PER_REPLY + 1 })).toBe(false);
    expect(validRequest(Array(MAX_EDITS + 1).fill({ helix: MSG, type: "edit", id }))).toBe(false);
    expect(validRequest([frame, { helix: MSG, type: "edit", id }])).toBe(true);
    const want = async (have: string) => {
      const outgoing = { ...frame, have };
      expect(validRequest(outgoing)).toBe(true);
      const response = await fetch(new Request(discover.request.url, {
        method: discover.request.method, body: JSON.stringify(outgoing),
      }));
      const incoming = await response.json() as any;
      expect(validReply(incoming), JSON.stringify(validReply.errors)).toBe(true);
      expect(validReply({ ...incoming, extra: true })).toBe(false);
      return incoming;
    };
    let root = await rootEmpty();
    const first = await want(root);
    expect(first).toMatchObject({ type: "have", content: "data", more: true, at: target, count: 1 });
    expect(await fold(root, first.claims)).toBe(first.root);
    root = first.root;
    const get = await fetch(new Request(`${ORIGIN}/wiki/${id}?have=${root}&at=${first.at}&limit=1`));
    const second = await want(root);
    expect(await get.json()).toEqual(second);
    expect(second).toMatchObject({ type: "have", content: "data", more: false, root: target, count: 2 });
    expect(await fold(root, second.claims)).toBe(target);
    expect(await want(second.root)).toMatchObject({ type: "same", root: target });
  });
});
