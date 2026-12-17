import { HashTree, toHex } from '@hashtree/core';
import { HASHTREE_ROOT_KINDS, parseHashtreeRootEvent } from '@hashtree/nostr';
import { verifyEvent } from 'nostr-tools/pure';
import {
  liveGatewayRelays,
  liveGatewayStorage,
  parseByteRangeHeader,
  resolveByteRange,
  validHlsPlaylist,
} from './liveGatewayConfig.js';

const route = /^\/live\/([0-9a-f]{64})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(index\.m3u8|recording\.m3u8|media\.mp4)$/;
const cors: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, If-None-Match',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, ETag',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};
const MAX_BLOCK = 2 * 1024 * 1024 + 4096; // Allow the encryption header on a full-size chunk.
const MAX_RANGE = 8 * 1024 * 1024;
const MAX_PLAYLIST = 4 * 1024 * 1024;
const MAX_TREE_READS = 120;
const MAX_REQUEST_BLOCKS = 42;
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const LIVE_PLAYLIST_CACHE_SECONDS = 3;
const RECORDING_PLAYLIST_CACHE_SECONDS = 60;
const RANGE_CACHE_SECONDS = 300;
const ROOT_CACHE_SECONDS = 3;

const L1_ROOT_CAP = 64;
const L1_ENTRIES_CAP = 64;
const L1_PLAYLIST_CAP = 64;
const L1_BLOCK_MAX_BYTES = 8 * 1024 * 1024;

const utf8Decoder = new TextDecoder();
const EMPTY_BYTES = new Uint8Array(0);

export interface LiveMediaEdgeCache {
  match(key: string): Promise<Response | undefined>;
  put(key: string, response: Response): Promise<void>;
}

export interface LiveMediaRateLimiter {
  limit(input: { key: string }): Promise<{ success: boolean } | undefined>;
}

export interface LiveMediaParsedRoot {
  treeName: string;
  visibility: string;
  rootCid: { hash: Uint8Array; key?: Uint8Array };
  event: unknown;
}

export interface LiveMediaIsolateCache {
  roots: Map<string, { root: LiveMediaParsedRoot; expiresAt: number }>;
  entries: Map<string, MediaEntries>;
  playlists: Map<string, { bytes: Uint8Array; etag: string; expiresAt: number }>;
  inflightRoots: Map<string, Promise<LiveMediaParsedRoot | null>>;
  inflightPlaylists: Map<string, Promise<PlaylistResult>>;
  inflightRanges: Map<string, Promise<RangeResult>>;
  inflightBlocks: Map<string, Promise<Uint8Array>>;
  preferredStorage: number;
  getBlock(key: string): Uint8Array | undefined;
  putBlock(key: string, bytes: Uint8Array): void;
  clear(): void;
}

export interface ServeLiveMediaDeps {
  loadRoot: (author: string, treeName: string, refresh?: boolean) => Promise<unknown>;
  getBlock: (hash: Uint8Array) => Promise<Uint8Array | null>;
  cache?: LiveMediaEdgeCache;
  waitUntil?: (promise: Promise<unknown>) => void;
  limiter?: LiveMediaRateLimiter;
  isolateCache?: LiveMediaIsolateCache | null;
}

export interface PublicLiveMediaContext {
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface PublicLiveMediaOptions {
  limiter?: LiveMediaRateLimiter;
  isolateCache?: LiveMediaIsolateCache;
}

type ParsedRoot = LiveMediaParsedRoot;

interface MediaDirEntry {
  name: string;
  cid: { hash: Uint8Array; key?: Uint8Array };
  size: number;
}

interface MediaEntries {
  playlist?: MediaDirEntry;
  video?: MediaDirEntry;
}

type PlaylistResult =
  | { status: 404 }
  | { status: 503 }
  | { status: 200; bytes: Uint8Array; etag: string };

type RangeResult =
  | { status: 404 }
  | { status: 416; size: number }
  | { status: 503 }
  | { status: 206; bytes: Uint8Array; start: number; end: number; size: number; boundedFragment: boolean };

function response(status: number, body: BodyInit | null = null, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { ...cors, ...headers } });
}

