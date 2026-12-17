#!/bin/sh
# Render's Node worker invokes pnpm build and node dist/index.js.
set -eu
if ! command -v cargo >/dev/null; then
    curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --no-modify-path
    . "$HOME/.cargo/env"
fi
# Render replaces the checkout on deploy, but restores Cargo's home.
if [ "${RENDER:-}" = true ]; then
    export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-${CARGO_HOME:-$HOME/.cargo}/samebot-target}"
fi
cargo build --release --locked
mkdir -p dist
# Don't overwrite the executable mapped by a running worker. On macOS a
# subsequent launch can be killed even when the file's signature is valid.
cp "${CARGO_TARGET_DIR:-target}/release/samebot" "dist/samebot.$$"
mv "dist/samebot.$$" dist/samebot
cp scripts/start.js dist/index.js
