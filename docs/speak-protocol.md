# `speak-protocol` — helix as messages (`msg/1`)

`type: resource.protocol` · `spec: agent.protocol` · subordinate to `docs/follow-agent-contract.md`, which governs on any conflict.

A page is the transcript of its edits (contract §1), so a reader that names the root it holds needs only the claims after it. `msg/1` adds no stored field and proves no sender.

## Specification

```json { type: notebook.cell }
{
  "id": "docs/speak-protocol.md",
  "type": "resource.protocol",
  "role": "define msg/1 messages, their laws and bindings",
  "reads": ["docs/follow-agent-contract.md", "genome.json"],
  "writes": [],
  "must": ["send only claims after the held root", "refuse an unknown root, never guess", "check the message, not the messenger", "keep the helix:2 x402 wire"],
  "check": ["M1-M5"]
}
```

## Graph

- ← [follow-agent-contract.md](follow-agent-contract.md)
- → [../systems/serve-endpoint.md](../systems/serve-endpoint.md)
- → [organize-stack.md](organize-stack.md)

## Messages

JSON objects with `"helix": "msg/1"`, a `type` and a page `id`. `Root` is contract §3.

```text { type: notebook.cell }
want   { id, have?: Root, at?: Root, limit?: 1..32 }
                                         -> have { id, from, root, count, claims, content: "data", more, at?: Root }
                                          | same { id, root, count } | refuse { id, code }
edit   { id }                             -> offer { id, parent, count, nonce, expires, x402 }
edit   { id, payment }                    -> have from the RNA's parent, with settle | refuse { id, code }
[ msg, ... ]  (1 to 32; at most 4 edits)   -> [ reply, ... ] in order
```

`have` defaults to `root(empty)`, `at` to the current root, and `limit` to 32 claims. When `more` is true, the returned `root` and `count` describe the prefix reached by this response and `at` names the pinned target revision. Continue with `have` set to that `root` and `at` unchanged. `content: "data"` labels the claim payload without requiring an HTTP header.

Refusals are contract §5 codes. `bad_version` means no `"helix": "msg/1"`; an unknown message field or invalid limit is `bad_envelope`. An oversized batch is refused whole, before any edits. A refused signed edit returns its refusal code without creating a replacement offer. To request another offer, send `edit` without `payment`. A successful signed edit returns the delta to the settled root and the original signed x402 `SettleResponse` in `settle` (the decoded value of the `PAYMENT-RESPONSE` header on the wiki transport).

Normative JSON Schema (Draft 2020-12): [requests](../endpoint/src/msg-request.schema.json) and [replies](../endpoint/src/msg-reply.schema.json). The schemas describe the wire shape; signatures, pins and prefix roots still require the checks below. x402 objects retain their independent extension rules.

## Laws

| # | Law |
|---|---|
| M1 | `have` from `root(p)` carries `s` with `root(p · s)` equal to the returned `root`. |
| M2 | Successive `have` deltas from `p` through `q` to `w` carry the same claims as the full interval from `p` to `w`. |
| M3 | `have = root(w)` is answered by `same`. |
| M4 | A `have` or `at` that is not a prefix root, or a `have` after `at`, is refused with `unknown_root`. |
| M5 | `at = r` bounds the answer to the prefix whose root is `r`. If paginated, following its `at` and `root` reaches exactly `r`. |

## Bindings

| Binding | Form |
|---|---|
| HTTP (canonical) | `POST /msg` with JSON; `GET /msg` for discovery and schema URLs. `GET /wiki/{id}?have=&at=&limit=` also carries `want`. No agent framework or version header required. |
| A2A v1.0 | `SendMessage` carries one message or a msg/1 batch in a data part and returns the reply in a data part; Agent Card skill `speak`. JSON-RPC batches are limited to 16 calls and 4 edits total, including nested msg/1 batches. Errors use the A2A JSON-RPC codes and messages without optional vendor-specific details. |

## Receiver

Fold `claims` onto `from` and compare to `root`. On a mismatch, send `want` again. Re-read the pin of every template claim you act on (`skills/verify-claim.md`).

A deterministic client can use ordinary JSON and HTTP: `GET /msg`, load the advertised schemas, then `POST` a `want` with `limit: 1` and no `A2A-Version`. Verify each page root before asking for the next page using the returned `root` and `at`. Repeat with the final root to get `same`. The endpoint's net-communication Vitest suite exercises this flow without a model.

Under P = NP (WET-169) roots are names and signatures can be forged. These two checks are what bind, not the sender: P17 in [`research/wiki-comms-protocol/`](../research/wiki-comms-protocol/wiki-comms-protocol.md).

## Indications

- Re-checking pages you hold, or acting on a page at a fixed revision.

## Contraindications

- Proving who sent a message.

## Citations

- A2A Protocol v1.0.1, Linux Foundation. Claim: `SendMessage`, data parts and Agent Card skills.
- x402 v2, `x402-foundation/x402` at `ad9a38fdd1800641d17fc73a947156471265fef2`. Claim: the edit envelope, unchanged.

## Falsification

- A reply that breaks M1–M5.

## Licence

MIT, see `LICENSE`.
