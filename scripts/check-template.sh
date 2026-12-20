#!/usr/bin/env bash
# Check that the Deploy to Cloudflare template repo (meirdick/cf-orbs-template) matches the cf-orbs
# release on npm: the wrangler pin, the Worker source, dispatch.sh, the provider image and the orb
# image. The button deploys what the template holds, so a stale template gives button users old code.
# Fix: regenerate the template with the maintainer generator (see CONTRIBUTING.md, Releases).
#
# Usage: scripts/check-template.sh [npm version, default latest] [template git URL]
set -euo pipefail
version=${1:-latest}
repo=${2:-https://github.com/meirdick/cf-orbs-template.git}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

git clone -q --depth 1 "$repo" "$work/template"
(cd "$work" && npm pack -q "cf-orbs@$version" >/dev/null && tar -xzf cf-orbs-*.tgz)
pkg="$work/package"
tpl="$work/template"
echo "cf-orbs $(node -p "require('$pkg/package.json').version") vs $repo"

fail=0
want=$(node -p "require('$pkg/package.json').dependencies.wrangler")
have=$(node -p "require('$tpl/package.json').devDependencies.wrangler")
if [ "$want" = "$have" ]; then echo "PASS wrangler $have"; else echo "FAIL wrangler: template $have, CLI $want"; fail=1; fi

check() { # <label> <CLI templates path> <template path>
  if diff -r -q "$pkg/templates/$2" "$tpl/$3" >/dev/null; then echo "PASS $1"; else
    echo "FAIL $1 differs:"; diff -r -q "$pkg/templates/$2" "$tpl/$3" | sed 's/^/  /' || true; fail=1
  fi
}
check "Worker source" worker/src .cf-orbs/worker/src
check "dispatch" dispatch .cf-orbs/dispatch
check "provider" provider .cf-orbs/provider
check "orb image" image/Dockerfile image/Dockerfile

if [ "$fail" = 1 ]; then
  echo "Failed: the template repo lags cf-orbs $version — fix: regenerate it (CONTRIBUTING.md, Releases)"
  exit 1
fi
