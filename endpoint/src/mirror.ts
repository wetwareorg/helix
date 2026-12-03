import { claimPayload, claimVertex, project, unionClaims } from "./lib/claim-git";
import { EMPTY, branchHash, eid, graphHead, HASH, join, root, trie, verifyProof, vid, type Graph, type Proof, type Trie } from "./lib/git";
import { claimShapeError, isId, predicateError, type Claim } from "./lib/model";
import { checkEdge, checkVertex, fields, INDEX, indexHeads, isGraphId, MAX_KEYS, MSG, parseMsgJson, type Want } from "./msg";

export type Mirror = { url: string; fetch(request: Request): Promise<Response> };
export const MAX_BRANCH_REQUESTS = 4096;
const SEND_TIMEOUT_MS = 10_000;
const hash = (value: unknown): value is string => typeof value === "string" && HASH.test(value);
const ZERO = "00".repeat(32);
const common = ["helix", "type", "id", "root"];

function checkProof(x: unknown): x is Proof {
  return Array.isArray(x) && x.length <= 256 && x.every(p => fields(p, ["side", "sibling"]) &&
    (p.side === 0 || p.side === 1) && hash(p.sibling));
}

export function verifyEntry(value: unknown, id: string, expected: string, kind: "e" | "v", leaf: boolean) {
  if (!fields(value, ["key", "vertex", "edge", "claim", "proof"], ["key", "proof"]) ||
    typeof value.key !== "string" || !value.key.startsWith(kind + ":") || !checkProof(value.proof) ||
    (leaf && value.proof.length !== 0)) throw new Error("root_mismatch");
  const key = value.key.slice(2);
  if (!verifyProof(key, value.proof, expected)) throw new Error("root_mismatch");
  if (kind === "e") {
    if (!fields(value, ["key", "edge", "proof"]) || !checkEdge(value.edge) || eid(value.edge) !== key)
      throw new Error("root_mismatch");
    return { edge: value.edge };
  }
  if (!fields(value, ["key", "vertex", "proof", "claim"], ["key", "vertex", "proof"]) ||
    !checkVertex(value.vertex) || vid(value.vertex) !== key) throw new Error("root_mismatch");
  const claim = value.claim as Claim | undefined;
  if (claim !== undefined && (claimShapeError(claim) || claim.subject !== id ||
      predicateError(claim) || claimPayload(claim) !== value.vertex.payload)) throw new Error("root_mismatch");
  return { vertex: value.vertex, claim };
}

async function send(want: Want, mirror: Mirror): Promise<unknown> {
  const response = await mirror.fetch(new Request(mirror.url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    headers: { "content-type": "application/json" },
    body: JSON.stringify(want),
  }));
  if (!response.ok) throw new Error("unavailable");
  return parseMsgJson(await response.text());
}

export async function fetchGraph(id: string, head: string, mirror: Mirror): Promise<Graph> {
  const graph: Graph = { vertices: [], edges: [] };
  let after: string | undefined;
  let last = "";
  do {
    const page = await send({ helix: MSG, type: "want", id, at: head, ...(after && { after }) }, mirror);
    if (!fields(page, [...common, "vertices", "edges", "keys", "next"]) ||
      page.helix !== MSG || page.type !== "have" || page.id !== id || page.root !== head ||
      !hash(page.vertices) || !hash(page.edges) || graphHead(page.vertices, page.edges) !== head ||
      !Array.isArray(page.keys) || page.keys.length > MAX_KEYS) throw new Error("root_mismatch");
    for (const entry of page.keys) {
      if (typeof entry?.key !== "string" || entry.key <= last) throw new Error("root_mismatch");
      const kind = entry.key[0] === "e" ? "e" : "v";
      const verified = verifyEntry(entry, id, kind === "e" ? page.edges : page.vertices, kind, false);
      if (verified.edge) graph.edges.push(verified.edge);
      if (verified.vertex && !Object.hasOwn(entry, "claim")) graph.vertices.push(verified.vertex);
      else if (!verified.edge) throw new Error("root_mismatch");
      last = entry.key;
    }
    if (page.next !== null && (!page.keys.length || page.next !== last)) throw new Error("root_mismatch");
    after = page.next === null ? undefined : last;
  } while (after);
  const validated = join(EMPTY, graph);
  if (root(validated) !== head) throw new Error("root_mismatch");
  return validated;
}

