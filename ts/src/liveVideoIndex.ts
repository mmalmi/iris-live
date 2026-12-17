import { readEbmlHeader, vintLength } from './ebml.js';
import { Fmp4HlsIndex } from './fmp4Hls.js';

export interface LiveJoinPoint {
  initBytes: number;
  mediaOffset: number;
}

/** Media timestamps in milliseconds and byte offsets in this rendition's growing file. */
export interface LiveDvrIndex {
  initBytes: number;
  edgeMs: number;
  points: [number, number][];
}

type Sample = (initBytes: number, timeMs: number, endMs: number, syncOffset?: number) => void;

function findLastItem<T>(items: readonly T[], predicate: (item: T) => boolean): T | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    if (predicate(items[i])) return items[i];
  }
  return undefined;
}

function uint(data: Uint8Array): number {
  let value = 0;
  for (let i = 0; i < data.length; i++) value = value * 256 + data[i];
  if (!Number.isSafeInteger(value)) throw new Error('Invalid EBML integer');
  return value;
}

function children(data: Uint8Array, each: (id: number, payload: Uint8Array) => void) {
  for (let at = 0; at < data.length;) {
    const h = readEbmlHeader(data, at);
    if (!h || h.size === null || h.payload + h.size > data.length) throw new Error('Invalid WebM metadata');
    at = h.payload + h.size;
    each(h.id, data.subarray(h.payload, at));
  }
}

/** Zero-copy streaming WebM block header indexer.
 * Uses a 16-byte header carry buffer across chunk edges instead of copying full chunks,
 * and decodes EBML element headers inline without allocating per-element objects. */
class WebmIndex {
  private offset = 0;
  private readonly carryBuf = new Uint8Array(16);
  private carryLen = 0;
  private left = 0;
  private element = 0;
  private readonly empty = new Uint8Array(0);
  private readonly small = new Uint8Array(11);
  private large?: Uint8Array;
  private payload: Uint8Array = this.empty;
  private captureLen = 0;
  private copied = 0;
  private initBytes = 0;
  private scaleNs = 1_000_000;
  private videoTrack = 0;
  private audioTrack = 0;
  private clusterOffset = 0;
  private clusterTime?: number;
  private indexedCluster = false;
  private groupEnd = -1;
  private groupReferenced = false;
  private groupTimeMs?: number;
  private disabled = false;

  constructor(private sample: Sample) {}

