import { type Stamp } from "./lib/bit";
import { claimVertex, MAX_CLAIMS, project } from "./lib/claim-git";
import { eid, graphHead, HASH, trie, vid, type Edge, type Proof, type Vertex } from "./lib/git";
import { claimShapeError, isId, type Claim, type Code, type Locus } from "./lib/model";
import type { JoinResult, Store } from "./store";

export const MSG = "msg/1";
export const MAX_BATCH = 32;
export const MAX_APPENDS = 4;
export const MAX_KEYS = 32;
const MAX_BODY = 256 * 1024;
const KEY = /^[ev]:[0-9a-f]{64}$/;
const BRANCH = /^[ev]:[01]{0,256}$/;

export type Want = {
  helix: typeof MSG; type: "want"; id: string;
  root?: string; at?: string; after?: string; limit?: number; branch?: string;
};
export type Append = { helix: typeof MSG; type: "append"; id: string; claims: Claim[]; stamp: unknown; delta?: string };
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
  | { helix: typeof MSG; type: "joined"; id: string; result: Exclude<JoinResult, { code: Code }> }
  | { helix: typeof MSG; type: "pending"; id: string; delta: string };

export type Deps = {
  want: Store["want"];
  issue: Store["issue"];
  append(message: Append): Promise<Reply>;
};

export function refuse(id: string | null, code: Code): Refuse {
  return { helix: MSG, type: "refuse", id, code };
}

export function fields(input: unknown, allowed: string[], required = allowed): input is Record<string, unknown> {
  return !!input && typeof input === "object" && !Array.isArray(input) &&
    Object.keys(input).every(k => allowed.includes(k)) && required.every(k => Object.hasOwn(input, k));
}

export function parseMsg(x: unknown): Want | Append | Challenge | Refuse {
  const common = ["helix", "type", "id"];
  if (!x || typeof x !== "object") return refuse(null, "bad_version");
  const m = x as Record<string, unknown>;
  const id = typeof m.id === "string" ? m.id : null;
  if (m.helix !== MSG) return refuse(id, "bad_version");
  if (!isId(id)) return refuse(id, "bad_id");
  if (m.type === "want") {
    if (!fields(m, [...common, "root", "at", "after", "limit", "branch"], common)) return refuse(id, "bad_envelope");
    for (const k of ["root", "at"]) {
      if (Object.hasOwn(m, k) && (typeof m[k] !== "string" || !HASH.test(m[k]))) return refuse(id, "root_mismatch");
    }
    if (Object.hasOwn(m, "after") && (typeof m.after !== "string" || !KEY.test(m.after) || !m.at)) return refuse(id, "bad_envelope");
    if (Object.hasOwn(m, "branch") && (typeof m.branch !== "string" || !BRANCH.test(m.branch) || !m.at ||
      ["after", "limit", "root"].some(k => Object.hasOwn(m, k)))) return refuse(id, "bad_envelope");
    if (Object.hasOwn(m, "limit") &&
      (typeof m.limit !== "number" || !Number.isInteger(m.limit) || m.limit < 1 || m.limit > MAX_KEYS))
      return refuse(id, "bad_envelope");
    return m as Want;
  }
  if (m.type === "challenge" && fields(m, common)) return m as Challenge;
  if (m.type === "append" && fields(m, [...common, "claims", "stamp", "delta"], [...common, "claims", "stamp"])) {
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

function index(locus: Locus) {
  const graph = project(locus.claims);
  const vertices = new Map(graph.vertices.map(v => [vid(v), v]));
  const edges = new Map(graph.edges.map(e => [eid(e), e]));
  const claims = new Map(locus.claims.map(c => [vid(claimVertex(c)), c]));
  const vt = trie([...vertices.keys()]), et = trie([...edges.keys()]);
  const keys = [...[...edges.keys()].sort().map(k => "e:" + k), ...[...vertices.keys()].sort().map(k => "v:" + k)];
  return { vertices, edges, claims, vt, et, keys };
}

const indices = new WeakMap<Locus, ReturnType<typeof index>>();

export function answerWant(want: Want, locus: Locus | null): Have | Same | Refuse | BranchReply {
  const { id, root, at, after, branch, limit = MAX_KEYS } = want;
  if (!locus) return refuse(id, "unknown_locus");
  if (at && at !== locus.root) return refuse(id, "root_mismatch");
  if (!after && !branch && root === locus.root) return { helix: MSG, type: "same", id, root };
  const cached = indices.get(locus) ?? index(locus);
  indices.set(locus, cached);
  const { vertices, edges, claims, vt, et, keys } = cached;
  if (graphHead(vt.root, et.root) !== locus.root) return refuse(id, "root_mismatch");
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
    return { helix: MSG, type: "branch", id, root: locus.root, branch,
      ...("key" in node ? { entry: entry(kind, node.key, []) } : node) };
  }
  if (after && !keys.includes(after)) return refuse(id, "root_mismatch");
  const start = after ? keys.indexOf(after) + 1 : 0;
  const page = keys.slice(start, start + limit).map(key => {
    const hash = key.slice(2);
    return entry(key[0], hash, (key.startsWith("e:") ? et : vt).prove(hash)!);
  });
  return { helix: MSG, type: "have", id, root: locus.root, vertices: vt.root, edges: et.root, keys: page,
    next: start + limit < keys.length ? page[page.length - 1].key : null };
}

export async function answer(x: unknown, deps: Deps): Promise<Reply> {
  const message = parseMsg(x);
  switch (message.type) {
    case "refuse": return message;
    case "want": return deps.want(message);
    case "append": return deps.append(message);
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
    return JSON.parse(text + decoder.decode(), (key, parsed, context?: { source: string }) => {
      if (key === "counter" && typeof parsed === "number" && context?.source &&
        !Number.isSafeInteger(parsed) && /^[0-9]+$/.test(context.source)) return BigInt(context.source);
      return parsed;
    });
  } finally {
    reader.releaseLock();
  }
}

export function stamped(append: Append, stamp: Stamp): string {
  const counter = typeof stamp.counter === "bigint" ? stamp.counter : null;
  if (counter === null) return JSON.stringify({ ...append, stamp });
  const { counter: _, ...rest } = stamp;
  const envelope = JSON.stringify({ ...append, stamp: rest });
  return envelope.slice(0, -2) + ',"counter":' + counter + "}}";
}

export async function speak(request: Request, deps: Deps): Promise<Response> {
  let input: unknown;
  try { input = await readMessage(request); } catch (e) {
    return Response.json(refuse(null, e instanceof RangeError ? "too_large" : "bad_envelope"),
      { status: e instanceof RangeError ? 413 : 400 });
  }
  if (!Array.isArray(input)) return Response.json(await answer(input, deps));
  if (!input.length || input.length > MAX_BATCH || input.filter(m => m?.type === "append").length > MAX_APPENDS)
    return Response.json(refuse(null, input.length ? "too_large" : "empty"), { status: 400 });
  const replies: Reply[] = [];
  for (const message of input) replies.push(await answer(message, deps));
  return Response.json(replies);
}
