#!/usr/bin/env bash
# Check a software-v<version>-mb.N release tag against software/pyproject.toml
# and software/src/rov_firmware/mainboard_release (root CLAUDE.md, "Tags and
# releases"). Prints the outputs software-release.yml appends to
# $GITHUB_OUTPUT; errors go to stderr as GitHub annotations.
set -euo pipefail

tag=${1:?usage: check-release-tag.sh software-v<version>-mb.N}
software=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

fail() {
  echo "::error::$*" >&2
  exit 1
}

declared_version=$(sed -nE 's/^version = "([^"]+)"$/\1/p' "$software/pyproject.toml" | head -n 1)
if [[ $declared_version == *-mb* ]]; then
  fail "software/pyproject.toml must keep upstream's version, not $declared_version"
fi
# Upstream's SemVer and release-candidate checks on the base version.
if [[ ! $declared_version =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$ ]]; then
  fail "software/pyproject.toml version is not SemVer: $declared_version"
fi
if [[ ${declared_version,,} == *-rc* && ! $declared_version =~ -rc\.[1-9][0-9]*$ ]]; then
  fail "Release candidates must use X.Y.Z-rc.N: $declared_version"
fi
if [[ ! $tag =~ ^software-v(.+)-mb\.([1-9][0-9]*)$ || ${BASH_REMATCH[1]} != "$declared_version" ]]; then
  fail "Release tag must be software-v${declared_version}-mb.N: $tag"
fi
# The image reports <version>-mb.<N> from this file to the app
# (rov_firmware/image_version.py), so it must name this tag's N.
tag_release=${BASH_REMATCH[2]}
file_release=$(cat "$software/src/rov_firmware/mainboard_release" 2>/dev/null || true)
if [[ $file_release != "$tag_release" ]]; then
  fail "software/src/rov_firmware/mainboard_release says mb.${file_release}, the tag says mb.${tag_release}: $tag"
fi

# A trailing -mb.N alone is a stable release; other pre-release identifiers
# (1.2.0-rc.3-mb.1) make it a prerelease.
if [[ $declared_version == *-* ]]; then
  prerelease=true
else
  prerelease=false
fi
echo "version=${tag#software-v}"
echo "prerelease=$prerelease"
