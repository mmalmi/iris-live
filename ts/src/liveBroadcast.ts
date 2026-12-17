import { LinkType } from '@hashtree/core';
import type { LiveCid, LiveDirEntry, LiveHashTree } from './types.js';
import { createCameraRenditionInput, type CameraRenditionInput, type RenditionPreviewSource } from './liveCamera.js';
import {
  LIVE_HLS_AUDIO_BITRATE,
  LIVE_HLS_SEGMENT_SECONDS,
  LIVE_HLS_TARGET_BITRATE,
} from './liveGatewayConfig.js';
import {
  selectLiveHlsMimeType,
  selectLiveSourceMimeTypes,
  startLiveRecorder,
  WEBM_LIVE_MIME_TYPE,
  WEBM_LIVE_VIDEO_ONLY_MIME_TYPE,
} from './liveRecorder.js';
import { LiveRecordingFile } from './liveRecordingFile.js';
import { LiveVideoIndex, type LiveDvrIndex, type LiveJoinPoint } from './liveVideoIndex.js';
import { finishWebmDuration, reserveWebmDuration, type WebmDurationSlot } from './webmDuration.js';

type Variant = 'source' | 'low' | 'hls';

interface Rendition {
  variant: Variant;
  bitrate: number;
  mimeType: string;
  recorder: MediaRecorder;
  writer: LiveRecordingFile;
  index: LiveVideoIndex;
  durationSlot?: WebmDurationSlot;
  stopped: Promise<void>;
  writes: Promise<void>;
  failed: boolean;
  stopFlush?: () => void;
}

interface RenditionSnapshot {
  rendition: Rendition;
  file: LiveCid;
  size: number;
  join: LiveJoinPoint | null;
  dvr?: LiveDvrIndex;
  playlist?: string;
}

export interface BroadcastSnapshot {
  root: LiveCid;
  size: number;
  live: boolean;
  hlsReady: boolean;
  gatewayOrigin?: string;
  durationMs?: number;
  checkpointAt: number;
}

export interface BroadcastStats {
  chunks: number;
  buffered: number;
  totalSize: number;
  elapsedSeconds: number;
  bitrate: number;
}

export interface BroadcastStopOptions {
  /** Finalize WebM/MP4 duration and publish a `live: false` replay snapshot (default true). */
  finalizeArchive?: boolean;
}

export interface BroadcastStopResult {
  archived: boolean;
  root?: LiveCid;
  size: number;
  durationMs: number;
  hlsReady: boolean;
  gatewayOrigin?: string;
}

export interface HashtreeLiveBroadcastOptions {
  tree: LiveHashTree;
  id: string;
  title: string;
  description?: string;
  activityAddress?: string;
  input: MediaStream;
  getPreview?: () => RenditionPreviewSource | null;
  videoBitsPerSecond?: number;
  enableDataSaver?: boolean;
  hls?: {
    gatewayOrigin: string;
    overlayText?: string;
  };
  snapshotIntervalMs?: number;
  captureThumbnail?: () => Promise<Uint8Array | null>;
  onSnapshot: (snapshot: BroadcastSnapshot, signal: AbortSignal) => Promise<void>;
  onStats?: (stats: BroadcastStats) => void;
  onError?: (error: Error) => void;
}

const DEFAULT_SNAPSHOT_INTERVAL_MS = 2000;

/**
 * Headless Hashtree live broadcast controller.
 * Captures an input MediaStream into append-only Hashtree snapshots (`video.webm`/`video.mp4`,
 * optional `data-saver.webm`, optional 360p `hls.mp4` + `index.m3u8`, optional `thumbnail.jpg`)
 * compatible with `video.iris.to`, `games.iris.to`, and the `iris-live-hls` gateway.
 */
export class HashtreeLiveBroadcast {
  readonly id: string;
  readonly startedAt: number;
  readonly gatewayOrigin?: string;

  private readonly tree: LiveHashTree;
  private readonly title: string;
  private readonly description: string;
  private readonly activityAddress?: string;
  private readonly snapshotIntervalMs: number;
  private readonly onSnapshot: HashtreeLiveBroadcastOptions['onSnapshot'];
  private readonly onStats?: HashtreeLiveBroadcastOptions['onStats'];
  private readonly onError?: HashtreeLiveBroadcastOptions['onError'];

