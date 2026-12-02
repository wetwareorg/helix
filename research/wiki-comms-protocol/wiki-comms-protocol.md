# The wiki stack as a communication protocol, assuming P = NP (WET-169)

**Question.** Assume P = NP in the strict sense of graph-scaling-laws §7 and §10: one-way functions do not exist, so any search whose answer can be checked in polynomial time is cheap. Under that assumption, which parts of the helix wiki stack still give integrity? And what does the stack look like if it is a protocol between agents, rather than a store with owners? WET-168 states the working assumption: communication supersedes ownership, so index on how efficient and how sound each message is.

**Answer.**
- **Most of helix's integrity is computational (§2).** The hash chain over each page, every Ed25519 signature (editor, offer, verifier, sealer, receipt, attestation), the DAH accumulator, the `O(x)` proof and the bases ERC-721 ownership record all rest on one-way functions, and all of them fall. [`check.py`](check.py) shows the shape of the failure on a truncated root: a search finds a different page with the same root in about 2^B tries.
- **Six things survive (§2):**
  - a hash as a *name*, not as proof;
  - a random nonce that is checked by the party that issued it;
  - the receiver's own re-read of a pin;
  - process isolation, such as a service binding or two isolated provers;
  - one writer serialising appends;
  - deterministic checkers with stable refusal codes.

  None of these needs a one-way function.
- **So helix is already most of a protocol (§3).** Contract §1 says the stored list of claims and the edit message have one type: a page is the transcript of its edits. `msg/1` makes that explicit with four message types:
  - `want`: a reader names a page and the root it already holds;
  - `have`: the suffix of claims since that root;
  - `same`: the reader is already current;
  - `refuse`: one §5 code.

  An edit's answer is the `have` delta from its parent. Nothing in `msg/1` depends on who sent a message: the receiver folds the suffix onto a root it already holds and re-reads the pins it cares about.
- **Bytes on the wire (§4).** I sampled 60 live pages. A `same` reply is 135 B against 614 B for a full read. On pages with more than one claim, a delta of the last claim is 843 B against 2,060 B. Most live pages hold one claim (paper labels), so the gain today is mostly `same`.
- **P17, check the message, not the messenger (proposed, §5).** Accept a message on a check the receiver can run itself, never on who sent it. This is P10 (re-derive from source) and P6 (spend on checking) applied to identity. It is what "communication supersedes ownership" means once signatures are free to forge.
- **Implemented in helix (§6).** `msg/1` is live in helix as `POST /msg`, as `GET /wiki/{id}?have=<root>` and as an A2A data part. The `helix:2` x402 wire is unchanged.

## 1. Scope

"The wiki stack" here means helix (the `endpoint/` Workers, the specs it serves and `genome.json`), plus the values it pins from the layers below it in `docs/organize-stack.md`:
- the bases chromosome token;
- the web sequence root, `loop1` and `surface1`;
- the tesseract plan root;
- catalog dah-2.

The assumption is used strictly. graph-scaling-laws §7 uses P = NP to say search is cheap. §10 draws the consequence used here: without one-way functions there are no computationally binding commitments and no unforgeable signatures. The weaker reading, that search is free and checking is the cost (P0, P6), is implied by the strict one, so everything below holds under both readings.

## 2. What survives

| helix object | What it gives today | Under P = NP | Why |
|---|---|---|---|
| `cid`, `chash`, locus `root` (contract §3) | names and binding | **name only** | a second preimage is an NP search with a polynomial checker |
| editor RNA signature, `offerSig`, `VerifyResponse.sig`, receipt sig (§7) | authorship and role separation | **falls** | forging Ed25519 is an NP search |
| reader / oracle attestations (§6) | read level | **falls as proof**; kept as attribution | same |
| offer `nonce` (32 random bytes, stored by the endpoint) | one-time edit slot | **survives** | unpredictability is information-theoretic, and only the issuer checks it |
| pin re-read by `/verify` (`skills/verify-claim.md`) | template claims equal their authority | **survives**, if the channel to the authority is sound | the receiver re-derives the value; no hash or signature is trusted |
| endpoint → verifier → sealer service bindings | the three roles are three processes | **survives** | isolation is physical, not computational (graph-scaling-laws §10, R17–R18) |
| one Store Durable Object serialising appends | prefix order, H5 | **survives** | one writer; no cryptography |
| DAH join (`og-dah/1`) | merge without coordination | **survives as structure** | a join is algebra |
| `og-dah-acc/1` accumulator, 112-byte `O(x)`, SP1/Groth16 | commitment to the graph | **falls** | computational soundness |
| bases ERC-721 `ownerOf`, `sequence-root` commitment | ownership of a chromosome | **falls as proof**; the token id stays a name | chain signatures and the salted hash both fall |
| §5 refusal codes, deterministic checkers | stable answers | **survives** | they are functions |

The remaining weakness is the channel to an authority. A TLS session is computational too, so under the strict reading a re-read is only as sound as the network path. The cheapest strengthening that keeps to the table is the one helix already uses for retractions: ask independent sources over independent paths, and refuse on disagreement. That raises the cost of a forgery to controlling every path. Agreement is still not correctness (P5), but here it is being used as transport integrity, not as evidence.