function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  const value = map.get(key);
  if (value === undefined) return undefined;
  map.delete(key);
  map.set(key, value);
  return value;
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, cap: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= cap) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/** Per-isolate L1 cache + singleflight coordinator. Immutable blocks and directory
 * listings are keyed by content hash; live roots & playlists obey strict short TTLs. */
export function createLiveMediaCache({ maxBlockBytes = L1_BLOCK_MAX_BYTES } = {}): LiveMediaIsolateCache {
  const blocks = new Map<string, Uint8Array>();
  let blockBytes = 0;
  return {
    roots: new Map(),
    entries: new Map(),
    playlists: new Map(),
    inflightRoots: new Map(),
    inflightPlaylists: new Map(),
    inflightRanges: new Map(),
    inflightBlocks: new Map(),
    preferredStorage: 0,
    getBlock(key: string) {
      const hit = blocks.get(key);
      if (hit !== undefined) {
        blocks.delete(key);
        blocks.set(key, hit);
      }
      return hit;
    },
    putBlock(key: string, bytes: Uint8Array) {
      if (maxBlockBytes <= 0 || bytes.byteLength > maxBlockBytes) return;
      if (blocks.has(key)) {
        blockBytes -= blocks.get(key)!.byteLength;
        blocks.delete(key);
      }
      while (blockBytes + bytes.byteLength > maxBlockBytes && blocks.size > 0) {
        const oldest = blocks.keys().next().value!;
        blockBytes -= blocks.get(oldest)!.byteLength;
        blocks.delete(oldest);
      }
      blocks.set(key, bytes);
      blockBytes += bytes.byteLength;
    },
    clear() {
      this.roots.clear();
      this.entries.clear();
      this.playlists.clear();
      this.inflightRoots.clear();
      this.inflightPlaylists.clear();
      this.inflightRanges.clear();
      this.inflightBlocks.clear();
      blocks.clear();
      blockBytes = 0;
      this.preferredStorage = 0;
    },
  };
}

const defaultIsolateCache = createLiveMediaCache();

export function resetLiveGatewayCacheForTests(): void {
  defaultIsolateCache.clear();
}

function signedRoot(event: unknown, author: string, treeName: string): ParsedRoot | null {
  try {
    if (!event || typeof event !== 'object' || (event as { pubkey?: unknown }).pubkey !== author) return null;
    const root = parseHashtreeRootEvent(event as Parameters<typeof parseHashtreeRootEvent>[0]);
    return root?.treeName === treeName && verifyEvent(root.event as Parameters<typeof verifyEvent>[0]) ? root : null;
  } catch {
    return null;
  }
}

function rangeExceedsSize(parsed: { start: number | null; end: number | null } | null, size: number): boolean {
  if (!parsed || parsed.start === null) return false;
  if (parsed.end !== null && parsed.start >= parsed.end) return false;
  return parsed.start >= size || (parsed.end !== null && parsed.end > size);
}

function playlistCacheKey(author: string, id: string, file: string): string {
  return `https://live-hls.internal/.well-known/live-playlist/${author}/${id}/${file}`;
}

function rangeCacheKey(author: string, id: string, start: number, end: number): string {
  return `https://live-hls.internal/.well-known/live-range/${author}/${id}/${start}-${end}`;
}

async function computeWeakEtag(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  return `W/"${toHex(digest.subarray(0, 8))}"`;
}

function etagMatches(ifNoneMatch: string | null, etag: string | null): boolean {
  if (!ifNoneMatch || !etag) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === '*' || trimmed === etag) return true;
  const bare = etag.startsWith('W/') ? etag.slice(2) : etag;
  for (const part of trimmed.split(',')) {
    const candidate = part.trim();
    if (candidate === etag || candidate === bare || (candidate.startsWith('W/') && candidate.slice(2) === bare)) {
      return true;
    }
  }
  return false;
}