  private readonly source: Rendition;
  private readonly low?: Rendition;
  private readonly hls?: Rendition;
  private readonly releaseFrames: () => void;
  private readonly thumbnail: Promise<{ cid: LiveCid; size: number } | null>;

  private timer?: ReturnType<typeof setInterval>;
  private endedAt?: number;
  private lastSize = 0;
  private lastMeasuredAt: number;
  private lastMeasuredSize = 0;
  private publishing?: Promise<void>;
  private liveAbort?: AbortController;
  private stopping?: Promise<BroadcastStopResult>;

  private constructor(
    options: HashtreeLiveBroadcastOptions,
    startedAt: number,
    source: Rendition,
    low: Rendition | undefined,
    hls: Rendition | undefined,
    releaseFrames: () => void,
    thumbnail: Promise<{ cid: LiveCid; size: number } | null>,
  ) {
    this.id = options.id;
    this.tree = options.tree;
    this.title = options.title;
    this.description = options.description ?? '';
    this.activityAddress = options.activityAddress;
    this.gatewayOrigin = options.hls?.gatewayOrigin;
    this.snapshotIntervalMs = options.snapshotIntervalMs ?? DEFAULT_SNAPSHOT_INTERVAL_MS;
    this.onSnapshot = options.onSnapshot;
    this.onStats = options.onStats;
    this.onError = options.onError;
    this.startedAt = startedAt;
    this.lastMeasuredAt = startedAt;
    this.source = source;
    this.low = low;
    this.hls = hls;
    this.releaseFrames = releaseFrames;
    this.thumbnail = thumbnail;

    this.timer = globalThis.setInterval(() => {
      this.tick();
    }, this.snapshotIntervalMs);
  }

