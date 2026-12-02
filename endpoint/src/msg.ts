// msg/1, the helix message protocol (docs/speak-protocol.md). A reader names a page and the
// root it already holds and gets only the claims after it (`have`), or `same`. An edit is the
// helix:2 x402 PaymentPayload; its answer is the `have` delta from the edit's parent. Nothing
// here trusts the sender: the receiver folds the suffix onto a root it holds and re-reads pins.
import { HEX64, foldRoot, isId, rootEmpty, type Claim, type Code, type Locus } from "./lib/model";
import { b64json, MAX_BODY, readBody, unb64json } from "./lib/x402";
import type { Json } from "./lib/jcs";

export const MSG = "msg/1";
export const MAX_BATCH = 32;

export type Want = { helix: typeof MSG; type: "want"; id: string; have?: string; at?: string };
export type Edit = { helix: typeof MSG; type: "edit"; id: string; payment?: Json | string };
export type Have = { helix: typeof MSG; type: "have"; id: string; from: string; root: string; count: number; claims: Claim[] };
export type Same = { helix: typeof MSG; type: "same"; id: string; root: string; count: number };
export type Refuse = { helix: typeof MSG; type: "refuse"; id: string | null; code: Code };
export type OfferMsg = {
  helix: typeof MSG; type: "offer"; id: string; parent: string; count: number; nonce: string; expires: string; x402: Json;
};
export type Reply = Have | Same | Refuse | OfferMsg;

export type Deps = {
  locus(id: string): Promise<Locus | null>;
  dispatch(request: Request): Promise<Response>;
  origin: string;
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
    for (const k of ["have", "at"] as const) {
      if (m[k] !== undefined && (typeof m[k] !== "string" || !HEX64.test(m[k] as string))) return refuse(id, "unknown_root");
    }
    const w: Want = { helix: MSG, type: "want", id };
    if (typeof m.have === "string") w.have = m.have;
    if (typeof m.at === "string") w.at = m.at;
    return w;
  }
  if (m.type === "edit") {
    const e: Edit = { helix: MSG, type: "edit", id };
    if (m.payment !== undefined) {
      if (typeof m.payment !== "string" && (typeof m.payment !== "object" || m.payment === null)) return refuse(id, "bad_envelope");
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
export async function answerWant(id: string, locus: Locus | null, have?: string, at?: string): Promise<Reply> {
  if (!locus) return refuse(id, "unknown_locus");
  const empty = await rootEmpty();
  const from = have ?? empty;
  const to = at ?? locus.root;
  let i = from === empty ? 0 : -1;
  let j = to === empty ? 0 : -1;
  let root = empty;
  for (let k = 0; k < locus.claims.length && (i < 0 || j < 0); k++) {
    root = await foldRoot(root, locus.claims[k]);
    if (i < 0 && root === from) i = k + 1;
    if (j < 0 && root === to) j = k + 1;
  }
  if (i < 0 || j < 0 || i > j) return refuse(id, "unknown_root");
  if (i === j) return { helix: MSG, type: "same", id, root: to, count: j };
  return { helix: MSG, type: "have", id, from, root: to, count: j, claims: locus.claims.slice(i, j) };
}

/** The answer to `edit`: the offer, or the delta from the edit's parent once it settles. */
async function answerEdit(e: Edit, deps: Deps): Promise<Reply> {
  const headers: Record<string, string> = { Accept: "application/json" };
  let parent: string | undefined;
  if (e.payment !== undefined) {
    const payment = typeof e.payment === "string" ? unb64json(e.payment) : e.payment;
    const rna = (payment as { payload?: { rna?: { parent?: unknown } } } | null)?.payload?.rna;
    if (!rna) return refuse(e.id, "bad_envelope");
    if (typeof rna.parent === "string") parent = rna.parent;
    headers["PAYMENT-SIGNATURE"] = b64json(payment as Json);
  }
  const res = await deps.dispatch(new Request(`${deps.origin}/wiki/${e.id}`, { method: "POST", headers }));
  let body: Record<string, unknown> | null = null;
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    return refuse(e.id, "unavailable");
  }
  if (res.status === 402 && e.payment !== undefined && typeof body?.error === "string" && /^[a-z_]+$/.test(body.error)) {
    return refuse(e.id, body.error as Code);
  }
  if (res.status === 402) {
    const info = (body?.extensions as Record<string, { info?: Record<string, unknown> }> | undefined)?.["helix-page"]?.info;
    if (!info) return refuse(e.id, "unavailable");
    return {
      helix: MSG, type: "offer", id: e.id, parent: info.parent as string, count: info.count as number,
      nonce: info.nonce as string, expires: info.expires as string, x402: body as Json,
    };
  }
  if (!res.ok) return refuse(e.id, ((body?.code as Code) ?? "unavailable"));
  const locus = body as unknown as Locus;
  const delta = await answerWant(e.id, locus, parent);
  return delta.type === "refuse" ? answerWant(e.id, locus) : delta;
}

export async function answer(x: unknown, deps: Deps): Promise<Reply> {
  const m = parseMsg(x);
  if (m.type === "refuse") return m;
  if (m.type === "want") return answerWant(m.id, await deps.locus(m.id), m.have, m.at);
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
    if (body.length === 0 || body.length > MAX_BATCH) {
      return Response.json(refuse(null, body.length ? "too_large" : "empty"), { status: body.length ? 413 : 400 });
    }
    const replies: Reply[] = [];
    for (const m of body) replies.push(await answer(m, deps));
    return Response.json(replies, { headers });
  }
  return Response.json(await answer(body, deps), { headers });
}