  observe(chunk: Uint8Array): void {
    const len = chunk.length;
    if (this.disabled || len === 0) return;
    const base = this.offset;
    this.offset += len;
    try {
      let at = 0;
      while (at < len) {
        if (this.left > 0) {
          const bytes = Math.min(this.left, len - at);
          const copy = Math.min(bytes, this.captureLen - this.copied);
          if (copy > 0) {
            if (copy <= 11) {
              for (let k = 0; k < copy; k++) this.payload[this.copied + k] = chunk[at + k];
            } else {
              this.payload.set(chunk.subarray(at, at + copy), this.copied);
            }
            this.copied += copy;
          }
          this.left -= bytes;
          at += bytes;
          if (this.left === 0) this.finishElement();
        } else if (this.carryLen > 0) {
          const start = base + at - this.carryLen;
          const take = Math.min(16 - this.carryLen, len - at);
          for (let k = 0; k < take; k++) this.carryBuf[this.carryLen + k] = chunk[at + k];
          const total = this.carryLen + take;
          const idBytes = vintLength(this.carryBuf[0], 4);
          if (idBytes >= total) {
            this.carryLen = total;
            at += take;
            return;
          }
          const sizeBytes = vintLength(this.carryBuf[idBytes], 8);
          const hdrLen = idBytes + sizeBytes;
          if (hdrLen > total) {
            this.carryLen = total;
            at += take;
            return;
          }
          let id = 0;
          for (let i = 0; i < idBytes; i++) id = id * 256 + this.carryBuf[i];
          const mask = (0x100 >> sizeBytes) - 1;
          let size = this.carryBuf[idBytes] & mask;
          let unknown = size === mask;
          for (let i = idBytes + 1; i < hdrLen; i++) {
            const b = this.carryBuf[i];
            size = size * 256 + b;
            unknown &&= b === 255;
          }
          if (!unknown && !Number.isSafeInteger(size)) throw new Error('EBML size exceeds supported range');
          const consumed = hdrLen - this.carryLen;
          this.carryLen = 0;
          at += consumed;
          this.enterElement(id, unknown ? null : size, start, base + at);
        } else {
          // Inline fast-path header decode (zero object allocations).
          const idBytes = vintLength(chunk[at], 4);
          const sizeOffset = at + idBytes;
          if (sizeOffset >= len) {
            const rem = len - at;
            for (let k = 0; k < rem; k++) this.carryBuf[k] = chunk[at + k];
            this.carryLen = rem;
            return;
          }
          const sizeBytes = vintLength(chunk[sizeOffset], 8);
          const payloadPos = sizeOffset + sizeBytes;
          if (payloadPos > len) {
            const rem = len - at;
            for (let k = 0; k < rem; k++) this.carryBuf[k] = chunk[at + k];
            this.carryLen = rem;
            return;
          }
          let id = 0;
          for (let i = at; i < sizeOffset; i++) id = id * 256 + chunk[i];
          const mask = (0x100 >> sizeBytes) - 1;
          let size = chunk[sizeOffset] & mask;
          let unknown = size === mask;
          for (let i = sizeOffset + 1; i < payloadPos; i++) {
            const b = chunk[i];
            size = size * 256 + b;
            unknown &&= b === 255;
          }
          if (!unknown && !Number.isSafeInteger(size)) throw new Error('EBML size exceeds supported range');
          const start = base + at;
          at = payloadPos;
          this.enterElement(id, unknown ? null : size, start, base + at);
        }

        if (this.groupEnd >= 0 && base + at >= this.groupEnd) {
          if (this.groupTimeMs !== undefined) this.block(this.groupTimeMs, !this.groupReferenced);
          this.groupEnd = -1;
          this.groupTimeMs = undefined;
        }
      }
    } catch {
      this.disabled = true;
      this.carryLen = 0;
    }
  }

  private enterElement(id: number, size: number | null, start: number, payloadAbs: number) {
    this.element = id;
    if (id === 0x1f43b675) {
      if (this.initBytes === 0) this.initBytes = start;
      this.clusterOffset = start;
      this.clusterTime = undefined;
      this.indexedCluster = false;
    } else if (id === 0xa0 && size !== null) { // BlockGroup
      this.groupEnd = payloadAbs + size;
      this.groupReferenced = false;
      this.groupTimeMs = undefined;
    } else if (id !== 0x18538067) {
      if (size === null) throw new Error('Unknown EBML leaf size');
      this.left = size;
      let capture = 0;
      if (id === 0x1549a966 || id === 0x1654ae6b) {
        if (size > 1024 * 1024) throw new Error('Oversized WebM metadata');
        capture = size;
      } else if (id === 0xe7 || id === 0xa3 || id === 0xa1) {
        capture = size < 11 ? size : 11;
      } else if (id === 0xfb && this.groupEnd >= 0) {
        this.groupReferenced = true;
      }
      this.captureLen = capture;
      if (capture === 0) {
        this.payload = this.empty;
      } else if (capture <= 11) {
        this.payload = this.small;
      } else {
        if (!this.large || this.large.length < capture) this.large = new Uint8Array(capture);
        this.payload = this.large;
      }
      this.copied = 0;
      if (this.left === 0) this.finishElement();
    }
  }

