import { DISCLAIMER } from "./generated/static";
import { wantsJson } from "./lib/accept";
import { checkClaims, project } from "./lib/claim-git";
import { utf8 } from "./lib/bytes";
import { sha256hex } from "./lib/crypto";
import { root } from "./lib/git";
import { isId, type Code } from "./lib/model";
import { RENDERER, render } from "./lib/render";
import { challengeStore, store, type Env as StoreEnv, type JoinResult } from "./store";
import { MSG, parseMsg, refuse, speak, type Append, type Reply } from "./msg";
import msgRequestSchema from "./msg-request.schema.json";
import msgReplySchema from "./msg-reply.schema.json";

export { Store } from "./store";

type Env = StoreEnv & { VERIFIER: Fetcher; SEALER: Fetcher };

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    let path: string;
    try { path = decodeURIComponent(url.pathname); } catch { return error("bad_id", null, 400); }
    const db = store(env);
    if (path === "/msg" || path === "/.well-known/agent-card.json") {
      if (request.method === "GET") return Response.json(msgInterface(url));
      if (request.method !== "POST" || path !== "/msg") return error("bad_envelope", null, 405);
      return speak(request, { want: message => db.want(message), issue: id => challengeStore(env, id).issue(id),
        append: message => append(message, env, ctx) });
    }
    if (path === "/msg/schema/request" || path === "/msg/schema/reply") {
      if (request.method !== "GET") return error("bad_envelope", null, 405);
      return Response.json(path.endsWith("/request") ? msgRequestSchema : msgReplySchema, {
        headers: { "content-type": "application/schema+json" },
      });
    }
    if (path === "/index") {
      if (request.method !== "GET") return error("bad_envelope", null, 405);
      return new Response(await db.index(url.searchParams.get("after")), {
        headers: { "content-type": "text/plain; charset=utf-8", "Helix-Content": "data" },
      });
    }
    if (path === "/dah") {
      if (request.method !== "GET") return error("bad_envelope", null, 405);
      return Response.json(await db.dahSummary(), { headers: { "Helix-Content": "data" } });
    }
    if (!path.startsWith("/wiki/")) return error("bad_id", null, 400);
    const id = path.slice("/wiki/".length);
    if (!isId(id)) return error("bad_id", null, 400);
    if (request.method !== "GET") return error("bad_envelope", id, 405);
    const params = url.searchParams;
    if (["root", "at", "after", "limit", "branch"].some(key => params.has(key))) {
      const query: Record<string, unknown> = { helix: MSG, type: "want", id };
      for (const key of ["root", "at", "after", "limit", "branch"]) {
        const value = params.get(key);
        if (value !== null) query[key] = key !== "limit" ? value : /^[0-9]+$/.test(value) ? Number(value) : null;
      }
      const parsed = parseMsg(query);
      const reply = parsed.type === "want" ? await db.want(parsed) : parsed;
      return Response.json(reply, { headers: { "Helix-Content": "data" }, status: reply.type === "refuse"
        ? reply.code === "root_mismatch" ? 409 : reply.code === "unknown_locus" ? 404 : 400 : 200 });
    }
    const locus = await db.locus(id);
    if (!locus) return error("unknown_locus", id, 404);
    const headers = await pageHeaders(locus.root);
    if (wantsJson(request)) return Response.json(locus, { headers });
    return new Response(await render(id, locus, DISCLAIMER),
      { headers: { ...headers, "content-type": "text/markdown; charset=utf-8" } });
  },
};

async function append(message: Append, env: Env, ctx: ExecutionContext): Promise<Reply> {
  const { id, claims, stamp, delta } = message;
  const code = await challengeStore(env, id).admit(id, claims, stamp);
  if (code) return refuse(id, code);
  const prior = await store(env).locus(id);
  const invalid = await checkClaims(id, claims, prior?.claims ?? []);
  if (invalid) return refuse(id, invalid);
  const commitment = root(project(claims));
  if (delta && commitment !== delta) return refuse(id, "root_mismatch");
  let body = JSON.stringify({ id, claims, delta: commitment });
  const seal = (body: string) => env.SEALER.fetch("https://sealer.invalid/join", { method: "POST", body });
  if (claims.some(claim => claim.strand === "template")) {
    const scratch = claims.filter(claim => claim.strand === "scratch");
    if (prior && scratch.length) {
      const result = await seal(JSON.stringify({ id, claims: scratch, delta: root(project(scratch)) }));
      const joined: JoinResult = await result.json();
      if ("code" in joined) return refuse(id, joined.code);
      const templates = claims.filter(claim => claim.strand === "template");
      body = JSON.stringify({ id, claims: templates, delta: root(project(templates)) });
    }
    ctx.waitUntil((async () => {
      const checked = await env.VERIFIER.fetch("https://verifier.invalid/check", { method: "POST", body });
      if (checked.ok) await seal(body);
    })());
    return { helix: MSG, type: "pending", id, delta: commitment };
  }
  const result = await seal(body);
  const joined: JoinResult = await result.json();
  return "code" in joined ? refuse(id, joined.code) : { helix: MSG, type: "joined", id, result: joined };
}

async function pageHeaders(root: string): Promise<Record<string, string>> {
  return {
    "Helix-Root": root,
    "Helix-Renderer": RENDERER,
    "Helix-Disclaimer": "sha256:" + (await sha256hex(utf8(DISCLAIMER))),
    "Helix-Content": "data",
  };
}

function error(code: Code, id: string | null, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ code, id }), {
    status,
    headers: { "content-type": "application/json", ...extra },
  });
}

function msgInterface(url: URL) {
  return {
    protocol: MSG,
    request: { url: `${url.origin}/msg`, method: "POST", schema: `${url.origin}/msg/schema/request` },
    reply: { schema: `${url.origin}/msg/schema/reply` },
  };
}
