# `pin-references` — evidence and read ceilings

`type: resource.policy` · `spec: agent.policy` · subordinate to `docs/follow-agent-contract.md`, which governs on any conflict.

A pin says where a claim can be re-read, what value was read there, and how far it was read. This file sets the pin shape, which sources may be pinned, the highest read status each allows, and the retraction gate.

## Specification

```json { type: notebook.cell }
{
  "id": "docs/pin-references.md",
  "type": "resource.policy",
  "role": "define pins, source ceilings, attestations and the retraction gate",
  "reads": ["claim", "authority record"],
  "writes": [],
  "must": ["pin fixed by the pin table", "record rows: value equals the claim object", "paper rows: check the cited record", "three-source retraction gate"],
  "check": ["H3", "H6", "H7"]
}
```

## Graph

- ← [follow-agent-contract.md](follow-agent-contract.md)
- ← [organize-stack.md](organize-stack.md)
- ← [../campaigns/commit-artefact.md](../campaigns/commit-artefact.md)
- → [../skills/verify-claim.md](../skills/verify-claim.md)

## Pin

```text { type: notebook.cell }
Pin = { source: Namespace, release: String, url: URL, field: JsonPointer, digest: "sha256:" Hex }

value(pin)   = JSON value at pin.field in the body of GET pin.url, Accept: application/json
digest(pin)  = "sha256:" + lowercase_hex(sha256(JCS(value(pin))))
binds(c)     = str(value)            == c.object.lit                       # lit objects
             | strip_version(value)  == reference(c.object.id)             # id objects
strip_version("ENST00000275493.7") = "ENST00000275493"
```

- A pin is not chosen freely. `source`, `url` and `field` are fixed by the claim's subject namespace and predicate, from the table below. `{ref}` is the subject reference, or the paper's PMID or Europe PMC preprint id for paper rows, and must match its §0 reference pattern before it is substituted. Any other combination is `bad_source`.
- `release` matches `^[A-Za-z0-9 ._:-]{1,48}$`. Pins are never rendered.
- Fetches use HTTPS, follow no redirects, send no credentials, and stop at 1 MB and 10 s.
- `200` with a JSON body gives the value. `400`, `404` or `410`, an empty result list, or a missing pointer means absent: `unknown_locus` for the `label` pin of a page being created, `evidence_mismatch` for any other claim. Every other outcome (any `3xx`, other `4xx`, `429`, `5xx`, DNS, TLS or connect failure, timeout, oversized or non-JSON body) is `unavailable`.
- `release` is the editor's note of the snapshot read, such as `UniProtKB 2026_04 entryVersion 302` or `Ensembl 116 GRCh38`. It is a hint, not evidence: the verifier checks only its grammar, and `digest` is what is checked. Where the authority serves only its current record (HGNC, the Ensembl REST service), a later change shows up as `hash_drift`.
- There is no retrieval date in the pin.
- A claim whose object the pinned value does not state is refused with `evidence_mismatch`, even if the digest is right.

## Pin table

`source` is the subject namespace, except on the last row, where it is the paper's namespace (`pmid` or `ppr`).

| Subject | Predicate | `url` | `field` |
|---|---|---|---|
| `hgnc` | `label`, `located-at`, `same-as` | `https://rest.genenames.org/fetch/hgnc_id/{ref}` | `/response/docs/0/name`, `/response/docs/0/location`, `/response/docs/0/ensembl_gene_id` |
| `ensembl` | `label`, `transcribed-to` | `https://rest.ensembl.org/lookup/id/{ref}?content-type=application/json` | `/display_name`, `/canonical_transcript` |
| `ensembl` | `translated-to` | `https://rest.ensembl.org/xrefs/id/{ref}?external_db=Uniprot/SWISSPROT;all_levels=1;content-type=application/json` | `/0/primary_id` |
| `uniprot` | `label`, `length` | `https://rest.uniprot.org/uniprotkb/{ref}.json` | `/proteinDescription/recommendedName/fullName/value`, `/sequence/length` |
| `pdb` | `label` | `https://data.rcsb.org/rest/v1/core/entry/{ref}` | `/struct/title` |
| `chebi` | `label` | `https://www.ebi.ac.uk/chebi/backend/api/public/compound/{ref}/` | `/name` |
| `pmid` | `label` | `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=EXT_ID:{ref}%20AND%20SRC:MED&format=json&resultType=core` | `/resultList/result/0/title` |
| `ppr` | `label` | `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=EXT_ID:{ref}%20AND%20SRC:PPR&format=json&resultType=core` | `/resultList/result/0/title` |
| any | `cites`, `supports`, `refutes`, `binds`, `part-of` | the `pmid` or `ppr` `url` above, with the paper's reference | `/resultList/result/0/pmid` (`pmid`), `/resultList/result/0/id` (`ppr`) |

