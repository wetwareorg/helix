import { type Stamp } from "./lib/bit";
import { claimVertex, MAX_CLAIMS, project } from "./lib/claim-git";
import { eid, graphHead, HASH, isU64, trie, vid, type Edge, type Graph, type Proof, type Vertex } from "./lib/git";
import { claimShapeError, isId, type Claim, type Code, type Locus } from "./lib/model";
import { isPortEdge, type PortEdge } from "./lib/port";
import type { JoinResult, PortResult, Store } from "./store";

export const MSG = "msg/1";
export const INDEX = "index";
export const MAX_BATCH = 32;
export const MAX_APPENDS = 4;
export const MAX_KEYS = 32;
const MAX_BODY = 256 * 1024;
const KEY = /^[ev]:[0-9a-f]{64}$/;
const BRANCH = /^[ev]:[01]{0,256}$/;
const GRAPH_ID = /^git:[a-z0-9_-]{1,32}$/;

export function isGraphId(id: unknown): id is string {
  return typeof id === "string" && GRAPH_ID.test(id);
}

export type Want = {
  helix: typeof MSG; type: "want"; id: string;
  root?: string; at?: string; after?: string; limit?: number; branch?: string;
};
export type Append = { helix: typeof MSG; type: "append"; id: string; claims: Claim[]; stamp: unknown; delta?: string };
export type WireGraph = { vertices: (Vertex & { vid: string })[]; edges: (Edge & { eid: string })[] };
export type GraphAppend = { helix: typeof MSG; type: "append"; id: string; delta: WireGraph; stamp: unknown };
export type PortAppend = { helix: typeof MSG; type: "append"; id: string; edge: PortEdge; stamp: unknown };
type Challenge = { helix: typeof MSG; type: "challenge"; id: string };
export type Entry =
  | { key: string; vertex: Vertex; proof: Proof; claim?: Claim }
  | { key: string; edge: Edge; proof: Proof };
export type Have = {
  helix: typeof MSG; type: "have"; id: string; root: string; vertices: string; edges: string;
  keys: Entry[]; next: string | null;
};
export type Same = { helix: typeof MSG; type: "same"; id: string; root: string };
export type Refuse = { helix: typeof MSG; type: "refuse"; id: string | null; code: Code };
type BranchReply = {
  helix: typeof MSG; type: "branch"; id: string; root: string; branch: string;
} & ({ left: string; right: string } | { entry: Entry });
export type Reply = Have | Same | Refuse | BranchReply
  | (Challenge & Exclude<Awaited<ReturnType<Store["issue"]>>, { code: Code }>)
  | { helix: typeof MSG; type: "joined"; id: string; result: Exclude<JoinResult, { code: Code }>; promotion?: "promotion_full" }
  | { helix: typeof MSG; type: "port"; id: string; result: Exclude<PortResult, { code: Code }> }
  | { helix: typeof MSG; type: "pending"; id: string; delta: string };

export type Deps = {
  want: Store["want"];
  issue: Store["issue"];
  append(message: Append): Promise<Reply>;
  graph(message: GraphAppend): Promise<Reply>;
  port(message: PortAppend): Promise<Reply>;
};

export function refuse(id: string | null, code: Code): Refuse {
  return { helix: MSG, type: "refuse", id, code };
}

export function fields(input: unknown, allowed: string[], required = allowed): input is Record<string, unknown> {
  return !!input && typeof input === "object" && !Array.isArray(input) &&
    Object.keys(input).every(k => allowed.includes(k)) && required.every(k => Object.hasOwn(input, k));
}

const hash = (value: unknown): value is string => typeof value === "string" && value.length === 64 && HASH.test(value);

export function checkVertex(x: unknown, declared = false): x is Vertex {
  return fields(x, declared ? ["id", "rank", "payload", "vid"] : ["id", "rank", "payload"]) &&
    typeof x.id === "string" && /^[A-Za-z0-9_.:/-]{1,128}$/.test(x.id) &&
    isU64(x.rank) && hash(x.payload) && (!declared || hash(x.vid));
}

export function checkEdge(x: unknown, declared = false): x is Edge {
  const refs = (values: unknown) => Array.isArray(values) && values.every(ref =>
    fields(ref, ["vid", "rank"]) && hash(ref.vid) && isU64(ref.rank));
  return fields(x, declared ? ["label", "src", "tgt", "proof", "eid"] : ["label", "src", "tgt", "proof"]) &&
    typeof x.label === "string" && hash(x.proof) && refs(x.src) && refs(x.tgt) && (!declared || hash(x.eid));
}

function checkGraph(x: unknown): x is WireGraph {
  return fields(x, ["vertices", "edges"]) &&
    Array.isArray(x.vertices) && x.vertices.every(v => checkVertex(v, true)) &&
    Array.isArray(x.edges) && x.edges.every(e => checkEdge(e, true));
}

