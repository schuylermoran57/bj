export type Hex = `0x${string}`;

const RATE_BYTES = 136;
const RATE_WORDS = RATE_BYTES / 4; // 34 uint32 words (17 lanes)
const MAX_UINT256 = (1n << 256n) - 1n;

const RC_LO = new Uint32Array([
  0x00000001, 0x00008082, 0x0000808a, 0x80008000,
  0x0000808b, 0x80000001, 0x80008081, 0x00008009,
  0x0000008a, 0x00000088, 0x80008009, 0x8000000a,
  0x8000808b, 0x0000008b, 0x00008089, 0x00008003,
  0x00008002, 0x00000080, 0x0000800a, 0x8000000a,
  0x80008081, 0x00008080, 0x80000001, 0x80008008,
]);

const RC_HI = new Uint32Array([
  0x00000000, 0x00000000, 0x80000000, 0x80000000,
  0x00000000, 0x00000000, 0x80000000, 0x80000000,
  0x00000000, 0x00000000, 0x00000000, 0x00000000,
  0x00000000, 0x80000000, 0x80000000, 0x80000000,
  0x80000000, 0x80000000, 0x00000000, 0x80000000,
  0x80000000, 0x80000000, 0x00000000, 0x80000000,
]);

const PI_LANE = [
  10, 7, 11, 17, 18, 3, 5, 16,
  8, 21, 24, 4, 15, 23, 19, 13,
  12, 2, 20, 14, 22, 9, 6, 1,
] as const;

const ROTC = [
  1, 3, 6, 10, 15, 21, 28, 36,
  45, 55, 2, 14, 27, 41, 56, 8,
  25, 43, 62, 18, 39, 61, 20, 44,
] as const;

const HEX_DIGITS = '0123456789abcdef';
const UTF8_ENCODER = new TextEncoder();

function keccakF1600(state: Uint32Array): void {
  const bcLo = new Uint32Array(5);
  const bcHi = new Uint32Array(5);

  for (let round = 0; round < 24; round += 1) {
    // Theta: column parities
    for (let x = 0; x < 5; x += 1) {
      const i = x * 2;
      bcLo[x] = state[i]! ^ state[i + 10]! ^ state[i + 20]! ^ state[i + 30]! ^ state[i + 40]!;
      bcHi[x] = state[i + 1]! ^ state[i + 11]! ^ state[i + 21]! ^ state[i + 31]! ^ state[i + 41]!;
    }

    for (let x = 0; x < 5; x += 1) {
      const prev = (x + 4) % 5;
      const next = (x + 1) % 5;
      const nLo = bcLo[next]!;
      const nHi = bcHi[next]!;
      const tLo = bcLo[prev]! ^ (((nLo << 1) | (nHi >>> 31)) >>> 0);
      const tHi = bcHi[prev]! ^ (((nHi << 1) | (nLo >>> 31)) >>> 0);

      for (let y = 0; y < 50; y += 10) {
        const idx = y + x * 2;
        state[idx] = state[idx]! ^ tLo;
        state[idx + 1] = state[idx + 1]! ^ tHi;
      }
    }

    // Rho + Pi
    let curLo = state[2]!;
    let curHi = state[3]!;
    for (let i = 0; i < 24; i += 1) {
      const target = PI_LANE[i]! * 2;
      const nextLo = state[target]!;
      const nextHi = state[target + 1]!;
      const r: number = ROTC[i]!;

      if (r < 32) {
        state[target] = ((curLo << r) | (curHi >>> (32 - r))) >>> 0;
        state[target + 1] = ((curHi << r) | (curLo >>> (32 - r))) >>> 0;
      } else if (r === 32) {
        state[target] = curHi;
        state[target + 1] = curLo;
      } else {
        const s = r - 32;
        state[target] = ((curHi << s) | (curLo >>> (32 - s))) >>> 0;
        state[target + 1] = ((curLo << s) | (curHi >>> (32 - s))) >>> 0;
      }

      curLo = nextLo;
      curHi = nextHi;
    }

    // Chi
    for (let y = 0; y < 50; y += 10) {
      for (let x = 0; x < 5; x += 1) {
        bcLo[x] = state[y + x * 2]!;
        bcHi[x] = state[y + x * 2 + 1]!;
      }
      for (let x = 0; x < 5; x += 1) {
        const x1 = (x + 1) % 5;
        const x2 = (x + 2) % 5;
        state[y + x * 2] = (bcLo[x]! ^ (~bcLo[x1]! & bcLo[x2]!)) >>> 0;
        state[y + x * 2 + 1] = (bcHi[x]! ^ (~bcHi[x1]! & bcHi[x2]!)) >>> 0;
      }
    }

    // Iota
    state[0] = (state[0]! ^ RC_LO[round]!) >>> 0;
    state[1] = (state[1]! ^ RC_HI[round]!) >>> 0;
  }
}

