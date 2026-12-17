import { HashTree, toHex, type Store } from '@hashtree/core';
import type { LiveJoinPoint, LiveDvrIndex } from './liveVideoIndex.js';
import type { LiveCid, LiveStore } from './types.js';

export interface LiveVideoSnapshot {
  id: string;
  activity?: string;
  mimeType: string;
  live: boolean;
  cid: LiveCid;
  size: number;
  join?: LiveJoinPoint;
  dvr?: LiveDvrIndex;
  duration?: number;
  checkpointAt?: number;
  startedAt?: number;
  bitrate?: number;
  variant?: 'source' | 'low';
}

function findLastItem<T>(items: readonly T[], predicate: (item: T) => boolean): T | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    if (predicate(items[i])) return items[i];
  }
  return undefined;
}

/** A finished fragmented MP4 can report just its first fragment's duration
 * in native file mode. Its recorded media index covers the complete file. */
export function indexedMp4(snapshot: LiveVideoSnapshot): boolean {
  return !!snapshot.dvr && /^video\/mp4(?:;|$)/i.test(snapshot.mimeType);
}

export function parseDvrIndex(value: unknown, size: number): LiveDvrIndex | undefined {
  if (!value || typeof value !== 'object') return;
  const { initBytes, edgeMs, points } = value as LiveDvrIndex;
  if (!Number.isSafeInteger(initBytes) || initBytes <= 0 || initBytes >= size ||
      !Number.isSafeInteger(edgeMs) || edgeMs < 0 || !Array.isArray(points) || !points.length || points.length > 256) return;
  let previousTime = -1, previousOffset = initBytes - 1;
  for (const point of points) {
    if (!Array.isArray(point) || point.length !== 2) return;
    const [time, offset] = point;
    if (!Number.isSafeInteger(time) || time <= previousTime || time > edgeMs ||
        !Number.isSafeInteger(offset) || offset <= previousOffset || offset >= size) return;
    previousTime = time;
    previousOffset = offset;
  }
  return { initBytes, edgeMs, points };
}

export function joinAtTime(dvr: LiveDvrIndex, seconds: number): LiveJoinPoint {
  const targetMs = seconds * 1000;
  const points = dvr.points;
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid][0] <= targetMs) lo = mid + 1;
    else hi = mid;
  }
  const point = lo > 0 ? points[lo - 1] : points[0];
  return { initBytes: dvr.initBytes, mediaOffset: point[1] };
}

export function bufferedAt(ranges: TimeRanges, time: number): boolean {
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= time && time < ranges.end(i)) return true;
  }
  return false;
}

export function liveVideoSnapshot(entry: {
  cid: LiveCid;
  size: number;
  meta?: Record<string, unknown>;
}): LiveVideoSnapshot | null {
  const stream = entry.meta?.stream;
  if (!stream || typeof stream !== 'object' || !Number.isSafeInteger(entry.size) || entry.size <= 0) return null;
  const { id, mimeType, live, join, checkpointAt, bitrate, variant, activity } = stream as Record<string, unknown>;
  if (typeof id !== 'string' || !id || typeof mimeType !== 'string' || typeof live !== 'boolean') return null;
  const snapshot: LiveVideoSnapshot = { id, mimeType, live, size: entry.size, cid: entry.cid };
  snapshot.dvr = parseDvrIndex((stream as Record<string, unknown>).dvr, entry.size);
  const duration = entry.meta?.duration;
  if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) snapshot.duration = duration;
  if (typeof activity === 'string') snapshot.activity = activity;
  if (typeof checkpointAt === 'number' && Number.isSafeInteger(checkpointAt)) snapshot.checkpointAt = checkpointAt;
  if (typeof entry.meta?.createdAt === 'number') snapshot.startedAt = entry.meta.createdAt;
  if (typeof bitrate === 'number' && Number.isFinite(bitrate) && bitrate > 0) snapshot.bitrate = bitrate;
  if (variant === 'source' || variant === 'low') snapshot.variant = variant;
  if (join && typeof join === 'object') {
    const { initBytes, mediaOffset } = join as Record<string, unknown>;
    if (typeof initBytes === 'number' && Number.isSafeInteger(initBytes) && initBytes > 0 &&
        typeof mediaOffset === 'number' && Number.isSafeInteger(mediaOffset) &&
        initBytes < mediaOffset && mediaOffset < entry.size) {
      snapshot.join = { initBytes, mediaOffset };
    }
  }
  return snapshot;
}

