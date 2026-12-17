# Iris Live

- Keep `rust/` (`iris-live`), `ts/` (`@iris/live`), and `test-vectors/vectors.json` strictly bit-for-bit interoperable.
- Any EBML/WebM duration, ISO-BMFF fMP4/HLS playlist, DVR/join-point indexing, gateway validation, or NIP-53 template change MUST update both `rust/` and `ts/` plus `test-vectors/vectors.json`, and pass `node scripts/release-gate.mjs`.
- Keep `rust/` pure, transport-agnostic Rust (no network/disk/codec I/O, no C/ASM dependencies) so it compiles cleanly across desktop, mobile, and WASM consumers.
- Keep `ts/` and `worker/` domain-neutral (never hardcode `video.iris.to` or `games.iris.to` as a required host) and preserve zero-allocation streaming hot paths in both languages.
- Keep `worker/` (`iris-live-hls`) in JS/TS (not Rust-WASM) for minimal cold-start latency, zero-copy `caches.default`, and native BoringSSL `crypto.subtle`; preserve singleflight coalescing, bounded L1 caches, `ETag`/`304`, and all upstream/block/size security bounds.
