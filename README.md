# iris-live

Shared **Hashtree Live Streaming** primitives in **Rust** (`iris-live`) and **TypeScript** (`@iris/live`), verified bit-for-bit against shared cross-language conformance vectors (`test-vectors/vectors.json`) and a live bidirectional Rust ↔ TypeScript interop gate.

Used across `iris-video` (`video.iris.to`), `iris-games` (`games.iris.to`), and native Iris apps.

## What's Inside

- **`rust/` (`iris-live` crate):** Pure, zero-IO Rust implementations of streaming EBML header parsing & WebM duration reservation/patching, zero-allocation ISO-BMFF fMP4 box/fragment parsing & HLS v7 byte-range playlist generation, progressive 256-point DVR & join-point indexing, HLS gateway validation & byte-range parsing, snapshot parsing, and NIP-53 (`kind: 30311`) event templates.
- **`ts/` (`@iris/live` package):** Matching optimized TypeScript implementation plus browser `LiveRecordingFile`, `LiveStorage`, `LiveVideoPlayback` (MSE), `createCameraRenditionInput`, `startLiveRecorder`, and headless `HashtreeLiveBroadcast`.
- **`worker/` (`iris-live-hls` Cloudflare Worker):** Optimized JS/TS HLS media gateway serving `video.iris.to/live/*` and `games.iris.to/live/*` with singleflight thundering-herd coalescing, bounded L1 isolate caches (verified roots, immutable directory entries, playlists, verified blocks), `ETag`/`If-None-Match` `304`, zero-copy `readBounded`, per-stream rate limits, and monthly budget guard.
- **`test-vectors/vectors.json` & `test-vectors/live-activity.mp4`:** Canonical cross-language parity vectors verified by both `cargo test` and `pnpm --dir ts test`.
- **`bench/ts-bench.mjs`, `rust/examples/bench_live.rs`, & `worker/bench.mjs`:** Repeatable throughput and stampede benchmarks for TS, Rust, and Cloudflare Worker paths.

## Checks & Release Gate

```bash
node scripts/release-gate.mjs
# Deploy Cloudflare HLS Worker (video.iris.to/live/* & games.iris.to/live/*):
pnpm --dir worker run deploy
```
