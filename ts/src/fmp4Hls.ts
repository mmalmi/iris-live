// Zero-allocation ISO-BMFF fMP4 parser & HLS v7 byte-range playlist generator.
// Compares 32-bit big-endian FourCC integers directly and reuses a grow-only
// scratch buffer across `moof` fragments (zero steady-state heap allocations).

const BOX_MOOV = 0x6d6f6f76;
const BOX_MOOF = 0x6d6f6f66;
const BOX_MDAT = 0x6d646174;
const BOX_TRAK = 0x7472616b;
const BOX_MDIA = 0x6d646961;
const BOX_HDLR = 0x68646c72;
const BOX_MINF = 0x6d696e66;
const BOX_STBL = 0x7374626c;
const BOX_STSD = 0x73747364;
const BOX_TKHD = 0x746b6864;
const BOX_MDHD = 0x6d646864;
const BOX_MVEX = 0x6d766578;
const BOX_MVHD = 0x6d766864;
const BOX_MEHD = 0x6d656864;
const BOX_TREX = 0x74726578;
const BOX_TRAF = 0x74726166;
const BOX_TFHD = 0x74666864;
const BOX_TFDT = 0x74666474;
const BOX_TRUN = 0x7472756e;

const HANDLER_SOUN = 0x736f756e;
const HANDLER_VIDE = 0x76696465;
const CODEC_MP4A = 0x6d703461;
const CODEC_AVC1 = 0x61766331;
const CODEC_AVC3 = 0x61766333;

const MAX_HEADER_BYTES = 4 * 1024 * 1024;

const uint = (data: Uint8Array, at: number) =>
  ((data[at] << 24) | (data[at + 1] << 16) | (data[at + 2] << 8) | data[at + 3]) >>> 0;
const uint64 = (data: Uint8Array, at: number) => uint(data, at) * 0x100000000 + uint(data, at + 4);

interface BoxSpan { start: number; end: number }

function findChild(data: Uint8Array, start: number, end: number, target: number): BoxSpan {
  for (let at = start; at < end;) {
    if (end - at < 8) throw new Error('Invalid MP4 box');
    const normal = uint(data, at);
    const type = uint(data, at + 4);
    const header = normal === 1 ? 16 : 8;
    const size = normal === 1 ? uint64(data, at + 8) : normal || end - at;
    if (size < header || size > end - at) throw new Error('Invalid MP4 box');
    if (type === target) return { start: at + header, end: at + size };
    at += size;
  }
  throw new Error('Missing MP4 child box');
}

interface Fragment { start: number; time: number; endTime: number; presentation: number; endPresentation: number; sync: boolean }
interface Segment { start: number; end: number; duration: number }
interface DurationField { offset: number; wide: boolean }
interface TrackTiming {
  scale: number;
  media: DurationField;
  track: DurationField;
  defaultDuration: number;
  defaultFlags: number;
  end: number;
}

function durationField(data: Uint8Array, boxStart: number, boxEnd: number, track = false): DurationField {
  const version = data[boxStart];
  if (version > 1) throw new Error('Unsupported MP4 duration version');
  const wide = version === 1;
  const offset = boxStart + (wide ? 24 : 16) + (track ? 4 : 0);
  if (offset + (wide ? 8 : 4) > boxEnd) throw new Error('Invalid MP4 duration field');
  return { offset, wide };
}

function writeDuration(view: DataView, field: DurationField, ticks: number) {
  if (!Number.isSafeInteger(ticks) || ticks < 0) return;
  if (field.wide) view.setBigUint64(field.offset, BigInt(ticks));
  else if (ticks < 0xffffffff) view.setUint32(field.offset, ticks);
}

export class Fmp4HlsIndex {
  private header = new Uint8Array(16);
  private headerBytes = 0;
  private remaining = 0;
  private type = 0;
  private at = 0;
  private boxStart = 0;
  private capturing = false;
  private scratch = new Uint8Array(4096);
  private payloadLen = 0;
  private payloadPos = 0;
  private invalid = false;
  private compatible?: boolean;
  private videoTrack = 0;
  private tracks = new Map<number, TrackTiming>();
  private pendingTracks: TrackTiming[] = [];
  private pendingEnds: number[] = [];
  private movie?: { data: Uint8Array; offset: number; duration: DurationField; scale: number; extended?: DurationField };
  private initBytes = 0;
  private pending?: Fragment;
  private current?: Fragment;
  private mediaEnd = 0;
  private segments: Segment[] = [];
  private targetDuration: number;

