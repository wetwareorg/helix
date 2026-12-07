# `speak-protocol` — msg/1 between helix mirrors

Read [the contract](follow-agent-contract.md) first. The byte contracts are
[`git/1`, `bit/1`, and `port/1` at the pinned catalog revision](../critic/vectors/CATALOG.md).

## Transport and schemas

Discover the protocol with `GET /msg` or `GET /.well-known/agent-card.json`.
Send JSON to `POST /msg`. Every request and reply has `helix: "msg/1"`, a `type`, and
a page `id` (null for a refusal without a page). The
[request](../endpoint/src/msg-request.schema.json) and [reply](../endpoint/src/msg-reply.schema.json)
schemas are closed. A batch of up to 32 requests has at most four appends.
Requests in a batch are processed in order.
No field carries sender-supplied shallow-net weights, levels, or `pq_proof` / signature suites.
Under HOTL (Human Out of the Loop) and `P == NP`, local charter lifecycle commands (`charter`, `amend`, `stop`) are never `msg/1` verbs and refuse as `bad_envelope`: autonomous Thinking Reactors run without human intervention in the loop, and open-web agents/models/SI propose via anonymous Hashcash `append`, never command a reactor loop.

| Request | Fields beyond the common fields | Reply |
| --- | --- | --- |
| `want` | optional `root`, `at`, `after`, `limit` (1–32), `branch` | `have`, `branch`, `same`, or `refuse` |
| `challenge` | none | `challenge { scope, challenge, expires, bits }` |
| `append` | `claims`, `stamp`, optional `delta` | `joined`, `pending`, or `refuse` |
| `append` | a flat `edge` instead of `claims`, and `stamp` | `port` or `refuse` |
| `append` | a git/1 graph `delta` instead of `claims`, and `stamp` | `joined` or `refuse` |

## Page heads and validation

A `want.root` advertises a locally held head. An equal head can return `same`;
a different head does not imply either peer's claims come first. A `have` names
its page head, both trie roots, and a sorted page of graph keys with sibling paths.
Keys are tagged `e:` or `v:`. Claim vertices carry the corresponding claim record.
When `next` is not null, set `after=next` and `at` to the advertised head.
If the head changes before the final page, the receiver must discard the incomplete
snapshot and retry. A partial list of valid paths is not a complete set: recompute
the root of the full received graph and verify its claim projection before union.

A receiver can instead request a compressed trie branch with a pinned `at` head and a path such as `v:010` or `e:` for the edge root. It checks child digests against the expected branch hash, or checks a leaf against its expected digest. If a subtree root already exists locally, its leaves need not travel. The reference client uses this frontier traversal and still recomputes the final remote graph and projection before union.

P17: compare at least two independently operated mirrors or paths. A `same`
reply from just one mirror cannot establish that there is nothing to learn. If
another path presents a different valid head, verify its graph before taking the
union. Different origins in the reference client are necessary, not proof of
independent operators. Revalidate previously unseen template evidence at the
receiving mirror before promotion.

## Aggregate index slices

Use `want` with `id: "index"` to discover changed pages before syncing their
claims. The aggregate is a git/1 graph with no edges and one vertex per page:
`{ id: "index:<page ID>", rank: 0, payload: <page head> }`. Use the same
bounded pagination or pinned `v:` branch requests as for page heads. The
reference client, `reconcileIndex`, skips matching subtrees and checks
independent mirrors for changed vertex slices. Advertised heads are discovery
only; use page-level reconciliation to verify and join the actual claims.

## Open-edge admission

Request a challenge for the page. The stamp scope is `append:<lowercase page ID>`
and its payload is BLAKE3-256 of RFC 8785 canonical JSON
`["helix-append/1", id, claims]`. Mint the first counter whose work meets the
challenge's minimum. Challenges expire and are consumed once after valid work.
Issuance is anonymous and has no shared quota. Each page scope keeps at most
1,024 outstanding challenges for 60 seconds, evicting the oldest on overflow.
Hashcash is a classical anti-spam throttle, not a `P == NP` security boundary; under `P == NP`, only the server-issued random nonce survives as a one-time slot, and any rate-limiting or quota enforcement is a deployment-time edge/channel policy.
The optional `delta` binds the full graph projection of the request, not a
required parent head. A joined reply returns the actual missing delta root and
a 108-byte step. Template submissions are `pending` until their claims are visible
through a read; a pending response is not proof of promotion. On an existing page,
valid scratch claims in a mixed submission join before template verification.
The pending reply follows a durable outbox write. The outbox holds at most
128 pending jobs and checks canonical job equality on `delta` collisions (`collision`). At capacity, a template-only submission is refused with
`promotion_full`; a mixed submission with committed scratch returns `joined`
for the scratch and `promotion: "promotion_full"` for the unqueued template. An alarm
retries unavailable authority paths with one-, two-, and four-minute backoff,
then drops the job. The 15-minute TTL starts at the first verification attempt,
not while the job waits in the queue. A definite refusal does
not promote the template.

