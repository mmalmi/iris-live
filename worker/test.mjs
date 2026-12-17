import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HashTree, MemoryStore, toHex } from '@hashtree/core';
import { HASHTREE_ROOT_KIND } from '@hashtree/nostr';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { Fmp4HlsIndex } from '../ts/dist/index.js';
import { createLiveMediaCache, readBounded, serveLiveMedia } from './live-media-gateway.mjs';
import { resetBudgetCacheForTests } from './live-hls-budget.mjs';
import worker from './live-hls-worker.mjs';
import { configFor, DEFAULT_LIVE_HLS_ROUTES, parseArgs } from './deploy-live-hls-worker.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mp4 = new Uint8Array(readFileSync(path.resolve(__dirname, '..', 'test-vectors', 'live-activity.mp4')));

async function buildLiveTree({ live = true, useHlsMp4 = true, customPlaylist = null, visibility = 'public' } = {}) {
  const sk = generateSecretKey();
  const pubkey = getPublicKey(sk);
  const id = '6dfa2dee-1c45-44bc-9ae0-e4017c328cdf';
  const treeName = `videos/live-${id}`;

  const hls = new Fmp4HlsIndex(undefined, true, 1);
  hls.observe(mp4);
  const playlistText = customPlaylist ?? hls.playlist(live);
  assert.ok(playlistText);

  const store = new MemoryStore();
  const tree = new HashTree({ store });
  const playlistFile = await tree.putFile(new TextEncoder().encode(playlistText));
  const videoFile = await tree.putFile(mp4);
  const entries = [
    { name: 'index.m3u8', cid: playlistFile.cid, size: playlistFile.size },
    { name: useHlsMp4 ? 'hls.mp4' : 'video.mp4', cid: videoFile.cid, size: videoFile.size },
  ];
  const rootDir = await tree.putDirectory(entries);

  const tags = [
    ['d', treeName],
    ['l', 'hashtree'],
    ['hash', toHex(rootDir.cid.hash)],
  ];
  if (visibility === 'public' && rootDir.cid.key) {
    tags.push(['key', toHex(rootDir.cid.key)]);
  } else if (visibility === 'link-visible') {
    tags.push(['encryptedKey', '00'.repeat(32)]);
  }
  const event = finalizeEvent({
    kind: HASHTREE_ROOT_KIND,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: '',
  }, sk);

  return { pubkey, id, treeName, event, store, playlistText, videoSize: mp4.length };
}

function createMemoryEdgeCache() {
  const map = new Map();
  return {
    async match(key) {
      const hit = map.get(key);
      return hit ? hit.clone() : undefined;
    },
    async put(key, res) {
      map.set(key, res.clone());
    },
    size() {
      return map.size;
    },
  };
}

test('singleflight collapses 50 concurrent live playlist & range misses into 1 root + 1 upstream fanout', async () => {
  const fixture = await buildLiveTree({ live: true });
  const isolateCache = createLiveMediaCache();
  const edgeCache = createMemoryEdgeCache();
  const pendingWrites = [];
  let rootCalls = 0;
  let blockCalls = 0;

  const deps = {
    cache: edgeCache,
    waitUntil: p => pendingWrites.push(p),
    isolateCache,
    async loadRoot() {
      rootCalls++;
      await new Promise(r => setTimeout(r, 15));
      return fixture.event;
    },
    async getBlock(hash) {
      blockCalls++;
      await new Promise(r => setTimeout(r, 5));
      return fixture.store.get(hash);
    },
  };

  const playlistUrl = `https://games.iris.to/live/${fixture.pubkey}/${fixture.id}/index.m3u8`;
  const playlistResponses = await Promise.all(
    Array.from({ length: 50 }, () => serveLiveMedia(new Request(playlistUrl), deps)),
  );
  await Promise.all(pendingWrites.splice(0));

  assert.equal(rootCalls, 1, '50 concurrent playlist misses must coalesce to 1 loadRoot');
  assert.ok(blockCalls <= 4, `expected <=4 unique block fetches, got ${blockCalls}`);
  const firstEtag = playlistResponses[0].headers.get('ETag');
  assert.ok(firstEtag && firstEtag.startsWith('W/"'));
  for (const res of playlistResponses) {
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('ETag'), firstEtag);
    assert.equal(await res.text(), fixture.playlistText);
  }

  // Conditional GET with matching ETag returns 304 Not Modified without hitting upstream
  const notModified = await serveLiveMedia(
    new Request(playlistUrl, { headers: { 'If-None-Match': firstEtag } }),
    deps,
  );
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.get('ETag'), firstEtag);
  assert.equal(await notModified.text(), '');
  assert.equal(rootCalls, 1);

  // 50 concurrent media.mp4 range requests reuse L1 root + L1 entries and coalesce into 1 readFileRange
  const blocksBeforeRange = blockCalls;
  const mediaUrl = `https://games.iris.to/live/${fixture.pubkey}/${fixture.id}/media.mp4`;
  const rangeResponses = await Promise.all(
    Array.from({ length: 50 }, () => serveLiveMedia(
      new Request(mediaUrl, { headers: { Range: 'bytes=0-1456' } }),
      deps,
    )),
  );
  await Promise.all(pendingWrites.splice(0));
  assert.equal(rootCalls, 1, 'L1 root cache should avoid any repeat loadRoot');
  assert.ok(blockCalls - blocksBeforeRange <= 2, `expected <=2 new blocks for init range, got ${blockCalls - blocksBeforeRange}`);
  for (const res of rangeResponses) {
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('Content-Range'), `bytes 0-1456/${fixture.videoSize}`);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), mp4.subarray(0, 1457));
  }
});

