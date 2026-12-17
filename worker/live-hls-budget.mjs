export const DEFAULT_MONTHLY_BUDGET_USD = 50;
export const DEFAULT_BILLING_START_DAY = 1;
export const BUDGET_CACHE_TTL_SECONDS = 300;
export const WORKERS_USD_PER_MILLION_REQUESTS = 0.30;
export const WORKERS_USD_PER_MILLION_CPU_MS = 0.02;

const CLOUDFLARE_GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';
const WORKERS_USAGE_QUERY = `
query LiveHlsWorkerUsage($accountTag: String!, $scriptName: String!, $since: Time!, $until: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      workersInvocationsAdaptive(
        limit: 1000
        filter: {
          scriptName: $scriptName
          datetime_geq: $since
          datetime_leq: $until
        }
      ) {
        sum {
          requests
        }
        quantiles {
          cpuTimeP50
          cpuTimeP90
        }
      }
    }
  }
}
`;

// Short per-isolate memory cache + in-flight deduplication so bursts never stampede GraphQL.
const memoryCache = new Map();
const inFlight = new Map();

export function resetBudgetCacheForTests() {
  memoryCache.clear();
  inFlight.clear();
}

/** Return the UTC ISO start timestamp for the active monthly billing period. */
export function billingPeriodStart(now = new Date(), billingStartDay = DEFAULT_BILLING_START_DAY) {
  const day = Math.min(28, Math.max(1, Math.floor(Number(billingStartDay) || 1)));
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const start = now.getUTCDate() >= day
    ? new Date(Date.UTC(year, month, day, 0, 0, 0))
    : new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
  return start.toISOString();
}

/** Conservatively price all HLS Worker usage at Workers Paid overage rates (no free credit assumed). */
export function estimateWorkersUsd({ requests = 0, cpuMs = 0 }) {
  const safeRequests = Math.max(0, Number(requests) || 0);
  const safeCpuMs = Math.max(0, Number(cpuMs) || 0);
  return (safeRequests / 1_000_000) * WORKERS_USD_PER_MILLION_REQUESTS
    + (safeCpuMs / 1_000_000) * WORKERS_USD_PER_MILLION_CPU_MS;
}

export async function queryWorkerMonthlyUsage(
  { apiToken, accountId, scriptName, sinceIso, untilIso },
  fetchImpl = fetch,
) {
  const response = await fetchImpl(CLOUDFLARE_GRAPHQL_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      query: WORKERS_USAGE_QUERY,
      variables: {
        accountTag: accountId,
        scriptName,
        since: sinceIso,
        until: untilIso,
      },
    }),
  });
  const payload = await response.json();
  if (!response.ok || (Array.isArray(payload?.errors) && payload.errors.length > 0)) {
    const message = payload?.errors?.[0]?.message || `HTTP ${response.status}`;
    throw new Error(`Cloudflare GraphQL usage query failed: ${message}`);
  }
  const groups = payload?.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive ?? [];
  let requests = 0;
  let cpuMs = 0;
  for (const group of groups) {
    const groupRequests = Number(group?.sum?.requests ?? 0);
    if (!Number.isFinite(groupRequests) || groupRequests <= 0) continue;
    requests += groupRequests;
    // Cloudflare GraphQL cpuTime quantiles are reported in microseconds.
    const cpuUs = Number(group?.quantiles?.cpuTimeP90 ?? group?.quantiles?.cpuTimeP50 ?? 0);
    if (Number.isFinite(cpuUs) && cpuUs > 0) {
      cpuMs += (cpuUs / 1000) * groupRequests;
    }
  }
  return { requests, cpuMs };
}

function budgetCacheKey(scriptName) {
  return `https://live-hls.internal/.well-known/live-budget/${encodeURIComponent(scriptName)}`;
}

/**
 * Lazy read-only monthly budget check cached in caches.default for 5 minutes per active PoP.
 * Requires only Account Analytics Read (no WAF/Zone write permissions, no KV, no Cron).
 */
export async function checkLiveHlsBudget(
  env = {},
  { cache, waitUntil, now = new Date(), fetchImpl = fetch } = {},
) {
  const budgetUsd = Number(env.HLS_MONTHLY_BUDGET_USD ?? DEFAULT_MONTHLY_BUDGET_USD);
  if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) {
    return { checked: false, overBudget: false, budgetUsd, skippedReason: 'invalid_budget_usd' };
  }
  const apiToken = `${env.CLOUDFLARE_API_TOKEN ?? ''}`.trim();
  const accountId = `${env.CLOUDFLARE_ACCOUNT_ID ?? ''}`.trim();
  if (!apiToken || !accountId) {
    return { checked: false, overBudget: false, budgetUsd, skippedReason: 'missing_cloudflare_analytics_credentials' };
  }

  const scriptName = `${env.HLS_WORKER_NAME ?? 'iris-live-hls'}`.trim() || 'iris-live-hls';
  const nowMs = now.getTime();
  const key = budgetCacheKey(scriptName);

  const mem = memoryCache.get(key);
  if (mem && mem.expiresAt > nowMs) {
    return { ...mem.value, cached: true };
  }

  if (cache) {
    const cached = await cache.match(key);
    if (cached && Number(cached.headers.get('x-budget-expires')) > nowMs) {
      const parsed = await cached.json();
      const value = { ...parsed, budgetUsd, overBudget: Number(parsed.estimatedUsd) >= budgetUsd };
      memoryCache.set(key, { value, expiresAt: Math.min(Number(cached.headers.get('x-budget-expires')), nowMs + 30_000) });
      return { ...value, cached: true };
    }
  }

  let job = inFlight.get(key);
  if (!job) {
    const sinceIso = billingPeriodStart(now, env.HLS_BILLING_START_DAY ?? DEFAULT_BILLING_START_DAY);
    const untilIso = now.toISOString();
    job = queryWorkerMonthlyUsage({ apiToken, accountId, scriptName, sinceIso, untilIso }, fetchImpl)
      .then(({ requests, cpuMs }) => {
        const estimatedUsd = estimateWorkersUsd({ requests, cpuMs });
        const overBudget = estimatedUsd >= budgetUsd;
        const value = { checked: true, overBudget, estimatedUsd, budgetUsd, requests, cpuMs, sinceIso, untilIso };
        const expiresAt = nowMs + BUDGET_CACHE_TTL_SECONDS * 1000;
        memoryCache.set(key, { value, expiresAt: nowMs + 30_000 });
        if (cache && waitUntil) {
          waitUntil(cache.put(key, new Response(JSON.stringify(value), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': `public, max-age=${BUDGET_CACHE_TTL_SECONDS}`,
              'x-budget-expires': String(expiresAt),
            },
          })).catch(() => {}));
        }
        return { ...value, cached: false };
      })
      .catch((error) => {
        const value = {
          checked: false,
          overBudget: false,
          budgetUsd,
          skippedReason: error instanceof Error ? error.message : 'analytics_query_failed',
        };
        memoryCache.set(key, { value, expiresAt: nowMs + 60_000 });
        return value;
      })
      .finally(() => {
        inFlight.delete(key);
      });
    inFlight.set(key, job);
  }
  return job;
}
