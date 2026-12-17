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

export interface LiveHlsBudgetEnv {
  HLS_MONTHLY_BUDGET_USD?: string | number;
  HLS_BILLING_START_DAY?: string | number;
  HLS_WORKER_NAME?: string;
  CLOUDFLARE_API_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
}

export interface LiveHlsBudgetResult {
  checked: boolean;
  overBudget: boolean;
  budgetUsd: number;
  estimatedUsd?: number;
  requests?: number;
  cpuMs?: number;
  sinceIso?: string;
  untilIso?: string;
  cached?: boolean;
  skippedReason?: string;
}

export interface LiveHlsBudgetOptions {
  cache?: { match(key: string): Promise<Response | undefined>; put(key: string, response: Response): Promise<void> };
  waitUntil?: (promise: Promise<unknown>) => void;
  now?: Date;
  fetchImpl?: typeof fetch;
}

const memoryCache = new Map<string, { value: LiveHlsBudgetResult; expiresAt: number }>();
const inFlight = new Map<string, Promise<LiveHlsBudgetResult>>();

export function resetBudgetCacheForTests(): void {
  memoryCache.clear();
  inFlight.clear();
}

export function billingPeriodStart(now = new Date(), billingStartDay: number | string = DEFAULT_BILLING_START_DAY): string {
  const day = Math.min(28, Math.max(1, Math.floor(Number(billingStartDay) || 1)));
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const start = now.getUTCDate() >= day
    ? new Date(Date.UTC(year, month, day, 0, 0, 0))
    : new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
  return start.toISOString();
}

export function estimateWorkersUsd({ requests = 0, cpuMs = 0 }: { requests?: number; cpuMs?: number }): number {
  const safeRequests = Math.max(0, Number(requests) || 0);
  const safeCpuMs = Math.max(0, Number(cpuMs) || 0);
  return (safeRequests / 1_000_000) * WORKERS_USD_PER_MILLION_REQUESTS
    + (safeCpuMs / 1_000_000) * WORKERS_USD_PER_MILLION_CPU_MS;
}

export async function queryWorkerMonthlyUsage(
  { apiToken, accountId, scriptName, sinceIso, untilIso }: {
    apiToken: string;
    accountId: string;
    scriptName: string;
    sinceIso: string;
    untilIso: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<{ requests: number; cpuMs: number }> {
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
  const payload = await response.json() as {
    errors?: Array<{ message?: string }>;
    data?: {
      viewer?: {
        accounts?: Array<{
          workersInvocationsAdaptive?: Array<{
            sum?: { requests?: number };
            quantiles?: { cpuTimeP50?: number; cpuTimeP90?: number };
          }>;
        }>;
      };
    };
  };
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
    const cpuUs = Number(group?.quantiles?.cpuTimeP90 ?? group?.quantiles?.cpuTimeP50 ?? 0);
    if (Number.isFinite(cpuUs) && cpuUs > 0) {
      cpuMs += (cpuUs / 1000) * groupRequests;
    }
  }
  return { requests, cpuMs };
}

function budgetCacheKey(scriptName: string): string {
  return `https://live-hls.internal/.well-known/live-budget/${encodeURIComponent(scriptName)}`;
}

export async function checkLiveHlsBudget(
  env: LiveHlsBudgetEnv = {},
  { cache, waitUntil, now = new Date(), fetchImpl = fetch }: LiveHlsBudgetOptions = {},
): Promise<LiveHlsBudgetResult> {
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
      const parsed = await cached.json() as LiveHlsBudgetResult;
      const value: LiveHlsBudgetResult = {
        ...parsed,
        budgetUsd,
        overBudget: Number(parsed.estimatedUsd) >= budgetUsd,
      };
      memoryCache.set(key, { value, expiresAt: Math.min(Number(cached.headers.get('x-budget-expires')), nowMs + 30_000) });
      return { ...value, cached: true };
    }
  }

  let job = inFlight.get(key);
  if (!job) {
    const sinceIso = billingPeriodStart(now, env.HLS_BILLING_START_DAY ?? DEFAULT_BILLING_START_DAY);
    const untilIso = now.toISOString();
    job = queryWorkerMonthlyUsage({ apiToken, accountId, scriptName, sinceIso, untilIso }, fetchImpl)
      .then(({ requests, cpuMs }): LiveHlsBudgetResult => {
        const estimatedUsd = estimateWorkersUsd({ requests, cpuMs });
        const overBudget = estimatedUsd >= budgetUsd;
        const value: LiveHlsBudgetResult = { checked: true, overBudget, estimatedUsd, budgetUsd, requests, cpuMs, sinceIso, untilIso };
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
      .catch((error): LiveHlsBudgetResult => {
        const value: LiveHlsBudgetResult = {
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
