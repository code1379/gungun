// Minimal standards-compliant ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level L, versions 1–20).
// Zero external dependencies; renders a crisp single-path SVG for instant phone camera scanning.

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMul(a: number, b: number) {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(ecCount: number): Uint8Array {
  let poly: Uint8Array = new Uint8Array([1]);
  for (let i = 0; i < ecCount; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Uint8Array(data.length + ecCount);
  res.set(data);
  for (let i = 0; i < data.length; i++) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        res[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return res.slice(data.length);
}

// Level L RS block specs: [ecPerBlock, group1Blocks, group1Data, group2Blocks, group2Data]
const VERSION_SPECS: Record<number, [number, number, number, number, number]> = {
  1: [7, 1, 19, 0, 0],
  2: [10, 1, 34, 0, 0],
  3: [15, 1, 55, 0, 0],
  4: [20, 1, 80, 0, 0],
  5: [26, 1, 108, 0, 0],
  6: [18, 2, 68, 0, 0],
  7: [20, 2, 78, 0, 0],
  8: [24, 2, 97, 0, 0],
  9: [30, 2, 116, 0, 0],
  10: [18, 2, 68, 2, 69],
  11: [20, 4, 81, 0, 0],
  12: [24, 2, 92, 2, 93],
  13: [26, 4, 107, 0, 0],
  14: [30, 3, 115, 1, 116],
  15: [22, 5, 87, 1, 88],
  16: [24, 5, 98, 1, 99],
  17: [28, 1, 107, 5, 108],
  18: [30, 5, 120, 1, 121],
  19: [28, 3, 113, 4, 114],
  20: [28, 3, 107, 5, 108],
};

const ALIGNMENT_POSITIONS: Record<number, number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
  11: [6, 30, 54],
  12: [6, 32, 58],
  13: [6, 34, 62],
  14: [6, 26, 46, 66],
  15: [6, 26, 48, 70],
  16: [6, 26, 50, 74],
  17: [6, 30, 54, 78],
  18: [6, 30, 56, 82],
  19: [6, 30, 58, 86],
  20: [6, 34, 62, 90],
};

function selectVersion(byteLen: number): number {
  for (let v = 1; v <= 20; v++) {
    const [, g1, d1, g2, d2] = VERSION_SPECS[v];
    const totalDataBytes = g1 * d1 + g2 * d2;
    const countBits = v <= 9 ? 8 : 16;
    const availableBits = totalDataBytes * 8 - 4 - countBits;
    if (byteLen * 8 <= availableBits) return v;
  }
  throw new Error("分享链接过长，无法生成二维码（请直接复制链接）");
}

function buildCodewords(bytes: Uint8Array, version: number): Uint8Array {
  const [ecLen, g1, d1, g2, d2] = VERSION_SPECS[version];
  const totalData = g1 * d1 + g2 * d2;
  const bits: number[] = [];
  const push = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  push(0b0100, 4); // Byte mode
  push(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  const maxBits = totalData * 8;
  push(0, Math.min(4, maxBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const data = new Uint8Array(totalData);
  for (let i = 0; i < bits.length / 8; i++) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i * 8 + b];
    data[i] = byte;
  }
  const pads = [0xec, 0x11];
  for (let i = bits.length / 8, p = 0; i < totalData; i++, p++) data[i] = pads[p & 1];

  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < g1; i++) {
    const block = data.slice(offset, offset + d1);
    offset += d1;
    dataBlocks.push(block);
    ecBlocks.push(rsEncode(block, ecLen));
  }
  for (let i = 0; i < g2; i++) {
    const block = data.slice(offset, offset + d2);
    offset += d2;
    dataBlocks.push(block);
    ecBlocks.push(rsEncode(block, ecLen));
  }

  const out: number[] = [];
  const maxData = Math.max(d1, d2);
  for (let i = 0; i < maxData; i++) {
    for (const b of dataBlocks) if (i < b.length) out.push(b[i]);
  }
  for (let i = 0; i < ecLen; i++) {
    for (const b of ecBlocks) out.push(b[i]);
  }
  return new Uint8Array(out);
}

function bchFormat(mask: number): number {
  const data = (0b01 << 3) | mask; // ECC level L = 01
  let d = data << 10;
  const poly = 0b10100110111;
  for (let i = 4; i >= 0; i--) {
    if (d & (1 << (i + 10))) d ^= poly << i;
  }
  return ((data << 10) | d) ^ 0b101010000010010;
}

function bchVersion(version: number): number {
  let d = version << 12;
  const poly = 0b1111100100101;
  for (let i = 5; i >= 0; i--) {
    if (d & (1 << (i + 12))) d ^= poly << i;
  }
  return (version << 12) | d;
}

function createMatrix(size: number) {
  return Array.from({ length: size }, () => new Int8Array(size).fill(-1));
}

function drawFinder(m: Int8Array[], isFunc: Int8Array[], row: number, col: number) {
  const size = m.length;
  for (let r = -1; r <= 7; r++) {
    for (let c = -1; c <= 7; c++) {
      const rr = row + r;
      const cc = col + c;
      if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
      const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
      const dark =
        inOuter &&
        (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
      m[rr][cc] = dark ? 1 : 0;
      isFunc[rr][cc] = 1;
    }
  }
}

function drawAlignment(m: Int8Array[], isFunc: Int8Array[], row: number, col: number) {
  for (let r = -2; r <= 2; r++) {
    for (let c = -2; c <= 2; c++) {
      const dark = Math.max(Math.abs(r), Math.abs(c)) !== 1;
      m[row + r][col + c] = dark ? 1 : 0;
      isFunc[row + r][col + c] = 1;
    }
  }
}

function drawFormat(m: Int8Array[], mask: number) {
  const size = m.length;
  const bits = bchFormat(mask);
  for (let i = 0; i < 15; i++) {
    const bit = (bits >>> i) & 1;
    // Copy 1: vertical at col 8 (bits 0..7) then horizontal at row 8 (bits 8..14)
    if (i < 6) m[i][8] = bit;
    else if (i < 8) m[i + 1][8] = bit;
    else m[8][14 - i] = bit;

    // Copy 2: horizontal at row 8 from right (bits 0..7) then vertical at col 8 from bottom (bits 8..14)
    if (i < 8) m[8][size - 1 - i] = bit;
    else m[size - 15 + i][8] = bit;
  }
  m[size - 8][8] = 1;
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function penaltyScore(m: Int8Array[]): number {
  const size = m.length;
  let score = 0;
  // Rule 1: runs in rows/cols
  for (let i = 0; i < size; i++) {
    let runR = 1;
    let runC = 1;
    for (let j = 1; j < size; j++) {
      if (m[i][j] === m[i][j - 1]) runR++;
      else {
        if (runR >= 5) score += 3 + (runR - 5);
        runR = 1;
      }
      if (m[j][i] === m[j - 1][i]) runC++;
      else {
        if (runC >= 5) score += 3 + (runC - 5);
        runC = 1;
      }
    }
    if (runR >= 5) score += 3 + (runR - 5);
    if (runC >= 5) score += 3 + (runC - 5);
  }
  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = m[r][c];
      if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) score += 3;
    }
  }
  // Rule 4: dark ratio
  let dark = 0;
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (m[r][c] === 1) dark++;
  const pct = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

export interface QRCodeMatrix {
  size: number;
  modules: Int8Array[];
}

export function encodeQR(text: string): QRCodeMatrix {
  const bytes = new TextEncoder().encode(text);
  const version = selectVersion(bytes.length);
  const size = version * 4 + 17;
  const codewords = buildCodewords(bytes, version);

  const base = createMatrix(size);
  const isFunc = createMatrix(size);
  drawFinder(base, isFunc, 0, 0);
  drawFinder(base, isFunc, 0, size - 7);
  drawFinder(base, isFunc, size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    base[6][i] = base[i][6] = i % 2 === 0 ? 1 : 0;
    isFunc[6][i] = isFunc[i][6] = 1;
  }

  const pos = ALIGNMENT_POSITIONS[version];
  for (const r of pos) {
    for (const c of pos) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6))
        continue;
      drawAlignment(base, isFunc, r, c);
    }
  }

  // Reserve format info + dark module
  for (let i = 0; i < 9; i++) {
    if (i < size) {
      isFunc[8][i] = 1;
      isFunc[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) {
    isFunc[8][size - 1 - i] = 1;
    isFunc[size - 1 - i][8] = 1;
  }
  base[size - 8][8] = 1;
  isFunc[size - 8][8] = 1;

  if (version >= 7) {
    const vbits = bchVersion(version);
    for (let i = 0; i < 18; i++) {
      const bit = (vbits >>> i) & 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      base[b][a] = bit;
      isFunc[b][a] = 1;
      base[a][b] = bit;
      isFunc[a][b] = 1;
    }
  }

  // Place data bits in zig-zag columns
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = col - dx;
        if (isFunc[r][c] === 1) continue;
        const bit =
          bitIdx < totalBits ? (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1 : 0;
        bitIdx++;
        base[r][c] = bit;
      }
    }
    upward = !upward;
  }

  let bestMask = 0;
  let bestScore = Infinity;
  let bestMatrix = base;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.map((row) => row.slice());
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (isFunc[r][c] !== 1 && maskBit(mask, r, c)) candidate[r][c] ^= 1;
      }
    }
    drawFormat(candidate, mask);
    const s = penaltyScore(candidate);
    if (s < bestScore) {
      bestScore = s;
      bestMask = mask;
      bestMatrix = candidate;
    }
  }
  void bestMask;
  return { size, modules: bestMatrix };
}

export function qrSvgPath(qr: QRCodeMatrix, quietZone = 4): { viewBox: string; d: string } {
  const dim = qr.size + quietZone * 2;
  const parts: string[] = [];
  for (let r = 0; r < qr.size; r++) {
    const row = qr.modules[r];
    for (let c = 0; c < qr.size; c++) {
      if (row[c] === 1) parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`);
    }
  }
  return { viewBox: `0 0 ${dim} ${dim}`, d: parts.join("") };
}