  constructor(
    private readonly onFragment?: (initBytes: number, timeMs: number, endMs: number, syncOffset?: number) => void,
    private readonly collectPlaylist = false,
    private readonly minSegmentSeconds = 6,
  ) {
    this.targetDuration = Math.max(2, Math.ceil(minSegmentSeconds));
  }

  get unsupported(): boolean {
    return this.invalid || this.compatible === false;
  }

  observe(data: Uint8Array): void {
    if (this.invalid) return;
    try {
      const len = data.length;
      let i = 0;
      while (i < len) {
        if (this.remaining === 0) {
          if (this.headerBytes === 0) this.boxStart = this.at;
          const needed = this.headerBytes >= 8 && uint(this.header, 0) === 1 ? 16 : 8;
          const n = Math.min(needed - this.headerBytes, len - i);
          for (let k = 0; k < n; k++) this.header[this.headerBytes + k] = data[i + k];
          this.headerBytes += n; this.at += n; i += n;
          if (this.headerBytes < needed) continue;
          const normal = uint(this.header, 0);
          if (normal === 1 && needed === 8) continue;
          const size = normal === 1 ? uint64(this.header, 8) : normal;
          if (!Number.isSafeInteger(size) || size < needed) throw new Error('Unbounded MP4 box');
          this.remaining = size - needed;
          this.type = uint(this.header, 4);
          this.headerBytes = 0;
          if (this.type === BOX_MOOV || this.type === BOX_MOOF) {
            if (this.remaining > MAX_HEADER_BYTES) throw new Error('Oversized MP4 header');
            if (this.remaining > this.scratch.length) {
              let nextCap = this.scratch.length;
              while (nextCap < this.remaining) nextCap = Math.min(MAX_HEADER_BYTES, nextCap * 2);
              this.scratch = new Uint8Array(nextCap);
            }
            this.payloadLen = this.remaining;
            this.payloadPos = 0;
            this.capturing = true;
          } else {
            this.capturing = false;
          }
          if (this.remaining === 0) this.finishBox();
          continue;
        }
        const n = Math.min(this.remaining, len - i);
        if (this.capturing) {
          this.scratch.set(data.subarray(i, i + n), this.payloadPos);
          this.payloadPos += n;
        }
        this.remaining -= n; i += n; this.at += n;
        if (this.remaining === 0) this.finishBox();
      }
    } catch {
      this.invalid = true;
      this.capturing = false;
    }
  }

  private initialization(data: Uint8Array, len: number) {
    let avc = false;
    let hasAudio = false;
    let aac = false;
    let mvexStart = -1, mvexEnd = -1;
    let mvhdStart = -1, mvhdEnd = -1;

    for (let at = 0; at < len;) {
      if (len - at < 8) throw new Error('Invalid MP4 box');
      const normal = uint(data, at);
      const type = uint(data, at + 4);
      const header = normal === 1 ? 16 : 8;
      const size = normal === 1 ? uint64(data, at + 8) : normal || len - at;
      if (size < header || size > len - at) throw new Error('Invalid MP4 box');
      const start = at + header;
      const end = at + size;
      at = end;

      if (type === BOX_TRAK) {
        const mdia = findChild(data, start, end, BOX_MDIA);
        const hdlr = findChild(data, mdia.start, mdia.end, BOX_HDLR);
        const handler = uint(data, hdlr.start + 8);
        const minf = findChild(data, mdia.start, mdia.end, BOX_MINF);
        const stbl = findChild(data, minf.start, minf.end, BOX_STBL);
        const stsd = findChild(data, stbl.start, stbl.end, BOX_STSD);
        const codec = uint(data, stsd.start + 12);
        if (handler === HANDLER_SOUN) {
          hasAudio = true;
          if (codec === CODEC_MP4A) aac = true;
        }
        const tkhd = findChild(data, start, end, BOX_TKHD);
        const mdhd = findChild(data, mdia.start, mdia.end, BOX_MDHD);
        const media = durationField(data, mdhd.start, mdhd.end);
        const id = uint(data, tkhd.start + (data[tkhd.start] ? 20 : 12));
        const scale = uint(data, media.offset - 4);
        if (!id || !scale) throw new Error('Invalid MP4 track timescale or id');
        this.tracks.set(id, {
          scale,
          media,
          track: durationField(data, tkhd.start, tkhd.end, true),
          defaultDuration: 0,
          defaultFlags: 0,
          end: 0,
        });
        if (handler === HANDLER_VIDE && !this.videoTrack) {
          avc = codec === CODEC_AVC1 || codec === CODEC_AVC3;
          this.videoTrack = id;
        }
      } else if (type === BOX_MVEX) {
        mvexStart = start;
        mvexEnd = end;
      } else if (type === BOX_MVHD) {
        mvhdStart = start;
        mvhdEnd = end;
      }
    }

    this.compatible = avc && (!hasAudio || aac);
    if (!this.videoTrack) throw new Error('Missing MP4 video track');
    if (mvexStart < 0) throw new Error('Not fragmented MP4');
    if (mvhdStart < 0) throw new Error('Missing MP4 movie header');
    const duration = durationField(data, mvhdStart, mvhdEnd);
    const movieCopy = data.slice(0, len);
    this.movie = { data: movieCopy, offset: this.at - len, duration, scale: uint(data, duration.offset - 4) };

    for (let at = mvexStart; at < mvexEnd;) {
      if (mvexEnd - at < 8) throw new Error('Invalid MP4 box');
      const normal = uint(data, at);
      const type = uint(data, at + 4);
      const header = normal === 1 ? 16 : 8;
      const size = normal === 1 ? uint64(data, at + 8) : normal || mvexEnd - at;
      if (size < header || size > mvexEnd - at) throw new Error('Invalid MP4 box');
      const start = at + header;
      const end = at + size;
      at = end;
      if (type === BOX_MEHD) {
        const wide = data[start] === 1;
        if (data[start] <= 1 && start + (wide ? 12 : 8) <= end) {
          this.movie.extended = { offset: start + 4, wide };
        }
      } else if (type === BOX_TREX) {
        const track = this.tracks.get(uint(data, start + 4));
        if (track) {
          track.defaultDuration = uint(data, start + 12);
          track.defaultFlags = uint(data, start + 20);
        }
      }
    }
  }

