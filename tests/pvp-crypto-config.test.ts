import { describe, expect, it, vi } from 'vitest';
import {
  BaseError,
  ContractFunctionRevertedError,
  encodeErrorResult,
  parseSignature,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  hashEip191Message,
  isValidAddress,
  normalizeAddress,
  recoverAddressFromDigest,
  recoverEip191Address,
  verifyEip191Signature,
} from '../src/auth/eip191.ts';
import { ESCROW_ABI, extractRevertErrorName, sanitizeRpcError } from '../src/chain/indexer.ts';
import { loadConfig } from '../src/config.ts';
import { bytesToHex, concatBytes, hexToBytes, uint256ToBytesBE } from '../src/game/keccak.ts';
import { computeActionStructHash, visibleCardsHash } from '../src/game/pvp.ts';

const SECP256K1_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SQRT_EXP = (SECP256K1_P + 1n) >> 2n;

const ALICE_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const;
const BOB_PK = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;
const alice = privateKeyToAccount(ALICE_PK);
const bob = privateKeyToAccount(BOB_PK);

function modPow(base: bigint, exp: bigint, m: bigint): bigint {
  let result = 1n;
  let b = ((base % m) + m) % m;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) result = (result * b) % m;
    e >>= 1n;
    if (e > 0n) b = (b * b) % m;
  }
  return result;
}

function findNonQrX(): bigint {
  for (let x = 2n; x < 100n; x += 1n) {
    const rhs = (x * x * x + 7n) % SECP256K1_P;
    const y = modPow(rhs, SQRT_EXP, SECP256K1_P);
    if ((y * y) % SECP256K1_P !== rhs) return x;
  }
  throw new Error('Could not find non-quadratic-residue x');
}

function makeSig65(r: bigint, s: bigint, v: number): Hex {
  return bytesToHex(concatBytes(uint256ToBytesBE(r), uint256ToBytesBE(s), new Uint8Array([v])));
}

