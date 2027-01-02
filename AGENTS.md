# AGENTS.md — Developer & Agent Notes

## Build profiles & benchmarking
- **Daily development:** Use the `dev` profile (`npm run desktop:dev` runs `cargo run --manifest-path src-tauri/Cargo.toml`). With `[profile.dev.package."*"] opt-level = 2` and `clang` + `wild`, incremental rebuilds are fast.
- **Benchmarking, timing & responsiveness checks:** ALWAYS build and run with **`--release`** (or **`--profile dist`**) before measuring performance, judging UI responsiveness, or asking the user to evaluate speed/feel. Never benchmark or draw performance conclusions from a `dev` build.

## Local debugging logs
- The desktop app writes rotating structured JSONL logs to:
  `~/.local/share/ch.mathieu.folio/logs/folio.log` (2 MiB × 2 files).
- Includes Rust panics, `warn:` messages, frontend `error` / `unhandledrejection`, project picker/open timings, `resolve_photos` timings, autosave errors/slow writes, and exact `firstJsonDiff` paths on `disk_conflict`.
