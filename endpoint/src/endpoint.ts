import { DISCLAIMER } from "./generated/static";
import { wantsJson } from "./lib/accept";
import { appendPayload, checkClaims, project } from "./lib/claim-git";
import { utf8 } from "./lib/bytes";
import { sha256hex } from "./lib/crypto";
import { eid, root, vid } from "./lib/git";
import { isId, type Code } from "./lib/model";
import { portId } from "./lib/port";
import { RENDERER, render } from "./lib/render";
import { challengeStore, promotionStore, store, type Env as StoreEnv, type JoinResult, type PortResult } from "./store";
import { encodeMsgJson, MSG, msgResponse, parseMsg, refuse, speak, type Append, type GraphAppend, type PortAppend, type Reply } from "./msg";
import msgRequestSchema from "./msg-request.schema.json";
import msgReplySchema from "./msg-reply.schema.json";

export { Store } from "./store";

type Env = StoreEnv & { SEALER: Fetcher };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const res = await handleRequest(request, env);
    const headers = new Headers(res.headers);
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("X-Frame-Options", "DENY");
    headers.set("Referrer-Policy", "no-referrer");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  },
};

async function handleRequest(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    let path: string;
    try { path = decodeURIComponent(url.pathname); } catch { return error("bad_id", null, 400); }
    const db = store(env);
    if (path === "/msg" || path === "/.well-known/agent-card.json") {
      if (request.method === "GET") {
        return Response.json(path === "/.well-known/agent-card.json" ? agentCard(url) : msgInterface(url));
      }
      if (request.method !== "POST" || path !== "/msg") return error("bad_envelope", null, 405);
      return speak(request, { want: message => db.want(message), issue: id => challengeStore(env, id).issue(id),
        append: message => append(message, env), graph: message => appendGraph(message, env),
        port: message => appendPort(message, env) });
    }
    if (path === "/msg/schema/request" || path === "/msg/schema/reply") {
      if (request.method !== "GET") return error("bad_envelope", null, 405);
      return Response.json(path.endsWith("/request") ? msgRequestSchema : msgReplySchema, {
        headers: { "content-type": "application/schema+json" },
      });
    }
    if (path === "/index") {
      if (request.method !== "GET" && request.method !== "HEAD") return error("bad_envelope", null, 405);
      const rawLimit = url.searchParams.get("limit");
      const parsedLimit = rawLimit === null ? 100 : Number(rawLimit);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 5000) {
        return error("bad_envelope", null, 400);
      }
      const body = request.method === "HEAD" ? null : await db.index(url.searchParams.get("after"), parsedLimit);
      return new Response(body, {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "public, max-age=300",
          "Helix-Content": "data",
        },
      });
    }
    if (path === "/dah") {
      if (request.method !== "GET" && request.method !== "HEAD") return error("bad_envelope", null, 405);
      if (request.method === "HEAD") {
        return new Response(null, { headers: { "content-type": "application/json", "Helix-Content": "data" } });
      }
      return Response.json(await db.dahSummary(), { headers: { "Helix-Content": "data" } });
    }
    if (path === "/wiki" || path === "/wiki/") {
      if (request.method !== "GET" && request.method !== "HEAD") return error("bad_envelope", null, 405);
      const overview = wikiOverview(url);
      if (wantsJson(request)) {
        return new Response(request.method === "HEAD" ? null : JSON.stringify(overview), {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "public, max-age=300",
            vary: "Accept",
            "Helix-Content": "data",
          },
        });
      }
      return new Response(request.method === "HEAD" ? null : wikiOverviewMarkdown(url), {
        headers: {
          "content-type": "text/markdown; charset=utf-8",
          "cache-control": "public, max-age=300",
          vary: "Accept",
          "Helix-Content": "data",
        },
      });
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
      const reply = parsed.type === "want" ? await db.want(parsed) :
        parsed.type === "refuse" ? parsed : refuse(id, "bad_envelope");
      return msgResponse(reply, { headers: { "Helix-Content": "data" }, status: reply.type === "refuse"
        ? reply.code === "root_mismatch" ? 409 : reply.code === "unknown_locus" ? 404 : 400 : 200 });
    }
    const locus = await db.locus(id);
    if (!locus) return error("unknown_locus", id, 404);
    const headers = await pageHeaders(locus.root);
    if (wantsJson(request)) return Response.json(locus, { headers });
    return new Response(await render(id, locus, DISCLAIMER),
      { headers: { ...headers, "content-type": "text/markdown; charset=utf-8" } });
}

