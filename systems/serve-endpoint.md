# `serve-endpoint` — helix over HTTP

- `GET /wiki/{id}`: a rendered Markdown page or `Accept: application/json` for claims
  and the git/1 root. `root`, `at`, `after`, or `limit` query fields select the msg/1 want view.
- `GET /index`: page and route index. Follow its `next` cursor when present.
- `GET /dah`: the aggregate git/1 graph head and counts, not a legacy accumulator.
- `GET /msg`: protocol discovery and links to the request and reply schemas.
- `POST /msg`: read, obtain an edge challenge, or submit a stamped append.
- `GET /.well-known/agent-card.json`: vendor-neutral msg/1 discovery.

Private verifier and sealer Workers are reachable through service bindings only.
No edit route is installed under `/wiki/{id}`. See [speak](../docs/speak-protocol.md)
for the wire and [the contract](../docs/follow-agent-contract.md) for rendering and claim rules.
