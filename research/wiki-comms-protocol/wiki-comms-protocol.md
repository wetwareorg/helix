# The wiki stack as a communication protocol, assuming P = NP (WET-169)

**Question.** Assume P = NP in the strict sense of graph-scaling-laws §7 and §10: one-way functions do not exist, so any search whose answer can be checked in polynomial time is cheap. Under that assumption, which parts of the helix wiki stack still give integrity? And what does the stack look like if it is a protocol between agents, rather than a store with owners? WET-168 states the working assumption: communication supersedes ownership, so index on how efficient and how sound each message is.

**Answer.**
- **Most of helix's integrity is computational (§2), and it falls.** That covers the page hash chain, every Ed25519 signature, the DAH accumulator, `O(x)` and bases `ownerOf`. [`check.py`](check.py) finds a second page for a truncated root in about 2^B tries.
- **What survives needs no one-way function.** That is names, issuer-checked nonces, pin re-reads, process isolation, one writer and deterministic refusals.
- **So helix becomes a protocol.** A page is the transcript of its edits, and `msg/1` ([`docs/speak-protocol.md`](../../docs/speak-protocol.md)) sends only the claims after the root a reader holds. On live pages, `same` is 135 B against a 614 B read (§3).
- **P17, check the message, not the messenger (§4).**

## 1. Scope

The wiki stack is helix plus the values it pins in `docs/organize-stack.md`. P = NP is read strictly (graph-scaling-laws §10): there are no binding commitments and no unforgeable signatures. The weaker reading (search is free, checking costs; P0, P6) follows from it.

## 2. What survives

| helix object | What it gives today | Under P = NP | Why |
|---|---|---|---|
| `cid`, `chash`, locus `root` (contract §3) | names and binding | **name only** | a second preimage is an NP search with a polynomial checker |
| editor RNA signature, `offerSig`, `VerifyResponse.sig`, receipt sig (contract §7) | authorship and role separation | **falls** | forging Ed25519 is an NP search |
| reader / oracle attestations (contract §6) | read level | **falls as proof**; kept as attribution | same |
| offer `nonce` (32 random bytes, stored by the endpoint) | one-time edit slot | **survives** | unpredictability is information-theoretic, and only the issuer checks it |
| pin re-read by `/verify` (`skills/verify-claim.md`) | template claims equal their authority | **survives**, if the channel to the authority is sound | the receiver re-derives the value; no hash or signature is trusted |
| endpoint → verifier → sealer service bindings | the three roles are three processes | **survives** | isolation is physical, not computational (graph-scaling-laws §10, R17–R18) |
| one Store Durable Object serialising appends | prefix order, H5 | **survives** | one writer; no cryptography |
| DAH join (`og-dah/1`) | merge without coordination | **survives as structure** | a join is algebra |
| `og-dah-acc/1` accumulator, 112-byte `O(x)`, SP1/Groth16 | commitment to the graph | **falls** | computational soundness |
| bases ERC-721 `ownerOf`, `sequence-root` commitment | ownership of a chromosome | **falls as proof**; the token id stays a name | chain signatures and the salted hash both fall |
| contract §5 refusal codes, deterministic checkers | stable answers | **survives** | they are functions |

The remaining weakness is the channel to an authority. A TLS session is computational too, so under the strict reading a re-read is only as sound as the network path. The cheapest strengthening that keeps to the table is the one helix already uses for retractions: ask independent sources over independent paths, and refuse on disagreement. That raises the cost of a forgery to controlling every path. Agreement is still not correctness (P5), but here it is being used as transport integrity, not as evidence.

## 3. Bytes on the wire

`check.py` part 3 reads 60 random pages from the live index at getwetware.xyz and measures three answers per page in JCS bytes: the full JSON locus, a `have` delta carrying the last claim, and a `same` reply.

| answer | mean bytes |
|---|---|
| full locus (today's `GET /wiki/{id}`, JSON) | 614 |
| `have`, last claim only | 613 |
| `same` | 135 |
| full locus, pages with more than one claim (6 of 60) | 2,060 |
| `have`, last claim, pages with more than one claim | 843 |

Today most pages hold one paper label, so a delta saves little and the gain comes from `same`. An agent that re-checks pages it already holds pays 135 B per unchanged page instead of the whole locus. The delta gain grows with the number of claims per page.

## 4. Proposed principle

**P17. Check the message, not the messenger.** Accept a message on a check the receiver can run itself on content re-derived from its source, never on the sender's identity, key or signature. P17 is P5 applied to messages, not a separate principle: an exact anchor is a check the receiver runs on re-derived content, so P5 already rules out belief on a signature ([`research/first-principles`](https://github.com/wetwareorg/research/tree/main/first-principles), WET-170).

- *Why it is new.* P10 says re-derive state rather than forward it, and P6 says spend on checking. Neither speaks to identity. Under P = NP, identity is exactly what stops being checkable, so this rule is the only one of the three that changes the protocol.
- *How it fits.* P16 (authority is a reference, narrowed by meet) still governs who may *call* the sealer. P17 governs what a receiver *believes*. Authority sits in isolated processes and nonces; belief comes from re-reads.
- *Falsified by* a helix decision that is sound only if a signature is unforgeable and that cannot be replaced by a receiver-side check, a nonce, or process isolation. The §2 table lists none.

## 5. Upgrades for neighbours (proposals, not done)

- **catalog dah-2.** `O(x)` is computationally sound only. Under P = NP, keep the join and drop the claim that `O(x)` binds; a critic re-runs the check instead (P17).
- **bases.** `ownerOf` is not evidence. A `dna:` page already reads the token as a name. The `printed` replay (`keccak256` print chain) checks consistency, not authenticity.
- **web §13.** S2's roots are names. S6 (refuse, never guess) and S5 (a view is never read back) carry over unchanged and are the parts that do the work.

## 6. Open questions

- Is there a cheap information-theoretic MAC for the agent → endpoint hop (a one-time key delivered with the offer)? It needs a channel the adversary does not see, which is what is missing.
- Should `same` replies be batched over `/index` (one message per index page of roots), so a full re-sync costs one round trip per 5,000 pages?

## Reproduce

```sh
python3 check.py            # parts 1-3; part 3 reads getwetware.xyz
python3 check.py --offline  # parts 1-2 only
python3 check.py --genome ../../genome.json --offline   # this checkout
```

Part 1 fetches helix `genome.json` at commit `4a0d824122afe7605a7234cb6e05346b91d96874` unless `--genome` is given. Part 3's sample is seeded, but the live pages change, so its byte counts drift.
