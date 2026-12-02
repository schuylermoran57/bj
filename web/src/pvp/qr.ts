export type QrEccLevel = 'M' | 'L';

export interface QrMatrix {
  version: number;
  size: number;
  ecc: QrEccLevel;
  mask: number;
  modules: Uint8Array;
}

interface QrVersionSpec {
  version: number;
  ecc: QrEccLevel;
  size: number;
  charBits: number;
  maxBytes: number;
  totalDataCodewords: number;
  ecPerBlock: number;
  group1Blocks: number;
  group1Data: number;
  group2Blocks: number;
  group2Data: number;
  alignmentCenters: readonly number[];
}

const SPECS: readonly QrVersionSpec[] = [
  { version: 1, ecc: 'M', size: 21, charBits: 8, maxBytes: 14, totalDataCodewords: 16, ecPerBlock: 10, group1Blocks: 1, group1Data: 16, group2Blocks: 0, group2Data: 0, alignmentCenters: [] },
  { version: 2, ecc: 'M', size: 25, charBits: 8, maxBytes: 26, totalDataCodewords: 28, ecPerBlock: 16, group1Blocks: 1, group1Data: 28, group2Blocks: 0, group2Data: 0, alignmentCenters: [6, 18] },
  { version: 3, ecc: 'M', size: 29, charBits: 8, maxBytes: 42, totalDataCodewords: 44, ecPerBlock: 26, group1Blocks: 1, group1Data: 44, group2Blocks: 0, group2Data: 0, alignmentCenters: [6, 22] },
  { version: 4, ecc: 'M', size: 33, charBits: 8, maxBytes: 62, totalDataCodewords: 64, ecPerBlock: 18, group1Blocks: 2, group1Data: 32, group2Blocks: 0, group2Data: 0, alignmentCenters: [6, 26] },
  { version: 5, ecc: 'M', size: 37, charBits: 8, maxBytes: 84, totalDataCodewords: 86, ecPerBlock: 24, group1Blocks: 2, group1Data: 43, group2Blocks: 0, group2Data: 0, alignmentCenters: [6, 30] },
  { version: 6, ecc: 'M', size: 41, charBits: 8, maxBytes: 106, totalDataCodewords: 108, ecPerBlock: 16, group1Blocks: 4, group1Data: 27, group2Blocks: 0, group2Data: 0, alignmentCenters: [6, 34] },
  { version: 7, ecc: 'M', size: 45, charBits: 8, maxBytes: 122, totalDataCodewords: 124, ecPerBlock: 18, group1Blocks: 4, group1Data: 31, group2Blocks: 0, group2Data: 0, alignmentCenters: [6, 22, 38] },
  { version: 8, ecc: 'M', size: 49, charBits: 8, maxBytes: 152, totalDataCodewords: 154, ecPerBlock: 22, group1Blocks: 2, group1Data: 38, group2Blocks: 2, group2Data: 39, alignmentCenters: [6, 24, 42] },
  { version: 9, ecc: 'M', size: 53, charBits: 8, maxBytes: 180, totalDataCodewords: 182, ecPerBlock: 22, group1Blocks: 3, group1Data: 36, group2Blocks: 2, group2Data: 37, alignmentCenters: [6, 26, 46] },
  { version: 10, ecc: 'M', size: 57, charBits: 16, maxBytes: 213, totalDataCodewords: 216, ecPerBlock: 26, group1Blocks: 4, group1Data: 43, group2Blocks: 1, group2Data: 44, alignmentCenters: [6, 28, 50] },
  { version: 10, ecc: 'L', size: 57, charBits: 16, maxBytes: 271, totalDataCodewords: 274, ecPerBlock: 18, group1Blocks: 2, group1Data: 68, group2Blocks: 2, group2Data: 69, alignmentCenters: [6, 28, 50] },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j += 1) {
      next[j]! ^= poly[j]!;
      next[j + 1]! ^= gfMul(poly[j]!, root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i]! ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j]! ^= gfMul(gen[j + 1]!, factor);
      }
    }
  }
  return rem;
}

function pushBits(bits: number[], value: number, count: number): void {
  for (let i = count - 1; i >= 0; i -= 1) {
    bits.push((value >>> i) & 1);
  }
}

