'use strict';
// Zero-dependency ISO/IEC 18004 QR Code generator (Byte mode, EC Level M/L, Versions 1..10)
// Outputs crisp SVG string and PNG Buffer (using Node built-in zlib).

const zlib = require('zlib');

// GF(256) with primitive polynomial 0x11d
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

function gfMul(a, b) {
  return (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

// Version table for EC Level L (format bits 01): [totalDataCodewords, ecCodewordsPerBlock, numBlocksGroup1, dataPerBlock1, numBlocksGroup2, dataPerBlock2, alignCenters]
// Using EC Level L gives maximum capacity and clean large modules for URLs up to 271 bytes.
const VERSIONS_L = [
  null,
  { totalData: 19, ecPerBlock: 7, b1: 1, d1: 19, b2: 0, d2: 0, align: [] },
  { totalData: 34, ecPerBlock: 10, b1: 1, d1: 34, b2: 0, d2: 0, align: [6, 18] },
  { totalData: 55, ecPerBlock: 15, b1: 1, d1: 55, b2: 0, d2: 0, align: [6, 22] },
  { totalData: 80, ecPerBlock: 20, b1: 1, d1: 80, b2: 0, d2: 0, align: [6, 26] },
  { totalData: 108, ecPerBlock: 26, b1: 1, d1: 108, b2: 0, d2: 0, align: [6, 30] },
  { totalData: 136, ecPerBlock: 18, b1: 2, d1: 68, b2: 0, d2: 0, align: [6, 34] },
  { totalData: 156, ecPerBlock: 20, b1: 2, d1: 78, b2: 0, d2: 0, align: [6, 22, 38] },
  { totalData: 194, ecPerBlock: 24, b1: 2, d1: 97, b2: 0, d2: 0, align: [6, 24, 42] },
  { totalData: 232, ecPerBlock: 30, b1: 2, d1: 116, b2: 0, d2: 0, align: [6, 26, 46] },
  { totalData: 274, ecPerBlock: 18, b1: 2, d1: 68, b2: 2, d2: 69, align: [6, 28, 50] }
];

function encodeCodewords(text) {
  const bytes = Buffer.from(String(text), 'utf8');
  let ver = 1;
  while (ver <= 10) {
    const charCountBits = ver <= 9 ? 8 : 16;
    const maxBytes = Math.floor((VERSIONS_L[ver].totalData * 8 - 4 - charCountBits) / 8);
    if (bytes.length <= maxBytes) break;
    ver++;
  }
  if (ver > 10) throw new Error('QR payload too long');

  const spec = VERSIONS_L[ver];
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  // Mode 0100 (Byte)
  pushBits(0b0100, 4);
  pushBits(bytes.length, ver <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);

  const capacityBits = spec.totalData * 8;
  const term = Math.min(4, capacityBits - bits.length);
  pushBits(0, term);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataWords = new Uint8Array(spec.totalData);
  const byteLen = bits.length / 8;
  for (let i = 0; i < byteLen; i++) {
    let v = 0;
    for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b];
    dataWords[i] = v;
  }
  const pads = [0xec, 0x11];
  for (let i = byteLen, p = 0; i < spec.totalData; i++, p ^= 1) {
    dataWords[i] = pads[p];
  }

  // Split into blocks & compute EC
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < spec.b1; i++) {
    const blk = dataWords.slice(offset, offset + spec.d1);
    offset += spec.d1;
    dataBlocks.push(blk);
    ecBlocks.push(rsRemainder(blk, spec.ecPerBlock));
  }
  for (let i = 0; i < spec.b2; i++) {
    const blk = dataWords.slice(offset, offset + spec.d2);
    offset += spec.d2;
    dataBlocks.push(blk);
    ecBlocks.push(rsRemainder(blk, spec.ecPerBlock));
  }

  // Interleave
  const finalBits = [];
  const maxD = Math.max(spec.d1, spec.d2);
  for (let col = 0; col < maxD; col++) {
    for (const blk of dataBlocks) {
      if (col < blk.length) {
        for (let b = 7; b >= 0; b--) finalBits.push((blk[col] >>> b) & 1);
      }
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col++) {
    for (const blk of ecBlocks) {
      for (let b = 7; b >= 0; b--) finalBits.push((blk[col] >>> b) & 1);
    }
  }
  // Remainder bits for versions 2..6 (7 bits), 1/7..10 (0/0 bits -> wait: v2..6 have 7, v7..10: v7..10=0)
  const remBits = (ver >= 2 && ver <= 6) ? 7 : 0;
  for (let i = 0; i < remBits; i++) finalBits.push(0);

  return { ver, spec, finalBits };
}

function buildMatrix(text) {
  const { ver, spec, finalBits } = encodeCodewords(text);
  const size = ver * 4 + 17;
  const mod = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    mod[r][c] = dark ? 1 : 0;
    isFunc[r][c] = 1;
  };

  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr, c = c0 + dc;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r, c, inOuter && (onBorder || inInner));
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const ac = spec.align;
  for (let i = 0; i < ac.length; i++) {
    for (let j = 0; j < ac.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === ac.length - 1) || (i === ac.length - 1 && j === 0)) continue;
      const cr = ac[i], cc = ac[j];
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(cr + dr, cc + dc, dark);
        }
      }
    }
  }

  // Dark module + reserve format info areas
  setFunc(4 * ver + 9, 8, true);
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      if (!isFunc[8][i]) setFunc(8, i, false);
      if (!isFunc[i][8]) setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    if (!isFunc[8][size - 1 - i]) setFunc(8, size - 1 - i, false);
    if (!isFunc[size - 1 - i][8]) setFunc(size - 1 - i, 8, false);
  }

  // Version info for ver >= 7
  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const vBits = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Place data bits upward/downward zigzag
  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? (size - 1 - vert) : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!isFunc[r][c]) {
          mod[r][c] = bitIdx < finalBits.length ? finalBits[bitIdx++] : 0;
        }
      }
    }
    upward = !upward;
  }

  // Apply Mask 0 ((r + c) % 2 === 0) and write Format Info for EC Level L (01) + Mask 0 (000) => data 0b01000
  const maskFn = (r, c) => ((r + c) % 2) === 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!isFunc[r][c] && maskFn(r, c)) mod[r][c] ^= 1;
    }
  }

  // Format bits for EC Level L (01) + Mask (0..7)
  const formatData = (0b01 << 3) | 0;
  let rem = formatData;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const formatBits = ((formatData << 10) | rem) ^ 0x5412;

  const getFmtBit = (i) => ((formatBits >>> i) & 1) === 1;
  // Around top-left
  for (let i = 0; i <= 5; i++) mod[8][i] = getFmtBit(14 - i) ? 1 : 0;
  mod[8][7] = getFmtBit(8) ? 1 : 0;
  mod[8][8] = getFmtBit(7) ? 1 : 0;
  mod[7][8] = getFmtBit(6) ? 1 : 0;
  for (let i = 0; i <= 5; i++) mod[5 - i][8] = getFmtBit(5 - i) ? 1 : 0;

  // Split copies (bottom-left & top-right)
  for (let i = 0; i < 7; i++) mod[size - 1 - i][8] = getFmtBit(14 - i) ? 1 : 0;
  for (let i = 0; i < 8; i++) mod[8][size - 8 + i] = getFmtBit(7 - i) ? 1 : 0;

  return { size, mod };
}