describe('Test A1 — src/auth/eip191.ts parity vs viem & EIP-2 / strictEvmV vectors', () => {
  it('recovers multi-byte UTF-8 messages and raw 32-byte digests matching viem', async () => {
    const utf8Msg = 'freebj:pvp:login\n🚀-café-日本語';
    expect(utf8Msg.length).not.toBe(Buffer.byteLength(utf8Msg, 'utf8'));

    const msgSig = await alice.signMessage({ message: utf8Msg });
    expect(recoverEip191Address(utf8Msg, msgSig)).toBe(alice.address.toLowerCase());
    expect(verifyEip191Signature(alice.address, utf8Msg, msgSig)).toBe(true);
    expect(verifyEip191Signature(bob.address, utf8Msg, msgSig)).toBe(false);

    const digest = computeActionStructHash({
      chainId: 31337,
      escrowAddress: '0x5FbDB2315678afecb367f032d93F642f64180aa3',
      matchId: '42',
      nonce: 1,
      seat: 0,
      kind: 'hit',
      visibleCardsHash: visibleCardsHash([0, 13, 26, 39, 51]),
    });
    const rawSig = await alice.signMessage({ message: { raw: digest } });
    const prefixedDigest = hashEip191Message(hexToBytes(digest, 32));
    expect(recoverAddressFromDigest(prefixedDigest, rawSig)).toBe(alice.address.toLowerCase());
    expect(recoverEip191Address(hexToBytes(digest, 32), rawSig)).toBe(alice.address.toLowerCase());
  });

  it('rejects EIP-2 high-s malleability and enforces strictEvmV for v=0/1 vs v=27/28', async () => {
    const msg = 'freebj:pvp:malleability-check';
    const sig = await alice.signMessage({ message: msg });
    const parsed = parseSignature(sig);
    const r = BigInt(parsed.r);
    const s = BigInt(parsed.s);
    const v = Number(parsed.v ?? BigInt((parsed.yParity ?? 0) + 27));

    // High-s malleable twin
    const highS = SECP256K1_N - s;
    const flippedV = v === 27 ? 28 : 27;
    const malleableSig = makeSig65(r, highS, flippedV);
    expect(() => recoverAddressFromDigest(hashEip191Message(msg), malleableSig)).toThrow(
      'Signature s out of range',
    );
    expect(verifyEip191Signature(alice.address, msg, malleableSig)).toBe(false);

    // Find signatures with both v=27 and v=28, convert to v=0 and v=1
    let foundV0: { message: string; compact: Hex } | null = null;
    let foundV1: { message: string; compact: Hex } | null = null;
    for (let i = 0; i < 40 && (!foundV0 || !foundV1); i += 1) {
      const candidateMsg = `freebj:pvp:parity:${i}`;
      const candidateSig = await alice.signMessage({ message: candidateMsg });
      const candidateV = hexToBytes(candidateSig, 65)[64]!;
      const bytes = hexToBytes(candidateSig, 65);
      bytes[64] = candidateV === 27 ? 0 : 1;
      const compact = bytesToHex(bytes);
      if (candidateV === 27 && !foundV0) foundV0 = { message: candidateMsg, compact };
      if (candidateV === 28 && !foundV1) foundV1 = { message: candidateMsg, compact };
    }
    expect(foundV0).not.toBeNull();
    expect(foundV1).not.toBeNull();

    for (const item of [foundV0!, foundV1!]) {
      expect(recoverEip191Address(item.message, item.compact)).toBe(alice.address.toLowerCase());
      expect(recoverEip191Address(item.message, item.compact, { strictEvmV: false })).toBe(
        alice.address.toLowerCase(),
      );
      expect(() => recoverEip191Address(item.message, item.compact, { strictEvmV: true })).toThrow(
        'Signature v must be 27 or 28',
      );
      expect(verifyEip191Signature(alice.address, item.message, item.compact, { strictEvmV: true })).toBe(
        false,
      );
    }
  });

  it('rejects out-of-range v/r/s, non-curve r, bad lengths, and validates address helpers', async () => {
    const msg = 'freebj:pvp:invalid-vectors';
    const digest = hashEip191Message(msg);
    const valid = await alice.signMessage({ message: msg });
    const parsed = parseSignature(valid);
    const r = BigInt(parsed.r);
    const s = BigInt(parsed.s);

    expect(() => recoverAddressFromDigest(digest, makeSig65(r, s, 26))).toThrow(
      'Signature v must be 0, 1, 27, or 28',
    );
    expect(() => recoverAddressFromDigest(digest, makeSig65(r, s, 29))).toThrow(
      'Signature v must be 0, 1, 27, or 28',
    );
    expect(() => recoverAddressFromDigest(digest, makeSig65(0n, s, 27))).toThrow(
      'Signature r out of range',
    );
    expect(() => recoverAddressFromDigest(digest, makeSig65(SECP256K1_N, s, 27))).toThrow(
      'Signature r out of range',
    );
    expect(() => recoverAddressFromDigest(digest, makeSig65(r, 0n, 27))).toThrow(
      'Signature s out of range',
    );

    const nonQrR = findNonQrX();
    expect(() => recoverAddressFromDigest(digest, makeSig65(nonQrR, s, 27))).toThrow(
      'Signature r does not lie on secp256k1',
    );
    expect(verifyEip191Signature(alice.address, msg, makeSig65(nonQrR, s, 27))).toBe(false);

    expect(() => recoverAddressFromDigest(new Uint8Array(31), valid)).toThrow(
      'Digest must be 32 bytes',
    );
    expect(() => recoverAddressFromDigest(digest, '0x1234')).toThrow();
    expect(() => hashEip191Message(123 as never)).toThrow();

    expect(isValidAddress(alice.address)).toBe(true);
    expect(isValidAddress('0x' + 'a'.repeat(39))).toBe(false);
    expect(isValidAddress('0x' + 'a'.repeat(41))).toBe(false);
    expect(isValidAddress('0x' + 'g'.repeat(40))).toBe(false);
    expect(normalizeAddress(alice.address)).toBe(alice.address.toLowerCase());
    expect(() => normalizeAddress('not-an-address')).toThrow('Invalid Ethereum address');
  });
});