  static async start(options: HashtreeLiveBroadcastOptions): Promise<HashtreeLiveBroadcast> {
    const { input, tree } = options;
    const hasVideo = input.getVideoTracks().length > 0;
    const hasAudio = input.getAudioTracks().length > 0;
    if (!hasVideo && !hasAudio) {
      throw new Error('Broadcast stream must contain at least one video or audio track.');
    }

    const videoBitsPerSecond = options.videoBitsPerSecond ?? 1_800_000;
    const gatewayOrigin = hasVideo ? options.hls?.gatewayOrigin : undefined;
    const hlsMime = gatewayOrigin ? selectLiveHlsMimeType(hasAudio) : undefined;
    const formats = selectLiveSourceMimeTypes(hasVideo, hasAudio);
    if (hasVideo && hasAudio && !formats.includes('video/webm')) {
      formats.splice(1, 0, 'video/webm');
    }

    let createdVideo: HTMLVideoElement | undefined;
    const getPreview = (): RenditionPreviewSource | null => {
      const provided = options.getPreview?.();
      if (provided) return provided;
      return createdVideo ?? null;
    };
    if (
      hasVideo &&
      !options.getPreview &&
      typeof document !== 'undefined' &&
      typeof HTMLCanvasElement !== 'undefined' &&
      typeof HTMLCanvasElement.prototype.captureStream === 'function'
    ) {
      createdVideo = document.createElement('video');
      createdVideo.muted = true;
      createdVideo.playsInline = true;
      createdVideo.srcObject = input;
      void createdVideo.play().catch(() => {});
    }
    const releaseFrames = () => {
      if (createdVideo) createdVideo.srcObject = null;
    };

    const lowMime = hasAudio ? WEBM_LIVE_MIME_TYPE : WEBM_LIVE_VIDEO_ONLY_MIME_TYPE;
    const supportsLow = Boolean(
      options.enableDataSaver && hasVideo && globalThis.MediaRecorder?.isTypeSupported(lowMime),
    );

    const stopRendition = (rendition?: Rendition) => {
      rendition?.stopFlush?.();
      if (rendition && rendition.recorder.state !== 'inactive') rendition.recorder.stop();
    };

    const createRendition = (
      variant: Variant,
      stream: MediaStream,
      mimeType: string,
      bitrate: number,
      onStopped: () => void,
      collectHlsPlaylist: boolean,
    ): Rendition => {
      const keyFrameIntervalMs = variant === 'hls' ? LIVE_HLS_SEGMENT_SECONDS * 1000 : 2000;
      const recorderOptions: MediaRecorderOptions & { videoKeyFrameIntervalDuration?: number } = {
        mimeType,
        ...(hasVideo && bitrate > 0 ? { videoBitsPerSecond: bitrate } : {}),
        ...(variant === 'low' && hasAudio ? { audioBitsPerSecond: 32_000 } : {}),
        ...(variant === 'hls' && hasAudio ? { audioBitsPerSecond: LIVE_HLS_AUDIO_BITRATE } : {}),
        ...(hasVideo ? { videoKeyFrameIntervalDuration: keyFrameIntervalMs } : {}),
      };
      const recorder = new MediaRecorder(stream, recorderOptions);
      const index = new LiveVideoIndex(mimeType, collectHlsPlaylist, LIVE_HLS_SEGMENT_SECONDS);
      let notifyStopped!: () => void;
      const rendition: Rendition = {
        variant,
        mimeType,
        bitrate: hasVideo ? (bitrate || recorder.videoBitsPerSecond || 1_800_000) : 64_000,
        recorder,
        index,
        writer: new LiveRecordingFile(tree),
        stopped: new Promise(resolve => { notifyStopped = resolve; }),
        writes: Promise.resolve(),
        failed: false,
      };
      recorder.ondataavailable = event => {
        if (!event.data.size) return;
        if (recorder.mimeType?.includes('codecs=')) rendition.mimeType = recorder.mimeType;
        rendition.writes = rendition.writes.then(async () => {
          if (rendition.failed) return;
          let bytes: Uint8Array = new Uint8Array(await event.data.arrayBuffer());
          if (
            rendition.writer.stats.totalSize === 0 &&
            (rendition.mimeType.startsWith('video/webm') || rendition.mimeType.startsWith('audio/webm'))
          ) {
            const header = reserveWebmDuration(bytes);
            bytes = header.bytes;
            rendition.durationSlot = header.duration;
          }
          await rendition.writer.append(bytes);
          rendition.index.observe(bytes);
          if (variant === 'hls' && rendition.index.hls?.unsupported) {
            rendition.failed = true;
            stopRendition(rendition);
          }
        }).catch(error => {
          rendition.failed = true;
          stopRendition(rendition);
          if (variant === 'source') {
            options.onError?.(error instanceof Error ? error : new Error(String(error)));
          }
        });
      };
      recorder.onstop = () => {
        rendition.stopFlush?.();
        onStopped();
        notifyStopped();
      };
      recorder.onerror = event => {
        const reason = (event as Event & { error?: DOMException }).error;
        if (variant !== 'source') {
          rendition.failed = true;
        } else {
          options.onError?.(new Error(reason?.message || 'Broadcast encoder error.'));
        }
      };
      return rendition;
    };

    let source: Rendition | undefined;
    let low: Rendition | undefined;
    let hls: Rendition | undefined;
    let startedAt = 0;

    for (const format of formats) {
      if (!globalThis.MediaRecorder?.isTypeSupported(format)) continue;
      let sourceInput: CameraRenditionInput | null = null;
      let lowInput: CameraRenditionInput | null = null;
      let hlsInput: CameraRenditionInput | null = null;
      let candidate: Rendition | undefined;
      try {
        if (hasVideo && videoBitsPerSecond > 0 && videoBitsPerSecond <= 500_000) {
          sourceInput = await createCameraRenditionInput(input, getPreview, '360p').catch(() => null);
        }
        const releaseSource = () => { sourceInput?.stop(); sourceInput = null; };
        const collectSourceHls = Boolean(gatewayOrigin && format.startsWith('video/mp4'));
        candidate = createRendition(
          'source',
          sourceInput?.stream ?? input,
          format,
          videoBitsPerSecond,
          () => {
            releaseSource();
            releaseFrames();
          },
          collectSourceHls,
        );
        const lowBitrate = Math.min(350_000, Math.round(candidate.bitrate / 4));
        if (supportsLow) {
          lowInput = await createCameraRenditionInput(
            input,
            getPreview,
            lowBitrate <= 150_000 ? '240p' : '360p',
          ).catch(() => null);
        }
        if (hlsMime && !collectSourceHls) {
          hlsInput = await createCameraRenditionInput(input, getPreview, '360p', {
            overlayText: options.hls?.overlayText,
          }).catch(() => null);
        }
        startedAt = Date.now();
        candidate.stopFlush = startLiveRecorder(candidate.recorder);
        if (lowInput) {
          try {
            const localLowInput = lowInput;
            low = createRendition('low', localLowInput.stream, lowMime, lowBitrate, () => {
              localLowInput.stop();
            }, false);
            low.stopFlush = startLiveRecorder(low.recorder);
          } catch {
            lowInput.stop();
            low = undefined;
          }
        }
        if (hlsInput && hlsMime) {
          try {
            const localHlsInput = hlsInput;
            hls = createRendition('hls', localHlsInput.stream, hlsMime, LIVE_HLS_TARGET_BITRATE, () => {
              localHlsInput.stop();
            }, true);
            hls.stopFlush = startLiveRecorder(hls.recorder);
          } catch {
            hlsInput.stop();
            hls = undefined;
          }
        }
        source = candidate;
        break;
      } catch {
        if (candidate) candidate.failed = true;
        stopRendition(candidate);
        sourceInput?.stop();
        if (low) stopRendition(low);
        else lowInput?.stop();
        low = undefined;
        if (hls) stopRendition(hls);
        else hlsInput?.stop();
        hls = undefined;
      }
    }

    if (!source) {
      releaseFrames();
      throw new Error('This browser could not start a supported media encoder.');
    }

    const thumbnail = options.captureThumbnail
      ? options.captureThumbnail()
          .then(async bytes => (bytes && bytes.length > 0 ? tree.putFile(bytes) : null))
          .catch(() => null)
      : Promise.resolve(null);

    return new HashtreeLiveBroadcast(options, startedAt, source, low, hls, releaseFrames, thumbnail);
  }

