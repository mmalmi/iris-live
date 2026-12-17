/** Read-only upstreams for public NIP-53 HLS previews, shared by publishers and iris-live-hls. */
export const liveGatewayRelays = ['wss://relay.damus.io', 'wss://relay.primal.net', 'wss://temp.iris.to'] as const;
export const liveGatewayStorage = ['https://cdn.iris.to', 'https://upload.iris.to'] as const;

/** 6-second HLS segments keep Worker requests low (~1,300/viewer-hr) while staying responsive. */
export const LIVE_HLS_SEGMENT_SECONDS = 6;
/** 360p low-bitrate preview keeps bandwidth ~5-7x lower than HD source streams. */
export const LIVE_HLS_TARGET_BITRATE = 400_000;
export const LIVE_HLS_AUDIO_BITRATE = 48_000;
export const LIVE_HLS_OVERLAY_TEXT = 'HD on video.iris.to';

export interface LiveGatewayUrls {
  streaming: string;
  recording: string;
  media: string;
}

export function canPublishLiveGateway(
  relays: readonly string[],
  servers: readonly { url: string; write: boolean }[],
): boolean {
  const normalize = (value: string) => value.replace(/\/+$/, '');
  return relays.some(url => (liveGatewayRelays as readonly string[]).includes(normalize(url))) &&
    servers.some(server => server.write && (liveGatewayStorage as readonly string[]).includes(normalize(server.url)));
}

export function resolveLiveGatewayOrigin(
  relays: readonly string[],
  servers: readonly { url: string; write: boolean }[],
  defaultOrigin: string,
  options?: { allowTestOrigin?: boolean },
): string | undefined {
  let origin = canPublishLiveGateway(relays, servers) ? defaultOrigin.replace(/\/+$/, '') : undefined;
  if (options?.allowTestOrigin) {
    const scope = (typeof window !== 'undefined' ? window : globalThis) as typeof globalThis & {
      __testLiveGatewayOrigin?: string;
    };
    const testOrigin = scope.__testLiveGatewayOrigin;
    if (testOrigin && /^http:\/\/(?:localhost|127\.0\.0\.1)(?::[0-9]+)?$/.test(testOrigin)) {
      origin = testOrigin;
    }
  }
  return origin;
}

export function liveGatewayUrls(gatewayOrigin: string, pubkey: string, id: string): LiveGatewayUrls {
  const base = `${gatewayOrigin.replace(/\/+$/, '')}/live/${pubkey}/${id}`;
  return {
    streaming: `${base}/index.m3u8`,
    recording: `${base}/recording.m3u8`,
    media: `${base}/media.mp4`,
  };
}

