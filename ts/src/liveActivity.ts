import { liveGatewayUrls } from './liveGatewayConfig.js';

export const LIVE_ACTIVITY_KIND = 30311;
export const LIVE_TREE_PREFIX = 'videos/live-';
export const LIVE_UUID_RE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export interface LiveActivityEventTemplate {
  kind: number;
  created_at: number;
  content: string;
  tags: string[][];
}

export function isLiveUuid(value: string): boolean {
  return LIVE_UUID_RE.test(value);
}

export function liveTreeName(id: string): string {
  return `${LIVE_TREE_PREFIX}${id}`;
}

export function extractLiveUuidFromTreeName(treeName: string): string | null {
  if (!treeName.startsWith(LIVE_TREE_PREFIX)) return null;
  const id = treeName.slice(LIVE_TREE_PREFIX.length);
  return isLiveUuid(id) ? id : null;
}

function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1') return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return true;
  if (/^172\.(?:1[6-9]|2\d|3[01])\./.test(host)) return true;
  return false;
}

export function normalizePublicRelayHints(relays: readonly string[], limit = 3): string[] {
  const hints: string[] = [];
  const seen = new Set<string>();
  for (const raw of relays) {
    try {
      const url = new URL(raw);
      if (url.protocol !== 'wss:' || url.username || url.password || url.hash) continue;
      if (isLocalOrPrivateHost(url.hostname)) continue;
      const href = url.href;
      if (seen.has(href)) continue;
      seen.add(href);
      hints.push(href);
      if (hints.length >= limit) break;
    } catch {
      // Ignore malformed relay URLs.
    }
  }
  return hints;
}

export interface LiveActivityTemplateInput {
  id: string;
  pubkey: string;
  title: string;
  summary?: string;
  watchUrl: string;
  startedAtMs: number;
  endedAtMs?: number;
  createdAtSec: number;
  relayHints?: readonly string[];
  gatewayOrigin?: string;
  /** When ending a stream, include `recording` HLS URL only when saving a replay (default true). */
  includeRecording?: boolean;
  image?: string;
  hashtags?: readonly string[];
  client?: string;
  extraTags?: readonly string[][];
}

/** Build a standard NIP-53 (`kind: 30311`) live activity event template. */
export function buildLiveActivityTemplate(input: LiveActivityTemplateInput): LiveActivityEventTemplate {
  const ended = input.endedAtMs != null;
  const tags: string[][] = [
    ['d', input.id],
    ['title', input.title],
    ['p', input.pubkey, '', 'Host'],
    ['starts', String(Math.floor(input.startedAtMs / 1000))],
    ['status', ended ? 'ended' : 'live'],
    ['r', input.watchUrl],
  ];
  if (input.summary != null) {
    tags.push(['summary', input.summary]);
  }
  if (input.image) {
    tags.push(['image', input.image]);
  }
  if (input.relayHints && input.relayHints.length > 0) {
    tags.push(['relays', ...input.relayHints]);
  }
  if (ended) {
    tags.push(['ends', String(Math.floor(input.endedAtMs! / 1000))]);
  }
  if (input.gatewayOrigin) {
    const urls = liveGatewayUrls(input.gatewayOrigin, input.pubkey, input.id);
    if (!ended) {
      tags.push(['streaming', urls.streaming]);
    } else if (input.includeRecording !== false) {
      tags.push(['recording', urls.recording]);
    }
  }
  if (input.hashtags) {
    for (const tag of input.hashtags) {
      if (tag) tags.push(['t', tag]);
    }
  }
  if (input.extraTags) {
    for (const tag of input.extraTags) {
      if (tag.length > 0) tags.push([...tag]);
    }
  }
  if (input.client) {
    tags.push(['client', input.client]);
  }
  return {
    kind: LIVE_ACTIVITY_KIND,
    created_at: input.createdAtSec,
    content: '',
    tags,
  };
}
