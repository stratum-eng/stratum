#!/usr/bin/env bash
# The agent reviewer (SI-105): Codex CLI reading the checkout prepare.sh built
# and verified, answering with findings in a fixed JSON shape.
#
# Everything here runs beside the code under review, so nothing here is a
# security boundary. What holds is outside: the container has no route but the
# AI Gateway intercept, the intercept attaches the token and refuses any other
# model, path or host, and it counts every call against the job's budget. The
# API key Codex sends is a public placeholder the intercept replaces.
#
# Exit codes: 0 the reviewer answered (the answer is at $STRATUM_REVIEW_OUTPUT);
# 1 it gave no usable answer; 2 the job was set up wrong.
set -uo pipefail

: "${STRATUM_REVIEW_MODEL:?}" "${STRATUM_REVIEW_BASE_URL:?}" "${STRATUM_REVIEW_API_KEY:?}"
WORKSPACE="${STRATUM_WORKSPACE:-/workspace}"
DIR="${STRATUM_REVIEW_DIR:-/job/review}"
OUT="${STRATUM_REVIEW_OUTPUT:-/job/out/review.json}"
EFFORT="${STRATUM_REVIEW_EFFORT:-medium}"
SANDBOX="${STRATUM_REVIEW_SANDBOX:-read-only}"
WARM="${STRATUM_WARM_DIR:-/warm}"
CODEX="${STRATUM_CODEX_BIN:-codex}"
NOTES_SCRIPT="${STRATUM_NOTES_SCRIPT:-/opt/stratum/repo-notes.mjs}"
BASE_REF=refs/stratum/base

if [ ! -s "$DIR/brief.md" ]; then
  echo "review: no brief at $DIR/brief.md"
  exit 2
fi
cd "$WORKSPACE" || exit 2
mkdir -p "$(dirname "$OUT")"
rm -f "$OUT"

# Dependencies from the image, when this project's lockfile is the one they
# were installed from. A symlink: nothing is installed and nothing runs.
if [ -d "$WARM/node_modules" ] && [ ! -e node_modules ] && [ -f package-lock.json ] \
  && cmp -s package-lock.json "$WARM/package-lock.json"; then
  ln -s "$WARM/node_modules" node_modules
  echo "review: using the image's installed dependencies (same lockfile)"
else
  echo "review: no installed dependencies match this lockfile; reviewing without node_modules"
fi

# The change, as the reviewer reads it.
git diff --no-color "$BASE_REF" HEAD > "$DIR/diff.patch" || exit 2

# A map of the repository, first in the prompt so reviews of the same base
# share a prefix the provider can serve from its prompt cache. The project's
# own `.stratum/review-notes.md` on the base wins; otherwise a map is built
# from the base tree. Built from the base, so it changes when main does.
NOTES=""
if [ "${STRATUM_REVIEW_NOTES:-0}" = "1" ]; then
  if git cat-file -e "$BASE_REF:.stratum/review-notes.md" 2>/dev/null; then
    git show "$BASE_REF:.stratum/review-notes.md" | head -c 60000 > "$DIR/notes.md"
  else
    node "$NOTES_SCRIPT" "$BASE_REF" > "$DIR/notes.md" 2>/dev/null || : > "$DIR/notes.md"
  fi
  [ -s "$DIR/notes.md" ] && NOTES="$DIR/notes.md"
fi
{
  if [ -n "$NOTES" ]; then
    printf 'A map of the repository at the base commit follows, so you can go straight to the files that matter. Trust it for structure; read the code itself for anything you report.\n\n'
    cat "$NOTES"
    printf '\n\n---\n\n'
  fi
  cat "$DIR/brief.md"
} > "$DIR/prompt.md"

export CODEX_HOME="$DIR/codex-home"
mkdir -p "$CODEX_HOME"
# Model, effort and URL come from the executor: the model and effort are
# checked against a strict pattern there, the URL is the operator's setting.
cat > "$CODEX_HOME/config.toml" <<TOML
model_provider = "stratum-gateway"
model = "${STRATUM_REVIEW_MODEL}"
model_reasoning_effort = "${EFFORT}"

[model_providers.stratum-gateway]
name = "Stratum AI Gateway route"
base_url = "${STRATUM_REVIEW_BASE_URL}"
env_key = "STRATUM_REVIEW_API_KEY"
wire_api = "responses"
request_max_retries = 2
stream_max_retries = 2
TOML
cat > "$CODEX_HOME/schema.json" <<'JSON'
{"type":"object","additionalProperties":false,"required":["findings"],"properties":{"findings":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["file","line","endLine","severity","summary"],"properties":{"file":{"type":"string"},"line":{"type":"integer"},"endLine":{"type":"integer"},"severity":{"type":"string","enum":["blocker","major","minor","nit"]},"summary":{"type":"string"}}}}}}
JSON

echo "review: ${STRATUM_REVIEW_MODEL} at ${EFFORT} effort, sandbox ${SANDBOX}"
"$CODEX" exec --json --ephemeral --skip-git-repo-check \
  --sandbox "$SANDBOX" \
  --output-schema "$CODEX_HOME/schema.json" \
  -o "$OUT" \
  - < "$DIR/prompt.md"
status=$?

if [ -s "$OUT" ] && node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$OUT" 2>/dev/null; then
  echo "review: answered"
  exit 0
fi
echo "review: no usable answer (codex exited ${status})"
exit 1
