#!/bin/sh
# Render's Node worker invokes pnpm build and node dist/index.js.
set -eu
if ! command -v cargo >/dev/null; then
    curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --no-modify-path
    . "$HOME/.cargo/env"
fi
cargo build --release --locked
mkdir -p dist
cp "${CARGO_TARGET_DIR:-target}/release/samebot" dist/samebot
cp scripts/start.js dist/index.js