function playlistResponse(request: Request, bytes: Uint8Array, etag: string | null, ttl: number): Response {
  const baseHeaders: Record<string, string> = {
    'Content-Type': 'application/vnd.apple.mpegurl',
    'Cache-Control': `public, max-age=${ttl}`,
    ...(etag ? { ETag: etag } : {}),
  };
  if (etag && etagMatches(request.headers.get('If-None-Match'), etag)) {
    return response(304, null, baseHeaders);
  }
  return response(200, request.method === 'HEAD' ? null : (bytes as BodyInit), {
    ...baseHeaders,
    'Content-Length': String(bytes.byteLength),
  });
}

function createRequestTree(
  getBlock: (hash: Uint8Array) => Promise<Uint8Array | null>,
  isolateCache: LiveMediaIsolateCache | null,
): HashTree {
  const localBlocks = new Map<string, Promise<Uint8Array>>();
  let total = 0;
  let reads = 0;
  return new HashTree({
    store: {
      async put() { return false; },
      async has() { return false; },
      async delete() { return false; },
      get(hash: Uint8Array) {
        if (++reads > MAX_TREE_READS) throw new Error('Media tree traversal limit');
        const key = toHex(hash);
        const existingLocal = localBlocks.get(key);
        if (existingLocal) return existingLocal;
        if (localBlocks.size >= MAX_REQUEST_BLOCKS) throw new Error('Media request block limit');

        const l1Hit = isolateCache?.getBlock(key);
        if (l1Hit) {
          if (l1Hit.byteLength > MAX_BLOCK || (total += l1Hit.byteLength) > MAX_REQUEST_BYTES) {
            throw new Error('Invalid media block');
          }
          const resolved = Promise.resolve(l1Hit);
          localBlocks.set(key, resolved);
          return resolved;
        }

        let shared = isolateCache?.inflightBlocks.get(key);
        if (!shared) {
          shared = (async () => {
            const data = await getBlock(hash);
            if (!data || data.byteLength > MAX_BLOCK) throw new Error('Invalid media block');
            const digest = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', data as BufferSource)));
            if (digest !== key) throw new Error('Invalid media block');
            isolateCache?.putBlock(key, data);
            return data;
          })().finally(() => {
            isolateCache?.inflightBlocks.delete(key);
          });
          isolateCache?.inflightBlocks.set(key, shared);
        }

        const guarded = shared.then((data) => {
          if ((total += data.byteLength) > MAX_REQUEST_BYTES) throw new Error('Invalid media block');
          return data;
        });
        localBlocks.set(key, guarded);
        return guarded;
      },
    },
  });
}

async function resolveVerifiedRoot(
  author: string,
  treeName: string,
  loadRoot: ServeLiveMediaDeps['loadRoot'],
  isolateCache: LiveMediaIsolateCache | null,
  refresh: boolean,
): Promise<ParsedRoot | null> {
  const rootKey = `${author}/${treeName}`;
  const now = Date.now();
  if (!refresh && isolateCache) {
    const l1 = lruGet(isolateCache.roots, rootKey);
    if (l1 && l1.expiresAt >= now) return l1.root;
  }
  const flightKey = `${rootKey}/${refresh ? '1' : '0'}`;
  let pending = isolateCache?.inflightRoots.get(flightKey);
  if (!pending) {
    pending = (async () => {
      const event = await loadRoot(author, treeName, refresh);
      const root = signedRoot(event, author, treeName);
      if (root?.visibility === 'public' && isolateCache) {
        lruSet(isolateCache.roots, rootKey, {
          root,
          expiresAt: Date.now() + ROOT_CACHE_SECONDS * 1000,
        }, L1_ROOT_CAP);
      }
      return root;
    })().finally(() => {
      isolateCache?.inflightRoots.delete(flightKey);
    });
    isolateCache?.inflightRoots.set(flightKey, pending);
  }
  return pending;
}

