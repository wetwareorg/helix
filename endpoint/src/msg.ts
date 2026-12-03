// msg/1, the helix message protocol (docs/speak-protocol.md). A reader names a page and the
// root it already holds and gets only the claims after it (`have`), or `same`. An edit is the
// helix:2 x402 PaymentPayload; its answer is the `have` delta from the edit's parent. Nothing
// here trusts the sender: the receiver folds the suffix onto a root it holds and re-reads pins.
import { HEX64, foldRoot, isId, rootEmpty, type Claim, type Code, type Locus } from "./lib/model";
import { MAX_BODY, readBody, unb64json, type Offer, type SettleResponse } from "./lib/x402";
import type { Json } from "./lib/jcs";

export const MSG = "msg/1";
export const MAX_BATCH = 32;
export const MAX_EDITS = 4;
export const MAX_CLAIMS_PER_REPLY = 32;

export type Want = { helix: typeof MSG; type: "want"; id: string; have?: string; at?: string; limit?: number };
export type Edit = { helix: typeof MSG; type: "edit"; id: string; payment?: Json | string };
export type Have = {
  helix: typeof MSG; type: "have"; id: string; from: string; root: string; count: number; claims: Claim[];
  content: "data"; more: boolean; at?: string; settle?: SettleResponse;
};
export type Same = { helix: typeof MSG; type: "same"; id: string; root: string; count: number };
export type Refuse = { helix: typeof MSG; type: "refuse"; id: string | null; code: Code };
export type OfferMsg = {
  helix: typeof MSG; type: "offer"; id: string; parent: string; count: number; nonce: string; expires: string; x402: Json;
};
export type Reply = Have | Same | Refuse | OfferMsg;

export type EditOutcome = { code: Code; status?: number } | { locus: Locus; settle: SettleResponse };
export type Deps = {
  locus(id: string): Promise<Locus | null>;
  offer(id: string): Promise<Offer>;
  edit(id: string, payment: Json): Promise<EditOutcome>;
};

export function refuse(id: string | null, code: Code): Refuse {
  return { helix: MSG, type: "refuse", id, code };
}

/** A message this endpoint answers, or the code that refuses it. */
export function parseMsg(x: unknown): Want | Edit | Refuse {
  const m = (x && typeof x === "object" && !Array.isArray(x) ? x : null) as Record<string, unknown> | null;
  const id = m && typeof m.id === "string" ? m.id : null;
  if (!m || m.helix !== MSG) return refuse(id, "bad_version");
  if (id === null || !isId(id)) return refuse(id, "bad_id");
  if (m.type === "want") {
    if (Object.keys(m).some((key) => !["helix", "type", "id", "have", "at", "limit"].includes(key))) {
      return refuse(id, "bad_envelope");
    }
    for (const k of ["have", "at"] as const) {
      if (m[k] !== undefined && (typeof m[k] !== "string" || !HEX64.test(m[k] as string))) return refuse(id, "unknown_root");
    }
    const w: Want = { helix: MSG, type: "want", id };
    if (typeof m.have === "string") w.have = m.have;
    if (typeof m.at === "string") w.at = m.at;
    if (m.limit !== undefined) {
      if (typeof m.limit !== "number" || !Number.isInteger(m.limit) || m.limit < 1 || m.limit > MAX_CLAIMS_PER_REPLY) {
        return refuse(id, "bad_envelope");
      }
      w.limit = m.limit;
    }
    return w;
  }
  if (m.type === "edit") {
    if (Object.keys(m).some((key) => !["helix", "type", "id", "payment"].includes(key))) {
      return refuse(id, "bad_envelope");
    }
    const e: Edit = { helix: MSG, type: "edit", id };
    if (m.payment !== undefined) {
      if (typeof m.payment !== "string" && (typeof m.payment !== "object" || m.payment === null || Array.isArray(m.payment))) {
        return refuse(id, "bad_envelope");
      }
      e.payment = m.payment as Json | string;
    }
    return e;
  }
  return refuse(id, "bad_envelope");
}