/** Compute raw 32-byte Ethereum Keccak-256 digest (0x01 domain padding). */
export function keccak256Bytes(data: Uint8Array): Uint8Array {
  const state = new Uint32Array(50);
  const len = data.length;
  let offset = 0;

  while (offset + RATE_BYTES <= len) {
    for (let w = 0; w < RATE_WORDS; w += 1) {
      const p = offset + w * 4;
      const word =
        (data[p]! |
          (data[p + 1]! << 8) |
          (data[p + 2]! << 16) |
          (data[p + 3]! << 24)) >>>
        0;
      state[w] = state[w]! ^ word;
    }
    keccakF1600(state);
    offset += RATE_BYTES;
  }

  const block = new Uint8Array(RATE_BYTES);
  const rem = len - offset;
  if (rem > 0) {
    block.set(data.subarray(offset));
  }
  block[rem] = block[rem]! ^ 0x01;
  block[RATE_BYTES - 1] = block[RATE_BYTES - 1]! ^ 0x80;

  for (let w = 0; w < RATE_WORDS; w += 1) {
    const p = w * 4;
    const word =
      (block[p]! |
        (block[p + 1]! << 8) |
        (block[p + 2]! << 16) |
        (block[p + 3]! << 24)) >>>
      0;
    state[w] = state[w]! ^ word;
  }
  keccakF1600(state);

  const out = new Uint8Array(32);
  for (let w = 0; w < 8; w += 1) {
    const word = state[w]!;
    const p = w * 4;
    out[p] = word & 0xff;
    out[p + 1] = (word >>> 8) & 0xff;
    out[p + 2] = (word >>> 16) & 0xff;
    out[p + 3] = (word >>> 24) & 0xff;
  }
  return out;
}

/** Compute lowercase 0x-prefixed 64-hex-char Keccak-256 digest. */
export function keccak256Hex(data: Uint8Array): Hex {
  return bytesToHex(keccak256Bytes(data));
}

/** Encode UTF-8 string using standard TextEncoder (no Node imports). */
export function utf8ToBytes(text: string): Uint8Array {
  return UTF8_ENCODER.encode(text);
}

/** Concatenate byte slices into a single Uint8Array. */
export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) {
    total += part.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Decode 0x-prefixed hex string to Uint8Array; throws Error on invalid hex or length mismatch. */
export function hexToBytes(hex: string, expectedBytes?: number): Uint8Array {
  if (typeof hex !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(hex)) {
    throw new Error('Invalid 0x-prefixed hex string');
  }
  const byteLength = (hex.length - 2) / 2;
  if (expectedBytes !== undefined && byteLength !== expectedBytes) {
    throw new Error(`Expected ${expectedBytes} bytes, got ${byteLength}`);
  }
  const out = new Uint8Array(byteLength);
  for (let i = 0; i < byteLength; i += 1) {
    out[i] = Number.parseInt(hex.slice(2 + i * 2, 4 + i * 2), 16);
  }
  return out;
}

/** Encode Uint8Array as lowercase 0x-prefixed hex string. */
export function bytesToHex(bytes: Uint8Array): Hex {
  let hex = '0x';
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    hex += HEX_DIGITS[b >>> 4]! + HEX_DIGITS[b & 0x0f]!;
  }
  return hex as Hex;
}

/** Encode non-negative integer (< 2^256) as 32-byte big-endian Uint8Array. */
export function uint256ToBytesBE(value: bigint | number | string): Uint8Array {
  let n: bigint;
  if (typeof value === 'bigint') {
    n = value;
  } else if (typeof value === 'number') {
    if (!Number.isInteger(value) || !Number.isSafeInteger(value) || value < 0) {
      throw new Error('uint256 number must be a non-negative safe integer');
    }
    n = BigInt(value);
  } else if (typeof value === 'string') {
    if (!/^(0|[1-9][0-9]*)$/.test(value)) {
      throw new Error('uint256 string must be a non-negative canonical decimal integer');
    }
    n = BigInt(value);
  } else {
    throw new Error('Invalid uint256 value');
  }

  if (n < 0n || n > MAX_UINT256) {
    throw new Error('uint256 value out of range');
  }

  const out = new Uint8Array(32);
  for (let i = 31; i >= 0 && n > 0n; i -= 1) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

/** Decode big-endian unsigned bytes (e.g. 32-byte cursor) into bigint. */
export function bytesToBigIntBE(bytes: Uint8Array): bigint {
  let acc = 0n;
  for (let i = 0; i < bytes.length; i += 1) {
    acc = (acc << 8n) | BigInt(bytes[i]!);
  }
  return acc;
}
