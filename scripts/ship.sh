#!/usr/bin/env bash
# One command to publish a new version: npm run ship
#
# Steps: checks the tree is committed, runs the tests and typecheck, bumps the
# patch version and builds both DMGs (npm run dist), commits the bump as
# "Release <version>", then tags, pushes and publishes it (npm run release).
# If the build fails, the version bump is undone so the tree stays clean.

set -euo pipefail

cd "$(dirname "$0")/.."

info() { printf '==> %s\n' "$*"; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }

[ -n "$(git branch --show-current)" ] || fail "HEAD is detached. Check out the branch to release from."
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  fail "The working tree has uncommitted changes. Commit your work first, then run npm run ship."
fi
command -v gh >/dev/null || fail "The gh CLI is not installed. Install it with: brew install gh"
gh auth status >/dev/null 2>&1 || fail "gh is not logged in. Run: gh auth login"

info "Running tests"
npm test --silent >/dev/null 2>&1 || fail "Tests failed. Run npm test to see why. Nothing was changed."
info "Running typecheck"
npm run typecheck --silent >/dev/null 2>&1 || fail "Typecheck failed. Run npm run typecheck to see why. Nothing was changed."

# From here a failed build must not leave a half-done version bump behind.
undo_bump() { git checkout -- package.json package-lock.json 2>/dev/null || true; }
trap 'undo_bump; fail "Build failed. The version bump was undone."' ERR

info "Bumping version and building DMGs"
npm run dist
trap - ERR

VERSION="$(node -p 'require("./package.json").version')"
info "Committing Release $VERSION"
git add package.json package-lock.json
git commit -q -m "Release $VERSION"

info "Publishing $VERSION"
npm run release || fail "Publishing failed after the Release $VERSION commit. Fix the problem, then run npm run release to finish. It reuses the same commit and tag."

info "Shipped Local Proxy $VERSION"