test('security invariants: visibility, playlist validation, recording ENDLIST, rate limit, and fallback', async () => {
  // 1. Non-public tree returns 404
  const priv = await buildLiveTree({ visibility: 'link-visible' });
  const privRes = await serveLiveMedia(
    new Request(`https://video.iris.to/live/${priv.pubkey}/${priv.id}/index.m3u8`),
    { loadRoot: async () => priv.event, getBlock: h => priv.store.get(h), isolateCache: createLiveMediaCache() },
  );
  assert.equal(privRes.status, 404);

  // 2. Tampered playlist referencing external URI returns 404
  const tampered = await buildLiveTree({
    customPlaylist: '#EXTM3U\n#EXT-X-MAP:URI="https://evil.test/x.mp4",BYTERANGE="100@0"\nmedia.mp4\n',
  });
  const tamperedRes = await serveLiveMedia(
    new Request(`https://video.iris.to/live/${tampered.pubkey}/${tampered.id}/index.m3u8`),
    { loadRoot: async () => tampered.event, getBlock: h => tampered.store.get(h), isolateCache: createLiveMediaCache() },
  );
  assert.equal(tamperedRes.status, 404);

  // 3. Live playlist requested as recording.m3u8 (no ENDLIST) -> 404; archived with ENDLIST -> 200 (60s)
  const live = await buildLiveTree({ live: true, useHlsMp4: false });
  const notEnded = await serveLiveMedia(
    new Request(`https://video.iris.to/live/${live.pubkey}/${live.id}/recording.m3u8`),
    { loadRoot: async () => live.event, getBlock: h => live.store.get(h), isolateCache: createLiveMediaCache() },
  );
  assert.equal(notEnded.status, 404);

  const archived = await buildLiveTree({ live: false, useHlsMp4: false });
  const recRes = await serveLiveMedia(
    new Request(`https://video.iris.to/live/${archived.pubkey}/${archived.id}/recording.m3u8`),
    { loadRoot: async () => archived.event, getBlock: h => archived.store.get(h), isolateCache: createLiveMediaCache() },
  );
  assert.equal(recRes.status, 200);
  assert.equal(recRes.headers.get('Cache-Control'), 'public, max-age=60');

  // 4. video.mp4 fallback works when hls.mp4 is absent
  const rangeRes = await serveLiveMedia(
    new Request(`https://video.iris.to/live/${archived.pubkey}/${archived.id}/media.mp4`, {
      headers: { Range: 'bytes=0-15' },
    }),
    { loadRoot: async () => archived.event, getBlock: h => archived.store.get(h), isolateCache: createLiveMediaCache() },
  );
  assert.equal(rangeRes.status, 206);
  assert.deepEqual(new Uint8Array(await rangeRes.arrayBuffer()), mp4.subarray(0, 16));

  // 5. Rate limiter 429, OPTIONS 204, POST 405
  const limited = await serveLiveMedia(
    new Request(`https://video.iris.to/live/${archived.pubkey}/${archived.id}/index.m3u8`),
    {
      loadRoot: async () => archived.event,
      getBlock: h => archived.store.get(h),
      limiter: { limit: async () => ({ success: false }) },
    },
  );
  assert.equal(limited.status, 429);

  const opt = await serveLiveMedia(
    new Request(`https://games.iris.to/live/${archived.pubkey}/${archived.id}/index.m3u8`, { method: 'OPTIONS' }),
    { loadRoot: async () => archived.event, getBlock: h => archived.store.get(h) },
  );
  assert.equal(opt.status, 204);
  assert.ok(opt.headers.get('Access-Control-Allow-Headers')?.includes('If-None-Match'));

  const post = await serveLiveMedia(
    new Request(`https://games.iris.to/live/${archived.pubkey}/${archived.id}/index.m3u8`, { method: 'POST' }),
    { loadRoot: async () => archived.event, getBlock: h => archived.store.get(h) },
  );
  assert.equal(post.status, 405);
});

test('readBounded returns single-chunk Uint8Array zero-copy and rejects oversized payloads', async () => {
  const original = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const singleRes = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(original);
      controller.close();
    },
  }));
  const out = await readBounded(singleRes);
  assert.equal(out, original, 'single-chunk readBounded should return original Uint8Array without copying');

  const multiRes = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
      controller.enqueue(new Uint8Array([4, 5]));
      controller.close();
    },
  }));
  assert.deepEqual(await readBounded(multiRes), new Uint8Array([1, 2, 3, 4, 5]));

  const oversized = new Response(new Uint8Array(10), { headers: { 'content-length': String(10 * 1024 * 1024) } });
  await assert.rejects(() => readBounded(oversized), /Oversized/);
});

