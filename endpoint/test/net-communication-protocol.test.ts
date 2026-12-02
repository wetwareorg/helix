// [test]NET-communication-protocol (WET-169): msg/1 end to end over the endpoint's own
// handler, with the real Store on an in-memory storage, the HTTP routes, and the A2A binding.
import { describe, expect, it, vi } from "vitest";
import { a2a, msgOf } from "../src/a2a";
import { MSG, answerWant, parseMsg, speak, type Deps } from "../src/msg";
import { foldRoot, rootEmpty, type Claim, type Locus } from "../src/lib/model";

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

async function net() {
  const { Store } = await import("../src/store");
  const { default: handler } = await import("../src/endpoint");
  const db = new (Store as unknown as new (ctx: unknown) => InstanceType<typeof Store>)({ storage: new FakeStorage() });
  const env = { STORE: { idFromName: () => "genome", get: () => db }, HELIX_SK: "", HELIX_KEY: "" } as never;
  const fetch = (r: Request) => handler.fetch(r, env);
  const post = async (body: unknown) =>
    (await fetch(new Request(`${ORIGIN}/msg`, { method: "POST", body: JSON.stringify(body) }))).json() as Promise<any>;
  return { db, fetch, post };
}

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
});

describe("[test]NET-communication-protocol: bindings", () => {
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
    };
    const seen: Request[] = [];
    const deps: Deps = {
      origin: ORIGIN,
      locus: (id) => db.locus(id),
      dispatch: async (r) => {
        seen.push(r);
        return r.headers.get("PAYMENT-SIGNATURE")
          ? Response.json(locus)
          : Response.json(offer, { status: 402 });
      },
    };
    const call = (body: unknown) =>
      speak(new Request(`${ORIGIN}/msg`, { method: "POST", body: JSON.stringify(body) }), deps).then((r) => r.json() as Promise<any>);
    const o = await call({ helix: MSG, type: "edit", id: "hgnc:3236" });
    expect(o).toMatchObject({ type: "offer", parent: roots[2], count: 2, x402: offer });
    expect(seen.at(-1)!.method).toBe("POST");
    const payment = { payload: { rna: { parent: roots[2] }, sig: "s" } };
    const h = await call({ helix: MSG, type: "edit", id: "hgnc:3236", payment });
    expect(h).toMatchObject({ type: "have", from: roots[2], root: locus.root, claims: locus.claims.slice(2) });
    expect(seen.at(-1)!.headers.get("PAYMENT-SIGNATURE")).toBeTruthy();
    expect((await call({ helix: MSG, type: "edit", id: "hgnc:3236", payment: 7 })).code).toBe("bad_envelope");
    const wrapped = btoa(JSON.stringify(payment)).replace(/(.{20})/g, "$1\n");
    const w = await call([{ helix: MSG, type: "edit", id: "hgnc:3236", payment: wrapped }, { helix: MSG, type: "want", id: "hgnc:3236" }]);
    expect(w.map((x: any) => x.type)).toEqual(["have", "have"]);
  });

  it("a refused signed edit answers refuse with the flow's code", async () => {
    const { db } = await net();
    const deps: Deps = {
      origin: ORIGIN,
      locus: (id) => db.locus(id),
      dispatch: async () => Response.json({ x402Version: 2, error: "stale_parent", extensions: { "helix-page": { info: {} } } }, { status: 402 }),
    };
    const r = await speak(
      new Request(`${ORIGIN}/msg`, { method: "POST", body: JSON.stringify({ helix: MSG, type: "edit", id: "hgnc:3236", payment: { payload: { rna: {} } } }) }),
      deps,
    ).then((x) => x.json() as Promise<any>);
    expect(r).toEqual({ helix: MSG, type: "refuse", id: "hgnc:3236", code: "stale_parent" });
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
});
