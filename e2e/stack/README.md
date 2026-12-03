# Cross-repo stack E2E

From a checkout with Node 24, Python 3 and Rust available, run `e2e/stack/run.sh`.
The runner checks out the pinned Web and Catalog revisions and installs the Python
requirements in a Web venv. It uses the existing local Vitest mirrors; no services
are deployed or contacted. Set `STACK_WEB_REMOTE` and `STACK_CATALOG_REMOTE` to
use pre-fetched local clones instead of GitHub. Optionally set `WEB_PYTHON` to
the interpreter of an existing Web venv with the pinned requirements installed.

The two mirrors append independent, Web-generated surface and port-derived
git/1 deltas before either syncs. The harness also sends the original pinned flat
port edge through msg/1, checks the three stamp refusals, and discovers each
peer's changed graph through aggregate index slices before fetching and joining
it. The Rust critic replays the canonical transcript, including those refusal and
sync events. The flat port append is checked separately; it is not a git/1
state transition and is not in the transcript.

The transcript is written to `git1-transcript.json` under `STACK_WORK_DIR`
(default: `${XDG_CACHE_HOME:-$HOME/.cache}/helix-stack-e2e`), and CI uploads it.
The recorded `catalog` is the protocol pin from `run.sh`. Set
`CATALOG_AUDIT_SHA` to the auditor commit and make elan/Lake available to enable
`lake exe transcript-audit` from a separate Catalog checkout. In CI, set the
repository variable `CATALOG_AUDIT_SHA` to enable that step. Until then the
runner explicitly reports step 6 as skipped.