  private finishElement() {
    const data = this.captureLen === this.payload.length ? this.payload : this.payload.subarray(0, this.captureLen);
    switch (this.element) {
      case 0x1549a966:
        children(data, (id, value) => { if (id === 0x2ad7b1) this.scaleNs = uint(value); });
        break;
      case 0x1654ae6b:
        children(data, (id, entry) => {
          if (id !== 0xae) return;
          let number = 0, type = 0;
          children(entry, (key, value) => {
            if (key === 0xd7) number = uint(value);
            if (key === 0x83) type = uint(value);
          });
          if (type === 1 && !this.videoTrack) this.videoTrack = number;
          else if (type === 2 && !this.audioTrack) this.audioTrack = number;
        });
        break;
      case 0xe7:
        this.clusterTime = uint(data);
        break;
      case 0xa1:
      case 0xa3: {
        const targetTrack = this.videoTrack || this.audioTrack;
        if (!targetTrack || this.clusterTime === undefined || !data[0]) return;
        const width = Math.clz32(data[0]) - 23;
        if (data.length < width + 3) return;
        let track = data[0] & (0xff >> width);
        for (let i = 1; i < width; i++) track = track * 256 + data[i];
        if (track !== targetTrack) return;
        const relative = (((data[width] << 8) | data[width + 1]) << 16) >> 16;
        const ms = (this.clusterTime + relative) * this.scaleNs / 1_000_000;
        if (this.element === 0xa3) this.block(ms, !!(data[width + 2] & 0x80));
        else if (this.groupEnd >= 0) this.groupTimeMs = ms;
      }
    }
  }

  private block(ms: number, key: boolean) {
    const usable = key && !this.indexedCluster;
    this.sample(this.initBytes, ms, ms, usable ? this.clusterOffset : undefined);
    if (usable) this.indexedCluster = true;
  }
}

const RECENT_POINTS = 16;
const HISTORY_POINTS = 256 - RECENT_POINTS;

/** A bounded, progressively coarser history plus the latest keyframes for live joins. */
export class LiveVideoIndex {
  private readonly parser: WebmIndex | Fmp4HlsIndex;
  readonly hls?: Fmp4HlsIndex;
  private initBytes = 0;
  private edgeMs = 0;
  private spacing = 2000;
  private history: [number, number][] = [];
  private recent: [number, number][] = [];

  constructor(mimeType: string, collectPlaylist = false, minSegmentSeconds = 6) {
    if (mimeType.startsWith('video/mp4')) {
      const reader = new Fmp4HlsIndex(this.sample, collectPlaylist, minSegmentSeconds);
      if (collectPlaylist) this.hls = reader;
      this.parser = reader;
    } else {
      this.parser = new WebmIndex(this.sample);
    }
  }

  observe(chunk: Uint8Array): void { this.parser.observe(chunk); }

  private sample: Sample = (init, time, end, syncOffset) => {
    if (!init || !Number.isFinite(time) || !Number.isFinite(end)) return;
    this.initBytes = init;
    const endRounded = Math.round(end);
    if (endRounded > this.edgeMs) this.edgeMs = endRounded;
    if (syncOffset === undefined) return;
    const ms = Math.max(0, Math.round(time));
    const previous = this.recent[this.recent.length - 1];
    if (previous && (ms <= previous[0] || syncOffset <= previous[1])) return;
    this.recent.push([ms, syncOffset]);
    if (this.recent.length <= RECENT_POINTS) return;
    const oldest = this.recent.shift()!;
    if (this.history.length && oldest[0] - this.history[this.history.length - 1][0] < this.spacing) return;
    this.history.push(oldest);
    if (this.history.length > HISTORY_POINTS) {
      this.spacing *= 2;
      let write = 0;
      for (let i = 0; i < this.history.length; i += 2) this.history[write++] = this.history[i];
      this.history.length = write;
    }
  };

  archiveHeader(): { offset: number; bytes: Uint8Array } | undefined {
    return this.parser instanceof Fmp4HlsIndex ? this.parser.archiveHeader() : undefined;
  }

  get dvr(): LiveDvrIndex | undefined {
    if (!this.recent.length) return;
    return { initBytes: this.initBytes, edgeMs: this.edgeMs, points: [...this.history, ...this.recent] };
  }

  get joinPoint(): LiveJoinPoint | null {
    const point = findLastItem(this.recent, ([ms]) => ms <= this.edgeMs - 3000) ?? this.recent[0];
    return point && point[1] > this.initBytes ? { initBytes: this.initBytes, mediaOffset: point[1] } : null;
  }
}