test('stale L1 root refreshes once when live-edge range exceeds cached video size and shares L1 blocks across ranges', async () => {
  const sk = generateSecretKey();
  const pubkey = getPublicKey(sk);
  const id = '6dfa2dee-1c45-44bc-9ae0-e4017c328cdf';
  const treeName = `videos/live-${id}`;
  const store = new MemoryStore();
  const tree = new HashTree({ store });

  const hls = new Fmp4HlsIndex(undefined, true, 1);
  hls.observe(mp4);
  const playlistFile = await tree.putFile(new TextEncoder().encode(hls.playlist(true)));
  const smallVideo = await tree.putFile(mp4.subarray(0, 10_000));
  const fullVideo = await tree.putFile(mp4);
  const smallRoot = await tree.putDirectory([
    { name: 'index.m3u8', cid: playlistFile.cid, size: playlistFile.size },
    { name: 'hls.mp4', cid: smallVideo.cid, size: smallVideo.size },
  ]);
  const fullRoot = await tree.putDirectory([
    { name: 'index.m3u8', cid: playlistFile.cid, size: playlistFile.size },
    { name: 'hls.mp4', cid: fullVideo.cid, size: fullVideo.size },
  ]);
  const makeEvent = (rootDir, ts) => finalizeEvent({
    kind: HASHTREE_ROOT_KIND,
    created_at: ts,
    tags: [
      ['d', treeName],
      ['l', 'hashtree'],
      ['hash', toHex(rootDir.cid.hash)],
      ...(rootDir.cid.key ? [['key', toHex(rootDir.cid.key)]] : []),
    ],
    content: '',
  }, sk);

  const oldEvent = makeEvent(smallRoot, 1750000001);
  const newEvent = makeEvent(fullRoot, 1750000004);
  const isolateCache = createLiveMediaCache();
  let refreshes = 0;
  let blockCalls = 0;
  const deps = {
    isolateCache,
    async loadRoot(_a, _t, refresh) {
      if (refresh) { refreshes++; return newEvent; }
      return oldEvent;
    },
    async getBlock(hash) {
      blockCalls++;
      return store.get(hash);
    },
  };

  // Warm L1 root with older smaller video
  const initRes = await serveLiveMedia(
    new Request(`https://games.iris.to/live/${pubkey}/${id}/media.mp4`, { headers: { Range: 'bytes=0-1456' } }),
    deps,
  );
  assert.equal(initRes.status, 206);
  assert.equal(initRes.headers.get('Content-Range'), 'bytes 0-1456/10000');

  // Request live-edge segment beyond 10_000 -> forces 1 root refresh -> serves 206 from full video
  const edgeRes = await serveLiveMedia(
    new Request(`https://games.iris.to/live/${pubkey}/${id}/media.mp4`, { headers: { Range: 'bytes=10000-20000' } }),
    deps,
  );
  assert.equal(refreshes, 1);
  assert.equal(edgeRes.status, 206);
  assert.equal(edgeRes.headers.get('Content-Range'), `bytes 10000-20000/${mp4.length}`);
  assert.deepEqual(new Uint8Array(await edgeRes.arrayBuffer()), mp4.subarray(10000, 20001));

  // Adjacent range inside same 128 KiB leaf block hits L1 block cache with 0 new getBlock calls!
  const before = blockCalls;
  const adjRes = await serveLiveMedia(
    new Request(`https://games.iris.to/live/${pubkey}/${id}/media.mp4`, { headers: { Range: 'bytes=20001-30000' } }),
    deps,
  );
  assert.equal(adjRes.status, 206);
  assert.equal(blockCalls, before, 'adjacent range in same block must hit L1 block cache');
  assert.deepEqual(new Uint8Array(await adjRes.arrayBuffer()), mp4.subarray(20001, 30001));
});

test('worker budget response is domain-neutral and deploy config defaults to both video + games routes', async () => {
  resetBudgetCacheForTests();
  const gamesDisabled = await worker.fetch(
    new Request(`https://games.iris.to/live/${'a'.repeat(64)}/6dfa2dee-1c45-44bc-9ae0-e4017c328cdf/index.m3u8`),
    { HLS_BUDGET_DISABLED: 'true' },
    {},
  );
  assert.equal(gamesDisabled.status, 503);
  assert.match(await gamesDisabled.text(), /https:\/\/games\.iris\.to/);

  const videoDisabled = await worker.fetch(
    new Request(`https://video.iris.to/live/${'a'.repeat(64)}/6dfa2dee-1c45-44bc-9ae0-e4017c328cdf/index.m3u8`),
    { HLS_BUDGET_DISABLED: 'true' },
    {},
  );
  assert.equal(videoDisabled.status, 503);
  assert.match(await videoDisabled.text(), /https:\/\/video\.iris\.to/);

  const opts = parseArgs(['--dry-run']);
  assert.deepEqual(opts.routes, DEFAULT_LIVE_HLS_ROUTES);
  const cfg = configFor(opts);
  assert.equal(cfg.name, 'iris-live-hls');
  assert.equal(cfg.main, 'live-hls-worker.mjs');
});