async function resolveMediaEntries(
  tree: HashTree,
  rootCid: { hash: Uint8Array; key?: Uint8Array },
  isolateCache: LiveMediaIsolateCache | null,
): Promise<MediaEntries> {
  const cidHex = toHex(rootCid.hash);
  if (isolateCache) {
    const cached = lruGet(isolateCache.entries, cidHex);
    if (cached) return cached;
  }
  const entries = await tree.listDirectory(rootCid) as MediaDirEntry[];
  const resolved: MediaEntries = {
    playlist: entries.find(entry => entry.name === 'index.m3u8'),
    video: entries.find(entry => entry.name === 'hls.mp4') ?? entries.find(entry => entry.name === 'video.mp4'),
  };
  if (isolateCache && resolved.playlist && resolved.video) {
    lruSet(isolateCache.entries, cidHex, resolved, L1_ENTRIES_CAP);
  }
  return resolved;
}

export async function serveLiveMedia(
  request: Request,
  { loadRoot, getBlock, cache, waitUntil, limiter, isolateCache = null }: ServeLiveMediaDeps,
): Promise<Response> {
  const match = route.exec(new URL(request.url).pathname);
  if (!match) return response(404);
  if (request.method === 'OPTIONS') return response(204);
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return response(405, null, { Allow: 'GET, HEAD, OPTIONS' });
  }
  const [, author, id, file] = match;

  if (typeof limiter?.limit === 'function') {
    const verdict = await limiter.limit({ key: `${author}:${id}` });
    if (verdict && verdict.success === false) {
      return response(429, null, { 'Retry-After': '6' });
    }
  }

  const isPlaylist = file !== 'media.mp4';
  const requested = isPlaylist ? null : request.headers.get('Range');
  const parsedRequested = requested ? parseByteRangeHeader(requested) : null;
  const cacheableRange = parsedRequested !== null && parsedRequested.start !== null
    && parsedRequested.end !== null && parsedRequested.start < parsedRequested.end
    && parsedRequested.end - parsedRequested.start <= MAX_RANGE;

  // 1. L1 isolate cache + L2 edge cache fast paths before touching relays/Schnorr/Blossom.
  if (isPlaylist) {
    const ttl = file === 'recording.m3u8' ? RECORDING_PLAYLIST_CACHE_SECONDS : LIVE_PLAYLIST_CACHE_SECONDS;
    const pKey = `${author}/${id}/${file}`;
    const l1 = isolateCache ? lruGet(isolateCache.playlists, pKey) : undefined;
    if (l1 && l1.expiresAt >= Date.now()) {
      return playlistResponse(request, l1.bytes, l1.etag, ttl);
    }
    if (cache) {
      const cached = await cache.match(playlistCacheKey(author, id, file));
      if (cached && Number(cached.headers.get('x-cache-expires')) >= Date.now()) {
        const cachedEtag = cached.headers.get('etag');
        if (cachedEtag && etagMatches(request.headers.get('If-None-Match'), cachedEtag)) {
          await cached.body?.cancel();
          return response(304, null, {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Cache-Control': `public, max-age=${ttl}`,
            ETag: cachedEtag,
          });
        }
        if (isolateCache && request.method !== 'HEAD') {
          const bytes = new Uint8Array(await cached.arrayBuffer());
          const etag = cachedEtag || await computeWeakEtag(bytes);
          lruSet(isolateCache.playlists, pKey, {
            bytes,
            etag,
            expiresAt: Number(cached.headers.get('x-cache-expires')),
          }, L1_PLAYLIST_CAP);
          return playlistResponse(request, bytes, etag, ttl);
        }
        const body = request.method === 'HEAD' ? null : cached.body;
        if (request.method === 'HEAD') await cached.body?.cancel();
        return response(200, body, {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Content-Length': cached.headers.get('content-length') || '0',
          'Cache-Control': `public, max-age=${ttl}`,
          ...(cachedEtag ? { ETag: cachedEtag } : {}),
        });
      }
    }
  } else if (cache && cacheableRange && parsedRequested) {
    const start = parsedRequested.start!;
    const end = parsedRequested.end!;
    const cached = await cache.match(rangeCacheKey(author, id, start, end));
    const cachedSize = Number(cached?.headers.get('x-video-size'));
    if (cached && Number.isSafeInteger(cachedSize) && cachedSize >= end) {
      const body = request.method === 'HEAD' ? null : cached.body;
      if (request.method === 'HEAD') await cached.body?.cancel();
      return response(206, body, {
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Content-Length': String(end - start),
        'Content-Range': `bytes ${start}-${end - 1}/${cachedSize}`,
        'Cache-Control': `public, max-age=${RANGE_CACHE_SECONDS}`,
      });
    }
  }

  const treeName = 'videos/live-' + id;

  // 2. Singleflight playlist miss path.
  if (isPlaylist) {
    const pKey = `${author}/${id}/${file}`;
    const ttl = file === 'recording.m3u8' ? RECORDING_PLAYLIST_CACHE_SECONDS : LIVE_PLAYLIST_CACHE_SECONDS;
    const refresh = file === 'recording.m3u8';
    const computePlaylist = async (): Promise<PlaylistResult> => {
      const root = await resolveVerifiedRoot(author, treeName, loadRoot, isolateCache, refresh);
      if (root?.visibility !== 'public') return { status: 404 };
      const tree = createRequestTree(getBlock, isolateCache);
      const { playlist, video } = await resolveMediaEntries(tree, root.rootCid, isolateCache);
      if (!playlist || !video || !Number.isSafeInteger(video.size) || video.size < 1) return { status: 404 };
      if (playlist.size < 1 || playlist.size > MAX_PLAYLIST) return { status: 404 };
      const bytes = await tree.readFile(playlist.cid, { maxBytes: MAX_PLAYLIST });
      if (!bytes || bytes.byteLength !== playlist.size) return { status: 503 };
      const manifest = utf8Decoder.decode(bytes);
      if (!validHlsPlaylist(manifest) || (file === 'recording.m3u8' && !manifest.trimEnd().endsWith('#EXT-X-ENDLIST'))) {
        return { status: 404 };
      }
      const etag = await computeWeakEtag(bytes);
      const expiresAt = Date.now() + ttl * 1000;
      if (isolateCache) {
        lruSet(isolateCache.playlists, pKey, { bytes, etag, expiresAt }, L1_PLAYLIST_CAP);
      }
      if (cache && waitUntil) {
        waitUntil(cache.put(playlistCacheKey(author, id, file), new Response(bytes as BodyInit, {
          status: 200,
          headers: {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Content-Length': String(bytes.byteLength),
            'Cache-Control': `public, max-age=${ttl}`,
            ETag: etag,
            'x-cache-expires': String(expiresAt),
          },
        })).catch(() => {}));
      }
      return { status: 200, bytes, etag };
    };

    try {
      let pending = isolateCache?.inflightPlaylists.get(pKey);
      if (!pending) {
        pending = computePlaylist().finally(() => {
          isolateCache?.inflightPlaylists.delete(pKey);
        });
        isolateCache?.inflightPlaylists.set(pKey, pending);
      }
      const result = await pending;
      if (result.status === 404) return response(404);
      if (result.status === 503) return response(503, null, { 'Retry-After': '1' });
      return playlistResponse(request, result.bytes, result.etag, ttl);
    } catch {
      return response(503, null, { 'Retry-After': '1' });
    }
  }

  // 3. Singleflight bounded range miss path.
  if (cacheableRange && request.method === 'GET' && isolateCache && parsedRequested) {
    const rKey = `${author}/${id}/${parsedRequested.start}-${parsedRequested.end}`;
    let pending = isolateCache.inflightRanges.get(rKey);
    if (!pending) {
      pending = (async (): Promise<RangeResult> => {
        const root = await resolveVerifiedRoot(author, treeName, loadRoot, isolateCache, false);
        if (root?.visibility !== 'public') return { status: 404 };
        const tree = createRequestTree(getBlock, isolateCache);
        let { playlist, video } = await resolveMediaEntries(tree, root.rootCid, isolateCache);
        if (!playlist || !video || !Number.isSafeInteger(video.size) || video.size < 1) return { status: 404 };

        if (rangeExceedsSize(parsedRequested, video.size)) {
          const freshRoot = await resolveVerifiedRoot(author, treeName, loadRoot, isolateCache, true);
          if (freshRoot?.visibility === 'public' && toHex(freshRoot.rootCid.hash) !== toHex(root.rootCid.hash)) {
            const fresh = await resolveMediaEntries(tree, freshRoot.rootCid, isolateCache);
            if (fresh.playlist && fresh.video && Number.isSafeInteger(fresh.video.size) && fresh.video.size >= 1) {
              video = fresh.video;
            }
          }
        }
        const range = resolveByteRange(requested, video.size);
        if (!range || range[1] - range[0] > MAX_RANGE) {
          return { status: 416, size: video.size };
        }
        const [start, end] = range;
        const boundedFragment = end === parsedRequested.end;
        const bytes = await tree.readFileRange(video.cid, start, end);
        if (!bytes || bytes.byteLength !== end - start) return { status: 503 };
        if (boundedFragment && cache && waitUntil) {
          waitUntil(cache.put(rangeCacheKey(author, id, start, end), new Response(bytes as BodyInit, {
            status: 200,
            headers: {
              'Content-Type': 'video/mp4',
              'Content-Length': String(bytes.byteLength),
              'Cache-Control': `public, max-age=${RANGE_CACHE_SECONDS}`,
              'x-video-size': String(video.size),
            },
          })).catch(() => {}));
        }
        return { status: 206, bytes, start, end, size: video.size, boundedFragment };
      })().finally(() => {
        isolateCache.inflightRanges.delete(rKey);
      });
      isolateCache.inflightRanges.set(rKey, pending);
    }

    try {
      const result = await pending;
      if (result.status === 404) return response(404);
      if (result.status === 416) {
        return response(416, null, { 'Content-Range': 'bytes */' + result.size, 'Accept-Ranges': 'bytes' });
      }
      if (result.status === 503) return response(503, null, { 'Retry-After': '1' });
      return response(206, result.bytes as BodyInit, {
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Content-Length': String(result.end - result.start),
        'Content-Range': `bytes ${result.start}-${result.end - 1}/${result.size}`,
        ...(result.boundedFragment ? { 'Cache-Control': `public, max-age=${RANGE_CACHE_SECONDS}` } : {}),
      });
    } catch {
      return response(503, null, { 'Retry-After': '1' });
    }
  }

  // 4. General media.mp4 path (HEAD, uncached/open-ended ranges, or no isolateCache).
  try {
    const root = await resolveVerifiedRoot(author, treeName, loadRoot, isolateCache, false);
    if (root?.visibility !== 'public') return response(404);
    const tree = createRequestTree(getBlock, isolateCache);
    let { playlist, video } = await resolveMediaEntries(tree, root.rootCid, isolateCache);
    if (!playlist || !video || !Number.isSafeInteger(video.size) || video.size < 1) return response(404);

    if (rangeExceedsSize(parsedRequested, video.size)) {
      const freshRoot = await resolveVerifiedRoot(author, treeName, loadRoot, isolateCache, true);
      if (freshRoot?.visibility === 'public' && toHex(freshRoot.rootCid.hash) !== toHex(root.rootCid.hash)) {
        const fresh = await resolveMediaEntries(tree, freshRoot.rootCid, isolateCache);
        if (fresh.playlist && fresh.video && Number.isSafeInteger(fresh.video.size) && fresh.video.size >= 1) {
          video = fresh.video;
        }
      }
    }
    const range = resolveByteRange(requested, video.size);
    if (!range || (range[1] - range[0] > MAX_RANGE && request.method !== 'HEAD')) {
      return response(416, null, { 'Content-Range': 'bytes */' + video.size, 'Accept-Ranges': 'bytes' });
    }
    const [start, end] = range;
    const boundedFragment = parsedRequested !== null && parsedRequested.start !== null
      && parsedRequested.end !== null && end === parsedRequested.end;
    const headers: Record<string, string> = {
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Content-Length': String(end - start),
      ...(boundedFragment ? { 'Cache-Control': `public, max-age=${RANGE_CACHE_SECONDS}` } : {}),
    };
    if (requested) headers['Content-Range'] = `bytes ${start}-${end - 1}/${video.size}`;
    const bytes = request.method === 'HEAD' ? null : await tree.readFileRange(video.cid, start, end);
    if (request.method !== 'HEAD' && bytes?.byteLength !== end - start) return response(503);
    if (bytes && boundedFragment && cache && waitUntil) {
      waitUntil(cache.put(rangeCacheKey(author, id, start, end), new Response(bytes as BodyInit, {
        status: 200,
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Length': String(bytes.byteLength),
          'Cache-Control': `public, max-age=${RANGE_CACHE_SECONDS}`,
          'x-video-size': String(video.size),
        },
      })).catch(() => {}));
    }
    return response(requested ? 206 : 200, bytes as BodyInit | null, headers);
  } catch {
    return response(503, null, { 'Retry-After': '1' });
  }
}

