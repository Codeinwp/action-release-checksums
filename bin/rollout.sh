#!/usr/bin/env bash
#
# Open one PR per product repo adding the "Generate file checksums" step to
# .github/workflows/deploy.yml, inserted right before the first
# "Upload Latest Version to S3" step.
#
# Requires: gh (authenticated), python3. Review each PR — deploy.yml layouts
# drift between repos; the script skips anything it cannot edit cleanly.
#
# Usage:
#   bin/rollout.sh --dry-run          # list repos and show the would-be diff
#   bin/rollout.sh                    # open PRs
#   bin/rollout.sh Codeinwp/neve      # single repo

set -euo pipefail

DRY_RUN=0
ONLY=()
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    *) ONLY+=("$arg") ;;
  esac
done

if [ ${#ONLY[@]} -gt 0 ]; then
  REPOS=("${ONLY[@]}")
else
  # Every repo whose deploy workflow releases to the store.
  # (while-read instead of mapfile: macOS ships bash 3.2)
  REPOS=()
  while IFS= read -r repo; do
    REPOS+=("$repo")
  done < <(gh api -X GET search/code \
    -f q='org:Codeinwp "action-store-release" path:.github/workflows' \
    --paginate --jq '.items[].repository.full_name' | sort -u \
    | grep -v '^Codeinwp/action-store-release$')
fi

STEP=$(cat <<'YAML'
      - name: Generate file checksums
        uses: Codeinwp/action-release-checksums@main
YAML
)

BRANCH="feat/release-checksums"

for repo in "${REPOS[@]}"; do
  echo "==> $repo"
  tmp=$(mktemp -d)
  if ! gh api "repos/$repo/contents/.github/workflows/deploy.yml" \
      --jq '.content' 2>/dev/null | base64 -d > "$tmp/deploy.yml"; then
    echo "    SKIP: no deploy.yml"
    rm -rf "$tmp"
    continue
  fi
  if grep -q 'action-release-checksums' "$tmp/deploy.yml"; then
    echo "    SKIP: already rolled out"
    rm -rf "$tmp"
    continue
  fi
  if ! grep -q 'Upload Latest Version to S3' "$tmp/deploy.yml"; then
    echo "    SKIP: no 'Upload Latest Version to S3' step (manual review needed)"
    rm -rf "$tmp"
    continue
  fi

  python3 - "$tmp/deploy.yml" <<'PY'
import re, sys
path = sys.argv[1]
src = open(path).read()
step = (
    "      - name: Generate file checksums\n"
    "        uses: Codeinwp/action-release-checksums@main\n"
)
# Insert before the "- name: Upload Latest Version to S3" list item,
# matching its exact indentation.
m = re.search(r"^([ \t]*)- name: Upload Latest Version to S3\s*$", src, re.M)
if not m:
    sys.exit("anchor not found")
indent = m.group(1)
step = step.replace("      ", indent)
src = src[: m.start()] + step + src[m.start() :]
open(path, "w").write(src)
PY

  if [ "$DRY_RUN" -eq 1 ]; then
    echo "    would open PR with:"
    grep -n -B1 -A2 'action-release-checksums' "$tmp/deploy.yml" | sed 's/^/      /'
    rm -rf "$tmp"
    continue
  fi

  DEFAULT_BRANCH=$(gh api "repos/$repo" --jq .default_branch)

  if git ls-remote --exit-code --heads "https://github.com/$repo" "$BRANCH" > /dev/null 2>&1; then
    echo "    branch $BRANCH already on remote; skipping push"
  else
    git clone -q --depth 1 "https://github.com/$repo" "$tmp/repo" || { echo "    FAILED: clone"; rm -rf "$tmp"; continue; }
    cp "$tmp/deploy.yml" "$tmp/repo/.github/workflows/deploy.yml"
    (
      cd "$tmp/repo"
      git checkout -q -b "$BRANCH"
      git add .github/workflows/deploy.yml
      git commit -q -m "ci: publish per-file checksum manifests on release"
      git push -q origin "$BRANCH"
    ) || { echo "    FAILED: push"; rm -rf "$tmp"; continue; }
  fi

  gh pr create --repo "$repo" --head "$BRANCH" --base "$DEFAULT_BRANCH" \
    --title "ci: publish per-file checksum manifests on release" \
    --body "$(cat <<'BODY'
Adds the [Codeinwp/action-release-checksums](https://github.com/Codeinwp/action-release-checksums) step before the S3 upload, so every release ships a `<slug>.json` per-file checksum manifest next to the zip. Served by `api.themeisle.com/checksum/{slug}/{version}` and consumed by the Pirate Parrot integrity check.

No new secrets: the JSON rides the existing artifact S3 sync.

Note for review: the step fails the tag build if a zip in `artifact/` has no `Plugin Name`/`Theme Name` header (corrupt or non-WP zip). If this repo intentionally ships non-plugin zips, add `with: { strict: 'false' }`.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
BODY
)" || echo "    FAILED: pr create"
  rm -rf "$tmp"
done
