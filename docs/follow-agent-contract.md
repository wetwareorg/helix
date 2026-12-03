# `follow-agent-contract` — the helix contract

`type: resource.contract` · `spec: agent.contract` · normative. Every other file is subordinate to this one.

helix stores biotechnology knowledge the way a cell stores genes. Claims are kept as **DNA**, edits travel as **RNA**, and readers get a checked page as **protein**. Prose is only ever produced at the protein step. Nothing writes prose back into DNA.

## Specification

```json { type: notebook.cell }
{
  "id": "docs/follow-agent-contract.md",
  "type": "resource.contract",
  "role": "define page IDs, the genome, flow laws, refusals and predicates",
  "reads": ["DISCLAIMER", "genome.json", "ooc/helix.og"],
  "writes": [],
  "must": ["append only", "pin every template claim", "refuse reverse flow", "match codes, not prose"],
  "check": ["H1-H13"]
}
```

## Graph

- ← [read-repository.md](read-repository.md)
- → [pin-references.md](pin-references.md)
- → [../skills/resolve-locus.md](../skills/resolve-locus.md)
- → [../systems/serve-endpoint.md](../systems/serve-endpoint.md)
- → [organize-stack.md](organize-stack.md)
- → [../campaigns/pace-frontier.md](../campaigns/pace-frontier.md)
- → [speak-protocol.md](speak-protocol.md)

## Composition

```toml { type: notebook.cell }
store = "genome.json"          # DNA: canonical claims per page
index = "ooc/helix.og"         # ObjectGraph traversal index
wire = "msg/1"
serve = "systems/serve-endpoint.md"
seal = "systems/seal-page.md"
```

## Indications

- An agent needs a sourced, machine-checkable fact about a gene, transcript, protein, structure or paper.
- An agent wants to submit a claim and check its joined head.
- An agent wants to know how far a claim has been read, not only that it was cited.

## Contraindications

- Not a source of clinical advice, dosing, or wet-lab synthesis protocols (see `DISCLAIMER`).
- Not a Wikipedia mirror. Wikipedia and Wikidata are read-only discovery inputs, never evidence (`docs/pin-references.md`).
- Work stamps are edge admission only; they confer no ownership, priority or authority.

## §0 IDs

A page ID has the form `namespace:reference`:

```text { type: notebook.cell }
id  := ^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$   and namespace in the table below
cid := ^cid:[0-9a-f]{64}$                     # a claim reference, never a page ID
```