interface RelayEvent {
  id: string;
  created_at: number;
  pubkey: string;
}

function newer(next: RelayEvent, prior: RelayEvent | undefined): boolean {
  return !prior || next.created_at > prior.created_at || (next.created_at === prior.created_at && next.id < prior.id);
}

interface CfWebSocket extends WebSocket {
  accept(): void;
}

async function queryRelay(
  relay: string,
  author: string,
  treeName: string,
  signal: AbortSignal,
  observe: (event: RelayEvent) => void,
): Promise<void> {
  let socket: CfWebSocket | undefined;
  try {
    const upgrade = await fetch(relay.replace('wss:', 'https:'), {
      headers: { Upgrade: 'websocket' },
      redirect: 'manual',
      signal,
    }) as Response & { webSocket?: CfWebSocket };
    socket = upgrade.webSocket;
    if (!socket || signal.aborted) return;
    await new Promise<void>(resolve => {
      const finish = () => {
        signal.removeEventListener('abort', finish);
        resolve();
      };
      signal.addEventListener('abort', finish, { once: true });
      socket!.addEventListener('close', finish, { once: true });
      socket!.addEventListener('error', finish, { once: true });
      let messages = 0;
      socket!.addEventListener('message', ({ data }) => {
        if (++messages > 8 || typeof data !== 'string' || data.length > 16 * 1024) return finish();
        try {
          const [type, sub, event] = JSON.parse(data);
          if (sub !== 'root') return;
          if (type === 'EOSE' || type === 'CLOSED') return finish();
          if (type === 'EVENT' && signedRoot(event, author, treeName)) observe(event);
        } catch { /* Ignore malformed relay frames. */ }
      });
      socket!.accept();
      socket!.send(JSON.stringify(['REQ', 'root', { authors: [author], kinds: HASHTREE_ROOT_KINDS, '#d': [treeName], limit: 2 }]));
    });
  } catch { /* Other fixed relays can supply the root. */ }
  finally { try { socket?.close(1000, 'Complete'); } catch { /* Already closed. */ } }
}

