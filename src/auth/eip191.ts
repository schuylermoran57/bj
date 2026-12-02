import {
  bytesToBigIntBE,
  bytesToHex,
  concatBytes,
  hexToBytes,
  keccak256Bytes,
  uint256ToBytesBE,
  utf8ToBytes,
  type Hex,
} from '../game/keccak.ts';

const SECP256K1_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_HALF_N = SECP256K1_N >> 1n;
const SECP256K1_GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const SECP256K1_GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;
// p === 3 (mod 4), so modular square root is x^((p + 1) / 4) mod p.
const SQRT_EXP = (SECP256K1_P + 1n) >> 2n;

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

interface JacobianPoint {
  x: bigint;
  y: bigint;
  z: bigint;
}

interface AffinePoint {
  x: bigint;
  y: bigint;
}

const INFINITY: JacobianPoint = { x: 0n, y: 1n, z: 0n };
const SECP256K1_G: JacobianPoint = { x: SECP256K1_GX, y: SECP256K1_GY, z: 1n };

export interface RecoverOptions {
  strictEvmV?: boolean;
}

function mod(a: bigint, m: bigint): bigint {
  const result = a % m;
  return result >= 0n ? result : result + m;
}

function modPow(base: bigint, exp: bigint, m: bigint): bigint {
  let result = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) {
      result = mod(result * b, m);
    }
    e >>= 1n;
    if (e > 0n) {
      b = mod(b * b, m);
    }
  }
  return result;
}

function modInv(a: bigint, m: bigint): bigint {
  let t = 0n;
  let newT = 1n;
  let r = m;
  let newR = mod(a, m);
  if (newR === 0n) {
    throw new Error('Zero has no modular inverse');
  }
  while (newR !== 0n) {
    const q = r / newR;
    [t, newT] = [newT, t - q * newT];
    [r, newR] = [newR, r - q * newR];
  }
  if (r !== 1n) {
    throw new Error('Value is not invertible');
  }
  return t < 0n ? t + m : t;
}

function doublePoint(p: JacobianPoint): JacobianPoint {
  if (p.z === 0n || p.y === 0n) return INFINITY;
  const a = mod(p.x * p.x, SECP256K1_P);
  const b = mod(p.y * p.y, SECP256K1_P);
  const c = mod(b * b, SECP256K1_P);
  const xb = p.x + b;
  const d = mod(2n * (xb * xb - a - c), SECP256K1_P);
  const e = mod(3n * a, SECP256K1_P);
  const f = mod(e * e, SECP256K1_P);
  const x3 = mod(f - 2n * d, SECP256K1_P);
  const y3 = mod(e * (d - x3) - 8n * c, SECP256K1_P);
  const z3 = mod(2n * p.y * p.z, SECP256K1_P);
  return { x: x3, y: y3, z: z3 };
}

function addPoints(p: JacobianPoint, q: JacobianPoint): JacobianPoint {
  if (p.z === 0n) return q;
  if (q.z === 0n) return p;

  const z1z1 = mod(p.z * p.z, SECP256K1_P);
  const z2z2 = mod(q.z * q.z, SECP256K1_P);
  const u1 = mod(p.x * z2z2, SECP256K1_P);
  const u2 = mod(q.x * z1z1, SECP256K1_P);
  const s1 = mod(p.y * q.z * z2z2, SECP256K1_P);
  const s2 = mod(q.y * p.z * z1z1, SECP256K1_P);

  const h = mod(u2 - u1, SECP256K1_P);
  const r = mod(s2 - s1, SECP256K1_P);
  if (h === 0n) {
    if (r === 0n) return doublePoint(p);
    return INFINITY;
  }

  const h2 = mod(h * h, SECP256K1_P);
  const h3 = mod(h * h2, SECP256K1_P);
  const v = mod(u1 * h2, SECP256K1_P);
  const x3 = mod(r * r - h3 - 2n * v, SECP256K1_P);
  const y3 = mod(r * (v - x3) - s1 * h3, SECP256K1_P);
  const z3 = mod(p.z * q.z * h, SECP256K1_P);
  return { x: x3, y: y3, z: z3 };
}

function mulPoint(p: JacobianPoint, scalar: bigint): JacobianPoint {
  if (scalar === 0n || p.z === 0n) return INFINITY;
  let acc = INFINITY;
  let cur = p;
  let k = scalar;
  while (k > 0n) {
    if ((k & 1n) === 1n) {
      acc = addPoints(acc, cur);
    }
    k >>= 1n;
    if (k > 0n) {
      cur = doublePoint(cur);
    }
  }
  return acc;
}