## Raw graph appends

Send `append` with `delta: { vertices, edges }` and a page-scoped stamp over
the git/1 delta root. Vertices carry `id`, `payload`, `rank`, and `vid`;
edges carry `eid`, `label`, `proof`, `src`, and `tgt`. The receiver checks
the declared IDs and applies D1–D6 (including both vertex and edge collision checks) against its current graph. A raw graph
starts empty and uses a `git:` ID with 1–32 lowercase letters, digits,
underscores, or hyphens after the colon. This keeps raw graphs separate
from claim loci. Its head
participates in the aggregate index and can be fetched by `want`/`have`.
Raw vertices are not interpreted or rendered as claims.

## Flat ports

Send `append` with `edge: { src, dst, out, iface, combine }` and a page-scoped
stamp whose payload is the catalog port/1 edge ID. The receiver routes joins through the private sealer, unions valid
edges for the `(id, iface)` cut, and returns `port { result: { edge, root } }`
with the edge ID and joined head, or a refusal. Incompatible combines or a
multi-edge `none`/`id` cut produce no new head. Refused edges are not stored.

The private sealer validates every pin in `PORT_PINS` as canonical `web1` before stage evaluation (`root_mismatch` on digest mismatch, `bad_weight` on opaque non-`web1` bytes), evaluates `applyStageUnpacked(pin, srcLevels)` in Q30 integer arithmetic from `PORT_SRC_LEVELS` (keyed by `edge_id` or `edge.src`, falling back to precomputed `PORT_LEVELS` only for historical fixtures), enforces receiver-declared `PORT_COMBINE` (`combine_conflict` on first-writer hijack), and fails closed on `max` cuts unless `PORT_TRUST_CONE` is configured (`unpinned` on missing cone or untrusted sources). Untrusted mirror-advertised blobs (`PORT_CANDIDATES`) are discovery-only and are never auto-enrolled into `PORT_PINS`, `PORT_WEBS`, `PORT_KLINES` or the cone. Neither levels nor weights travel in the request or reply.

The cone and source levels can also be derived locally. `PORT_WEBS` maps `web1` roots to canonical blobs (kept only if they hash to their key and parse). `PORT_KLINES` maps an iface to `{ kline, uses: [{ inputs, target }] }`: a `kline1` record, the `web1` roots of each use's inputs, and its target levels. The sealer replays each record from `PORT_WEBS` (`endpoint/src/lib/kline.ts`), byte for byte, under the integer `inv-mae-2dp` critic; a `psnr-2dp` record is not replayed, since float `log10` is not bit-identical across runtimes. For every K-line it finds recalled, the replayed `%use` `deep1` heads join `PORT_TRUST_CONE` for that iface, each with its deep net's output levels as source levels. A bare `kline1` `%head` names a stage recipe and is never a member. When `edge.src` is a `web1` root in `PORT_WEBS`, its source levels are its `exactDecode`. Static `PORT_SRC_LEVELS` entries still win; a source whose channels differ from the iface's input refuses `mismatch`.

## Relays, offline netmaps, and netcheck (`netmap/1`)

Control/discovery (`index` and `netmap/1`) is decoupled from data transfer. NAT-ed reactors fall back through graded tiers (`direct < peer < blind`) using untrusted blind HTTP/WS relays (`fetchGraphWithFallback`), caching the latest key-free `netmap/1` offline (`NetMapCache`) so peer sync continues when the primary origin is unreachable. Relayed graphs are verified via BLAKE3 trie proofs and, under `P == NP` (`minIndependentPaths >= 2`), cross-checked for byte-identical canonical graph agreement across distinct origins; `netcheck` probes independent mirrors with timeouts and Merkle-verified replies to detect stale `same`-suppression.

## Migration

Writers must replace the old signed headers and direct wiki edits with
`challenge` → `append`. Readers must discard prefix cursors and fetch a new
git/1 head. Mirrors re-project existing stored claims on read; no old root can
be used as a git/1 root. The frozen `%og-dah/1` critic format remains available
for historical vectors, not the live write path.