async function publicRoot(
  author: string,
  treeName: string,
  cache: LiveMediaEdgeCache | undefined,
  waitUntil: ((p: Promise<unknown>) => void) | undefined,
  refresh: boolean,
): Promise<RelayEvent | undefined> {
  const key = 'https://live-hls.internal/.well-known/live-root/' + author + '/' + treeName.slice(12);
  const cached = refresh ? null : await cache?.match(key);
  if (cached && Number(cached.headers.get('x-root-expires')) >= Date.now()) return cached.json() as Promise<RelayEvent>;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  let grace: ReturnType<typeof setTimeout> | undefined;
  let newest: RelayEvent | undefined;
  try {
    await Promise.all(liveGatewayRelays.map(relay => queryRelay(relay, author, treeName, controller.signal, event => {
      if (newer(event, newest)) newest = event;
      grace ??= setTimeout(() => controller.abort(), 250);
    })));
  } finally {
    clearTimeout(timeout);
    if (grace !== undefined) clearTimeout(grace);
    controller.abort();
  }
  if (newest && cache && waitUntil) {
    waitUntil(cache.put(key, new Response(JSON.stringify(newest), {
      headers: {
        'Cache-Control': `public, max-age=${ROOT_CACHE_SECONDS}`,
        'x-root-expires': String(Date.now() + ROOT_CACHE_SECONDS * 1000),
      },
    })).catch(() => {}));
  }
  return newest;
}

