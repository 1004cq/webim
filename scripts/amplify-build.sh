#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
node scripts/check-amplify-env.mjs

export PATH="$HOME/.cargo/bin:$PATH"
export NO_COLOR=true
if ! command -v rustup >/dev/null; then
  curl --proto '=https' --tlsv1.2 --retry 3 -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal
fi
rustup target add wasm32-unknown-unknown

# Amplify only restores paths under the project root. Keep rustup proxies
# and credentials outside this cache, and let Cargo restore crate sources.
cache="$PWD/.amplify-cache"
export CARGO_HOME="$cache/cargo"
# Trunk installs matching wasm-bindgen and wasm-opt releases here on demand.
export XDG_CACHE_HOME="$cache/xdg"
mkdir -p "$cache/tools"
version=0.21.14
arch=$(uname -m)
case "$arch" in
  x86_64) digest=a67f4054b249fe9acc5fabc25de1aebf19783aca3ad6ff64bf34d7da44d0ea20 ;;
  aarch64) digest=e8e2a2bb423ce6702ab9f4f02f8c9ae99d790f0301f7634e986b2dd8706019cc ;;
  *) digest='' ;;
esac
asset="trunk-$arch-unknown-linux-musl.tar.gz"
archive="$cache/tools/$version-$asset"
url="https://github.com/trunk-rs/trunk/releases/download/v$version/$asset"
verify_archive() {
  printf '%s  %s\n' "$digest" "$archive" | sha256sum --check --status
}

# Recheck restored archives too. A corrupt download must never be unpacked.
if [[ -n $digest ]] && { verify_archive 2>/dev/null || curl -fsSL --retry 3 "$url" -o "$archive"; }; then
  verify_archive || { echo 'Trunk SHA-256 mismatch' >&2; exit 1; }
  bin=$(mktemp -d)
  trap 'rm -rf "$bin"' EXIT
  tar -xzf "$archive" -C "$bin" trunk
else
  # Nonstandard architecture or unavailable release mirror.
  bin="$CARGO_HOME/bin"
  if [[ $("$bin/trunk" --version 2>/dev/null || true) != "trunk $version" ]]; then
    cargo install trunk --version "=$version" --locked
  fi
fi
"$bin/trunk" --version
cd frontend
"$bin/trunk" build --release --locked

# Do not publish a frontend whose configured endpoint the static CSP blocks.
# For a new backend, review and update both hosting policies first.
node --input-type=module <<'JS'
import { readFileSync } from 'node:fs'
const hosts = ['src/_headers', '../customHttp.yml']
for (const file of hosts) {
  const sources = readFileSync(file, 'utf8').match(/connect-src ([^;]+);/)?.[1].split(/\s+/) || []
  if (!sources.includes(process.env.WEBIM_SIGNAL_URL) ||
      sources.some(source => source !== "'self'" && !/^wss:\/\/[a-z0-9.-]+(:\d+)?\/[a-z0-9/_-]+$/i.test(source))) {
    throw new Error('Review connect-src in customHttp.yml and frontend/src/_headers for WEBIM_SIGNAL_URL')
  }
}
JS