The table is the allowlist. A verifier fetches nothing else, so a pin cannot point at a private address, a path on a shared host, or a site the editor controls.

## Chromosome transcripts

No authority row is configured yet for `dna:` template claims. A `dna:` id names an unowned sequence/print transcript. Readers need a pinned transcript source, not a registry lookup.

## Papers

Papers have no JSON field that states a finding, so `binds` cannot be computed for paper rows.

- For `cites`, the pinned paper must equal the object (`object.id == paper`), the paper record must resolve at Europe PMC with matching digest, and it must clear the three-source retraction gate.
- For `supports`, `refutes`, `binds` and `part-of`, the pinned PMID or preprint id must resolve at Europe PMC with matching digest, respect the open-access read ceiling, and clear the three-source retraction gate across both independent authority paths.
- Optional reader/oracle attestations may be attached for attribution, but are never required for admission and never raise the source ceiling.

## Source ceilings

| Source | Pinnable | Ceiling |
|---|---|---|
| UniProtKB, HGNC, Ensembl, wwPDB, ChEBI JSON record | yes | `fulltext-claim-checked` |
| Open-access paper (Europe PMC `isOpenAccess` = `Y`) | yes | `fulltext-claim-checked` |
| Paywalled paper | yes | `abstract-read` |
| Paper or preprint `label` (title from Europe PMC) | yes | `fulltext-claim-checked` (the title is the record) |
| Crossref, OpenAlex, Citoid | no | retraction gate and discovery only |
| No pin (scratch only) | — | `unread` |
| Wikipedia, Wikidata | no | discovery only: may suggest an ID or a PMID, never a pin |
| Rendered helix page | no | refused as `reverse_flow` |

## Independent authority paths

Configure the private verifier Worker with `AUTHORITY_MIRRORS`, two comma-separated
HTTPS endpoints on distinct origins operated independently. Each endpoint accepts
`GET ?url=<encoded authority URL>` and returns the authority's JSON and HTTP status.
Both paths must independently confirm the pin and clear retraction checks; two
origins are not proof of independent operation, so the operator must verify that
separately. Without the pair, template promotion remains pending rather than falling
back to an unverified read.

## Optional attribution

Reader and oracle attestations are optional metadata. They do not authorize an edit or raise the source ceiling. A paper identity pin verifies that the cited record exists, is non-retracted, and satisfies the read ceiling, without relying on wire signature keys.

## Retraction gate

```text { type: notebook.cell }
gate(paper) =                                               # pmid:<n> or ppr:PPR<n>
  e := Europe PMC search EXT_ID:<ref> AND SRC:MED|PPR (resultType=core, format=json)
  flags :=
    "Retracted Publication", "Preprint-withdrawal" or "Preprint-removal" in e.pubTypeList.pubType
    GET https://api.openalex.org/works/pmid:<pmid>           .is_retracted == true   # pmid
    GET https://api.openalex.org/works/doi:<urlencode(e.doi)> .is_retracted == true  # ppr
    GET https://api.crossref.org/works/<urlencode(e.doi)>    any .message.updated-by[].type == "retraction"
  e.doi must match ^10\.[0-9]{4,9}/[^\s\uD800-\uDFFF]+$ (URL-encoded on fetch, supporting SICI DOIs), or Crossref counts as unavailable
  a 404 from OpenAlex or Crossref means that source has no record and raises no flag
  any flag                     -> retracted
  any source unavailable       -> unavailable   # not a pass
  e has no doi                 -> Crossref is skipped; the other two decide
                                  (for a ppr, OpenAlex is skipped too and Europe PMC decides)
  otherwise                    -> clear
```

Checked on 23 Nov 2026 with `pmid:9500320`: all three flag it. Crossref returned `updated-by` entries of type `retraction` and `correction`, both with `source` = `retraction-watch`.

All three are needed. Citoid is not one of them: it missed the retraction of `pmid:9500320` that the other three caught, and it adds a random `key` on each call.

## Indications

- Before any template claim is settled.
- When re-checking a page after an authority release.

## Contraindications

- Do not treat a citation count, a Wikipedia mention or a model answer as a read.
- Do not raise `read` on an existing claim; append a new claim with the higher status and its attestations.

## Falsification

- A paper later shown retracted passed the gate while all three sources answered.
- Two fetches of the same release give a different `digest`.

## Licence

MIT, see `LICENSE`.
