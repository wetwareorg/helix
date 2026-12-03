#!/usr/bin/env bash
set -euo pipefail

repo="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
work="${STACK_WORK_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/helix-stack-e2e}"
mkdir -p "$work"
work="$(cd "$work" && pwd -P)"
catalog=f11f1932b6311e8f2beba6d59a825d23a93a2d67
web=520a9354798df40e4656cfdfeb360748f50d49d2

checkout() {
  local path="$1" remote="$2" sha="$3"
  if [[ ! -d "$path/.git" ]]; then git init --quiet "$path"; fi
  if ! git -C "$path" cat-file -e "$sha^{commit}" 2>/dev/null; then
    git -C "$path" fetch --no-tags --depth 1 "$remote" "$sha"
  fi
  git -C "$path" checkout --quiet --detach "$sha"
  test "$(git -C "$path" rev-parse HEAD)" = "$sha"
  test -z "$(git -C "$path" status --porcelain)"
}

export STACK_CATALOG_SHA="$catalog"
export WEB_CHECKOUT="$work/web"
export STACK_WEB_STEP="$repo/e2e/stack/web_step.py"
export STACK_TRANSCRIPT="$work/git1-transcript.json"
export PYTHONPATH="$WEB_CHECKOUT"
export PYTHONDONTWRITEBYTECODE=1

catalog_remote="${STACK_CATALOG_REMOTE:-https://github.com/wetwareorg/catalog.git}"
checkout "$work/catalog" "$catalog_remote" "$catalog"
checkout "$WEB_CHECKOUT" "${STACK_WEB_REMOTE:-https://github.com/wetwareorg/web.git}" "$web"

if [[ -z "${WEB_PYTHON:-}" ]]; then
  python3 -m venv "$work/web-venv"
  export WEB_PYTHON="$work/web-venv/bin/python"
  "$WEB_PYTHON" -m pip install -r "$WEB_CHECKOUT/requirements.txt"
fi
export WEB_PYTHON
(
  cd "$repo/endpoint"
  if [[ ! -x node_modules/.bin/vitest ]]; then npm ci; fi
  npm test -- test/net-communication-protocol.test.ts -t 'runs the pinned cross-repo stack'
)

cargo run --quiet --locked --manifest-path "$repo/critic/Cargo.toml" -p dah-core \
  --example git-transcript-replay -- "$STACK_TRANSCRIPT"
echo "Transcript: $STACK_TRANSCRIPT"

if [[ -z "${CATALOG_AUDIT_SHA:-}" ]]; then
  echo "Step 6 SKIPPED: CATALOG_AUDIT_SHA is unset; catalog transcript-audit is not pinned."
else
  [[ "$CATALOG_AUDIT_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "Invalid CATALOG_AUDIT_SHA" >&2; exit 1; }
  checkout "$work/catalog-audit" "$catalog_remote" "$CATALOG_AUDIT_SHA"
  (cd "$work/catalog-audit/lean" && lake exe transcript-audit "$STACK_TRANSCRIPT")
fi
