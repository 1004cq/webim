#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ ! ${WEBIM_SIGNAL_URL:-} =~ ^wss://[^/[:space:]]+/[^[:space:]]+$ ]]; then
  echo 'Set WEBIM_SIGNAL_URL to the deployed wss:// endpoint including its stage.' >&2
  exit 1
fi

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
