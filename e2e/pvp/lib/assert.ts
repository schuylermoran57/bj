import { BaseError, ContractFunctionRevertedError } from 'viem';

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

export function assertEq<T>(actual: T, expected: T, label = 'values'): void {
  if (!Object.is(actual, expected)) {
    throw new Error(
      `Expected ${label} to equal ${formatVal(expected)}, got ${formatVal(actual)}`,
    );
  }
}

export function assertNeq<T>(actual: T, unexpected: T, label = 'values'): void {
  if (Object.is(actual, unexpected)) {
    throw new Error(`Expected ${label} not to equal ${formatVal(unexpected)}`);
  }
}

export function assertDeepEq(actual: unknown, expected: unknown, label = 'deep value'): void {
  if (!deepEqual(actual, expected)) {
    throw new Error(
      `Deep equality failed for ${label}:\n  actual:   ${formatVal(actual)}\n  expected: ${formatVal(expected)}`,
    );
  }
}

export function assertContains(haystack: string, needle: string, label = 'string'): void {
  if (!haystack.includes(needle)) {
    throw new Error(`Expected ${label} to contain ${JSON.stringify(needle)}, got: ${haystack.slice(0, 300)}`);
  }
}

export function assertNotContains(haystack: string, needle: string, label = 'string'): void {
  if (haystack.includes(needle)) {
    throw new Error(`Expected ${label} NOT to contain ${JSON.stringify(needle)}`);
  }
}

export function assertMatches(haystack: string, pattern: RegExp, label = 'string'): void {
  if (!pattern.test(haystack)) {
    throw new Error(`Expected ${label} to match ${String(pattern)}, got: ${haystack.slice(0, 300)}`);
  }
}

export function assertThrows(
  fn: () => unknown,
  match?: string | RegExp | (new (...args: never[]) => Error),
  label = 'function',
): Error {
  let caught: unknown;
  let threw = false;
  try {
    fn();
  } catch (err) {
    threw = true;
    caught = err;
  }
  if (!threw) {
    throw new Error(`Expected ${label} to throw, but it succeeded`);
  }
  return verifyErrorMatch(caught, match, label);
}

export async function assertRejects(
  promiseOrFn: Promise<unknown> | (() => Promise<unknown>),
  match?: string | RegExp | (new (...args: never[]) => Error),
  label = 'async call',
): Promise<Error> {
  let caught: unknown;
  let rejected = false;
  try {
    await (typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn);
  } catch (err) {
    rejected = true;
    caught = err;
  }
  if (!rejected) {
    throw new Error(`Expected ${label} to reject, but it resolved`);
  }
  return verifyErrorMatch(caught, match, label);
}

export async function assertRevertError(
  promiseOrFn: Promise<unknown> | (() => Promise<unknown>),
  expectedErrorName: string,
  label = expectedErrorName,
): Promise<void> {
  let caught: unknown;
  let reverted = false;
  try {
    await (typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn);
  } catch (err) {
    reverted = true;
    caught = err;
  }
  if (!reverted) {
    throw new Error(`Expected ${label} to revert with ${expectedErrorName}, but it succeeded`);
  }

  if (caught instanceof BaseError) {
    const rev = caught.walk((item) => item instanceof ContractFunctionRevertedError);
    if (rev instanceof ContractFunctionRevertedError) {
      const actualName = rev.data?.errorName ?? '';
      if (actualName === expectedErrorName) return;
      throw new Error(
        `Expected revert ${expectedErrorName} for ${label}, got ContractFunctionRevertedError(${actualName || rev.shortMessage})`,
      );
    }
    const text = `${caught.shortMessage} ${caught.message}`;
    if (text.includes(expectedErrorName)) return;
    throw new Error(`Expected revert ${expectedErrorName} for ${label}, got: ${text}`);
  }

  const msg = caught instanceof Error ? caught.message : String(caught);
  if (msg.includes(expectedErrorName)) return;
  throw new Error(`Expected revert ${expectedErrorName} for ${label}, got: ${msg}`);
}

export async function pollUntil<T>(
  fn: () => Promise<T | null | false | undefined>,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const intervalMs = opts.intervalMs ?? 150;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;

  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val !== null && val !== false && val !== undefined) {
        return val;
      }
      lastError = null;
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }

  const detail = lastError ? ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})` : '';
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${opts.label ?? 'condition'}${detail}`);
}

function verifyErrorMatch(
  caught: unknown,
  match: string | RegExp | (new (...args: never[]) => Error) | undefined,
  label: string,
): Error {
  const err = caught instanceof Error ? caught : new Error(String(caught));
  if (!match) return err;
  if (typeof match === 'string') {
    if (!err.message.includes(match)) {
      throw new Error(`Expected ${label} error to include ${JSON.stringify(match)}, got: ${err.message}`);
    }
    return err;
  }
  if (match instanceof RegExp) {
    if (!match.test(err.message)) {
      throw new Error(`Expected ${label} error to match ${String(match)}, got: ${err.message}`);
    }
    return err;
  }
  if (!(err instanceof match)) {
    const actual: Error = err;
    throw new Error(`Expected ${label} error to be instance of ${match.name}, got ${actual.constructor.name}: ${actual.message}`);
  }
  return err;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA);
    const keysB = Object.keys(recB);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.prototype.hasOwnProperty.call(recB, k)) return false;
      if (!deepEqual(recA[k], recB[k])) return false;
    }
    return true;
  }
  return false;
}

function formatVal(val: unknown): string {
  if (typeof val === 'bigint') return `${val.toString()}n`;
  if (val instanceof Uint8Array) return `Uint8Array(${val.length})`;
  try {
    return JSON.stringify(val, (_k, v) => (typeof v === 'bigint' ? `${v.toString()}n` : v));
  } catch {
    return String(val);
  }
}