async function readBranch(mirror: Mirror, id: string, head: string, kind: "e" | "v", path: string, digest: string) {
  const branch = kind + ":" + path;
  const reply = await send({ helix: MSG, type: "want", id, at: head, branch }, mirror);
  const fieldsBase = [...common, "branch"];
  if (!fields(reply, [...fieldsBase, "left", "right", "entry"], fieldsBase) ||
    reply.helix !== MSG || reply.type !== "branch" || reply.id !== id ||
    reply.root !== head || reply.branch !== branch) throw new Error("root_mismatch");
  if (Object.hasOwn(reply, "entry")) {
    if (!fields(reply, [...fieldsBase, "entry"])) throw new Error("root_mismatch");
    return { entry: reply.entry };
  }
  if (!fields(reply, [...fieldsBase, "left", "right"]) || !hash(reply.left) || !hash(reply.right) ||
    path.length >= 256 || branchHash(reply.left, reply.right) !== digest) throw new Error("root_mismatch");
  return { left: reply.left, right: reply.right };
}

async function readMirror(id: string, local: Claim[], mirror: Mirror, maxBranches = MAX_BRANCH_REQUESTS): Promise<Claim[]> {
  const localKeys = project(local);
  const vertices = new Map(localKeys.vertices.map(v => [vid(v), v]));
  const edges = new Map(localKeys.edges.map(e => [eid(e), e]));
  const vt = trie([...vertices.keys()]), et = trie([...edges.keys()]);
  const localRoot = graphHead(vt.root, et.root);
  const banner = await send({ helix: MSG, type: "want", id, root: localRoot, limit: 1 }, mirror);
  if (fields(banner, ["helix", "type", "id", "code"]) && banner.helix === MSG && banner.type === "refuse" &&
    banner.id === id && banner.code === "unknown_locus") return [];
  if (fields(banner, common) && banner.helix === MSG && banner.type === "same" &&
    banner.id === id && banner.root === localRoot) return local;
  if (!fields(banner, [...common, "vertices", "edges", "keys", "next"]) ||
    banner.helix !== MSG || banner.type !== "have" || banner.id !== id ||
    !hash(banner.root) || !hash(banner.vertices) || !hash(banner.edges) ||
    graphHead(banner.vertices, banner.edges) !== banner.root ||
    !Array.isArray(banner.keys) || banner.keys.length !== 1) throw new Error("root_mismatch");
  const { vertices: vr, edges: er, root: head } = banner;
  const first = banner.keys[0];
  const kind = typeof first?.key === "string" && first.key.startsWith("v:") ? "v" : "e";
  verifyEntry(first, id, kind === "v" ? vr : er, kind, false);
  const graph: Graph = { vertices: [], edges: [] };
  const newClaims: Claim[] = [];
  let requests = 0;

  async function walk(kind: "e" | "v", path: string, digest: string, index: Trie) {
    if (digest === ZERO) return;
    const known = index.keysFor(digest);
    if (known) {
      for (const key of known) {
        if (kind === "v") graph.vertices.push(vertices.get(key)!);
        else graph.edges.push(edges.get(key)!);
      }
      return;
    }
    if (++requests > maxBranches) throw new Error("too_large");
    const reply = await readBranch(mirror, id, head, kind, path, digest);
    if ("entry" in reply) {
      const leaf = verifyEntry(reply.entry, id, digest, kind, true);
      if (leaf.vertex) graph.vertices.push(leaf.vertex);
      if (leaf.edge) graph.edges.push(leaf.edge);
      if (leaf.claim) newClaims.push(leaf.claim);
      return;
    }
    await walk(kind, path + "0", reply.left, index);
    await walk(kind, path + "1", reply.right, index);
  }
  await Promise.all([walk("v", "", vr, vt), walk("e", "", er, et)]);
  const graphVertices = new Set(graph.vertices.map(v => vid(v)));
  const claims = unionClaims(local.filter(c => graphVertices.has(vid(claimVertex(c)))), newClaims);
  if (root(join(EMPTY, graph)) !== head || root(project(claims)) !== head) throw new Error("root_mismatch");
  return claims;
}