  get stats(): BroadcastStats {
    const now = Date.now();
    const { chunks, buffered, totalSize } = this.source.writer.stats;
    return {
      chunks,
      buffered,
      totalSize,
      elapsedSeconds: Math.max(0, Math.floor((now - this.startedAt) / 1000)),
      bitrate: 0,
    };
  }

  private tick(): void {
    const now = Date.now();
    const { chunks, buffered, totalSize } = this.source.writer.stats;
    const bitrate = (totalSize - this.lastMeasuredSize) * 8000 / Math.max(1, now - this.lastMeasuredAt);
    this.lastMeasuredAt = now;
    this.lastMeasuredSize = totalSize;
    this.onStats?.({
      chunks,
      buffered,
      totalSize,
      elapsedSeconds: Math.max(0, Math.floor((now - this.startedAt) / 1000)),
      bitrate,
    });
    this.publishLive();
  }

  private snapshotRendition(rendition: Rendition, durationMs?: number): Promise<RenditionSnapshot | null> {
    const snapshot = rendition.writes.then(async () => {
      const { writer, index } = rendition;
      if (rendition.failed && rendition.variant !== 'source') return null;
      if (!writer.stats.totalSize) return null;
      let file = await writer.checkpoint();
      if (file && durationMs !== undefined) {
        if (rendition.durationSlot) {
          file = await finishWebmDuration(this.tree, file, rendition.durationSlot, durationMs);
        } else {
          const header = index.archiveHeader();
          if (header) file = await this.tree.writeAt(file, header.offset, header.bytes);
        }
      }
      return file
        ? {
            rendition,
            file,
            size: writer.stats.totalSize,
            join: index.joinPoint,
            dvr: index.dvr,
            playlist: index.hls?.playlist(durationMs === undefined),
          }
        : null;
    });
    rendition.writes = snapshot.then(() => {}, () => {});
    return snapshot;
  }

