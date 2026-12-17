import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const tsDir = path.join(rootDir, 'ts');
const workerDir = path.join(rootDir, 'worker');
const packDir = path.join(rootDir, 'dist-release');

function run(label, cmd, args, cwd = rootDir) {
  console.log(`\n==> ${label}`);
  const res = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (res.status !== 0) {
    throw new Error(`${label} failed with exit code ${res.status}`);
  }
}

run('Rust unit & golden vector parity tests (debug)', 'cargo', ['test']);
run('Rust unit & golden vector parity tests (release)', 'cargo', ['test', '--release']);
run('TypeScript frozen install', 'pnpm', ['--dir', 'ts', 'install', '--frozen-lockfile']);
run('TypeScript build & golden vector test suite', 'pnpm', ['--dir', 'ts', 'test']);
run('Cloudflare Worker frozen install', 'pnpm', ['--dir', 'worker', 'install', '--frozen-lockfile']);
run('Cloudflare Worker unit & singleflight tests', 'pnpm', ['--dir', 'worker', 'test']);
run('Cloudflare Worker dry-run deploy check', 'pnpm', ['--dir', 'worker', 'run', 'deploy:dry-run']);
run('TypeScript benchmarks', 'pnpm', ['--dir', 'ts', 'bench']);
run('Rust release benchmarks', 'cargo', ['run', '--release', '--example', 'bench_live']);
run('Cloudflare Worker benchmarks', 'pnpm', ['--dir', 'worker', 'bench']);
run('Live bidirectional Rust <-> TypeScript interop gate', 'node', ['scripts/test-interop.mjs']);
run('Cargo package verification (crates.io dry-run)', 'cargo', ['package', '--allow-dirty']);

rmSync(packDir, { recursive: true, force: true });
mkdirSync(packDir, { recursive: true });
run('Pack @iris/live tarball', 'pnpm', ['pack', '--pack-destination', packDir], tsDir);

const pkg = JSON.parse(readFileSync(path.join(tsDir, 'package.json'), 'utf8'));
const tgzName = `iris-live-${pkg.version}.tgz`;
const tgzPath = path.join(packDir, tgzName);
const sha512 = `sha512-${createHash('sha512').update(readFileSync(tgzPath)).digest('base64')}`;
console.log(`\nRELEASE_GATE_OK`);
console.log(`  tarball: ${tgzPath}`);
console.log(`  sha512:  ${sha512}`);
console.log(`  worker:  ${workerDir}`);
