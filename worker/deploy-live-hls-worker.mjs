import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { resolveCloudflareEnvironment } from '@iris/release-tools/cloudflare';
import { DEFAULT_BILLING_START_DAY, DEFAULT_MONTHLY_BUDGET_USD } from './live-hls-budget.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_LIVE_HLS_WORKER_NAME = 'iris-live-hls';
export const DEFAULT_LIVE_HLS_ROUTES = ['video.iris.to/live/*', 'games.iris.to/live/*'];
export const DEFAULT_LIVE_HLS_COMPATIBILITY_DATE = '2026-03-19';
export const DEFAULT_LIVE_HLS_WRANGLER_VERSION = '4.78.0';
export const DEFAULT_LIVE_HLS_PER_STREAM_LIMIT = 600;
export const DEFAULT_LIVE_HLS_RATE_LIMIT_NAMESPACE_ID = '7101';

function takeFlagValue(args, flag) {
  const value = args.shift();
  if (!value) throw new Error(`Missing value for ${flag}`);
  return value;
}

export function parseArgs(argv, env = process.env) {
  const options = {
    name: env.CF_WORKER_NAME_LIVE_HLS || DEFAULT_LIVE_HLS_WORKER_NAME,
    script: 'live-hls-worker.mjs',
    compatibilityDate: env.CF_WORKER_COMPATIBILITY_DATE || DEFAULT_LIVE_HLS_COMPATIBILITY_DATE,
    wranglerVersion: DEFAULT_LIVE_HLS_WRANGLER_VERSION,
    budgetUsd: Number(env.HLS_MONTHLY_BUDGET_USD ?? DEFAULT_MONTHLY_BUDGET_USD),
    billingStartDay: Number(env.HLS_BILLING_START_DAY ?? DEFAULT_BILLING_START_DAY),
    perStreamLimit: Number(env.HLS_PER_STREAM_LIMIT ?? DEFAULT_LIVE_HLS_PER_STREAM_LIMIT),
    routes: [],
    domains: [],
    dryRun: false,
  };

  const args = [...argv];
  while (args.length > 0) {
    const arg = args.shift();
    if (arg === '--name') options.name = takeFlagValue(args, arg);
    else if (arg === '--route') options.routes.push(takeFlagValue(args, arg));
    else if (arg === '--domain') options.domains.push(takeFlagValue(args, arg));
    else if (arg === '--budget-usd') options.budgetUsd = Number(takeFlagValue(args, arg));
    else if (arg === '--billing-start-day') options.billingStartDay = Number(takeFlagValue(args, arg));
    else if (arg === '--per-stream-limit') options.perStreamLimit = Number(takeFlagValue(args, arg));
    else if (arg === '--compatibility-date') options.compatibilityDate = takeFlagValue(args, arg);
    else if (arg === '--wrangler-version') options.wranglerVersion = takeFlagValue(args, arg);
    else if (arg === '--dry-run') options.dryRun = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }

  if (!Number.isFinite(options.budgetUsd) || options.budgetUsd <= 0) {
    throw new Error('Monthly budget (--budget-usd) must be a positive number.');
  }
  if (!Number.isInteger(options.billingStartDay) || options.billingStartDay < 1 || options.billingStartDay > 28) {
    throw new Error('Billing start day (--billing-start-day) must be an integer between 1 and 28.');
  }
  if (!Number.isInteger(options.perStreamLimit) || options.perStreamLimit < 10) {
    throw new Error('Per-stream rate limit (--per-stream-limit) must be an integer >= 10.');
  }
  if (options.routes.length === 0 && options.domains.length === 0 && options.name === DEFAULT_LIVE_HLS_WORKER_NAME) {
    options.routes.push(...DEFAULT_LIVE_HLS_ROUTES);
  }
  return options;
}

export function configFor(options) {
  return {
    name: options.name,
    compatibility_date: options.compatibilityDate,
    main: path.relative(__dirname, path.resolve(__dirname, options.script)),
    ratelimits: [
      {
        name: 'HLS_LIMITER',
        namespace_id: DEFAULT_LIVE_HLS_RATE_LIMIT_NAMESPACE_ID,
        simple: {
          limit: options.perStreamLimit,
          period: 60,
        },
      },
    ],
    vars: {
      HLS_WORKER_NAME: options.name,
      HLS_MONTHLY_BUDGET_USD: String(options.budgetUsd),
      HLS_BILLING_START_DAY: String(options.billingStartDay),
    },
  };
}

function runProcess(command, args, cwd, env = process.env) {
  console.log(`$ ${[command, ...args].join(' ')}`);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (signal) reject(new Error(`deploy interrupted by ${signal}`));
      else resolve(code ?? 1);
    });
  });
}

export async function deployLiveHlsWorker(options, { env = process.env, runner = runProcess } = {}) {
  const config = configFor(options);
  if (options.dryRun) {
    return { status: 0, dryRun: true, config };
  }
  const configPath = path.join(__dirname, `.wrangler-live-hls-${process.pid}-${Date.now()}.json`);
  try {
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
    const deployArgs = ['deploy', '--config', configPath, '--keep-vars'];
    for (const route of options.routes) deployArgs.push('--route', route);
    for (const domain of options.domains) deployArgs.push('--domain', domain);
    const deployEnv = await resolveCloudflareEnvironment(env);
    const status = await runner('npx', ['--yes', `wrangler@${options.wranglerVersion}`, ...deployArgs], __dirname, deployEnv);
    return { status, dryRun: false, config };
  } finally {
    await rm(configPath, { force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const options = parseArgs(process.argv.slice(2));
  deployLiveHlsWorker(options)
    .then((result) => {
      if (result.dryRun) {
        console.log(JSON.stringify(result.config, null, 2));
      } else if (result.status !== 0) {
        process.exitCode = result.status;
      }
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}
