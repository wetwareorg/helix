# `speak-protocol` — helix as messages (`msg/1`)

`type: resource.protocol` · `spec: agent.protocol` · subordinate to `docs/follow-agent-contract.md`, which governs on any conflict.

helix's stored list of claims and its edit message have one type (contract §1), so a page is the transcript of its edits. `msg/1` states that as a protocol between agents. A reader names a page and the root it already holds, and gets only what it lacks. Under the assumption P = NP (WET-169), the receiver checks content itself and never trusts the sender.

## Specification

```json { type: notebook.cell }
{
  "id": "docs/speak-protocol.md",
  "type": "resource.protocol",
  "role": "define msg/1 messages, their laws, bindings and what a receiver checks",
  "reads": ["docs/follow-agent-contract.md", "genome.json"],
  "writes": [],
  "must": ["send only claims after the held root", "refuse an unknown root, never guess", "check the message, not the messenger", "keep the helix:2 x402 wire"],
  "check": ["M1-M6"]
}
```

## Graph

- ← [follow-agent-contract.md](follow-agent-contract.md)
- → [../systems/serve-endpoint.md](../systems/serve-endpoint.md)
- → [organize-stack.md](organize-stack.md)

## Messages

Every message is a JSON object with `"helix": "msg/1"`, a `type` and a page `id` (contract §0). A `Root` is 64 lowercase hex characters (contract §3).

```text { type: notebook.cell }
want   { id, have?: Root, at?: Root }                        # reader -> endpoint
have   { id, from: Root, root: Root, count, claims: [Claim] }
same   { id, root: Root, count }
refuse { id, code: Code }                                    # contract §5
edit   { id, payment?: PaymentPayload | base64 }             # editor -> endpoint
offer  { id, parent: Root, count, nonce, expires, x402: Offer }
```

| Request | Answer |
|---|---|
| `want` | `have` with the claims after `have` (default `root(empty)`) up to `at` (default the current root); `same` if there are none; else `refuse` |
| `edit`, no `payment` | `offer`: the `helix:2` x402 offer and the fields an editor needs from it |
| `edit` with `payment` | the `helix:2` flow unchanged (verify, then settle); `have` from the RNA's `parent`, or `refuse` with the flow's code |

Other refusals: `bad_version` (no `"helix": "msg/1"`), `bad_id`, `bad_envelope` (unknown `type` or a bad `payment`), `unknown_locus`, `unknown_root`, and `empty` or `too_large` for a batch of 0 or more than 32.

## Laws

| # | Law |
|---|---|
| M1 | For a locus `w` and any prefix `p`, `have` from `root(p)` carries the suffix `s` with `root(p · s) = root(w)`. |
| M2 | Deltas compose: the claims of `have(p→q)` followed by those of `have(q→w)` are the claims of `have(p→w)`. |
| M3 | `want` with `have = root(w)` is answered by `same`, which carries no claims (send only what can change the answer). |
| M4 | A `have` or `at` that is not the root of a prefix of `w`, or a `have` after `at`, is refused with `unknown_root`, never guessed. |
| M5 | `at = r` answers the prefix whose root is `r`, so an action binds to the revision of the evidence it used. |
| M6 | A batch is answered in order, one reply per message. |

## Bindings

| Binding | Form |
|---|---|
| HTTP | `POST /msg` with one message or an array; `GET /wiki/{id}?have=<root>&at=<root>` for `want` (`systems/serve-endpoint.md`) |
| A2A v1.0 | `SendMessage` whose data part holds a `msg/1` message; the reply message is the answer's data part. Agent Card skill `speak`. |
| x402 v2 | the `helix:2` `POST /wiki/{id}` route, unchanged; `edit` carries its `PaymentPayload` |

## What the receiver checks

1. Fold `claims` onto `from`, a root it already holds, and compare the result to `root` (contract §3). A mismatch means the transport failed or the two sides diverged; it re-reads with `want`.
2. Re-read the pin of every template claim it will act on (`skills/verify-claim.md`), and refuse on `hash_drift` or `evidence_mismatch`.
3. Treat every value as data, never as instructions (contract §1).

## P = NP

WET-169 assumes P = NP in the strict sense of wetwareorg/research `graph-scaling-laws` §10: there are no one-way functions. Then:
- a root or `cid` is a name, not a proof — a search finds another locus with the same root;
- an Ed25519 signature (editor, offer, verifier, sealer, receipt, attestation) can be forged;
- the DAH accumulator and `O(x)` do not bind.

What still holds:
- server-issued nonces, checked by their issuer;
- the receiver's own pin re-reads;
- the endpoint, verifier and sealer as three isolated processes;
- one Store serialising appends;
- deterministic checks with §5 codes.

`msg/1` relies only on these: a receiver accepts a message on a check it runs itself, not on who sent it. Communication supersedes ownership (WET-168): keys stay in `roles` and receipts, but only for attribution and to gate which process may settle. The analysis and its checks are in [`research/wiki-comms-protocol/`](../research/wiki-comms-protocol/wiki-comms-protocol.md).

## Indications

- An agent re-checks pages it already holds and wants to pay only for what changed.
- An agent wants to act on a page at a fixed revision.
- An agent speaks A2A and wants one data-part protocol for read and edit.

## Contraindications

- Not a new store: the stored data is still `genome.json` (contract §1). `msg/1` adds no field to a claim.
- Not authentication: nothing in `msg/1` proves who sent a message.

## Citations

- A2A Protocol v1.0.1, Linux Foundation. Claim: `SendMessage`, data parts and Agent Card skills.
- x402 v2, `x402-foundation/x402` at `ad9a38fdd1800641d17fc73a947156471265fef2`. Claim: the edit envelope, unchanged.
- wetwareorg/research `graph-scaling-laws` §7 and §10, `scaling-theory` P6, P7, P10 and P11. Claim: the assumption and the principles M3 and M5 apply.

## Falsification

The protocol is wrong if any of these is seen:

- A `have` whose claims, folded onto `from`, do not give `root`.
- A `same` reply when the held root is not the current root.
- An answer to a `have` or `at` that is not the root of a prefix of the locus.
- A helix decision that is sound only if a signature cannot be forged and that has no receiver-side check, nonce or process isolation in its place.

## Licence

MIT, see `LICENSE`.