async function append(message: Append, env: Env): Promise<Reply> {
  const { id, claims, stamp, delta } = message;
  const code = await challengeStore(env, id).admit(id, appendPayload(id, claims), stamp);
  if (code) return refuse(id, code);
  const prior = await store(env).locus(id);
  const invalid = await checkClaims(id, claims, prior?.claims ?? []);
  if (invalid) return refuse(id, invalid);
  const commitment = root(project(claims));
  if (delta && commitment !== delta) return refuse(id, "root_mismatch");
  const body = JSON.stringify({ id, claims, delta: commitment });
  const seal = (body: string) => env.SEALER.fetch("https://sealer.invalid/join", { method: "POST", body });
  if (claims.some(claim => claim.strand === "template")) {
    const scratch = claims.filter(claim => claim.strand === "scratch");
    let templates = claims, delta = commitment;
    let scratchResult: Extract<JoinResult, { root: string }> | undefined;
    if (prior && scratch.length) {
      const result = await seal(JSON.stringify({ id, claims: scratch, delta: root(project(scratch)) }));
      const joined: JoinResult = await result.json();
      if ("code" in joined) return refuse(id, joined.code);
      scratchResult = joined;
      templates = claims.filter(claim => claim.strand === "template");
      delta = root(project(templates));
    }
    const queued = await promotionStore(env).enqueuePromotion({ id, claims: templates, delta });
    if (queued) return scratchResult && queued === "promotion_full"
      ? { helix: MSG, type: "joined", id, result: scratchResult, promotion: queued }
      : refuse(id, queued);
    return { helix: MSG, type: "pending", id, delta: commitment };
  }
  const result = await seal(body);
  const joined: JoinResult = await result.json();
  return "code" in joined ? refuse(id, joined.code) : { helix: MSG, type: "joined", id, result: joined };
}

async function appendPort({ id, edge, stamp }: PortAppend, env: Env): Promise<Reply> {
  const code = await challengeStore(env, id).admit(id, portId(edge), stamp);
  if (code) return refuse(id, code);
  const response = await env.SEALER.fetch("https://sealer.invalid/port-join", {
    method: "POST", body: JSON.stringify({ id, edge }),
  });
  const result: PortResult = await response.json();
  return "code" in result ? refuse(id, result.code) : { helix: MSG, type: "port", id, result };
}

async function appendGraph({ id, delta, stamp }: GraphAppend, env: Env): Promise<Reply> {
  const graph = {
    vertices: delta.vertices.map(({ vid: _, ...vertex }) => vertex),
    edges: delta.edges.map(({ eid: _, ...edge }) => edge),
  };
  const code = await challengeStore(env, id).admit(id, root(graph), stamp);
  if (code) return refuse(id, code);
  if (delta.vertices.some(vertex => vid(vertex) !== vertex.vid) || delta.edges.some(edge => eid(edge) !== edge.eid))
    return refuse(id, "root_mismatch");
  const response = await env.SEALER.fetch("https://sealer.invalid/graph-join", {
    method: "POST", body: encodeMsgJson({ id, graph }),
  });
  const result: JoinResult = await response.json();
  return "code" in result ? refuse(id, result.code) : { helix: MSG, type: "joined", id, result };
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

function wikiOverview(url: URL) {
  return {
    name: "Helix Bio Vault",
    protocol: MSG,
    description:
      "Content-addressed biological knowledge vault (PDB, ChEBI, UniProt, HGNC, PubMed) served over HTTP and msg/1.",
    endpoints: {
      page: `${url.origin}/wiki/{id}`,
      index: `${url.origin}/index?limit=100`,
      dah: `${url.origin}/dah`,
      msg: `${url.origin}/msg`,
      agent_card: `${url.origin}/.well-known/agent-card.json`,
    },
    examples: [
      `${url.origin}/wiki/pdb:1M17`,
      `${url.origin}/wiki/uniprot:P00533`,
    ],
  };
}

function wikiOverviewMarkdown(url: URL): string {
  return `# Helix Bio Vault (${url.origin}/wiki)

Content-addressed biological knowledge vault (PDB, ChEBI, UniProt, HGNC, PubMed) served over HTTP and \`${MSG}\`.

## Endpoints
- Page (Markdown or JSON via \`Accept\`): \`GET ${url.origin}/wiki/{id}\`
- Paginated index (default 100, max 5000): \`GET ${url.origin}/index?limit=100\`
- DAH summary: \`GET ${url.origin}/dah\`
- Reactor wire: \`POST ${url.origin}/msg\` ([schema](${url.origin}/msg/schema/request))

## Examples
- [pdb:1M17](${url.origin}/wiki/pdb:1M17)
- [uniprot:P00533](${url.origin}/wiki/uniprot:P00533)
`;
}

function msgInterface(url: URL) {
  return {
    protocol: MSG,
    request: { url: `${url.origin}/msg`, method: "POST", schema: `${url.origin}/msg/schema/request` },
    reply: { schema: `${url.origin}/msg/schema/reply` },
  };
}

function agentCard(url: URL) {
  return {
    ...msgInterface(url),
    services: [
      {
        id: "verifier",
        name: "Wetware Verifier",
        description: "Deterministic CPU verifier for agents (gate_action, verify_artifact, confirm_binding).",
        url: `${url.origin}/checks`,
        openapi: `${url.origin}/checks/openapi.json`,
        mcp: `${url.origin}/checks/mcp`,
        instructions: `${url.origin}/checks/bot.txt`,
        repository: "https://github.com/wetwareorg/verifier",
      },
    ],
  };
}