/**
 * The answer to `want`: the claims after `from` (default root(empty)) up to `to` (default the
 * current root). Either root must be the root of a prefix of the locus, `from` no later than `to`.
 */
export async function answerWant(
  id: string, locus: Locus | null, have?: string, at?: string, limit = MAX_CLAIMS_PER_REPLY,
): Promise<Have | Same | Refuse> {
  if (!locus) return refuse(id, "unknown_locus");
  const to = at ?? locus.root;
  if (have === locus.root && to === locus.root) {
    return { helix: MSG, type: "same", id, root: to, count: locus.claims.length };
  }
  const empty = await rootEmpty();
  const from = have ?? empty;
  let i = from === empty ? 0 : from === locus.root ? locus.claims.length : -1;
  let j = to === empty ? 0 : to === locus.root ? locus.claims.length : -1;
  let pageRoot: string | undefined;
  let root = empty;
  for (let k = 1; k <= locus.claims.length; k++) {
    if (i >= 0 && j >= 0 && (j <= i + limit || pageRoot !== undefined)) break;
    root = await foldRoot(root, locus.claims[k - 1]);
    if (i < 0 && root === from) i = k;
    if (j < 0 && root === to) j = k;
    if (i >= 0 && k === i + limit) pageRoot = root;
  }
  if (i < 0 || j < 0 || i > j) return refuse(id, "unknown_root");
  if (i === j) return { helix: MSG, type: "same", id, root: to, count: j };
  const more = j > i + limit;
  const count = more ? i + limit : j;
  return {
    helix: MSG, type: "have", id, from, root: more ? pageRoot! : to, count, claims: locus.claims.slice(i, count),
    content: "data", more, ...(more && { at: to }),
  };
}

/** The answer to `edit`: the offer, or the delta from the edit's parent once it settles. */
async function answerEdit(e: Edit, deps: Deps): Promise<Reply> {
  if (e.payment === undefined) {
    const offer = await deps.offer(e.id);
    const info = offer.extensions["helix-page"].info;
    return {
      helix: MSG, type: "offer", id: e.id, parent: info.parent, count: info.count,
      nonce: info.nonce, expires: info.expires, x402: offer as unknown as Json,
    };
  }
  const payment = typeof e.payment === "string" ? unb64json(e.payment) : e.payment;
  const parent = (payment as { payload?: { rna?: { parent?: unknown } } } | null)?.payload?.rna?.parent;
  const result = await deps.edit(e.id, payment);
  if ("code" in result) return refuse(e.id, result.code);
  if (typeof parent !== "string" || !HEX64.test(result.settle.transaction)) return refuse(e.id, "unknown_root");
  const delta = await answerWant(e.id, result.locus, parent, result.settle.transaction);
  return delta.type === "have" ? { ...delta, settle: result.settle } : refuse(e.id, "unknown_root");
}

export async function answer(x: unknown, deps: Deps): Promise<Reply> {
  const m = parseMsg(x);
  if (m.type === "refuse") return m;
  if (m.type === "want") return answerWant(m.id, await deps.locus(m.id), m.have, m.at, m.limit);
  return answerEdit(m, deps);
}

/** POST /msg: one message or a batch of up to MAX_BATCH, answered in order. */
export async function speak(request: Request, deps: Deps): Promise<Response> {
  const raw = await readBody(request, MAX_BODY);
  if (raw === null) return Response.json(refuse(null, "too_large"), { status: 413 });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return Response.json(refuse(null, "bad_envelope"), { status: 400 });
  }
  const headers = { "Helix-Content": "data" };
  if (Array.isArray(body)) {
    if (body.length === 0 || body.length > MAX_BATCH || countEdits(body) > MAX_EDITS) {
      return Response.json(refuse(null, body.length ? "too_large" : "empty"), { status: body.length ? 413 : 400, headers });
    }
    const replies: Reply[] = [];
    for (const m of body) replies.push(await answer(m, deps));
    return Response.json(replies, { headers });
  }
  return Response.json(await answer(body, deps), { headers });
}

export function countEdits(messages: unknown[]): number {
  return messages.filter((m) => (m as { type?: unknown } | null)?.type === "edit").length;
}