  private async prepareSnapshot(live: boolean): Promise<BroadcastSnapshot | null> {
    const durationMs = live ? undefined : Math.max(1, (this.endedAt ?? Date.now()) - this.startedAt);
    const [source, low, hls] = await Promise.all([
      this.snapshotRendition(this.source, durationMs),
      this.low ? this.snapshotRendition(this.low, durationMs).catch(() => null) : null,
      this.hls ? this.snapshotRendition(this.hls, durationMs).catch(() => null) : null,
    ]);
    if (!source || (live && this.endedAt)) return null;

    const checkpointAt = Date.now();
    const entries: LiveDirEntry[] = [];
    const hlsPlaylist = hls?.playlist ?? (source.rendition.index.hls ? source.playlist : undefined);
    if (hlsPlaylist && this.gatewayOrigin) {
      const playlist = await this.tree.putFile(new TextEncoder().encode(hlsPlaylist));
      entries.push({ name: 'index.m3u8', ...playlist, type: LinkType.File });
      if (hls) {
        entries.push({ name: 'hls.mp4', cid: hls.file, size: hls.size, type: LinkType.File });
      }
    }
    for (const snapshot of [source, low]) {
      if (!snapshot) continue;
      const { rendition, file, size, join, dvr } = snapshot;
      const { variant, bitrate, mimeType } = rendition;
      const extension = mimeType.includes('mp4') ? 'mp4' : 'webm';
      entries.push({
        name: `${variant === 'source' ? 'video' : 'data-saver'}.${extension}`,
        cid: file,
        size,
        type: LinkType.File,
        meta: {
          title: this.title,
          createdAt: Math.floor(this.startedAt / 1000),
          description: this.description,
          stream: {
            id: this.id,
            variant,
            bitrate,
            mimeType,
            live,
            checkpointAt,
            ...(join && { join }),
            ...(dvr && { dvr }),
            ...(this.activityAddress && { activity: this.activityAddress }),
          },
          ...(durationMs !== undefined && { duration: Math.max(0.001, durationMs / 1000) }),
        },
      });
    }
    const thumb = await this.thumbnail;
    if (thumb) {
      entries.push({ name: 'thumbnail.jpg', ...thumb, type: LinkType.File });
    }
    const directory = await this.tree.putDirectory(entries);
    return {
      root: directory.cid,
      size: source.size,
      live,
      hlsReady: Boolean(hlsPlaylist && this.gatewayOrigin),
      gatewayOrigin: hlsPlaylist ? this.gatewayOrigin : undefined,
      durationMs,
      checkpointAt,
    };
  }

  private publishLive(): void {
    if (
      this.publishing ||
      this.endedAt ||
      this.source.failed ||
      this.source.writer.stats.totalSize <= this.lastSize
    ) {
      return;
    }
    const started = Date.now();
    this.liveAbort = new AbortController();
    const signal = this.liveAbort.signal;
    let published = false;
    this.publishing = this.prepareSnapshot(true)
      .then(async snapshot => {
        if (!snapshot || this.endedAt) return;
        await this.onSnapshot(snapshot, signal);
        this.lastSize = snapshot.size;
        published = true;
      })
      .catch(error => {
        if (!signal.aborted && !this.endedAt) {
          this.onError?.(error instanceof Error ? error : new Error(String(error)));
        }
      })
      .finally(() => {
        this.publishing = undefined;
        this.liveAbort = undefined;
        if (published && !this.endedAt && Date.now() - started >= this.snapshotIntervalMs) {
          this.publishLive();
        }
      });
  }

  stop(options?: BroadcastStopOptions): Promise<BroadcastStopResult> {
    if (this.stopping) return this.stopping;
    this.stopping = this.finish(options?.finalizeArchive !== false);
    return this.stopping;
  }

  private async finish(finalizeArchive: boolean): Promise<BroadcastStopResult> {
    if (this.timer !== undefined) {
      globalThis.clearInterval(this.timer);
      this.timer = undefined;
    }
    this.endedAt ??= Date.now();
    this.liveAbort?.abort();
    const stopRendition = (rendition?: Rendition) => {
      rendition?.stopFlush?.();
      if (rendition && rendition.recorder.state !== 'inactive') rendition.recorder.stop();
    };
    stopRendition(this.source);
    stopRendition(this.low);
    stopRendition(this.hls);
    await Promise.all([this.source.stopped, this.low?.stopped, this.hls?.stopped]);
    this.releaseFrames();
    if (this.publishing) {
      await this.publishing.catch(() => {});
    }

    const durationMs = Math.max(1, this.endedAt - this.startedAt);
    const finalSize = this.source.writer.stats.totalSize;

    try {
      if (!finalizeArchive || !finalSize) {
        return {
          archived: false,
          size: finalSize,
          durationMs,
          hlsReady: false,
        };
      }
      const archive = await this.prepareSnapshot(false);
      if (!archive) {
        return {
          archived: false,
          size: finalSize,
          durationMs,
          hlsReady: false,
        };
      }
      await this.onSnapshot(archive, new AbortController().signal);
      return {
        archived: true,
        root: archive.root,
        size: archive.size,
        durationMs,
        hlsReady: archive.hlsReady,
        gatewayOrigin: archive.gatewayOrigin,
      };
    } finally {
      this.source.writer.clear();
      this.low?.writer.clear();
      this.hls?.writer.clear();
    }
  }
}