function buildDataCodewords(payload: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const bits: number[] = [];
  const totalBits = spec.totalDataCodewords * 8;

  // Byte mode indicator (0100)
  pushBits(bits, 0b0100, 4);
  pushBits(bits, payload.length, spec.charBits);
  for (const byte of payload) {
    pushBits(bits, byte, 8);
  }

  const terminator = Math.min(4, totalBits - bits.length);
  for (let i = 0; i < terminator; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = new Uint8Array(spec.totalDataCodewords);
  const byteCount = bits.length / 8;
  for (let i = 0; i < byteCount; i += 1) {
    let val = 0;
    for (let b = 0; b < 8; b += 1) {
      val = (val << 1) | bits[i * 8 + b]!;
    }
    codewords[i] = val;
  }

  let padIdx = 0;
  for (let i = byteCount; i < spec.totalDataCodewords; i += 1) {
    codewords[i] = padIdx % 2 === 0 ? 0xec : 0x11;
    padIdx += 1;
  }
  return codewords;
}

function buildInterleavedBits(dataCodewords: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const blocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let offset = 0;

  for (let i = 0; i < spec.group1Blocks; i += 1) {
    const block = dataCodewords.slice(offset, offset + spec.group1Data);
    offset += spec.group1Data;
    blocks.push(block);
    eccBlocks.push(rsComputeEcc(block, spec.ecPerBlock));
  }
  for (let i = 0; i < spec.group2Blocks; i += 1) {
    const block = dataCodewords.slice(offset, offset + spec.group2Data);
    offset += spec.group2Data;
    blocks.push(block);
    eccBlocks.push(rsComputeEcc(block, spec.ecPerBlock));
  }

  const interleaved: number[] = [];
  const maxBlockLen = Math.max(spec.group1Data, spec.group2Data);
  for (let i = 0; i < maxBlockLen; i += 1) {
    for (const block of blocks) {
      if (i < block.length) interleaved.push(block[i]!);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const ec of eccBlocks) {
      interleaved.push(ec[i]!);
    }
  }

  const bits = new Uint8Array(interleaved.length * 8);
  for (let i = 0; i < interleaved.length; i += 1) {
    const byte = interleaved[i]!;
    for (let b = 0; b < 8; b += 1) {
      bits[i * 8 + b] = (byte >>> (7 - b)) & 1;
    }
  }
  return bits;
}

function createFunctionGrid(spec: QrVersionSpec): {
  modules: Uint8Array;
  isFunction: Uint8Array;
} {
  const n = spec.size;
  const modules = new Uint8Array(n * n);
  const isFunction = new Uint8Array(n * n);

  const setFn = (row: number, col: number, dark: boolean) => {
    if (row < 0 || row >= n || col < 0 || col >= n) return;
    const idx = row * n + col;
    modules[idx] = dark ? 1 : 0;
    isFunction[idx] = 1;
  };

  const drawFinder = (top: number, left: number) => {
    for (let dy = -1; dy <= 7; dy += 1) {
      for (let dx = -1; dx <= 7; dx += 1) {
        const r = top + dy;
        const c = left + dx;
        if (r < 0 || r >= n || c < 0 || c >= n) continue;
        const dist = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
        const dark = dist === 0 || dist === 1 || dist === 3;
        setFn(r, c, dark);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  // Alignment patterns
  for (const rCenter of spec.alignmentCenters) {
    for (const cCenter of spec.alignmentCenters) {
      if (
        (rCenter <= 8 && cCenter <= 8) ||
        (rCenter <= 8 && cCenter >= n - 8) ||
        (rCenter >= n - 8 && cCenter <= 8)
      ) {
        continue;
      }
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFn(rCenter + dy, cCenter + dx, dist !== 1);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < n - 8; i += 1) {
    const dark = i % 2 === 0;
    setFn(6, i, dark);
    setFn(i, 6, dark);
  }

  // Dark module
  setFn(n - 8, 8, true);

  // Reserve format info cells
  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      setFn(8, i, false);
      setFn(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    setFn(8, n - 1 - i, false);
    if (i < 7) setFn(n - 1 - i, 8, false);
  }

  // Version info (v7..v10)
  if (spec.version >= 7) {
    let rem = spec.version;
    for (let i = 0; i < 12; i += 1) {
      rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    }
    const versionBits = (spec.version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const dark = ((versionBits >>> i) & 1) === 1;
      const a = n - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFn(b, a, dark);
      setFn(a, b, dark);
    }
  }

  return { modules, isFunction };
}

function drawFormatBits(modules: Uint8Array, size: number, ecc: QrEccLevel, mask: number): void {
  const eccBits = ecc === 'M' ? 0b00 : 0b01;
  const data = (eccBits << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  }
  const bits = ((data << 10) | rem) ^ 0x5412;

  const set = (row: number, col: number, bitIndex: number) => {
    modules[row * size + col] = (bits >>> bitIndex) & 1;
  };

  for (let i = 0; i <= 5; i += 1) set(i, 8, i);
  set(7, 8, 6);
  set(8, 8, 7);
  set(8, 7, 8);
  for (let i = 9; i < 15; i += 1) set(8, 14 - i, i);

  for (let i = 0; i < 8; i += 1) set(8, size - 1 - i, i);
  for (let i = 8; i < 15; i += 1) set(size - 15 + i, 8, i);
  modules[(size - 8) * size + 8] = 1;
}

function placeDataBits(
  modules: Uint8Array,
  isFunction: Uint8Array,
  size: number,
  bits: Uint8Array,
): void {
  let bitIdx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < size; vert += 1) {
      const row = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j += 1) {
        const col = right - j;
        const idx = row * size + col;
        if (isFunction[idx] === 0 && bitIdx < bits.length) {
          modules[idx] = bits[bitIdx]!;
          bitIdx += 1;
        }
      }
    }
  }
}

function maskMatches(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function applyMask(
  baseModules: Uint8Array,
  isFunction: Uint8Array,
  size: number,
  ecc: QrEccLevel,
  mask: number,
): Uint8Array {
  const out = new Uint8Array(baseModules);
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      const idx = r * size + c;
      if (isFunction[idx] === 0 && maskMatches(mask, r, c)) {
        out[idx]! ^= 1;
      }
    }
  }
  drawFormatBits(out, size, ecc, mask);
  return out;
}

function scorePenalty(modules: Uint8Array, size: number): number {
  let penalty = 0;

  // N1: 5+ consecutive same-colored modules in row/col
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r * size]!;
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      const val = modules[r * size + c]!;
      if (val === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = val;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = modules[c]!;
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      const val = modules[r * size + c]!;
      if (val === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = val;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // N2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r * size + c]!;
      if (
        v === modules[r * size + c + 1]! &&
        v === modules[(r + 1) * size + c]! &&
        v === modules[(r + 1) * size + c + 1]!
      ) {
        penalty += 3;
      }
    }
  }

  // N3: finder-like 1:1:3:1:1 pattern with 4 light modules on either side
  const matchFinderSeq = (get: (i: number) => number, start: number): boolean => {
    const forward =
      get(start) === 1 &&
      get(start + 1) === 0 &&
      get(start + 2) === 1 &&
      get(start + 3) === 1 &&
      get(start + 4) === 1 &&
      get(start + 5) === 0 &&
      get(start + 6) === 1 &&
      get(start + 7) === 0 &&
      get(start + 8) === 0 &&
      get(start + 9) === 0 &&
      get(start + 10) === 0;
    const backward =
      get(start) === 0 &&
      get(start + 1) === 0 &&
      get(start + 2) === 0 &&
      get(start + 3) === 0 &&
      get(start + 4) === 1 &&
      get(start + 5) === 0 &&
      get(start + 6) === 1 &&
      get(start + 7) === 1 &&
      get(start + 8) === 1 &&
      get(start + 9) === 0 &&
      get(start + 10) === 1;
    return forward || backward;
  };
  for (let r = 0; r < size; r += 1) {
    const getCol = (c: number) => modules[r * size + c]!;
    for (let c = 0; c <= size - 11; c += 1) {
      if (matchFinderSeq(getCol, c)) penalty += 40;
    }
  }
  for (let c = 0; c < size; c += 1) {
    const getRow = (r: number) => modules[r * size + c]!;
    for (let r = 0; r <= size - 11; r += 1) {
      if (matchFinderSeq(getRow, r)) penalty += 40;
    }
  }

  // N4: dark module ratio deviation from 50%
  let darkCount = 0;
  for (let i = 0; i < modules.length; i += 1) {
    darkCount += modules[i]!;
  }
  const percent = (darkCount * 100) / modules.length;
  const deviation = Math.floor(Math.abs(percent - 50) / 5);
  penalty += deviation * 10;

  return penalty;
}

