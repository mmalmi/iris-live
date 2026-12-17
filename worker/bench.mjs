import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HashTree, MemoryStore, toHex } from '@hashtree/core';
import { HASHTREE_ROOT_KIND } from '@hashtree/nostr';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { Fmp4HlsIndex } from '../ts/dist/index.js';
import { createLiveMediaCache, serveLiveMedia } from './live-media-gateway.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mp4 = new Uint8Array(readFileSync(path.resolve(__dirname, '..', 'test-vectors', 'live-activity.mp4')));

export async function buildFixture() {
  const sk = generateSecretKey();
  const pubkey = getPublicKey(sk);
  const id = '6dfa2dee-1c45-44bc-9ae0-e4017c328cdf';
  const treeName = `videos/live-${id}`;
  const hls = new Fmp4HlsIndex(undefined, true, 1);
  hls.observe(mp4);
  const playlistText = hls.playlist(true);

  const store = new MemoryStore();
  const tree = new HashTree({ store });
  const playlistFile = await tree.putFile(new TextEncoder().encode(playlistText));
  const videoFile = await tree.putFile(mp4);
  const rootDir = await tree.putDirectory([
    { name: 'index.m3u8', cid: playlistFile.cid, size: playlistFile.size },
    { name: 'hls.mp4', cid: videoFile.cid, size: videoFile.size },
  ]);
  const event = finalizeEvent({
    kind: HASHTREE_ROOT_KIND,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ['d', treeName],
      ['l', 'hashtree'],
      ['hash', toHex(rootDir.cid.hash)],
      ...(rootDir.cid.key ? [['key', toHex(rootDir.cid.key)]] : []),
    ],
    content: '',
  }, sk);
  return { pubkey, id, event, store };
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
  };
}

export async function runGatewayBench(label, serveFn, fixture, { withIsolateCache = false } = {}) {
  const edgeCache = createMemoryEdgeCache();
  const isolateCache = withIsolateCache ? createLiveMediaCache() : null;
  const pending = [];
  let rootCalls = 0;
  let blockCalls = 0;

  const makeDeps = () => ({
    cache: edgeCache,
    waitUntil: p => pending.push(p),
    ...(withIsolateCache ? { isolateCache } : {}),
    async loadRoot() {
      rootCalls++;
      await new Promise(r => setTimeout(r, 10));
      return fixture.event;
    },
    async getBlock(hash) {
      blockCalls++;
      await new Promise(r => setTimeout(r, 4));
      return fixture.store.get(hash);
    },
  });

  const playlistUrl = `https://games.iris.to/live/${fixture.pubkey}/${fixture.id}/index.m3u8`;
  const mediaUrl = `https://games.iris.to/live/${fixture.pubkey}/${fixture.id}/media.mp4`;

  // 1. 50-viewer live playlist cache-miss stampede
  const t0 = performance.now();
  const pRes = await Promise.all(
    Array.from({ length: 50 }, () => serveFn(new Request(playlistUrl), makeDeps())),
  );
  await Promise.all(pending.splice(0));
  const playlistStampedeMs = performance.now() - t0;
  const etag = pRes[0].headers.get('ETag');
  const pRootCalls = rootCalls;
  const pBlockCalls = blockCalls;

  // 2. 50-viewer live segment range stampede
  const rStartRoot = rootCalls;
  const rStartBlock = blockCalls;
  const t1 = performance.now();
  await Promise.all(
    Array.from({ length: 50 }, () => serveFn(
      new Request(mediaUrl, { headers: { Range: 'bytes=1457-9205' } }),
      makeDeps(),
    )),
  );
  await Promise.all(pending.splice(0));
  const rangeStampedeMs = performance.now() - t1;
  const rRootCalls = rootCalls - rStartRoot;
  const rBlockCalls = blockCalls - rStartBlock;

  // 3. 1,000 warm steady-state playlist polls (using If-None-Match when ETag supported)
  const headers = etag ? { 'If-None-Match': etag } : {};
  let bytesSent = 0;
  let count304 = 0;
  const t2 = performance.now();
  for (let i = 0; i < 1000; i++) {
    const res = await serveFn(new Request(playlistUrl, { headers }), makeDeps());
    if (res.status === 304) {
      count304++;
    } else {
      const buf = await res.arrayBuffer();
      bytesSent += buf.byteLength;
    }
  }
  const warmPollMs = performance.now() - t2;

  console.log(
    `${label}_playlist_stampede_50: ${playlistStampedeMs.toFixed(2)} ms (loadRoot=${pRootCalls}, getBlock=${pBlockCalls})`,
  );
  console.log(
    `${label}_range_stampede_50: ${rangeStampedeMs.toFixed(2)} ms (loadRoot=${rRootCalls}, getBlock=${rBlockCalls})`,
  );
  console.log(
    `${label}_warm_poll_1000: ${warmPollMs.toFixed(2)} ms (304s=${count304}, bytes=${bytesSent})`,
  );
  return {
    playlistStampedeMs,
    pRootCalls,
    pBlockCalls,
    rangeStampedeMs,
    rRootCalls,
    rBlockCalls,
    warmPollMs,
    count304,
    bytesSent,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const fixture = await buildFixture();
  await runGatewayBench('worker_opt', serveLiveMedia, fixture, { withIsolateCache: true });
}
