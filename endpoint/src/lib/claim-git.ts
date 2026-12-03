import { blake3 } from "@noble/hashes/blake3.js";
import { hex, utf8 } from "./bytes";
import { GitRefusal, root, vid, type Edge, type Graph, type Vertex } from "./git";
import { jcs, type Json } from "./jcs";
import { cid, claimShapeError, predicateError, type Claim, type Code } from "./model";

export const MAX_CLAIMS = 32;
const zero = "00".repeat(32);

function hash(value: Json): string {
  return hex(blake3(utf8(jcs(value))));
}

export function claimPayload(claim: Claim): string {
  return hash(claim as unknown as Json);
}

export function appendPayload(id: string, claims: Claim[]): string {
  return hash(["helix-append/1", id, claims as unknown as Json]);
}

export function claimVertex(claim: Claim): Vertex {
  const payload = claimPayload(claim);
  return { id: "claim:" + payload, rank: 1, payload };
}

export function project(claims: Claim[]): Graph {
  const vertices = new Map<string, Vertex>();
  const edges: Edge[] = [];
  function ref(v: Vertex) {
    const key = vid(v);
    vertices.set(key, v);
    return { vid: key, rank: v.rank };
  }
  for (const claim of claims) {
    const v = claimVertex(claim);
    const sources = [claim.subject];
    if ("id" in claim.object) sources.push(claim.object.id);
    if ("cid" in claim.object) sources.push(claim.object.cid);
    const src = [...new Set(sources)].map(id => ref({ id, rank: 0, payload: zero }))
      .sort((a, b) => a.vid < b.vid ? -1 : 1);
    edges.push({ label: claim.predicate, src, tgt: [ref(v)], proof: v.payload });
  }
  return { vertices: [...vertices.values()], edges };
}

export function locusRoot(claims: Claim[]): string {
  return root(project(claims));
}

export async function checkClaims(id: string, additions: unknown[], prior: Claim[]): Promise<Code | null> {
  if (additions.length === 0) return "empty";
  for (const value of additions) {
    const invalid = claimShapeError(value);
    if (invalid) return invalid;
    const claim = value as Claim;
    if (claim.subject !== id) return "bad_id";
    const bad = predicateError(claim);
    if (bad) return bad;
  }
  const joined = [...prior, ...additions as Claim[]];
  if (!joined.some(c => c.predicate === "label" && c.strand === "template")) return "no_label";
  const ids = new Set(await Promise.all(joined.map(cid)));
  if (joined.some(c => "cid" in c.object && !ids.has(c.object.cid))) return "bad_predicate";
  return null;
}

export function unionClaims(left: Claim[], right: Claim[], payloadOf: (claim: Claim) => string = claimPayload): Claim[] {
  const claims = new Map<string, { claim: Claim; canonical: string }>();
  for (const claim of [...left, ...right]) {
    const key = payloadOf(claim);
    const canonical = jcs(claim as unknown as Json);
    const prior = claims.get(key);
    if (prior && prior.canonical !== canonical) throw new GitRefusal("collision");
    if (!prior) claims.set(key, { claim, canonical });
  }
  return [...claims.keys()].sort().map(key => claims.get(key)!.claim);
}
