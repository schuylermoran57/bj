import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  ENV_LOCAL_PATH,
  FileBackup,
  PVP_BROADCAST_PATH,
  REPO_ENV_PATH,
  RPS_BROADCAST_PATH,
} from './lib/chain.ts';
import { harness } from './lib/harness.ts';
import {
  checkSkipEnv,
  getAllCases,
  SkipTestError,
  type TestCase,
  type TierNumber,
  type TierSummary,
} from './lib/registry.ts';
import { registerTier1 } from './tiers/tier1.ts';
import { registerTier2 } from './tiers/tier2.ts';
import { registerTier3 } from './tiers/tier3.ts';
import { registerTier4 } from './tiers/tier4.ts';

interface CliOptions {
  tier: TierNumber | 'all';
  feature: number | null;
  grep: string | null;
  list: boolean;
  skipBuild: boolean;
  jsonReport: string | null;
}

interface CaseResult {
  id: string;
  tier: TierNumber;
  feature: number;
  title: string;
  status: 'pass' | 'fail' | 'skip';
  durationMs: number;
  error?: string;
  skipReason?: string;
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = {
    tier: 'all',
    feature: null,
    grep: null,
    list: false,
    skipBuild: false,
    jsonReport: null,
  };

  for (const arg of argv) {
    if (arg === '--list') {
      opts.list = true;
    } else if (arg === '--skip-build') {
      opts.skipBuild = true;
    } else if (arg.startsWith('--tier=')) {
      const val = arg.slice('--tier='.length).trim();
      if (val === 'all') {
        opts.tier = 'all';
      } else if (val === '1' || val === '2' || val === '3' || val === '4') {
        opts.tier = Number(val) as TierNumber;
      } else {
        throw new Error(`Invalid --tier value "${val}". Expected 1, 2, 3, 4, or all.`);
      }
    } else if (arg.startsWith('--feature=')) {
      const raw = Number(arg.slice('--feature='.length).trim());
      if (!Number.isInteger(raw) || raw < 1 || raw > 17) {
        throw new Error(`Invalid --feature value. Expected integer 1..17.`);
      }
      opts.feature = raw;
    } else if (arg.startsWith('--grep=')) {
      opts.grep = arg.slice('--grep='.length);
    } else if (arg.startsWith('--json-report=')) {
      opts.jsonReport = arg.slice('--json-report='.length).trim() || null;
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unknown CLI flag: ${arg}`);
    }
  }

  return opts;
}

function printUsage(): void {
  console.log(`Usage: npx tsx e2e/pvp/run.ts [options]
Options:
  --tier=1|2|3|4|all     Run a specific tier or all tiers (default: all)
  --feature=1..17        Filter cases by feature number
  --grep=<substr>        Filter cases by ID or title substring
  --list                 List matching test cases without running daemons
  --skip-build           Reuse existing dist/web & dist/chain-worker.mjs if present
  --json-report=<path>   Write structured JSON test results to path
  -h, --help             Show this help`);
}

function filterCases(all: readonly TestCase[], opts: CliOptions): TestCase[] {
  const needle = opts.grep ? opts.grep.toLowerCase() : null;
  return all.filter((tc) => {
    if (opts.tier !== 'all' && tc.tier !== opts.tier) return false;
    if (opts.feature !== null && tc.feature !== opts.feature) return false;
    if (needle && !tc.id.toLowerCase().includes(needle) && !tc.title.toLowerCase().includes(needle)) {
      return false;
    }
    return true;
  });
}

function verifyCoverageMatrix(all: readonly TestCase[]): string[] {
  const errors: string[] = [];
  const t1 = all.filter((c) => c.tier === 1);
  const t2 = all.filter((c) => c.tier === 2);
  const t3 = all.filter((c) => c.tier === 3);
  const t4 = all.filter((c) => c.tier === 4);

  if (t1.length < 85) errors.push(`Tier 1 has ${t1.length} cases (< 85)`);
  if (t2.length < 85) errors.push(`Tier 2 has ${t2.length} cases (< 85)`);
  if (t3.length < 20) errors.push(`Tier 3 has ${t3.length} cases (< 20)`);
  if (t4.length < 10) errors.push(`Tier 4 has ${t4.length} cases (< 10)`);

  for (let feat = 1; feat <= 17; feat += 1) {
    const f1 = t1.filter((c) => c.feature === feat).length;
    const f2 = t2.filter((c) => c.feature === feat).length;
    if (f1 < 5) errors.push(`Feature F${String(feat).padStart(2, '0')} has ${f1} Tier 1 cases (< 5)`);
    if (f2 < 5) errors.push(`Feature F${String(feat).padStart(2, '0')} has ${f2} Tier 2 cases (< 5)`);
  }
  return errors;
}

function printSummary(results: readonly CaseResult[]): void {
  const tiers: TierNumber[] = [1, 2, 3, 4];
  const summaries: TierSummary[] = tiers.map((tier) => {
    const subset = results.filter((r) => r.tier === tier);
    return {
      tier,
      total: subset.length,
      passed: subset.filter((r) => r.status === 'pass').length,
      failed: subset.filter((r) => r.status === 'fail').length,
      skipped: subset.filter((r) => r.status === 'skip').length,
    };
  });

  console.log('\n=== PvP E2E Summary ===');
  for (const s of summaries) {
    if (s.total === 0) continue;
    console.log(
      `Tier ${s.tier}: passed=${s.passed} failed=${s.failed} skipped=${s.skipped} total=${s.total}`,
    );
  }
  const totalPassed = results.filter((r) => r.status === 'pass').length;
  const totalFailed = results.filter((r) => r.status === 'fail').length;
  const totalSkipped = results.filter((r) => r.status === 'skip').length;
  console.log(
    `Total : passed=${totalPassed} failed=${totalFailed} skipped=${totalSkipped} total=${results.length}`,
  );
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));

  registerTier1();
  registerTier2();
  registerTier3();
  registerTier4();

  const allCases = getAllCases();
  const matrixErrors = verifyCoverageMatrix(allCases);
  if (matrixErrors.length > 0) {
    for (const err of matrixErrors) {
      console.error(`Coverage matrix error: ${err}`);
    }
    process.exit(1);
  }

  const selected = filterCases(allCases, opts);

  if (opts.list) {
    for (const tc of selected) {
      console.log(
        `[T${tc.tier} F${String(tc.feature).padStart(2, '0')}] ${tc.id} (${tc.requires.join(',')}) — ${tc.title}`,
      );
    }
    console.log(`\nListed ${selected.length} case(s) (total registered: ${allCases.length}).`);
    return;
  }

  if (selected.length === 0) {
    console.error('No E2E test cases matched the given filters.');
    process.exit(1);
  }

  harness.setSkipBuild(opts.skipBuild);

  const fileBackup = new FileBackup([
    PVP_BROADCAST_PATH,
    RPS_BROADCAST_PATH,
    ENV_LOCAL_PATH,
    REPO_ENV_PATH,
  ]);
  const results: CaseResult[] = [];
  let interrupted = false;

  const onSignal = (sig: string) => {
    if (interrupted) return;
    interrupted = true;
    console.error(`\nReceived ${sig}; cleaning up ephemeral E2E resources...`);
    void harness.teardown().finally(() => {
      fileBackup.restore();
      process.exit(130);
    });
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  try {
    for (const tc of selected) {
      const featLabel = `F${String(tc.feature).padStart(2, '0')}`;
      const skipReason = checkSkipEnv(tc.requires);
      if (skipReason) {
        console.log(`[SKIP] ${tc.id} (T${tc.tier} ${featLabel}) — ${tc.title} [${skipReason}]`);
        results.push({
          id: tc.id,
          tier: tc.tier,
          feature: tc.feature,
          title: tc.title,
          status: 'skip',
          durationMs: 0,
          skipReason,
        });
        continue;
      }

      const start = Date.now();
      try {
        await tc.fn();
        const durationMs = Date.now() - start;
        console.log(`[PASS] ${tc.id} (T${tc.tier} ${featLabel}, ${durationMs}ms) — ${tc.title}`);
        results.push({
          id: tc.id,
          tier: tc.tier,
          feature: tc.feature,
          title: tc.title,
          status: 'pass',
          durationMs,
        });
      } catch (err) {
        const durationMs = Date.now() - start;
        if (err instanceof SkipTestError) {
          console.log(`[SKIP] ${tc.id} (T${tc.tier} ${featLabel}) — ${tc.title} [${err.message}]`);
          results.push({
            id: tc.id,
            tier: tc.tier,
            feature: tc.feature,
            title: tc.title,
            status: 'skip',
            durationMs,
            skipReason: err.message,
          });
          continue;
        }
        const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
        console.error(`[FAIL] ${tc.id} (T${tc.tier} ${featLabel}, ${durationMs}ms) — ${tc.title}`);
        console.error(`       ${message}`);
        results.push({
          id: tc.id,
          tier: tc.tier,
          feature: tc.feature,
          title: tc.title,
          status: 'fail',
          durationMs,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } finally {
    await harness.teardown();
    fileBackup.restore();
  }

  printSummary(results);

  if (opts.jsonReport) {
    const absReport = resolve(process.cwd(), opts.jsonReport);
    mkdirSync(dirname(absReport), { recursive: true });
    writeFileSync(
      absReport,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          total: results.length,
          passed: results.filter((r) => r.status === 'pass').length,
          failed: results.filter((r) => r.status === 'fail').length,
          skipped: results.filter((r) => r.status === 'skip').length,
          results,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    console.log(`JSON report written to ${absReport}`);
  }

  const failedCount = results.filter((r) => r.status === 'fail').length;
  if (failedCount > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exit(1);
});