function checkMirrors(mirrors: Mirror[]) {
  const origins = new Set(mirrors.map(mirror => new URL(mirror.url).origin));
  if (origins.size !== mirrors.length || origins.size < 2) throw new Error("independent_mirrors_required");
}

async function gatherIndependent<T>(mirrors: Mirror[], read: (mirror: Mirror) => Promise<T>): Promise<T[]> {
  checkMirrors(mirrors);
  const settled = await Promise.allSettled(mirrors.map(read));
  const ok: T[] = [];
  let firstError: unknown;
  for (const outcome of settled) {
    if (outcome.status === "fulfilled") ok.push(outcome.value);
    else if (firstError === undefined) firstError = outcome.reason;
  }
  if (ok.length < 2) throw firstError ?? new Error("independent_mirrors_required");
  return ok;
}

export async function reconcile(id: string, local: Claim[], mirrors: Mirror[], options?: { maxBranches?: number }) {
  const observations = await gatherIndependent(mirrors, m => readMirror(id, local, m, options?.maxBranches));
  const claims = observations.reduce((acc, next) => unionClaims(acc, next), local);
  const known = new Set(local.map(claimPayload));
  return { root: root(project(claims)), missing: claims.filter(c => !known.has(claimPayload(c))) };
}

function indexEntry(value: unknown, expected: string, leaf: boolean): [string, string] {
  if (!fields(value, ["key", "vertex", "proof"])) throw new Error("root_mismatch");
  const { vertex } = verifyEntry(value, INDEX, expected, "v", leaf);
  const id = vertex?.id.slice(6);
  if (!vertex || vertex.rank !== 0 || !vertex.id.startsWith("index:") || (!isId(id) && !isGraphId(id)))
    throw new Error("root_mismatch");
  return [id, vertex.payload];
}

async function readIndex(mirror: Mirror, local: Trie, maxBranches = MAX_BRANCH_REQUESTS): Promise<[string, string][]> {
  const localRoot = graphHead(local.root, ZERO);
  const banner = await send({ helix: MSG, type: "want", id: INDEX, root: localRoot, limit: 1 }, mirror);
  if (fields(banner, common) && banner.helix === MSG && banner.type === "same" &&
    banner.id === INDEX && banner.root === localRoot) return [];
  if (!fields(banner, [...common, "vertices", "edges", "keys", "next"]) || banner.helix !== MSG ||
    banner.type !== "have" || banner.id !== INDEX || !hash(banner.vertices) || banner.edges !== ZERO ||
    graphHead(banner.vertices, ZERO) !== banner.root || !Array.isArray(banner.keys) ||
    banner.keys.length !== (banner.vertices === ZERO ? 0 : 1)) throw new Error("root_mismatch");
  const head = banner.root as string;
  if (banner.keys.length) indexEntry(banner.keys[0], banner.vertices, false);
  const found: [string, string][] = [];
  let requests = 0;
  async function walk(path: string, digest: string) {
    if (digest === ZERO || local.hasRoot(digest)) return;
    if (++requests > maxBranches) throw new Error("too_large");
    const reply = await readBranch(mirror, INDEX, head, "v", path, digest);
    if ("entry" in reply) found.push(indexEntry(reply.entry, digest, true));
    else {
      await walk(path + "0", reply.left);
      await walk(path + "1", reply.right);
    }
  }
  await walk("", banner.vertices);
  return found;
}

export async function reconcileIndex(local: Readonly<Record<string, string>>, mirrors: Mirror[], options?: { maxBranches?: number }) {
  const { vt } = indexHeads(local);
  const changed = new Map<string, Set<string>>();
  for (const observations of await gatherIndependent(mirrors, mirror => readIndex(mirror, vt, options?.maxBranches))) {
    for (const [id, head] of observations) {
      if (local[id] === head) continue;
      if (!changed.has(id)) changed.set(id, new Set());
      changed.get(id)!.add(head);
    }
  }
  return changed;
}