export function wireGraph(graph: Graph): WireGraph {
  return {
    vertices: graph.vertices.map(v => ({ ...v, vid: vid(v) })).sort((a, b) => a.vid < b.vid ? -1 : Number(a.vid > b.vid)),
    edges: graph.edges.map(e => ({ ...e, eid: eid(e) })).sort((a, b) => a.eid < b.eid ? -1 : Number(a.eid > b.eid)),
  };
}

export function parseMsg(x: unknown): Want | Append | GraphAppend | PortAppend | Challenge | Refuse {
  const common = ["helix", "type", "id"];
  if (!x || typeof x !== "object") return refuse(null, "bad_version");
  const m = x as Record<string, unknown>;
  const id = typeof m.id === "string" ? m.id : null;
  if (m.helix !== MSG) return refuse(id, "bad_version");
  if (!isId(id) && !isGraphId(id) && (id !== INDEX || m.type !== "want")) return refuse(id, "bad_id");
  if (m.type === "want") {
    if (!fields(m, [...common, "root", "at", "after", "limit", "branch"], common)) return refuse(id, "bad_envelope");
    for (const k of ["root", "at"]) {
      if (Object.hasOwn(m, k) && (typeof m[k] !== "string" || !HASH.test(m[k]))) return refuse(id, "root_mismatch");
    }
    if (Object.hasOwn(m, "after") && (typeof m.after !== "string" || !KEY.test(m.after) || !m.at)) return refuse(id, "bad_envelope");
    if (Object.hasOwn(m, "branch") && (typeof m.branch !== "string" || !BRANCH.test(m.branch) || !m.at ||
      ["after", "limit", "root"].some(k => Object.hasOwn(m, k)))) return refuse(id, "bad_envelope");
    if (id === INDEX && [m.after, m.branch].some(key => typeof key === "string" && !key.startsWith("v:")))
      return refuse(id, "bad_envelope");
    if (Object.hasOwn(m, "limit") &&
      (typeof m.limit !== "number" || !Number.isInteger(m.limit) || m.limit < 1 || m.limit > MAX_KEYS))
      return refuse(id, "bad_envelope");
    return m as Want;
  }
  if (m.type === "challenge" && fields(m, common)) return m as Challenge;
  if (m.type === "append" && Object.hasOwn(m, "edge")) {
    if (!fields(m, [...common, "edge", "stamp"])) return refuse(id, "bad_envelope");
    if (m.edge && typeof m.edge === "object" && Object.hasOwn(m.edge, "weights")) return refuse(id, "root_mismatch");
    return isPortEdge(m.edge) ? m as PortAppend : refuse(id, "bad_envelope");
  }
  if (m.type === "append" && !Object.hasOwn(m, "claims") && Object.hasOwn(m, "delta")) {
    if (!isGraphId(id)) return refuse(id, "bad_id");
    return fields(m, [...common, "delta", "stamp"]) && checkGraph(m.delta) ? m as GraphAppend : refuse(id, "bad_envelope");
  }
  if (m.type === "append" && fields(m, [...common, "claims", "stamp", "delta"], [...common, "claims", "stamp"])) {
    if (!isId(id)) return refuse(id, "bad_id");
    if (Object.hasOwn(m, "delta") && (typeof m.delta !== "string" || !HASH.test(m.delta))) return refuse(id, "root_mismatch");
    if (!Array.isArray(m.claims)) return refuse(id, "bad_claim");
    if (!m.claims.length) return refuse(id, "empty");
    if (m.claims.length > MAX_CLAIMS) return refuse(id, "too_large");
    for (const claim of m.claims) {
      const code = claimShapeError(claim);
      if (code) return refuse(id, code);
      if ((claim as Claim).subject !== id) return refuse(id, "bad_id");
    }
    return m as unknown as Append;
  }
  return refuse(id, "bad_envelope");
}

function index(graph: Graph, records: readonly Claim[] = []) {
  const vertices = new Map(graph.vertices.map(v => [vid(v), v]));
  const edges = new Map(graph.edges.map(e => [eid(e), e]));
  const claims = new Map(records.map(c => [vid(claimVertex(c)), c]));
  const vt = trie([...vertices.keys()]), et = trie([...edges.keys()]);
  const keys = [...[...edges.keys()].sort().map(k => "e:" + k), ...[...vertices.keys()].sort().map(k => "v:" + k)];
  return { vertices, edges, claims, vt, et, keys };
}

export type GraphIndex = ReturnType<typeof index>;

export function indexGraph(graph: Graph): GraphIndex {
  return index(graph);
}

const indices = new WeakMap<Locus, ReturnType<typeof index>>();

export function pageHead(id: string, head: string): Vertex {
  return { id: "index:" + id, rank: 0, payload: head };
}

export function indexHeads(heads: Readonly<Record<string, string>>) {
  return index({ vertices: Object.entries(heads).map(([id, head]) => pageHead(id, head)), edges: [] });
}

