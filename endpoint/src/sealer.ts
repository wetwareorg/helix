import { isId, type Claim } from "./lib/model";
import { HASH } from "./lib/git";
import { fields } from "./msg";
import { store, type Env } from "./store";

export { Store } from "./store";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/join")
      return Response.json({ code: "bad_envelope" }, { status: 404 });
    const value: unknown = await request.json();
    if (!fields(value, ["id", "claims", "delta"]) || !isId(value.id) || !Array.isArray(value.claims) ||
      typeof value.delta !== "string" || !HASH.test(value.delta))
      return Response.json({ code: "bad_envelope" }, { status: 400 });
    const result = await store(env).dahJoin(value.id, value.claims as Claim[], value.delta);
    return Response.json(result, { status: "code" in result ? 422 : 200 });
  },
};
