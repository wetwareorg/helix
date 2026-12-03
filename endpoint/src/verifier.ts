import { checkPins } from "./lib/verify";
import { checkClaims, MAX_CLAIMS } from "./lib/claim-git";
import { isId, type Claim } from "./lib/model";
import { fields } from "./msg";
import { store, type Env } from "./store";

export { Store } from "./store";

type VerifierEnv = Env & { AUTHORITY_MIRRORS?: string };

export default {
  async fetch(request: Request, env: VerifierEnv): Promise<Response> {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/check")
      return Response.json({ code: "bad_envelope" }, { status: 404 });
    const value: unknown = await request.json();
    if (!fields(value, ["id", "claims", "delta"]) || !isId(value.id) || !Array.isArray(value.claims) ||
      value.claims.length > MAX_CLAIMS) return Response.json({ code: "bad_envelope" }, { status: 400 });
    const prior = (await store(env).locus(value.id))?.claims ?? [];
    const code = await checkClaims(value.id, value.claims, prior) ??
      await checkPins(value.claims as Claim[], env.AUTHORITY_MIRRORS, prior.length === 0);
    return code ? Response.json({ code }, { status: code === "unavailable" ? 503 : 422 }) :
      new Response(null, { status: 204 });
  },
};
