#!/usr/bin/env bash
# Linux x86-64 release runner. Do not run lifecycle hooks during the audit.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
asset=cargo-audit-x86_64-unknown-linux-musl-v0.23.0
curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 \
  "https://github.com/rustsec/rustsec/releases/download/cargo-audit/v0.23.0/$asset.tgz" -o "$tmp/audit.tgz"
echo "4f01c74ed84b2dffd0b1d37012a62cdf2a92c96e25bdf8eec7fcc0d4d3eb7811  $tmp/audit.tgz" | sha256sum -c -
tar xzf "$tmp/audit.tgz" -C "$tmp" "$asset/cargo-audit"
"$tmp/$asset/cargo-audit" audit -f frontend/Cargo.lock
(cd signaling && npm audit --ignore-scripts --audit-level=high)
