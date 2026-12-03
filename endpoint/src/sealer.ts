import { isId, type Claim } from "./lib/model";
import { HASH, type Graph } from "./lib/git";
import { isPortEdge, type PortEdge } from "./lib/port";
import { checkEdge, checkVertex, fields, isGraphId, parseMsgJson } from "./msg";
import { portStore, store, type Env } from "./store";

export { Store } from "./store";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== "POST") return Response.json({ code: "bad_envelope" }, { status: 404 });
    const path = new URL(request.url).pathname;
    if (path !== "/join" && path !== "/graph-join" && path !== "/port-join")
      return Response.json({ code: "bad_envelope" }, { status: 404 });
    let value: unknown;
    try { value = parseMsgJson(await request.text()); } catch {
      return Response.json({ code: "bad_envelope" }, { status: 400 });
    }
    if (path === "/join") {
      if (!fields(value, ["id", "claims", "delta"]) || !isId(value.id) || !Array.isArray(value.claims) ||
        typeof value.delta !== "string" || !HASH.test(value.delta))
        return Response.json({ code: "bad_envelope" }, { status: 400 });
      const result = await store(env).dahJoin(value.id, value.claims as Claim[], value.delta);
      return Response.json(result, { status: "code" in result ? 422 : 200 });
    }
    if (path === "/graph-join") {
      if (!fields(value, ["id", "graph"]) || !isGraphId(value.id) || !fields(value.graph, ["vertices", "edges"]) ||
        !Array.isArray(value.graph.vertices) || !value.graph.vertices.every(v => checkVertex(v)) ||
        !Array.isArray(value.graph.edges) || !value.graph.edges.every(e => checkEdge(e)))
        return Response.json({ code: "bad_envelope" }, { status: 400 });
      const result = await store(env).graphJoin(value.id, value.graph as Graph);
      return Response.json(result, { status: "code" in result ? 422 : 200 });
    }
    if (!fields(value, ["id", "edge"]) || (!isId(value.id) && !isGraphId(value.id)) || !isPortEdge(value.edge))
      return Response.json({ code: "bad_envelope" }, { status: 400 });
    const result = await portStore(env, value.id, value.edge.iface).portJoin(value.edge as PortEdge);
    return Response.json(result, { status: "code" in result ? 422 : 200 });
  },
};
