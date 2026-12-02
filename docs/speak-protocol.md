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
want   { id, have?: Root, at?: Root }     -> have { id, from, root, count, claims } | same { id, root, count } | refuse { id, code }
edit   { id }                             -> offer { id, parent, count, nonce, expires, x402 }
edit   { id, payment }                    -> have from the RNA's parent | refuse { id, code }   # helix:2 x402 flow, unchanged
[ msg, ... ]  (1 to 32)                   -> [ reply, ... ] in order
```

`have` defaults to `root(empty)`, and `at` to the current root. Refusals are contract §5 codes. `bad_version` means no `"helix": "msg/1"`, and `bad_envelope` means an unknown `type` or payment.

## Laws

| # | Law |
|---|---|
| M1 | `have` from `root(p)`, for a prefix `p` of `w`, carries `s` with `root(p · s) = root(w)`. |
| M2 | `have(p→q)` then `have(q→w)` carries the claims of `have(p→w)`. |
| M3 | `have = root(w)` is answered by `same`. |
| M4 | A `have` or `at` that is not a prefix root, or a `have` after `at`, is refused with `unknown_root`. |
| M5 | `at = r` answers the prefix whose root is `r`. |

## Bindings

| Binding | Form |
|---|---|
| HTTP | `POST /msg`; `GET /wiki/{id}?have=&at=` for `want` (`systems/serve-endpoint.md`) |
| A2A v1.0 | a `SendMessage` data part holding a message, with the reply as the data part; Agent Card skill `speak` |

## Receiver

Fold `claims` onto `from` and compare to `root`. On a mismatch, send `want` again. Re-read the pin of every template claim you act on (`skills/verify-claim.md`).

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
