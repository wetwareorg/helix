# `verify-claim` — check evidence

Check the claim's shape, subject, permitted predicate and cited claim membership.
For a template claim, re-read the fixed pin, check its digest and value binding,
enforce the read ceiling and check retraction. A key does not establish authority.
See [the pin table](../docs/pin-references.md) for which records prove which claims.

The verifier Worker is read-only and private. It returns success or a refusal
code; only the sealer may join the candidate into the graph.