  private fragment(data: Uint8Array, len: number): Fragment | undefined {
    let video: Fragment | undefined;
    this.pendingTracks.length = 0;
    this.pendingEnds.length = 0;

    for (let at = 0; at < len;) {
      if (len - at < 8) throw new Error('Invalid MP4 box');
      const normal = uint(data, at);
      const type = uint(data, at + 4);
      const header = normal === 1 ? 16 : 8;
      const size = normal === 1 ? uint64(data, at + 8) : normal || len - at;
      if (size < header || size > len - at) throw new Error('Invalid MP4 box');
      const trafStart = at + header;
      const trafEnd = at + size;
      at = trafEnd;
      if (type !== BOX_TRAF) continue;

      const tfhd = findChild(data, trafStart, trafEnd, BOX_TFHD);
      const head = tfhd.start;
      const id = uint(data, head + 4);
      const track = this.tracks.get(id);
      if (!track) continue;
      const flags = uint(data, head) & 0xffffff;
      let pos = head + 8 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0);
      const duration = flags & 8 ? uint(data, pos) : track.defaultDuration;
      pos += (flags & 8 ? 4 : 0) + (flags & 16 ? 4 : 0);
      const sampleFlags = flags & 32 ? uint(data, pos) : track.defaultFlags;
      const tfdt = findChild(data, trafStart, trafEnd, BOX_TFDT).start;
      const time = data[tfdt] ? uint64(data, tfdt + 4) : uint(data, tfdt + 4);

      let ticks = 0, first: number | undefined, firstComposition = 0, endPresentation = 0;
      for (let cAt = trafStart; cAt < trafEnd;) {
        if (trafEnd - cAt < 8) throw new Error('Invalid MP4 box');
        const cNorm = uint(data, cAt);
        const cType = uint(data, cAt + 4);
        const cHdr = cNorm === 1 ? 16 : 8;
        const cSize = cNorm === 1 ? uint64(data, cAt + 8) : cNorm || trafEnd - cAt;
        if (cSize < cHdr || cSize > trafEnd - cAt) throw new Error('Invalid MP4 box');
        const runStart = cAt + cHdr;
        const runEnd = cAt + cSize;
        cAt = runEnd;
        if (cType !== BOX_TRUN) continue;

        const options = uint(data, runStart) & 0xffffff;
        const count = uint(data, runStart + 4);
        if (count > 100_000) throw new Error('Invalid MP4 sample count');
        const runVer = data[runStart];
        let p = runStart + 8 + (options & 1 ? 4 : 0);
        const firstFlags = options & 4 ? uint(data, p) : undefined;
        if (options & 4) p += 4;
        const hasDur = (options & 0x100) !== 0;
        const hasSize = (options & 0x200) !== 0;
        const hasFlags = (options & 0x400) !== 0;
        const hasComp = (options & 0x800) !== 0;
        for (let i = 0; i < count; i++) {
          const sampleDuration = hasDur ? uint(data, p) : duration;
          if (hasDur) p += 4;
          if (hasSize) p += 4;
          const itemFlags = hasFlags ? uint(data, p) : sampleFlags;
          if (hasFlags) p += 4;
          let composition = 0;
          if (hasComp) {
            composition = uint(data, p);
            if (runVer === 1) composition |= 0;
            p += 4;
          }
          if (first === undefined) {
            first = firstFlags ?? itemFlags;
            firstComposition = composition;
          }
          ticks += sampleDuration;
          const pres = ticks + composition;
          if (pres > endPresentation) endPresentation = pres;
        }
        if (p > runEnd) throw new Error('Invalid MP4 sample table');
      }
      if (first === undefined) continue;
      this.pendingTracks.push(track);
      this.pendingEnds.push(time + endPresentation);
      if (id === this.videoTrack) {
        const invScale = 1 / track.scale;
        video = {
          start: this.boxStart,
          time: time * invScale,
          endTime: (time + ticks) * invScale,
          presentation: (time + firstComposition) * invScale,
          endPresentation: (time + endPresentation) * invScale,
          sync: !(first & 0x10000) && ((first >>> 24) & 3) !== 1,
        };
      }
    }
    return video;
  }

  private finishBox() {
    if (this.type === BOX_MOOV) this.initialization(this.scratch, this.payloadLen);
    else if (this.type === BOX_MOOF) {
      if (!this.initBytes) this.initBytes = this.boxStart;
      this.pending = this.fragment(this.scratch, this.payloadLen);
    } else if (this.type === BOX_MDAT) {
      for (let i = 0; i < this.pendingTracks.length; i++) {
        const track = this.pendingTracks[i];
        const end = this.pendingEnds[i];
        if (end > track.end) track.end = end;
      }
      this.pendingTracks.length = 0;
      this.pendingEnds.length = 0;
      const next = this.pending;
      this.pending = undefined;
      if (next) this.onFragment?.(this.initBytes, next.presentation * 1000, next.endPresentation * 1000, next.sync ? next.start : undefined);
      if (this.collectPlaylist && this.compatible) {
        const minGap = this.minSegmentSeconds > 1 ? this.minSegmentSeconds - 0.25 : this.minSegmentSeconds;
        if (next?.sync && (!this.current || next.time - this.current.time >= minGap)) {
          if (this.current) {
            const duration = next.time - this.current.time;
            this.targetDuration = Math.max(this.targetDuration, Math.ceil(duration));
            this.segments.push({ start: this.current.start, end: next.start, duration });
          }
          this.current = { ...next, start: this.current ? next.start : this.initBytes };
        }
        if (this.current && next && next.endTime > this.current.endTime) {
          this.current.endTime = next.endTime;
        }
        if (this.current) this.mediaEnd = this.at;
      }
    }
    this.capturing = false;
  }

  /** Finalize each track in its own media timescale for archived fMP4 seekability. */
  archiveHeader(): { offset: number; bytes: Uint8Array } | undefined {
    if (!this.movie || this.invalid || !this.tracks.get(this.videoTrack)?.end) return;
    const { data, offset, duration, extended, scale } = this.movie;
    const bytes = data.slice();
    const view = new DataView(bytes.buffer);
    writeDuration(view, duration, 0);
    let seconds = 0;
    for (const track of this.tracks.values()) {
      writeDuration(view, track.track, 0);
      if (!track.end) continue;
      writeDuration(view, track.media, track.end);
      seconds = Math.max(seconds, track.end / track.scale);
    }
    if (extended) writeDuration(view, extended, Math.round(seconds * scale));
    return { offset, bytes };
  }

  playlist(live: boolean): string | undefined {
    if (this.unsupported || !this.initBytes || !this.current) return;
    const windowSize = this.minSegmentSeconds >= 5 ? 5 : 8;
    const sequence = live ? Math.max(0, this.segments.length - windowSize) : 0;
    const segments = this.segments.slice(sequence);
    const last = this.current;
    if (!live && this.mediaEnd > last.start && last.endTime > last.time)
      segments.push({ start: last.start, end: this.mediaEnd, duration: last.endTime - last.time });
    if (!segments.length) return;
    const target = live ? this.targetDuration : Math.max(this.targetDuration, Math.ceil(last.endTime - last.time));
    const lines = [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-TARGETDURATION:' + target,
      '#EXT-X-MEDIA-SEQUENCE:' + sequence,
      '#EXT-X-MAP:URI="media.mp4",BYTERANGE="' + this.initBytes + '@0"',
    ];
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      lines.push('#EXTINF:' + segment.duration.toFixed(6) + ',', '#EXT-X-BYTERANGE:' + (segment.end - segment.start) + '@' + segment.start, 'media.mp4');
    }
    if (!live) lines.push('#EXT-X-ENDLIST');
    return lines.join('\n') + '\n';
  }
}