describe('Test A2 — src/config.ts loadConfig & rpcOrigin CSP boundary', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'development',
    LEADERBOARD_DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/freebj_leaderboard',
    ADMIN_DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/freebj_admin',
    PVP_DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/freebj_pvp',
  };

  it('requires PVP_DATABASE_URL and strips path/query/fragment from RPC URLs', () => {
    expect(() =>
      loadConfig({
        ...baseEnv,
        PVP_DATABASE_URL: '',
      }),
    ).toThrow('PVP_DATABASE_URL is required');

    const cfg = loadConfig({
      ...baseEnv,
      PVP_RPC_URL: 'https://rpc.example.com:8443/v2/secret-key?foo=1#bar',
      RPS_RPC_URL: 'http://127.0.0.1:8545/rpc?token=abc',
    });
    expect(cfg.pvpRpcUrl).toBe('https://rpc.example.com:8443');
    expect(cfg.rpsRpcUrl).toBe('http://127.0.0.1:8545');
  });

  it('rejects non-http schemes, embedded credentials, malformed URLs, and CSP injection payloads', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const badUrls = [
        'ws://127.0.0.1:8545',
        'javascript:alert(1)',
        'http://user:pass@127.0.0.1:8545',
        'https://a.com; script-src unsafe-inline',
        'not a url',
      ];
      for (const bad of badUrls) {
        const cfg = loadConfig({
          ...baseEnv,
          PVP_RPC_URL: bad,
          RPS_RPC_URL: bad,
        });
        expect(cfg.pvpRpcUrl).toBe('');
        expect(cfg.rpsRpcUrl).toBe('');
      }
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('Test A3 — src/chain/indexer.ts extractRevertErrorName & sanitizeRpcError', () => {
  it('extracts ContractFunctionRevertedError names and strips args from sanitized output', () => {
    const encoded = encodeErrorResult({
      abi: ESCROW_ABI,
      errorName: 'BadActionSig',
    });
    const reverted = new ContractFunctionRevertedError({
      abi: ESCROW_ABI,
      data: encoded,
      functionName: 'settle',
    });
    const wrapped = new BaseError('Execution reverted with sensitive args 0x' + 'aa'.repeat(65), {
      cause: reverted,
    });

    expect(extractRevertErrorName(wrapped)).toBe('BadActionSig');
    expect(extractRevertErrorName(new Error('plain error'))).toBeNull();
    expect(sanitizeRpcError(wrapped)).toBe('ContractFunctionReverted(BadActionSig)');
  });

  it('redacts secrets case-insensitively (including bare 32-byte hex keys), 65-byte sigs, and raw strings', () => {
    const submitterKey = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
    const dbUrl = 'postgres://pvp_user:SuperSecret@db.internal:5432/freebj_pvp';
    const rpcUrl = 'https://eth-mainnet.example.com/v3/api-secret-token';
    const secrets = [submitterKey, dbUrl, rpcUrl];

    const sig1 = `0x${'ab'.repeat(65)}`;
    const sig2 = `0x${'CD'.repeat(65)}`;
    const err = new Error(
      `Failed with key=${submitterKey.toUpperCase()} bare=${submitterKey.slice(2).toUpperCase()} db=${dbUrl.toLowerCase()} rpc=${rpcUrl} sig1=${sig1} sig2=${sig2}`,
    );

    const sanitized = sanitizeRpcError(err, secrets);
    expect(sanitized).not.toContain(submitterKey);
    expect(sanitized).not.toContain(submitterKey.slice(2));
    expect(sanitized).not.toContain(submitterKey.slice(2).toUpperCase());
    expect(sanitized).not.toContain('SuperSecret');
    expect(sanitized).not.toContain('api-secret-token');
    expect(sanitized).not.toContain('ab'.repeat(65));
    expect(sanitized).not.toContain('CD'.repeat(65));
    expect(sanitized).toContain('key=<redacted>');
    expect(sanitized).toContain('bare=<redacted>');
    expect(sanitized).toContain('sig1=0x<redacted>');
    expect(sanitized).toContain('sig2=0x<redacted>');

    const rawSanitized = sanitizeRpcError(
      `raw string with ${submitterKey.slice(2)} and ${rpcUrl}`,
      secrets,
    );
    expect(rawSanitized).toBe('raw string with <redacted> and <redacted>');
  });
});