/** Find a lower rendition belonging to the same producer session and checkpoint. */
export function lowVideoSnapshot(
  source: LiveVideoSnapshot | null | undefined,
  entries: Array<Parameters<typeof liveVideoSnapshot>[0]>,
): LiveVideoSnapshot | undefined {
  if (!source) return;
  for (const entry of entries) {
    const snapshot = liveVideoSnapshot(entry);
    if (snapshot?.id === source.id && snapshot.variant === 'low' && snapshot.live === source.live &&
        snapshot.checkpointAt === source.checkpointAt) return snapshot;
  }
}

export type LiveRangeReader = (cid: LiveCid, start: number, end: number) => Promise<Uint8Array | null>;

const PLAYBACK_BLOCK_CACHE_BYTES = 4 * 1024 * 1024;
const CACHED_STORE = Symbol('playbackBlockCache');

/** Bounded LRU + in-flight deduplication for immutable content-addressed blocks. */
export function createPlaybackBlockCache<T extends LiveStore>(store: T, maxBytes = PLAYBACK_BLOCK_CACHE_BYTES): T {
  if ((store as T & { [CACHED_STORE]?: boolean })[CACHED_STORE]) return store;
  const blocks = new Map<string, Uint8Array>();
  const inFlight = new Map<string, Promise<Uint8Array | null>>();
  let totalBytes = 0;

  const cached: T & { [CACHED_STORE]?: boolean } = Object.create(store);
  cached[CACHED_STORE] = true;
  cached.get = async hash => {
    const key = toHex(hash);
    const hit = blocks.get(key);
    if (hit) {
      blocks.delete(key);
      blocks.set(key, hit);
      return hit;
    }
    const existing = inFlight.get(key);
    if (existing) return existing;
    const pending = Promise.resolve(store.get(hash)).then(data => {
      if (data && data.byteLength <= maxBytes && !blocks.has(key)) {
        while (totalBytes + data.byteLength > maxBytes && blocks.size > 0) {
          const oldest = blocks.keys().next().value!;
          totalBytes -= blocks.get(oldest)!.byteLength;
          blocks.delete(oldest);
        }
        blocks.set(key, data);
        totalBytes += data.byteLength;
      }
      return data;
    }).finally(() => {
      inFlight.delete(key);
    });
    inFlight.set(key, pending);
    return pending;
  };
  return cached;
}

/** Retire a rendition between individual Merkle-node/leaf lookups. The
 * worker's already-issued block GET may complete and populate its cache. */
export function playbackRangeReader(store: LiveStore, active: () => boolean): LiveRangeReader {
  const cached = createPlaybackBlockCache(store);
  const scoped: Store = Object.create(cached);
  scoped.get = async hash => {
    if (!active()) throw new DOMException('Playback changed', 'AbortError');
    const data = await cached.get(hash);
    if (!active()) throw new DOMException('Playback changed', 'AbortError');
    return data;
  };
  const tree = new HashTree({ store: scoped });
  return tree.readFileRange.bind(tree);
}

const RANGE_BYTES = 256 * 1024;
const BUFFER_AHEAD_SECONDS = 30;
const PAUSED_BUFFER_SECONDS = 3;
const KEEP_BEHIND_SECONDS = 45;

// Some mobile browsers expose ManagedMediaSource alone.
export function mediaSourceFor(mimeType: string): typeof MediaSource | undefined {
  const scope = (typeof window !== 'undefined' ? window : globalThis) as typeof globalThis & {
    MediaSource?: typeof MediaSource;
    ManagedMediaSource?: typeof MediaSource;
  };
  return [scope.MediaSource, scope.ManagedMediaSource].find(source => source?.isTypeSupported(mimeType));
}

/** Plays immutable, append-only snapshots as one recording, including its final partial chunk. */
export class LiveVideoPlayback {
  private source: MediaSource;
  private buffer?: SourceBuffer;
  private offset = 0;
  private join?: LiveJoinPoint;
  private seekToFirstFrame: boolean;
  private watching?: HTMLMediaElement;
  private seekingInternallyTo?: number;
  private seekableEdgeMs?: number;
  private reading = false;
  private disposed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private retryDelay = 250;
  private prefetched?: { cid: LiveCid; start: number; end: number; promise: Promise<Uint8Array | null> };
  readonly url: string;

  constructor(
    Source: typeof MediaSource,
    private snapshot: LiveVideoSnapshot,
    private readonly read: LiveRangeReader,
    private readonly mediaElement: () => HTMLMediaElement | undefined,
    private readonly onDecodeFailure: () => void,
    private readonly resumeAt?: number,
    private readonly rangeBytes = RANGE_BYTES,
    private readonly onPositionReady?: () => void,
    private readonly onUnbufferedSeek?: (seconds: number) => void,
  ) {
    this.join = snapshot.join;
    this.seekToFirstFrame = !!this.join || resumeAt !== undefined;
    this.source = new Source();
    this.url = URL.createObjectURL(this.source);
    this.source.addEventListener('sourceopen', this.open, { once: true });
  }