/** Zero-copy fast path when upstream returns a single chunk (common for <=128 KiB Hashtree blocks). */
export async function readBounded(upstream: Response): Promise<Uint8Array> {
  if (Number(upstream.headers.get('content-length')) > MAX_BLOCK) throw new Error('Oversized upstream block');
  const reader = upstream.body!.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      total += value.byteLength;
      if (total > MAX_BLOCK) throw new Error('Oversized upstream block');
      parts.push(value);
    }
  } finally {
    if (!finished) await reader.cancel();
  }
  if (parts.length === 0) return EMPTY_BYTES;
  if (parts.length === 1) return parts[0];
  const block = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    block.set(parts[i], offset);
    offset += parts[i].byteLength;
  }
  return block;
}

export function publicLiveMedia(
  request: Request,
  ctx?: PublicLiveMediaContext,
  { limiter, isolateCache = defaultIsolateCache }: PublicLiveMediaOptions = {},
): Promise<Response> {
  let requests = 0;
  const cfCaches = (globalThis as unknown as { caches?: { default?: LiveMediaEdgeCache } }).caches;
  const cache = cfCaches?.default;
  const waitUntil = (promise: Promise<unknown>) => ctx?.waitUntil?.(promise);
  return serveLiveMedia(request, {
    cache,
    waitUntil,
    limiter,
    isolateCache,
    loadRoot: (author, treeName, refresh = false) => publicRoot(
      author,
      treeName,
      cache,
      waitUntil,
      refresh || new URL(request.url).pathname.endsWith('/recording.m3u8'),
    ),
    async getBlock(hash) {
      const key = toHex(hash);
      const startIndex = isolateCache.preferredStorage % liveGatewayStorage.length;
      for (let i = 0; i < liveGatewayStorage.length; i++) {
        if (++requests > 43) throw new Error('Upstream fetch limit');
        const index = (startIndex + i) % liveGatewayStorage.length;
        try {
          const origin = liveGatewayStorage[index];
          const path = origin === 'https://cdn.iris.to' ? key + '.bin' : key;
          const result = await fetch(origin + '/' + path, {
            redirect: 'manual',
            signal: AbortSignal.timeout(5000),
            cf: { cacheEverything: true, cacheTtlByStatus: { '200': 86400, '400-599': 0 } },
          } as RequestInit);
          if (!result.ok) { await result.body?.cancel(); continue; }
          const bytes = await readBounded(result);
          isolateCache.preferredStorage = index;
          return bytes;
        } catch { /* Try the next configured store. */ }
      }
      return null;
    },
  });
}