| Namespace | Holds | Reference pattern | Example | Authority |
|---|---|---|---|---|
| `hgnc` | human gene | `^[1-9][0-9]*$` | `hgnc:3236` | HGNC |
| `ensembl` | gene or transcript, version dropped | `^ENS[GT][0-9]{11}$` | `ensembl:ENST00000275493` | Ensembl |
| `uniprot` | protein | `^([OPQ][0-9][A-Z0-9]{3}[0-9]\|[A-NR-Z][0-9]([A-Z][A-Z0-9]{2}[0-9]){1,2})$` (no isoform suffix) | `uniprot:P00533` | UniProtKB |
| `pdb` | structure | `^[1-9][A-Z0-9]{3}$` | `pdb:1M17` | wwPDB |
| `chebi` | small molecule | `^[1-9][0-9]*$` | `chebi:15377` | ChEBI |
| `pmid` | paper | `^[1-9][0-9]*$` | `pmid:4913914` | PubMed / Europe PMC |
| `ppr` | preprint (bioRxiv, medRxiv and other servers Europe PMC indexes) | `^PPR[1-9][0-9]*$` | `ppr:PPR1336032` | Europe PMC |
| `dna` | unowned chromosome sequence and print transcript | `^[0-9a-f]{32}## §0 IDs

A page ID has the form `namespace:reference`:

```text { type: notebook.cell }
id  := ^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$   and namespace in the table below
cid := ^cid:[0-9a-f]{64}$                     # a claim reference, never a page ID
```

| Namespace | Holds | Reference pattern | Example | Authority |
|---|---|---|---|---|
| `hgnc` | human gene | `^[1-9][0-9]*$` | `hgnc:3236` | HGNC |
| `ensembl` | gene or transcript, version dropped | `^ENS[GT][0-9]{11}$` | `ensembl:ENST00000275493` | Ensembl |
| `uniprot` | protein | `^([OPQ][0-9][A-Z0-9]{3}[0-9]\|[A-NR-Z][0-9]([A-Z][A-Z0-9]{2}[0-9]){1,2})$` (no isoform suffix) | `uniprot:P00533` | UniProtKB |
| `pdb` | structure | `^[1-9][A-Z0-9]{3}$` | `pdb:1M17` | wwPDB |
| `chebi` | small molecule | `^[1-9][0-9]*$` | `chebi:15377` | ChEBI |
| `pmid` | paper | `^[1-9][0-9]*$` | `pmid:4913914` | PubMed / Europe PMC |
| `ppr` | preprint (bioRxiv, medRxiv and other servers Europe PMC indexes) | `^PPR[1-9][0-9]*$` | `ppr:PPR1336032` | Europe PMC |
| `dna` | unowned chromosome sequence and print transcript | `^[0-9a-f]{32}$` | `dna:2407f4cf57fef567cfc6672450d7c108` | no template pin source configured |
| `rna`, `aas` | unnamed sequence | reserved | — | none yet |

- The reference must match its namespace pattern exactly, so each object has one spelling (`pdb:1m17` is refused). Any other namespace, `aa:` and `doi:10.1038/...` are refused with `bad_id`.
- A `printed` claim points to a print transcript entry by its ordinal and digest. The wiki does not hold the sequence.
- A `plan` stays on the scratch strand. It neither modifies the sequence commitment nor proves a print occurred.
- A `dna:` page is a transcript, never a declaration of a holder or transfer.
- `rna:` and `aas:` are reserved for sequence-addressed pages. The prototype does not create them, because it has no canonical sequence form or authority to resolve against.
- A DOI is reached through its `pmid:`, or its `ppr:` while a preprint has no published version (`skills/resolve-locus.md`), never used as an ID.
- Versions (`ENST00000275493.7`, UniProt `entryVersion 302`) live in the pin, because `.` is outside the ID alphabet.
- One thing has one ID. Cross-references are `same-as` claims, not aliases.

## §1 Three molecules

- **DNA**: the immutable set of accepted claims for a locus.
- **RNA**: an `append` message containing claims and a scoped stamp. It does not carry a parent lock.
- **Protein**: the read-only rendering of a locus.

A claim has exactly `subject`, `predicate`, `object`, `strand`, `pin`, `read`, and optionally `attest`.
The object is one of `{ id }`, `{ cid }`, or `{ lit }`. Attestations record optional attribution and have no effect on authority.

## §2 Two strands

Template claims carry a pin and pass deterministic evidence checks before promotion.
Scratch claims are unpinned, unread hypotheses and do not enter Facts.

## §3 Algebra

A claim's citation id is `cid:` followed by SHA-256 of its RFC 8785 canonical JSON excluding attribution.
The graph binds the full claim using a BLAKE3 payload. Subject and referenced id/cid anchors are rank 0;
a claim payload is rank 1. A predicate edge links its sorted anchors to its claim vertex.
Set union is the only core mutation. The `git/1` root commits to both tries and is not a history hash.

| Predicate | Object | Rule |
|---|---|---|
| `label` | `lit` | template only; equals the pinned authority value; 1–300 printable chars, none of `` ` `` `<` `>` `[` `]` `\|` or newline |
| `located-at` | `lit` | cytoband `^[0-9XY]{1,2}[pq][0-9.]+$` |
| `length` | `lit` | `^[1-9][0-9]*$`; on `dna:`, in bases |
| `sequence-root` | `lit` | template only; `dna:` subject only; `^[0-9a-f]{64}$` |
| `printed` | `lit` | template only; `dna:` subject only; print number and receipt, `^[1-9][0-9]*:[0-9a-f]{64}$` |
| `plan` | `lit` | scratch only; `dna:` subject only; `^tess1:[0-9a-f]{64} [a-z0-9][a-z0-9-]{1,30} [1-9][0-9]{0,5}$` — plan root, machine id, parts |
| `same-as`, `transcribed-to`, `translated-to`, `part-of`, `binds` | `id` | §0 |
| `cites` | `id` | `pmid:` or `ppr:` only |
| `supports`, `refutes` | `cid` | template only; the target must be in the joined locus; the pin must establish the claim (`docs/pin-references.md`) |

A gene-to-protein path is `transcribed-to` from gene to transcript, then `translated-to` from transcript to protein; there is no shortcut predicate.

## §4 Flow laws

Check the message, not the messenger. Public appends require a valid scoped stamp. A private verifier re-reads pins and checks retraction independently of the graph join. The private sealer joins only structurally valid claims. The renderer evaluates refutations before the claims they cite, regardless of insertion order.
For replication, validate the advertised root and inclusion paths and compare independent mirrors.

## §5 Refusal codes

Match on code rather than text. Wire failures use `bad_version`, `bad_envelope`, `bad_id`, `too_large`, `empty`, and `unknown_locus`.
Claim failures use `bad_claim`, `bad_predicate`, `reverse_flow`, `no_label`, `unpinned`, `bad_source`, `hash_drift`, `evidence_mismatch`, `read_ceiling`, `retracted`, and `unavailable`.
Stamp failures use `bad_stamp`, `weak_stamp`, `stamp_mismatch`, `stale_challenge`, and `rate_limited`.
Graph failures use `root_mismatch` and the pinned catalog's D1–D6 codes.

## §6 Read status

`unread`, `metadata-only`, `abstract-read`, `fulltext-claim-checked`, `second-read`, `human-oracle`.
The last two are retained for existing claims. They cannot be established by supplying a key.

## §7 Agents

Start at [the repository router](read-repository.md). See [speak](speak-protocol.md) for the wire and
[pin references](pin-references.md) for evidence checking.

## Licence

MIT.