  update(snapshot: LiveVideoSnapshot): void {
    if (snapshot.id !== this.snapshot.id || !this.snapshot.live || snapshot.size < this.snapshot.size) return;
    this.snapshot = snapshot;
    this.pump();
  }

  private open = () => {
    try {
      this.watching = this.mediaElement();
      this.watching?.addEventListener('waiting', this.resumeAcrossGap);
      this.watching?.addEventListener('seeking', this.handleSeek);
      this.buffer = this.source.addSourceBuffer(this.snapshot.mimeType);
      this.buffer.addEventListener('updateend', this.pump);
      this.buffer.addEventListener('error', this.onDecodeFailure);
      this.pump();
    } catch {
      this.onDecodeFailure();
    }
  };

  private schedule(delay: number): void {
    if (this.disposed || this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pump();
    }, delay);
  }

  // A capture hiccup can leave a small gap between otherwise decodable ranges.
  // WebKit waits at that boundary even after the next frames are buffered.
  private resumeAcrossGap = () => {
    const node = this.watching;
    if (!node || node.paused || node.seeking || node.readyState > 2) return;
    const ranges = node.buffered;
    for (let i = 1; i < ranges.length; i++) {
      const start = ranges.start(i);
      if (node.currentTime >= ranges.end(i - 1) - 0.15 && node.currentTime < start && start - node.currentTime < 3) {
        node.currentTime = Math.min(start + 0.015, ranges.end(i));
        return;
      }
    }
  };

  private handleSeek = () => {
    const node = this.watching;
    if (!node) return;
    const expected = this.seekingInternallyTo;
    this.seekingInternallyTo = undefined;
    if ((expected !== undefined && Math.abs(node.currentTime - expected) < 0.05) ||
        this.seekToFirstFrame || bufferedAt(node.buffered, node.currentTime)) return;
    this.onUnbufferedSeek?.(node.currentTime);
  };

  private updateSeekableRange() {
    // Infinity plus an explicit range exposes the complete DVR timeline in
    // native/fullscreen controls, even after older samples have been evicted.
    const { dvr, live, duration } = this.snapshot;
    if (live && dvr && this.source.setLiveSeekableRange && this.seekableEdgeMs !== dvr.edgeMs) {
      if (this.source.duration !== Infinity) this.source.duration = Infinity;
      this.source.setLiveSeekableRange(0, dvr.edgeMs / 1000);
      this.seekableEdgeMs = dvr.edgeMs;
    } else if (!live) {
      const indexedEnd = dvr && dvr.edgeMs / 1000;
      const end = indexedMp4(this.snapshot) ? indexedEnd : duration ?? indexedEnd;
      if (end && this.source.duration !== end && (!Number.isFinite(this.source.duration) || this.source.duration < end)) {
        this.source.duration = end;
      }
    }
  }

  private pump = () => {
    const buffer = this.buffer;
    if (this.disposed || this.reading || !buffer || buffer.updating || this.source.readyState !== 'open') return;
    try {
      this.updateSeekableRange();
      const ranges = buffer.buffered;
      const element = this.mediaElement();
      if (this.seekToFirstFrame && element && ranges.length) {
        // Audio can precede the cluster's first decodable video frame.
        // Seek into the first indexed frame for a live join, once buffered.
        const keyframe = this.join && this.snapshot.dvr?.points.find(([, offset]) => offset === this.join!.mediaOffset);
        let requested = this.resumeAt ?? (this.snapshot.live && keyframe
          ? Math.max(ranges.start(0), keyframe[0] / 1000) + 0.12 : ranges.start(0));
        if (!this.snapshot.live && this.offset === this.snapshot.size) {
          // The end timestamp is just after the last displayable frame.
          const last = ranges.length - 1;
          requested = Math.min(requested, Math.max(ranges.start(last), ranges.end(last) - 0.02));
        }
        for (let i = 0; i < ranges.length; i++) {
          if (ranges.end(i) <= requested) continue;
          const start = Math.max(ranges.start(i), requested);
          if (Math.abs(element.currentTime - start) > 0.005) {
            this.seekingInternallyTo = start;
            element.currentTime = start;
          }
          this.seekToFirstFrame = false;
          this.onPositionReady?.();
          break;
        }
      }
      this.resumeAcrossGap();
      if (this.offset === this.snapshot.size) {
        if (!this.snapshot.live) this.source.endOfStream();
        return;
      }
      const now = (this.seekToFirstFrame ? this.resumeAt : undefined) ?? element?.currentTime ?? 0;
      if (ranges.length > 0) {
        // Sparse historical checkpoints can precede the requested frame by
        // minutes. Retain the most recent decoded frames while reading to it.
        const decodedEnd = ranges.end(ranges.length - 1);
        const trimTo = Math.min(now - KEEP_BEHIND_SECONDS, decodedEnd - 10);
        if (trimTo > ranges.start(0) + 5) {
          buffer.remove(0, trimTo);
          return;
        }
        const aheadLimit = element?.paused ? PAUSED_BUFFER_SECONDS : BUFFER_AHEAD_SECONDS;
        if (decodedEnd - now > aheadLimit) {
          this.schedule(1000);
          return;
        }
      }
      if (this.join && this.offset === this.join.initBytes) {
        this.offset = this.join.mediaOffset;
        this.join = undefined;
      }
      const end = Math.min(this.join?.initBytes ?? this.snapshot.size, this.offset + this.rangeBytes);
      this.reading = true;
      void this.readNext(this.snapshot.cid, end);
    } catch {
      this.onDecodeFailure();
    }
  };

  private prefetchNext(): void {
    if (this.disposed) return;
    let nextOffset = this.offset;
    let nextJoin = this.join;
    const crossingJoin = !!nextJoin && nextOffset === nextJoin.initBytes;
    if (crossingJoin) {
      nextOffset = nextJoin!.mediaOffset;
      nextJoin = undefined;
    }
    if (nextOffset >= this.snapshot.size) return;
    const nextEnd = Math.min(nextJoin?.initBytes ?? this.snapshot.size, nextOffset + this.rangeBytes);
    if (nextEnd <= nextOffset) return;
    if (!crossingJoin) {
      const element = this.mediaElement();
      if (element?.paused) return;
      const ranges = this.buffer?.buffered;
      if (ranges && ranges.length > 0) {
        const now = (this.seekToFirstFrame ? this.resumeAt : undefined) ?? element?.currentTime ?? 0;
        if (ranges.end(ranges.length - 1) - now > BUFFER_AHEAD_SECONDS) return;
      }
    }
    if (this.prefetched && this.prefetched.start === nextOffset && this.prefetched.end === nextEnd) return;
    const cid = this.snapshot.cid;
    const promise = this.read(cid, nextOffset, nextEnd).catch(() => null);
    this.prefetched = { cid, start: nextOffset, end: nextEnd, promise };
  }

  private async readNext(cid: LiveCid, end: number): Promise<void> {
    let bytes: Uint8Array | null;
    try {
      const prefetched = this.prefetched;
      if (prefetched && prefetched.start === this.offset && prefetched.end === end && (prefetched.cid === cid || this.offset > 0)) {
        this.prefetched = undefined;
        bytes = await prefetched.promise;
      } else {
        this.prefetched = undefined;
        bytes = await this.read(cid, this.offset, end);
      }
      if (!bytes || bytes.length !== end - this.offset) throw new Error('Incomplete live video range');
    } catch {
      // The root announcement can arrive before a peer has the new blocks.
      this.schedule(this.retryDelay);
      this.retryDelay = Math.min(4000, this.retryDelay * 2);
      return;
    } finally {
      this.reading = false;
    }
    if (this.disposed || !this.buffer || this.source.readyState !== 'open') return;
    try {
      const payload = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? (bytes.buffer as ArrayBuffer)
        : bytes.slice().buffer;
      this.buffer.appendBuffer(payload);
      this.offset = end;
      this.retryDelay = 250;
      this.prefetchNext();
    } catch (error) {
      if (error instanceof DOMException && error.name === 'QuotaExceededError') {
        const ranges = this.buffer.buffered;
        const position = (this.seekToFirstFrame ? this.resumeAt : undefined) ?? this.mediaElement()?.currentTime ?? 0;
        const trimTo = ranges.length ? Math.min(position, ranges.end(ranges.length - 1)) - 3 : 0;
        if (ranges.length && trimTo > ranges.start(0) + 1) {
          this.buffer.remove(0, trimTo);
        } else {
          this.schedule(1000);
        }
      } else {
        this.onDecodeFailure();
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.prefetched = undefined;
    clearTimeout(this.timer);
    this.watching?.removeEventListener('waiting', this.resumeAcrossGap);
    this.watching?.removeEventListener('seeking', this.handleSeek);
    this.source.removeEventListener('sourceopen', this.open);
    this.buffer?.removeEventListener('updateend', this.pump);
    this.buffer?.removeEventListener('error', this.onDecodeFailure);
    URL.revokeObjectURL(this.url);
  }
}