export function answerIndex(want: Want, snapshot: ReturnType<typeof indexHeads>): Have | Same | Refuse | BranchReply {
  return answerIndexed(want, graphHead(snapshot.vt.root, snapshot.et.root), snapshot);
}

export function answerGraphIndexed(want: Want, head: string, indexed: GraphIndex): Have | Same | Refuse | BranchReply {
  return answerIndexed(want, head, indexed);
}

export function answerGraph(want: Want, graph: Graph, head: string): Have | Same | Refuse | BranchReply {
  return answerIndexed(want, head, index(graph));
}

export function answerWant(want: Want, locus: Locus | null): Have | Same | Refuse | BranchReply {
  if (!locus) return refuse(want.id, "unknown_locus");
  const cached = indices.get(locus) ?? index(project(locus.claims), locus.claims);
  indices.set(locus, cached);
  return answerIndexed(want, locus.root, cached);
}

function answerIndexed(want: Want, head: string, indexed: ReturnType<typeof index>): Have | Same | Refuse | BranchReply {
  const { id, root, at, after, branch, limit = MAX_KEYS } = want;
  if (at && at !== head) return refuse(id, "root_mismatch");
  const { vertices, edges, claims, vt, et, keys } = indexed;
  if (graphHead(vt.root, et.root) !== head) return refuse(id, "root_mismatch");
  if (!after && !branch && root === head) return { helix: MSG, type: "same", id, root };
  function entry(kind: string, hash: string, proof: Proof): Entry {
    const key = kind + ":" + hash;
    if (kind === "e") return { key, edge: edges.get(hash)!, proof };
    const claim = claims.get(hash);
    return { key, vertex: vertices.get(hash)!, proof, ...(claim && { claim }) };
  }
  if (branch) {
    const kind = branch[0];
    const node = (kind === "e" ? et : vt).branch(branch.slice(2));
    if (!node) return refuse(id, "root_mismatch");
    return { helix: MSG, type: "branch", id, root: head, branch,
      ...("key" in node ? { entry: entry(kind, node.key, []) } : node) };
  }
  if (after && !keys.includes(after)) return refuse(id, "root_mismatch");
  const start = after ? keys.indexOf(after) + 1 : 0;
  const page = keys.slice(start, start + limit).map(key => {
    const hash = key.slice(2);
    return entry(key[0], hash, (key.startsWith("e:") ? et : vt).prove(hash)!);
  });
  return { helix: MSG, type: "have", id, root: head, vertices: vt.root, edges: et.root, keys: page,
    next: start + limit < keys.length ? page[page.length - 1].key : null };
}

export async function answer(x: unknown, deps: Deps): Promise<Reply> {
  const message = parseMsg(x);
  switch (message.type) {
    case "refuse": return message;
    case "want": return deps.want(message);
    case "append": return "edge" in message ? deps.port(message) :
      "claims" in message ? deps.append(message) : deps.graph(message);
    case "challenge": {
      const result = await deps.issue(message.id);
      return "code" in result ? refuse(message.id, result.code) : { ...message, ...result };
    }
  }
}

export async function readMessage(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) throw new SyntaxError("empty");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let length = 0, text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BODY) {
        await reader.cancel();
        throw new RangeError("too_large");
      }
      text += decoder.decode(value, { stream: true });
    }
    return parseMsgJson(text + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

export function parseMsgJson(text: string): unknown {
  return JSON.parse(text, (key, parsed, context?: { source: string }) => {
    if ((key === "counter" || key === "rank") && typeof parsed === "number" && context?.source &&
      !Number.isSafeInteger(parsed) && /^[0-9]+$/.test(context.source)) return BigInt(context.source);
    return parsed;
  });
}

export function encodeMsgJson(value: unknown): string {
  const json = JSON as typeof JSON & { rawJSON(value: string): unknown };
  return JSON.stringify(value, (_, field) => typeof field === "bigint" ? json.rawJSON(field.toString()) : field);
}

export function msgResponse(value: Reply | Reply[], init?: ResponseInit): Response {
  const headers = new Headers(init?.headers);
  headers.set("content-type", "application/json");
  return new Response(encodeMsgJson(value), { ...init, headers });
}

export function stamped(append: Append | GraphAppend | PortAppend, stamp: Stamp): string {
  return encodeMsgJson({ ...append, stamp });
}

export async function speak(request: Request, deps: Deps): Promise<Response> {
  let input: unknown;
  try { input = await readMessage(request); } catch (e) {
    return Response.json(refuse(null, e instanceof RangeError ? "too_large" : "bad_envelope"),
      { status: e instanceof RangeError ? 413 : 400 });
  }
  if (!Array.isArray(input)) return msgResponse(await answer(input, deps));
  if (!input.length || input.length > MAX_BATCH || input.filter(m => m?.type === "append").length > MAX_APPENDS)
    return Response.json(refuse(null, input.length ? "too_large" : "empty"), { status: 400 });
  const replies: Reply[] = [];
  for (const message of input) replies.push(await answer(message, deps));
  return msgResponse(replies);
}
