# Live Responses experiments

Copy this directory outside the bot checkout first to keep Vitest from discovering upstream tests. Run from the copy with Rust 1.100.1 and OPENAI_API_KEY exported. Both commands send synthetic prompts to gpt-6.3-astra and incur API charges. No Discord access is required. These are standalone experiments. Keep them out of the deployed service and automated CI.

## Typed events and socket multiplexing

```sh
cargo run --locked --manifest-path async-openai/Cargo.toml
```

Expect a lookup in alpha, an independent BETA answer, then PLUM from both an incremental turn and a new connection. The probe checks the answers and prints usage. Cache counts depend on earlier runs. The fixture deliberately fails on an unexpected event schema.

## Embedded Codex transport

```sh
git init codex
git -C codex fetch --depth=1 https://github.com/openai/codex.git 24f95b8ce11b58453b2fc93c0c27e16b8a881034
git -C codex checkout --detach FETCH_HEAD
cargo run --locked --manifest-path codex-api/Cargo.toml
```

Expect two completed turns. Run Cargo against this standalone manifest to use the pinned WebSocket patches without resolving the entire Codex workspace.

See the [decision and limitations](../../docs/rust-runtime.md).