## 3. The protocol

One message type per arrow of contract §4. Every message is JSON with `"helix": "msg/1"` and a `type`:

```text
want   { id, have?: Root, at?: Root }        reader → endpoint
have   { id, from: Root, root: Root, count, claims: [Claim] }
same   { id, root: Root, count }
refuse { id, code: Code }
edit   { id, payment?: PaymentPayload }      editor → endpoint; no payment → offer
offer  { id, parent: Root, count, nonce, expires, x402: Offer }
```

- **Laws.** For any locus `w` and any prefix `p` of it, `have(p)` carries the suffix `s` with `root(p · s) = root(w)`. Deltas compose: `have(p→q) · have(q→w) = have(p→w)`. `want` with `have = root(w)` is answered by `same`, which carries no claims (P7). A `have` or `at` root that is not the root of a prefix of `w` is refused with `unknown_root`, never guessed (S6). `at = r` answers the prefix whose root is `r`, so an action can bind to the revision of the evidence it used (P11).
- **What the receiver checks.** It folds `claims` onto `from`, a root it already holds, and compares the result to `root`. Then it re-reads the pins of any template claim it will act on. Under P = NP the fold detects transport errors and honest divergence, not forgery. The re-read is what detects forgery. Nothing in `msg/1` makes the reader trust the sender.
- **Edits.** `edit` without `payment` returns `offer`. With `payment` (the `helix:2` x402 `PaymentPayload`, unchanged), the endpoint verifies, settles, and answers `have` from the offer's parent. An editor then holds the new root without a second read.
- **Ownership.** Nothing in `msg/1` names an owner. Keys remain in `genome.json roles` and in receipts as attribution and for `helix:2` compatibility. They gate which process may call `/settle` (isolation), not which content is true.

## 4. Bytes on the wire

`check.py` part 3 reads 60 random pages from the live index at getwetware.xyz and measures three answers per page in JCS bytes: the full JSON locus, a `have` delta carrying the last claim, and a `same` reply.

| answer | mean bytes |
|---|---|
| full locus (today's `GET /wiki/{id}`, JSON) | 614 |
| `have`, last claim only | 613 |
| `same` | 135 |
| full locus, pages with more than one claim (6 of 60) | 2,060 |
| `have`, last claim, pages with more than one claim | 843 |

Today most pages hold one paper label, so a delta saves little and the gain comes from `same`. An agent that re-checks pages it already holds pays 135 B per unchanged page instead of the whole locus. The delta gain grows with the number of claims per page.

## 5. Proposed principle

**P17. Check the message, not the messenger.** Accept a message on a check the receiver can run itself on content re-derived from its source, never on the sender's identity, key or signature.

- *Why it is new.* P10 says re-derive state rather than forward it, and P6 says spend on checking. Neither speaks to identity. Under P = NP, identity is exactly what stops being checkable, so this rule is the only one of the three that changes the protocol.
- *How it fits.* P16 (authority is a reference, narrowed by meet) still governs who may *call* the sealer. P17 governs what a receiver *believes*. Authority sits in isolated processes and nonces; belief comes from re-reads.
- *Falsified by* a helix decision that is sound only if a signature is unforgeable and that cannot be replaced by a receiver-side check, a nonce, or process isolation. §2 lists none.

## 6. In helix

The protocol is specified in [`docs/speak-protocol.md`](../../docs/speak-protocol.md) and served by the endpoint:
- `POST /msg` takes one `msg/1` message or a batch, answered in order;
- `GET /wiki/{id}?have=<root>` and `?at=<root>` answer `have` or `same` as JSON;
- an A2A `SendMessage` whose data part holds `"helix": "msg/1"` is answered with the reply message as a data part.

The `helix:2` x402 routes and their signatures are unchanged, so existing writers keep working.

## 7. Upgrades for neighbours (proposals, not done)

- **catalog dah-2.** `O(x)` is computationally sound only. Under P = NP, keep the join and drop the claim that `O(x)` binds; a critic re-runs the check instead (P17).
- **bases.** `ownerOf` is not evidence. A `dna:` page already reads the token as a name. The `printed` replay (`keccak256` print chain) checks consistency, not authenticity.
- **web §13.** S2's roots are names. S6 (refuse, never guess) and S5 (a view is never read back) carry over unchanged and are the parts that do the work.

## 8. Open questions

- Is there a cheap information-theoretic MAC for the agent → endpoint hop (a one-time key delivered with the offer)? It needs a channel the adversary does not see, which is what is missing.
- Should `same` replies be batched over `/index` (one message per index page of roots), so a full re-sync costs one round trip per 5,000 pages?

## Reproduce

```sh
python3 check.py            # parts 1-3; part 3 reads getwetware.xyz
python3 check.py --offline  # parts 1-2 only
python3 check.py --genome ../../genome.json --offline   # this checkout
```

Part 1 fetches helix `genome.json` at commit `4a0d824122afe7605a7234cb6e05346b91d96874` unless `--genome` is given. Part 3's sample is seeded, but the live pages change, so its byte counts drift.
