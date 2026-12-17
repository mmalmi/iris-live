import { publicLiveMedia } from './live-media-gateway.mjs';
import { checkLiveHlsBudget } from './live-hls-budget.mjs';

const DISABLED_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, If-None-Match',
  'Cache-Control': 'no-store',
  'Retry-After': '3600',
  'X-Content-Type-Options': 'nosniff',
};

function budgetExceededResponse(request) {
  let origin = 'https://video.iris.to';
  try {
    origin = new URL(request.url).origin;
  } catch { /* fallback */ }
  return new Response(`Live HLS gateway temporarily disabled (monthly budget reached). Watch HD on ${origin}`, {
    status: 503,
    headers: { ...DISABLED_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

export default {
  async fetch(request, env, ctx, overrides = {}) {
    if (`${env?.HLS_BUDGET_DISABLED ?? ''}`.toLowerCase() === 'true') {
      return budgetExceededResponse(request);
    }
    const cache = overrides.cache ?? globalThis.caches?.default;
    const waitUntil = overrides.waitUntil ?? (promise => ctx?.waitUntil?.(promise));
    const budget = await checkLiveHlsBudget(env, {
      cache,
      waitUntil,
      now: overrides.now,
      fetchImpl: overrides.fetchImpl,
    });
    if (budget.overBudget) {
      return budgetExceededResponse(request);
    }
    return publicLiveMedia(request, ctx, { limiter: env?.HLS_LIMITER });
  },
};
