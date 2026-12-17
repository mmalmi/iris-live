import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildLiveActivityTemplate,
  canPublishLiveGateway,
  encodeWebmDurationPatch,
  Fmp4HlsIndex,
  joinAtTime,
  liveGatewayUrls,
  LiveVideoIndex,
  normalizePublicRelayHints,
  parseByteRangeHeader,
  reserveWebmDuration,
  resolveByteRange,
  validHlsPlaylist,
} from '../ts/dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const toHex = bytes => Buffer.from(bytes).toString('hex');
const fromHex = hex => new Uint8Array(Buffer.from(hex, 'hex'));
const mp4 = new Uint8Array(readFileSync(path.join(rootDir, 'test-vectors', 'live-activity.mp4')));

function ebml(id, payload) {
  return Uint8Array.of(...id, 0x80 | payload.length, ...payload);
}

function concat(...parts) {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

function makeStreamingWebm(clusters, stepMs) {
  const parts = [
    ebml([0x1a, 0x45, 0xdf, 0xa3], ebml([0x42, 0x82], new TextEncoder().encode('webm'))),
    Uint8Array.of(0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff),
    ebml([0x15, 0x49, 0xa9, 0x66], ebml([0x2a, 0xd7, 0xb1], Uint8Array.of(0x0f, 0x42, 0x40))),
    ebml([0x16, 0x54, 0xae, 0x6b], ebml([0xae], concat(ebml([0xd7], Uint8Array.of(1)), ebml([0x83], Uint8Array.of(1))))),
  ];
  for (let i = 0; i < clusters; i++) {
    const t = i * stepMs;
    parts.push(Uint8Array.of(0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff));
    parts.push(ebml([0xe7], t < 256 ? Uint8Array.of(t) : Uint8Array.of((t >> 8) & 0xff, t & 0xff)));
    parts.push(ebml([0xa3], Uint8Array.of(0x81, 0x00, 0x00, 0x80, 0xaa, 0xbb, 0xcc)));
    parts.push(ebml([0xa3], Uint8Array.of(0x81, 0x00, 0x21, 0x00, 0x11, 0x22)));
    parts.push(ebml([0xa3], Uint8Array.of(0x81, 0x00, 0x42, 0x00, 0x33, 0x44)));
  }
  return concat(...parts);
}

function runRust(subcommand, input) {
  const res = spawnSync('cargo', ['run', '--quiet', '--example', 'interop_cli', '--', subcommand], {
    cwd: rootDir,
    input,
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(`interop_cli ${subcommand} failed (${res.status}):\n${res.stderr}\n${res.stdout}`);
  }
  return res.stdout.trim();
}

// === Direction 1: TypeScript generates -> Rust verifies bit-for-bit ===
const webm = makeStreamingWebm(20, 1200);
const { bytes: webmReserved, duration: webmSlot } = reserveWebmDuration(webm);
assert.ok(webmSlot);
const webmDurationMs = 24_750.25;
const webmPatch = encodeWebmDurationPatch(webmSlot, webmDurationMs);

const webmIdx = new LiveVideoIndex('video/webm;codecs=vp8', false, 6);
for (let i = 0; i < webmReserved.length; i += 7) {
  webmIdx.observe(webmReserved.subarray(i, Math.min(webmReserved.length, i + 7)));
}

const mp4Idx1s = new LiveVideoIndex('video/mp4;codecs=avc1.42E01E,mp4a.40.2', true, 1);
for (let i = 0; i < mp4.length; i += 19) {
  mp4Idx1s.observe(mp4.subarray(i, Math.min(mp4.length, i + 19)));
}
const mp4Hls6s = new Fmp4HlsIndex(undefined, true, 6);
mp4Hls6s.observe(mp4);

const fmp4Dvr = mp4Idx1s.dvr;
assert.ok(fmp4Dvr);
const seekChecks = [0, 0.5, 1.5, 2.5, 3.5, 99].map(s => [s, joinAtTime(fmp4Dvr, s)]);

const relayHintsIn = [
  'ws://127.0.0.1:7777',
  'wss://relay.damus.io',
  'wss://temp.iris.to/',
  'wss://relay.primal.net:443',
  'wss://relay.snort.social',
];
const relayHintsOut = normalizePublicRelayHints(relayHintsIn, 3);
const id = '6dfa2dee-1c45-44bc-9ae0-e4017c328cdf';
const pubkey = 'a'.repeat(64);
const activityInput = {
  id,
  pubkey,
  title: 'TS Interop Stream · Iris Games',
  summary: `Watch live: https://games.iris.to/#watch=${pubkey}.${id}`,
  watchUrl: `https://games.iris.to/#watch=${pubkey}.${id}`,
  startedAtMs: 1_750_000_000_000,
  endedAtMs: 1_750_000_120_000,
  createdAtSec: 1_750_000_121,
  relayHints: relayHintsOut,
  gatewayOrigin: 'https://games.iris.to',
  includeRecording: true,
  hashtags: ['gaming', 'iris-games'],
  client: 'iris-games',
  extraTags: [['r', `https://games.iris.to/#/${'c'.repeat(16)}`]],
};
const activityTemplate = buildLiveActivityTemplate(activityInput);
const archiveHdr = mp4Idx1s.archiveHeader();
assert.ok(archiveHdr);

const tsPayload = JSON.stringify({
  webmHex: toHex(webm),
  webmReservedHex: toHex(webmReserved),
  webmSlot,
  webmDurationMs,
  webmPatchHex: toHex(webmPatch),
  webmDvr: webmIdx.dvr,
  webmJoin: webmIdx.joinPoint,
  fmp4LivePlaylist1s: mp4Idx1s.hls.playlist(true),
  fmp4ArchivePlaylist1s: mp4Idx1s.hls.playlist(false),
  fmp4ArchivePlaylist6s: mp4Hls6s.playlist(false),
  fmp4ArchiveHeader: { offset: archiveHdr.offset, bytes: Array.from(archiveHdr.bytes) },
  fmp4Dvr,
  fmp4Join: mp4Idx1s.joinPoint,
  seekChecks,
  activityInput,
  activityTemplate,
  relayHintsIn,
  relayHintsOut,
});

const rustOut = runRust('verify', tsPayload);
assert.equal(rustOut, 'RUST_VERIFIED_TS_OK');

// === Direction 2: Rust generates -> TypeScript verifies bit-for-bit ===
const rustData = JSON.parse(runRust('generate'));
const rustWebm = fromHex(rustData.webmHex);
const { bytes: tsReserved, duration: tsSlot } = reserveWebmDuration(rustWebm);
assert.equal(toHex(tsReserved), rustData.webmReservedHex, 'TS vs Rust reserved WebM mismatch');
assert.deepEqual(tsSlot, rustData.webmSlot, 'TS vs Rust WebM duration slot mismatch');
assert.equal(
  toHex(encodeWebmDurationPatch(tsSlot, rustData.webmDurationMs)),
  rustData.webmPatchHex,
  'TS vs Rust WebM patch mismatch',
);

const tsWebmIdx = new LiveVideoIndex('video/webm;codecs=vp8', false, 6);
for (let i = 0; i < tsReserved.length; i += 29) {
  tsWebmIdx.observe(tsReserved.subarray(i, Math.min(tsReserved.length, i + 29)));
}
assert.deepEqual(tsWebmIdx.dvr, rustData.webmDvr, 'TS vs Rust WebM DVR mismatch');
assert.deepEqual(tsWebmIdx.joinPoint, rustData.webmJoin, 'TS vs Rust WebM join point mismatch');

const tsMp4Idx = new LiveVideoIndex('video/mp4;codecs=avc1.42E01E,mp4a.40.2', true, 1);
for (let i = 0; i < mp4.length; i += 37) {
  tsMp4Idx.observe(mp4.subarray(i, Math.min(mp4.length, i + 37)));
}
assert.equal(tsMp4Idx.hls.playlist(true), rustData.fmp4LivePlaylist1s);
assert.equal(tsMp4Idx.hls.playlist(false), rustData.fmp4ArchivePlaylist1s);
assert.equal(validHlsPlaylist(rustData.fmp4LivePlaylist1s), true);
assert.equal(validHlsPlaylist(rustData.fmp4ArchivePlaylist1s), true);
const tsHdr = tsMp4Idx.archiveHeader();
assert.equal(tsHdr.offset, rustData.fmp4ArchiveHeader.offset);
assert.deepEqual(Array.from(tsHdr.bytes), rustData.fmp4ArchiveHeader.bytes);
assert.deepEqual(tsMp4Idx.dvr, rustData.fmp4Dvr);
assert.deepEqual(tsMp4Idx.joinPoint, rustData.fmp4Join);
for (const [sec, expected] of rustData.seekChecks) {
  assert.deepEqual(joinAtTime(tsMp4Idx.dvr, sec), expected);
}

const tsMp46s = new Fmp4HlsIndex(undefined, true, 6);
tsMp46s.observe(mp4);
assert.equal(tsMp46s.playlist(false), rustData.fmp4ArchivePlaylist6s);

assert.deepEqual(normalizePublicRelayHints(rustData.relayHintsIn, 3), rustData.relayHintsOut);
assert.deepEqual(buildLiveActivityTemplate(rustData.activityInput), rustData.activityTemplate);
assert.equal(canPublishLiveGateway(['wss://temp.iris.to/'], [{ url: 'https://upload.iris.to/', write: true }]), true);
assert.equal(liveGatewayUrls('https://games.iris.to', pubkey, id).streaming, `https://games.iris.to/live/${pubkey}/${id}/index.m3u8`);
assert.deepEqual(parseByteRangeHeader('bytes=0-127'), { start: 0, end: 128 });
assert.deepEqual(resolveByteRange('bytes=100-199', 1000), [100, 200]);

console.log('INTEROP_GATE_PASS: live Rust <-> TypeScript WebM/EBML, fMP4/HLS, DVR, archive patches, gateway, and NIP-53 verified bit-for-bit');
