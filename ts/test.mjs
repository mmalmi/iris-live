import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HashTree, MemoryStore } from '@hashtree/core';
import {
  buildLiveActivityTemplate,
  canPublishLiveGateway,
  createPlaybackBlockCache,
  encodeWebmDurationPatch,
  extractLiveUuidFromTreeName,
  Fmp4HlsIndex,
  indexedMp4,
  isLiveUuid,
  joinAtTime,
  liveGatewayUrls,
  LiveRecordingFile,
  liveTreeName,
  LiveVideoIndex,
  liveVideoSnapshot,
  normalizePublicRelayHints,
  parseByteRangeHeader,
  parseDvrIndex,
  readEbmlHeader,
  reserveWebmDuration,
  resolveByteRange,
  resolveLiveGatewayOrigin,
  selectLiveSourceMimeTypes,
  validHlsPlaylist,
} from './dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const vectorsDir = path.resolve(__dirname, '..', 'test-vectors');
const vectors = JSON.parse(readFileSync(path.join(vectorsDir, 'vectors.json'), 'utf8'));
const mp4 = new Uint8Array(readFileSync(path.join(vectorsDir, vectors.fmp4.fixtureFile)));

const toHex = bytes => Buffer.from(bytes).toString('hex');
const fromHex = hex => new Uint8Array(Buffer.from(hex, 'hex'));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

test('golden WebM duration reservation, patch, DVR, and join point match vectors', () => {
  const input = fromHex(vectors.webm.inputHex);
  const { bytes: reserved, duration: slot } = reserveWebmDuration(input);
  assert.equal(toHex(reserved), vectors.webm.reservedHex);
  assert.deepEqual(slot, vectors.webm.durationSlot);
  const patch = encodeWebmDurationPatch(slot, vectors.webm.patchDurationMs);
  assert.equal(toHex(patch), vectors.webm.patchHex);

  const idx = new LiveVideoIndex('video/webm;codecs=vp8', false, 6);
  for (let i = 0; i < reserved.length; i += 5) {
    idx.observe(reserved.subarray(i, Math.min(reserved.length, i + 5)));
  }
  assert.deepEqual(idx.dvr, vectors.webm.dvr);
  assert.deepEqual(idx.joinPoint, vectors.webm.joinPoint);
});

test('golden fMP4 HLS playlists, archive header, DVR, and seeks match vectors', () => {
  assert.equal(mp4.length, vectors.fmp4.fixtureSize);
  assert.equal(sha256(mp4), vectors.fmp4.fixtureSha256);

  const idx1s = new LiveVideoIndex('video/mp4;codecs=avc1.42E01E,mp4a.40.2', true, 1);
  for (let i = 0; i < mp4.length; i += 7) {
    idx1s.observe(mp4.subarray(i, Math.min(mp4.length, i + 7)));
  }
  assert.equal(idx1s.hls.playlist(true), vectors.fmp4.livePlaylist1s);
  assert.equal(idx1s.hls.playlist(false), vectors.fmp4.archivePlaylist1s);

  const arch = idx1s.archiveHeader();
  assert.ok(arch);
  assert.equal(arch.offset, vectors.fmp4.archiveHeaderOffset);
  assert.equal(toHex(arch.bytes), vectors.fmp4.archiveHeaderHex);
  assert.equal(sha256(arch.bytes), vectors.fmp4.archiveHeaderSha256);

  assert.deepEqual(idx1s.dvr, vectors.fmp4.dvr);
  assert.deepEqual(idx1s.joinPoint, vectors.fmp4.joinPoint);
  for (const { sec, join } of vectors.fmp4.seeks) {
    assert.deepEqual(joinAtTime(idx1s.dvr, sec), join);
  }

  const idx6s = new Fmp4HlsIndex(undefined, true, 6);
  idx6s.observe(mp4);
  assert.equal(idx6s.playlist(false), vectors.fmp4.archivePlaylist6s);
});