function toAffine(p: JacobianPoint): AffinePoint | null {
  if (p.z === 0n) return null;
  const zInv = modInv(p.z, SECP256K1_P);
  const zInv2 = mod(zInv * zInv, SECP256K1_P);
  const zInv3 = mod(zInv2 * zInv, SECP256K1_P);
  return {
    x: mod(p.x * zInv2, SECP256K1_P),
    y: mod(p.y * zInv3, SECP256K1_P),
  };
}

export function isValidAddress(address: string): boolean {
  return typeof address === 'string' && ADDRESS_RE.test(address);
}

export function normalizeAddress(address: string): Hex {
  if (!isValidAddress(address)) {
    throw new Error('Invalid Ethereum address');
  }
  return address.toLowerCase() as Hex;
}

export function hashEip191Message(message: string | Uint8Array): Uint8Array {
  if (typeof message !== 'string' && !(message instanceof Uint8Array)) {
    throw new Error('EIP-191 message must be a string or Uint8Array');
  }
  const payload = typeof message === 'string' ? utf8ToBytes(message) : message;
  const prefix = utf8ToBytes(`\x19Ethereum Signed Message:\n${payload.length}`);
  return keccak256Bytes(concatBytes(prefix, payload));
}

export function recoverAddressFromDigest(
  digest: Uint8Array | string,
  signature: string,
  options?: RecoverOptions,
): Hex {
  let digestBytes: Uint8Array;
  if (typeof digest === 'string') {
    digestBytes = hexToBytes(digest, 32);
  } else if (digest instanceof Uint8Array && digest.length === 32) {
    digestBytes = digest;
  } else {
    throw new Error('Digest must be 32 bytes');
  }

  const sigBytes = hexToBytes(signature, 65);
  const r = bytesToBigIntBE(sigBytes.subarray(0, 32));
  const s = bytesToBigIntBE(sigBytes.subarray(32, 64));
  const v = sigBytes[64]!;

  if (r < 1n || r >= SECP256K1_N) {
    throw new Error('Signature r out of range');
  }
  // EIP-2 low-s malleability check, matching OpenZeppelin ECDSA.recover.
  if (s < 1n || s > SECP256K1_HALF_N) {
    throw new Error('Signature s out of range');
  }

  let yParity: 0 | 1;
  if (options?.strictEvmV) {
    if (v !== 27 && v !== 28) {
      throw new Error('Signature v must be 27 or 28');
    }
    yParity = v === 27 ? 0 : 1;
  } else if (v === 27 || v === 0) {
    yParity = 0;
  } else if (v === 28 || v === 1) {
    yParity = 1;
  } else {
    throw new Error('Signature v must be 0, 1, 27, or 28');
  }

  const x = r;
  if (x >= SECP256K1_P) {
    throw new Error('Signature r exceeds field prime');
  }
  const rhs = mod(x * x * x + 7n, SECP256K1_P);
  let y = modPow(rhs, SQRT_EXP, SECP256K1_P);
  if (mod(y * y, SECP256K1_P) !== rhs) {
    throw new Error('Signature r does not lie on secp256k1');
  }
  if ((y & 1n) !== BigInt(yParity)) {
    y = SECP256K1_P - y;
  }
  const pointR: JacobianPoint = { x, y, z: 1n };

  const e = bytesToBigIntBE(digestBytes);
  const rInv = modInv(r, SECP256K1_N);
  const u1 = mod(-e * rInv, SECP256K1_N);
  const u2 = mod(s * rInv, SECP256K1_N);

  const q = toAffine(addPoints(mulPoint(SECP256K1_G, u1), mulPoint(pointR, u2)));
  if (!q) {
    throw new Error('Recovered public key is at infinity');
  }

  const pubKey64 = concatBytes(uint256ToBytesBE(q.x), uint256ToBytesBE(q.y));
  return bytesToHex(keccak256Bytes(pubKey64).subarray(12, 32));
}

export function recoverEip191Address(
  message: string | Uint8Array,
  signature: string,
  options?: RecoverOptions,
): Hex {
  return recoverAddressFromDigest(hashEip191Message(message), signature, options);
}

export function verifyEip191Signature(
  address: string,
  message: string | Uint8Array,
  signature: string,
  options?: RecoverOptions,
): boolean {
  try {
    const normalized = normalizeAddress(address);
    const recovered = recoverEip191Address(message, signature, options);
    return recovered === normalized;
  } catch {
    return false;
  }
}
