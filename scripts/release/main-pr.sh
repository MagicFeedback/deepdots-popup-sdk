#!/usr/bin/env bash
# Opens (or updates) the pull request that brings a release into `main`. Never pushes to `main`:
# `main` is protected (PR + approval, no bypass), so a person reviews and merges the PR.
#
# Called by release.yml after the release is published. The tag stays on dev; the PR head is
# the branch `release-to-main/<tag>` pointing at the tagged commit (not at dev's tip, which can
# be ahead of what was released).
#
# Env: GITHUB_SHA, GITHUB_REF_NAME (tag), GITHUB_REPOSITORY, GH_TOKEN.
# Optional: BASE (default main), DRY_RUN=1 (print what it would do, change nothing).
set -euo pipefail

BASE="${BASE:-main}"
TAG="${GITHUB_REF_NAME:?GITHUB_REF_NAME is required}"
SHA="${GITHUB_SHA:?GITHUB_SHA is required}"
REPO="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
BRANCH="release-to-main/$TAG"
DRY="${DRY_RUN:-}"

run() { if [ -n "$DRY" ]; then echo "DRY RUN: $*"; else "$@"; fi; }

git fetch --no-tags origin "$BASE"
if git merge-base --is-ancestor "$SHA" "origin/$BASE"; then
  echo "::notice::$BASE already contains $TAG; no pull request needed."
  exit 0
fi

# Release branch at the tagged commit. A force push is fine: it is our own throwaway branch.
run git push -f origin "$SHA:refs/heads/$BRANCH"

COMMITS="$(git rev-list --count "origin/$BASE..$SHA")"
BODY="Brings release \`$TAG\` into \`$BASE\`. It was already published from the tag on \`dev\` (npm / Maven / GitHub Release): this PR only syncs \`$BASE\` with what was released.

- Release: https://github.com/$REPO/releases/tag/$TAG
- Commit: \`$SHA\` ($COMMITS commits not yet in \`$BASE\`)
- Review the diff and merge with **Create a merge commit** (not squash or rebase), so \`$BASE\` keeps the released commits and the next release does not conflict.
- Opened by the release workflow; GitHub does not run checks on PRs opened with the workflow token. The same commit already passed CI on \`dev\`."

EXISTING="$(gh pr list --repo "$REPO" --base "$BASE" --head "$BRANCH" --state open --json number --jq '.[0].number // empty')"
if [ -n "$EXISTING" ]; then
  run gh pr edit "$EXISTING" --repo "$REPO" --body "$BODY"
  echo "::notice::Pull request #$EXISTING for $TAG to $BASE updated."
  URL="https://github.com/$REPO/pull/$EXISTING"
elif URL="$(run gh pr create --repo "$REPO" --base "$BASE" --head "$BRANCH" --title "Release $TAG: dev to $BASE" --body "$BODY")"; then
  echo "::notice::Pull request for $TAG to $BASE opened: $URL"
else
  # Needs "Allow GitHub Actions to create and approve pull requests" in Settings > Actions > General.
  echo "::error::Could not open the pull request. The release is published; open it by hand: https://github.com/$REPO/compare/$BASE...$BRANCH"
  exit 1
fi
{
  echo "### Release $TAG to $BASE"
  echo "Pull request to review and merge: ${URL:-}"
} >> "${GITHUB_STEP_SUMMARY:-/dev/null}"

# Older release PRs that are still open and whose commit this release already contains are obsolete.
for HEAD_REF in $(gh pr list --repo "$REPO" --base "$BASE" --state open --json headRefName --jq '.[].headRefName | select(startswith("release-to-main/"))'); do
  [ "$HEAD_REF" = "$BRANCH" ] && continue
  OLD_SHA="$(git ls-remote origin "refs/heads/$HEAD_REF" | cut -f1)"
  [ -n "$OLD_SHA" ] || continue
  git fetch -q --no-tags origin "$HEAD_REF" || continue
  if git merge-base --is-ancestor "$OLD_SHA" "$SHA"; then
    run gh pr close "$HEAD_REF" --repo "$REPO" --delete-branch --comment "Superseded by $TAG (${URL:-})."
  fi
done
