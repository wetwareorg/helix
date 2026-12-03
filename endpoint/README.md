# Local endpoint checks

With Node and Cargo available:

    npm ci
    npm test
    npm run typecheck
    (cd ../critic && cargo test -p dah-core --all-targets)

The integration test exercises two in-memory mirrors and their Worker service
bindings and replays the resulting steps in the Rust critic. It makes no live requests.
After changing `DISCLAIMER`, `genome.json`, or `ooc/helix.og`, run `npm run gen`.

See [the msg/1 contract and migration](../docs/speak-protocol.md) for readers and writers.
