// Runs the regression suite against a build.
//   node scripts/run-suite.js                         # TARGET env or "correct"
//   node scripts/run-suite.js --target coupon-stacks  # a regression build
//   node scripts/run-suite.js --naive                 # the naive smoke suite instead
//   --junit <file>   also write a JUnit XML report
//   --json <file>    also write a JSON result list (used by scripts/matrix.js)
// Exit code is node --test's: 0 when every test passed.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { resolveTarget } from '../src/builds.js';

const root = fileURLToPath(new URL('..', import.meta.url));

export function suiteFiles(naive = false) {
  const dir = join(root, naive ? 'naive' : 'tests');
  return readdirSync(dir).filter((f) => f.endsWith('.test.js')).sort().map((f) => join(dir, f));
}

export function runSuite({ target, naive = false, junit, json, env = {}, quiet = false }) {
  const args = ['--test'];
  if (!quiet) args.push('--test-reporter=spec', '--test-reporter-destination=stdout');
  if (junit) args.push('--test-reporter=junit', `--test-reporter-destination=${junit}`);
  if (json) args.push('--test-reporter=./scripts/json-reporter.js', `--test-reporter-destination=${json}`);
  if (quiet && !junit && !json) args.push('--test-reporter=dot');
  args.push(...suiteFiles(naive));
  const started = process.hrtime.bigint();
  const r = spawnSync(process.execPath, args, {
    cwd: root,
    stdio: quiet ? 'ignore' : 'inherit',
    env: { ...process.env, TARGET: resolveTarget(target), ...env },
  });
  return { status: r.status, ms: Number(process.hrtime.bigint() - started) / 1e6 };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const target = opt('--target') ?? process.env.TARGET ?? 'correct';
  console.log(`# suite=${argv.includes('--naive') ? 'naive' : 'regression'} TARGET=${target}`);
  const { status } = runSuite({ target, naive: argv.includes('--naive'), junit: opt('--junit'), json: opt('--json') });
  process.exit(status ?? 1);
}