export function encodeQr(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const spec = SPECS.find((candidate) => bytes.length <= candidate.maxBytes);
  if (!spec) {
    throw new Error(`QR payload exceeds version 10 capacity (${bytes.length} bytes)`);
  }

  const dataCodewords = buildDataCodewords(bytes, spec);
  const allBits = buildInterleavedBits(dataCodewords, spec);
  const { modules: baseModules, isFunction } = createFunctionGrid(spec);
  placeDataBits(baseModules, isFunction, spec.size, allBits);

  let bestMask = 0;
  let bestModules = applyMask(baseModules, isFunction, spec.size, spec.ecc, 0);
  let bestPenalty = scorePenalty(bestModules, spec.size);

  for (let mask = 1; mask < 8; mask += 1) {
    const candidate = applyMask(baseModules, isFunction, spec.size, spec.ecc, mask);
    const penalty = scorePenalty(candidate, spec.size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return {
    version: spec.version,
    size: spec.size,
    ecc: spec.ecc,
    mask: bestMask,
    modules: bestModules,
  };
}

function escapeAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function renderQrSvg(
  text: string,
  options?: { quietZone?: number; label?: string; className?: string; testId?: string },
): string {
  const matrix = encodeQr(text);
  const qz = options?.quietZone ?? 4;
  const dim = matrix.size + qz * 2;
  const parts: string[] = [];

  for (let r = 0; r < matrix.size; r += 1) {
    for (let c = 0; c < matrix.size; c += 1) {
      if (matrix.modules[r * matrix.size + c] === 1) {
        parts.push(`M${c + qz} ${r + qz}h1v1h-1z`);
      }
    }
  }

  const label = escapeAttr(options?.label ?? 'Direct match QR code');
  const className = escapeAttr(options?.className ?? 'qr-svg');
  const testId = escapeAttr(options?.testId ?? 'direct-qr-svg');

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" class="${className}" role="img" aria-label="${label}" shape-rendering="crispEdges" data-testid="${testId}" data-qr-version="${matrix.version}" data-qr-size="${matrix.size}" data-qr-ecc="${matrix.ecc}"><rect width="100%" height="100%" fill="#ffffff"/><path d="${parts.join('')}" fill="#111111"/></svg>`;
}
