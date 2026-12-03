# `transcribe-page` — propose immutable claims

Read [the contract](../docs/follow-agent-contract.md) and
[the pin table](../docs/pin-references.md) first. Prepare at most 32 claims for the
same locus, with deterministic pins for template claims. Request a challenge and
mint a `bit/1` stamp for the exact payload. Submit the claims and stamp with
`msg/1 append`; see [speak](../docs/speak-protocol.md). No signing key is needed.
`pending` does not mean promoted: look for the claims in a later read.