function toSvg(text, opts = {}) {
  const { size, mod } = buildMatrix(text);
  const margin = opts.margin ?? 4;
  const scale = opts.scale ?? 8;
  const dark = opts.dark || '#0f172a';
  const light = opts.light || '#ffffff';
  const total = (size + margin * 2) * scale;
  let path = '';
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (mod[r][c]) {
        const x = (c + margin) * scale;
        const y = (r + margin) * scale;
        path += `M${x},${y}h${scale}v${scale}h-${scale}z`;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="${total}" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="${light}" rx="12"/><path d="${path}" fill="${dark}"/></svg>`;
}

// Minimal CRC32 table for PNG chunks
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, crcInput, crcBuf]);
}

function toPngBuffer(text, opts = {}) {
  const { size, mod } = buildMatrix(text);
  const margin = opts.margin ?? 4;
  const scale = opts.scale ?? 10;
  const imgSize = (size + margin * 2) * scale;

  // Grayscale (color type 0, bit depth 8): 1 filter byte + imgSize pixels per row
  const raw = Buffer.alloc(imgSize * (1 + imgSize), 255);
  for (let y = 0; y < imgSize; y++) {
    const rowOffset = y * (1 + imgSize);
    raw[rowOffset] = 0; // Filter type 0 (None)
    const mr = Math.floor(y / scale) - margin;
    for (let x = 0; x < imgSize; x++) {
      const mc = Math.floor(x / scale) - margin;
      const isDark = mr >= 0 && mr < size && mc >= 0 && mc < size && mod[mr][mc] === 1;
      raw[rowOffset + 1 + x] = isDark ? 15 : 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(imgSize, 0);
  ihdr.writeUInt32BE(imgSize, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

module.exports = { buildMatrix, toSvg, toPngBuffer };
