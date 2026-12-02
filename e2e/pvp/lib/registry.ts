export type TierNumber = 1 | 2 | 3 | 4;

export type RequiresKind = 'none' | 'anvil' | 'docker' | 'browser';

export interface TestCase {
  id: string;
  tier: TierNumber;
  feature: number;
  title: string;
  requires: readonly RequiresKind[];
  fn: () => Promise<void> | void;
}

export class SkipTestError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'SkipTestError';
  }
}

const CASES: TestCase[] = [];
const SEEN_IDS = new Set<string>();

export function registerCase(testCase: TestCase): void {
  if (SEEN_IDS.has(testCase.id)) {
    throw new Error(`Duplicate E2E test case ID: ${testCase.id}`);
  }
  if (testCase.feature < 1 || testCase.feature > 17) {
    throw new Error(`Invalid feature ${testCase.feature} for ${testCase.id}`);
  }
  SEEN_IDS.add(testCase.id);
  CASES.push(testCase);
}

export function getAllCases(): readonly TestCase[] {
  return CASES;
}

export function checkSkipEnv(requires: readonly RequiresKind[]): string | null {
  for (const dep of requires) {
    if (dep === 'docker' && process.env.PVP_E2E_SKIP_DOCKER === '1') {
      return 'PVP_E2E_SKIP_DOCKER=1';
    }
    if (dep === 'anvil' && process.env.PVP_E2E_SKIP_ANVIL === '1') {
      return 'PVP_E2E_SKIP_ANVIL=1';
    }
    if (dep === 'browser' && process.env.PVP_E2E_SKIP_BROWSER === '1') {
      return 'PVP_E2E_SKIP_BROWSER=1';
    }
  }
  return null;
}

export interface TierSummary {
  tier: TierNumber;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
}
