import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import {
  Fmp4HlsIndex,
  joinAtTime,
  LiveVideoIndex,
  reserveWebmDuration,
  validHlsPlaylist,
} from '../ts/dist/index.js';

function ebml(id, payload) {
  const size = payload.length;
  const header = size < 127
    ? Uint8Array.of(...id, 0x80 | size)
    : Uint8Array.of(...id, 0x40 | (size >> 8), size & 0xff);
  const out = new Uint8Array(header.length + size);
  out.set(header);
  out.set(payload, header.length);
  return out;
}

function buildSyntheticWebm(clusters, blocksPerCluster, blockPayload) {
  const parts = [];
  parts.push(ebml([0x1a, 0x45, 0xdf, 0xa3], ebml([0x42, 0x82], new TextEncoder().encode('webm'))));
  parts.push(Uint8Array.of(0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff));
  parts.push(ebml([0x15, 0x49, 0xa9, 0x66], ebml([0x2a, 0xd7, 0xb1], Uint8Array.of(0x0f, 0x42, 0x40))));
  const e1 = ebml([0xd7], Uint8Array.of(1));
  const e2 = ebml([0x83], Uint8Array.of(1));
  const entry = new Uint8Array(e1.length + e2.length);
  entry.set(e1);
  entry.set(e2, e1.length);
  parts.push(ebml([0x16, 0x54, 0xae, 0x6b], ebml([0xae], entry)));

  const keyBlock = new Uint8Array(4 + blockPayload).fill(0x55);
  keyBlock[0] = 0x81; keyBlock[1] = 0; keyBlock[2] = 0; keyBlock[3] = 0x80;
  const keyElem = ebml([0xa3], keyBlock);

  const deltaBlock = new Uint8Array(4 + blockPayload).fill(0x33);
  deltaBlock[0] = 0x81; deltaBlock[3] = 0;

  const clusterHdr = Uint8Array.of(0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff);
  for (let c = 0; c < clusters; c++) {
    const ts = c * 2000;
    parts.push(clusterHdr);
    parts.push(ebml([0xe7], Uint8Array.of((ts >>> 24) & 0xff, (ts >>> 16) & 0xff, (ts >>> 8) & 0xff, ts & 0xff)));
    parts.push(keyElem);
    for (let b = 1; b < blocksPerCluster; b++) {
      const rel = b * 33;
      deltaBlock[1] = (rel >>> 8) & 0xff;
      deltaBlock[2] = rel & 0xff;
      parts.push(ebml([0xa3], deltaBlock));
    }
  }
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

const mp4 = new Uint8Array(readFileSync(new URL('../test-vectors/live-activity.mp4', import.meta.url)));
const webm = buildSyntheticWebm(180, 30, 512);
const { bytes: webmReserved } = reserveWebmDuration(webm);

// Warmup V8
for (let i = 0; i < 20; i++) {
  const idx = new LiveVideoIndex('video/mp4;codecs=avc1.42E01E,mp4a.40.2', true, 1);
  idx.observe(mp4);
}

// 1. fMP4 + HLS streaming indexing (32 KiB chunks)
const fmp4Iters = 1000;
let lastPlaylist = '';
const t0 = performance.now();
for (let iter = 0; iter < fmp4Iters; iter++) {
  const idx = new LiveVideoIndex('video/mp4;codecs=avc1.42E01E,mp4a.40.2', true, 1);
  for (let i = 0; i < mp4.length; i += 32 * 1024) {
    idx.observe(mp4.subarray(i, Math.min(mp4.length, i + 32 * 1024)));
  }
  lastPlaylist = idx.hls.playlist(false);
  idx.archiveHeader();
}
const fmp4Ms = performance.now() - t0;
const fmp4Mb = (mp4.length * fmp4Iters) / (1024 * 1024);
console.log(`ts_fmp4_hls_index: ${fmp4Ms.toFixed(2)} ms for ${fmp4Iters} iters (${(fmp4Mb / (fmp4Ms / 1000)).toFixed(1)} MiB/s)`);

// 2. WebM streaming indexing (16 KiB + 3 byte misaligned chunks)
const webmIters = 50;
let sampleDvr;
const t1 = performance.now();
for (let iter = 0; iter < webmIters; iter++) {
  const idx = new LiveVideoIndex('video/webm;codecs=vp8', false, 6);
  const step = 16 * 1024 + 3;
  for (let i = 0; i < webmReserved.length; i += step) {
    idx.observe(webmReserved.subarray(i, Math.min(webmReserved.length, i + step)));
  }
  sampleDvr = idx.dvr;
  idx.joinPoint;
}
const webmMs = performance.now() - t1;
const webmMb = (webmReserved.length * webmIters) / (1024 * 1024);
console.log(`ts_webm_stream_index: ${webmMs.toFixed(2)} ms for ${webmIters} iters (${(webmMb / (webmMs / 1000)).toFixed(1)} MiB/s, ${sampleDvr.points.length} DVR points)`);

// 3. HLS playlist validation
const plIters = 200_000;
let validCount = 0;
const t2 = performance.now();
for (let i = 0; i < plIters; i++) {
  if (validHlsPlaylist(lastPlaylist)) validCount++;
}
const plMs = performance.now() - t2;
console.log(`ts_valid_hls_playlist: ${plMs.toFixed(2)} ms for ${validCount} iters (${Math.round(plIters / (plMs / 1000))} ops/s)`);

// 4. DVR binary search joinAtTime
const seekIters = 1_000_000;
let acc = 0;
const t3 = performance.now();
for (let i = 0; i < seekIters; i++) {
  acc ^= joinAtTime(sampleDvr, (i % 360) + 0.5).mediaOffset;
}
const seekMs = performance.now() - t3;
if (acc === -1) console.log(acc);
console.log(`ts_dvr_join_at_time: ${seekMs.toFixed(2)} ms for ${seekIters} iters (${(seekIters / (seekMs * 1000)).toFixed(1)}M ops/s)`);

const check = new Fmp4HlsIndex(undefined, true, 6);
check.observe(mp4);
if (!check.playlist(false)) throw new Error('Expected 6s archive playlist');