test('golden gateway URLs, playlist validator, byte ranges, and NIP-53 templates', () => {
  assert.deepEqual(
    liveGatewayUrls('https://video.iris.to/', vectors.gateway.pubkey, vectors.gateway.id),
    vectors.gateway.videoUrls,
  );
  assert.deepEqual(
    liveGatewayUrls('https://games.iris.to', vectors.gateway.pubkey, vectors.gateway.id),
    vectors.gateway.gamesUrls,
  );
  for (const p of vectors.gateway.validPlaylists) {
    assert.equal(validHlsPlaylist(p), true);
  }
  for (const p of vectors.gateway.invalidPlaylists) {
    assert.equal(validHlsPlaylist(p), false, `expected invalid: ${JSON.stringify(p)}`);
  }
  for (const br of vectors.gateway.byteRanges) {
    assert.deepEqual(parseByteRangeHeader(br.header), br.parsed);
    assert.deepEqual(resolveByteRange(br.header, br.size), br.resolved);
  }
  assert.deepEqual(
    normalizePublicRelayHints(vectors.activity.relayHintsInput, 3),
    vectors.activity.relayHintsExpected,
  );
  for (const c of vectors.activity.cases) {
    assert.deepEqual(buildLiveActivityTemplate(c.input), c.expected, c.name);
  }
});

test('LiveRecordingFile append/checkpoint round-trips through Hashtree', async () => {
  const store = new MemoryStore();
  const tree = new HashTree({ store });
  const file = new LiveRecordingFile(tree);
  await file.append(mp4.subarray(0, 10_000));
  const firstCid = await file.checkpoint();
  assert.ok(firstCid);
  assert.equal(file.stats.totalSize, 10_000);
  assert.deepEqual(await tree.readFile(firstCid), mp4.subarray(0, 10_000));

  await file.append(mp4.subarray(10_000));
  const secondCid = await file.checkpoint();
  assert.ok(secondCid);
  assert.equal(file.stats.totalSize, mp4.length);
  assert.deepEqual(await tree.readFile(secondCid), mp4);
});

test('liveVideoSnapshot, playback block cache, and codec/UUID edge cases', async () => {
  const store = new MemoryStore();
  const tree = new HashTree({ store });
  const videoFile = await tree.putFile(mp4);

  const snapshot = liveVideoSnapshot({
    cid: videoFile.cid,
    size: mp4.length,
    meta: {
      createdAt: 1750000000000,
      stream: {
        id: vectors.gateway.id,
        mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
        live: true,
        join: vectors.fmp4.joinPoint,
        dvr: vectors.fmp4.dvr,
      },
    },
  });
  assert.ok(snapshot);
  assert.equal(snapshot.live, true);
  assert.equal(snapshot.mimeType, 'video/mp4;codecs=avc1.42E01E,mp4a.40.2');
  assert.deepEqual(snapshot.join, vectors.fmp4.joinPoint);
  assert.deepEqual(snapshot.dvr, vectors.fmp4.dvr);
  assert.equal(indexedMp4(snapshot), true);
  assert.deepEqual(parseDvrIndex(vectors.fmp4.dvr, mp4.length), vectors.fmp4.dvr);
  assert.equal(parseDvrIndex({}, mp4.length), undefined);

  // Playback LRU cache reuses cached block without calling underlying store twice
  let reads = 0;
  const cachedStore = createPlaybackBlockCache({
    async get(hash) { reads++; return store.get(hash); },
  }, 1024 * 1024);
  assert.ok(await cachedStore.get(videoFile.cid.hash));
  assert.ok(await cachedStore.get(videoFile.cid.hash));
  assert.equal(reads, 1);

  assert.equal(readEbmlHeader(new Uint8Array([]), 0), undefined);
  assert.equal(isLiveUuid(vectors.gateway.id), true);
  assert.equal(extractLiveUuidFromTreeName(liveTreeName(vectors.gateway.id)), vectors.gateway.id);
  const validServers = [{ url: 'https://upload.iris.to/', write: true }];
  assert.equal(canPublishLiveGateway(['wss://temp.iris.to/'], validServers), true);
  assert.equal(
    resolveLiveGatewayOrigin(['wss://temp.iris.to/'], validServers, 'https://games.iris.to/'),
    'https://games.iris.to',
  );
  assert.equal(
    resolveLiveGatewayOrigin(['wss://other.relay/'], validServers, 'https://games.iris.to/'),
    undefined,
  );
  assert.deepEqual(
    selectLiveSourceMimeTypes(true, true),
    ['video/webm;codecs=vp8,opus', 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4'],
  );
  assert.deepEqual(
    selectLiveSourceMimeTypes(true, false),
    ['video/webm;codecs=vp8', 'video/webm', 'video/mp4;codecs=avc1.42E01E', 'video/mp4'],
  );
});