function allDigits(str: string, start = 0, end = str.length): boolean {
  if (end <= start) return false;
  for (let i = start; i < end; i++) {
    const c = str.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

function isTrimSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12 || c === 0xfeff || c === 0xa0;
}

/** Zero-allocation, zero-regex validator ensuring an HLS playlist only references
 * byte ranges in `media.mp4` from the same signed tree. */
export function validHlsPlaylist(text: string): boolean {
  let len = text.length;
  while (len > 0 && isTrimSpace(text.charCodeAt(len - 1))) len--;
  if (len < 7 || !text.startsWith('#EXTM3U', 0)) return false;
  if (len === 7) return false;
  if (text.charCodeAt(7) !== 10) return false;

  let pos = 8;
  let hasMedia = false;
  while (pos <= len) {
    let nl = text.indexOf('\n', pos);
    if (nl < 0 || nl > len) nl = len;
    const lineLen = nl - pos;
    const c0 = pos < nl ? text.charCodeAt(pos) : 0;

    // Hot path 1: `media.mp4` (33% of segment lines)
    if (c0 === 109 /* m */) {
      if (lineLen !== 9 || !text.startsWith('media.mp4', pos)) return false;
      hasMedia = true;
      pos = nl + 1;
      continue;
    }
    if (c0 !== 35 /* # */ || lineLen < 7) return false;

    const c4 = text.charCodeAt(pos + 4);
    // Hot path 2: `#EXTINF:<digits>[.<digits>],` (33% of segment lines)
    if (c4 === 73 /* I */) {
      if (lineLen < 10 || text.charCodeAt(nl - 1) !== 44 /* , */ || !text.startsWith('#EXTINF:', pos)) return false;
      const numStart = pos + 8;
      const numEnd = nl - 1;
      let dot = -1;
      for (let i = numStart; i < numEnd; i++) {
        const ch = text.charCodeAt(i);
        if (ch === 46 /* . */) {
          if (dot >= 0) return false;
          dot = i;
        } else if (ch < 48 || ch > 57) {
          return false;
        }
      }
      if (dot >= 0) {
        if (dot === numStart || dot === numEnd - 1) return false;
      } else if (numEnd <= numStart) {
        return false;
      }
      pos = nl + 1;
      continue;
    }

    // Hot path 3: `#EXT-X-...`
    if (c4 === 45 /* - */ && lineLen >= 14) {
      const c7 = text.charCodeAt(pos + 7);
      if (c7 === 66 /* B */) {
        // #EXT-X-BYTERANGE:<digits>@<digits>
        if (!text.startsWith('#EXT-X-BYTERANGE:', pos)) return false;
        const at = text.indexOf('@', pos + 17);
        if (at < 0 || at >= nl || !allDigits(text, pos + 17, at) || !allDigits(text, at + 1, nl)) return false;
        pos = nl + 1;
        continue;
      }
      if (c7 === 77 /* M */) {
        if (text.startsWith('#EXT-X-MAP:URI="media.mp4",BYTERANGE="', pos)) {
          if (lineLen < 42 || !text.startsWith('@0"', nl - 3) || !allDigits(text, pos + 38, nl - 3)) return false;
          pos = nl + 1;
          continue;
        }
        if (text.startsWith('#EXT-X-MEDIA-SEQUENCE:', pos)) {
          if (!allDigits(text, pos + 22, nl)) return false;
          pos = nl + 1;
          continue;
        }
        return false;
      }
      if (c7 === 86 /* V */) {
        if (!text.startsWith('#EXT-X-VERSION:', pos) || !allDigits(text, pos + 15, nl)) return false;
        pos = nl + 1;
        continue;
      }
      if (c7 === 84 /* T */) {
        if (!text.startsWith('#EXT-X-TARGETDURATION:', pos) || !allDigits(text, pos + 22, nl)) return false;
        pos = nl + 1;
        continue;
      }
      if (c7 === 69 /* E */) {
        if (lineLen !== 14 || !text.startsWith('#EXT-X-ENDLIST', pos)) return false;
        pos = nl + 1;
        continue;
      }
      return false;
    }

    if (lineLen === 7 && text.startsWith('#EXTM3U', pos)) {
      pos = nl + 1;
      continue;
    }
    return false;
  }
  return hasMedia;
}

export function parseByteRangeHeader(value: string): { start: number | null; end: number | null } | null {
  if (!value.startsWith('bytes=')) return null;
  const dash = value.indexOf('-', 6);
  if (dash < 0 || value.indexOf('-', dash + 1) >= 0) return null;
  const startStr = value.slice(6, dash);
  const endStr = value.slice(dash + 1);
  if (!startStr && !endStr) return null;
  if (startStr && !allDigits(startStr)) return null;
  if (endStr && !allDigits(endStr)) return null;
  const start = startStr ? Number(startStr) : null;
  const end = endStr ? Number(endStr) + 1 : null;
  if ((start !== null && !Number.isSafeInteger(start)) || (end !== null && !Number.isSafeInteger(end))) return null;
  return { start, end };
}

export function resolveByteRange(value: string | null | undefined, size: number): [number, number] | null {
  if (!value) return [0, size];
  const parsed = parseByteRangeHeader(value);
  if (!parsed) return null;
  const start = parsed.start !== null ? parsed.start : Math.max(0, size - (parsed.end! - 1));
  const end = parsed.start === null || parsed.end === null ? size : Math.min(size, parsed.end);
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start < end ? [start, end] : null;
}
