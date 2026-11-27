// png-squeeze: a lossless PNG compressor written from scratch for make.fun's
// png-squeeze-01-run-20261127 ("Squeeze screenshots into the smallest PNG").
//
// Pipeline per screenshot (1280x720 RGBA8):
//   1. Decode the input PNG with our own decoder (inflate via node:zlib, unfilter).
//   2. Analyse the image and screen several exact forms (palette / grey / grey+alpha /
//      RGB / RGBA, with a transparent-key form where legal) and per-row filter choices
//      (fixed, fewest-pairs and brute-force-by-real-zlib; minimum-sum too for palette
//      forms), weighed by zlib level 6, keeping the smallest.
//   3. Recompress the winner with zlib level 9 (two variants) and with our own
//      DEFLATE (lazy LZ77 hash-chain matching in zlib's style plus a pruned
//      optimal-parse DP over fixed-Huffman costs: match searches only at the
//      greedy parse's symbol starts, over a complete hash history; dynamic
//      Huffman with block splitting); the smaller stream wins. Our stream is
//      inflate-verified before use, so it can never produce an invalid file.
//      The pruning keeps the whole 8-image set far inside the 60 s wall budget
//      (about 11 s on the build machine) at a small size cost.
//   4. Encode the PNG ourselves (IHDR / PLTE / tRNS / IDAT / IEND only, CRC correct).
//
// Deterministic: no clock, no randomness, no environment-dependent choices; the same
// input bytes always produce the same output bytes. Plain JavaScript (no TypeScript
// syntax) so it runs under any Node 22 as `node /bot/main.ts`.

import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC-32 / Adler-32

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG decode (ours)

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode a PNG (bit depth 8, non-interlaced, colour types 0/2/3/4/6) to RGBA.
function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('file too short for a PNG');
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC mismatch');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!header || !ended || idat.length === 0) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else {
      throw new Error('bad filter type ' + ft);
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- PNG encode (ours)

function pngOf(chunks) {
  let size = 8;
  for (const entry of chunks) size += 12 + entry[1].length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = 8;
  for (const entry of chunks) {
    const type = entry[0];
    const data = entry[1];
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- PNG row filters

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    if (prev === null) {
      out.set(cur);
    } else {
      for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
    }
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// Sum of a filtered row's bytes read as signed (-128..127), absolute.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---------------------------------------------------------------- Image analysis

// The image's pixels as 32-bit words (a copy when its bytes do not start on a word boundary).
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

// Whether every pixel is opaque, whether every pixel is grey, and the colours when <= 256.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  // A colour as [r, g, b, a] whatever the platform's byte order: read back from the
  // bytes, never from the word.
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS instead of
// an alpha channel: every pixel opaque or that exact value at alpha 0, and no opaque
// pixel of the same value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// A palette's entries in the order a trial writes them: transparent ones first
// (by alpha), then by `order` ('count' or 'luminance').
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

// The palette form: { plte, trns, indices }.
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- Filtering

const BRUTE_CONTEXT = 6144;
const BRUTE_LEVEL = 4;
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });

// The fewest-distinct-pairs heuristic's cost: distinct pairs of neighbouring bytes.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// The raw data of an image of `samples` (height rows of width x bpp samples), each row
// behind its filter byte, by `choice`: a filter type (0..4) for every row, or 'minsum',
// 'pairs' or 'brute' (per row: the filter whose trial row compresses smallest with
// zlib level 4 after the 6 KiB written before it); the lower type on a tie.
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  if (raw === undefined) raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// The bytes a form's PLTE and tRNS chunks take in its file.
function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// Screen every form/filter choice with zlib level 6; return the best two candidates.
function screenForms(forms, width, height) {
  let best = null;
  let second = null;
  for (const form of forms) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, new Uint8Array(size));
      const bytes = deflateSync(data, SCREEN).length + chunks;
      const cand = { form, choice, data, bytes };
      if (best === null || bytes < best.bytes) {
        second = best;
        best = cand;
      } else if (second === null || bytes < second.bytes) {
        second = cand;
      }
    }
  }
  return { best, second };
}

// The forms to screen for an image.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3,
        bpp: 1,
        samples: p.indices,
        plte: p.plte,
        trns: p.trns,
        filters: order === 'count' ? [0] : [0, 'minsum'],
      });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 3, 4, 'pairs', 'brute'] });
  return forms;
}

// ---------------------------------------------------------------- DEFLATE tables (RFC 1951)

// Length codes 257..285: base length and extra bits.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// Distance codes 0..29: base distance and extra bits.
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// Code-length-code symbol order.
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Length symbol for a match length 3..258, and distance symbol for a distance 1..32768.
// (Length symbols reach 285, so this table must be 16-bit.)
const LEN_SYM_OF_LEN = (() => {
  const t = new Uint16Array(259);
  for (let len = 3; len <= 258; len++) {
    let s = 0;
    while (s < 28 && LEN_BASE[s + 1] <= len) s++;
    t[len] = 257 + s;
  }
  return t;
})();
// The minimum length of each length symbol (LEN_BASE itself).
const LEN_MIN = LEN_BASE;
const DIST_SYM_OF_DIST = (() => {
  const t = new Uint8Array(32769);
  for (let d = 1; d <= 32768; d++) {
    let s = 0;
    while (s < 29 && DIST_BASE[s + 1] <= d) s++;
    t[d] = s;
  }
  return t;
})();

// Fixed-Huffman code lengths.
const FIXED_LIT_LEN = (() => {
  const t = new Uint8Array(288);
  for (let i = 0; i < 288; i++) t[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  return t;
})();
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// ---------------------------------------------------------------- Huffman codes (length-limited)

// Bit lengths (max `maxBits`) for symbols with the given frequencies. The tree is built
// by repeatedly combining the two least frequent nodes; over-long codes are fixed by
// zlib's overflow redistribution, then the shortest lengths go to the most frequent
// symbols. Deterministic: every tie breaks by symbol order.
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Uint8Array(n);
  let nz = 0;
  let only = -1;
  for (let i = 0; i < n; i++) {
    if (freq[i] > 0) {
      nz++;
      only = i;
    }
  }
  if (nz === 0) return len;
  if (nz === 1) {
    len[only] = 1;
    return len;
  }
  // Nodes: leaves 0..n-1 (freq>0 only), then internal nodes appended.
  const nodeFreq = [];
  const nodeLeft = [];
  const nodeRight = [];
  const nodeSym = [];
  for (let i = 0; i < n; i++) {
    if (freq[i] > 0) {
      nodeFreq.push(freq[i]);
      nodeLeft.push(-1);
      nodeRight.push(-1);
      nodeSym.push(i);
    }
  }
  const active = nodeFreq.map((_, i) => i);
  // Repeatedly combine the two smallest (ties: the lower node index first).
  while (active.length > 1) {
    let m1 = -1;
    let m2 = -1;
    for (let k = 0; k < active.length; k++) {
      const a = active[k];
      if (m1 === -1 || nodeFreq[a] < nodeFreq[m1] || (nodeFreq[a] === nodeFreq[m1] && a < m1)) {
        m2 = m1;
        m1 = a;
      } else if (m2 === -1 || nodeFreq[a] < nodeFreq[m2] || (nodeFreq[a] === nodeFreq[m2] && a < m2)) {
        m2 = a;
      }
    }
    const ni = nodeFreq.length;
    nodeFreq.push(nodeFreq[m1] + nodeFreq[m2]);
    nodeLeft.push(m1);
    nodeRight.push(m2);
    nodeSym.push(-1);
    active.splice(active.indexOf(m1), 1);
    active.splice(active.indexOf(m2), 1);
    active.push(ni);
  }
  const root = active[0];
  // Depths from the tree (a depth can exceed 255 for many symbols: 16-bit).
  const depth = new Uint16Array(nodeFreq.length);
  const stack = [root];
  while (stack.length > 0) {
    const nd = stack.pop();
    const l = nodeLeft[nd];
    const r = nodeRight[nd];
    if (l !== -1) {
      depth[l] = depth[nd] + 1;
      depth[r] = depth[nd] + 1;
      stack.push(l);
      stack.push(r);
    }
  }
  // Clamp over-long codes.
  const blCount = new Uint16Array(maxBits + 1);
  for (let i = 0; i < nodeSym.length; i++) {
    if (nodeSym[i] < 0) continue;
    let d = depth[i];
    if (d > maxBits) d = maxBits;
    blCount[d]++;
  }
  // Clamping oversubscribes the code (Kraft > 1). Repair it exactly: each step moves
  // one code down a level and one clamped code up, lowering Kraft by 2^-maxBits.
  // (The textbook "overflow -= 2" loop is wrong when the overflow count is odd: it
  // removes only half the excess and leaves an invalid, oversubscribed code.)
  let kraft = 0;
  for (let b = 1; b <= maxBits; b++) kraft += blCount[b] << (maxBits - b);
  const target = 1 << maxBits;
  while (kraft > target) {
    let bits = maxBits - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    if (bits === 0) break; // unreachable while Kraft > 1; guard against a loop
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    kraft -= 1;
  }
  // Assign the shortest lengths to the most frequent symbols.
  const order = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) order.push(i);
  order.sort((a, b) => freq[b] - freq[a] || a - b);
  let at = 0;
  for (let b = 1; b <= maxBits; b++) {
    for (let k = 0; k < blCount[b]; k++) len[order[at++]] = b;
  }
  return len;
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

// Canonical codes for bit lengths, plus the bit-reversed codes DEFLATE writes.
function canonicalCodes(len) {
  let maxBits = 0;
  for (let i = 0; i < len.length; i++) if (len[i] > maxBits) maxBits = len[i];
  const blCount = new Uint16Array(maxBits + 1);
  for (let i = 0; i < len.length; i++) if (len[i] > 0) blCount[len[i]]++;
  const nextCode = new Uint16Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint16Array(len.length);
  const rev = new Uint16Array(len.length);
  for (let s = 0; s < len.length; s++) {
    if (len[s] > 0) {
      codes[s] = nextCode[len[s]]++;
      rev[s] = reverseBits(codes[s], len[s]);
    }
  }
  return { codes, rev };
}

// ---------------------------------------------------------------- Bit writer

class BitWriter {
  constructor(cap) {
    this.buf = new Uint8Array(cap);
    this.at = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  emit(b) {
    if (this.at >= this.buf.length) {
      const nb = new Uint8Array(this.buf.length * 2 + 1024);
      nb.set(this.buf);
      this.buf = nb;
    }
    this.buf[this.at++] = b;
  }
  bits(v, n) {
    this.bitBuf |= v << this.bitCnt;
    this.bitCnt += n;
    while (this.bitCnt >= 8) {
      this.emit(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  flush() {
    if (this.bitCnt > 0) {
      this.emit(this.bitBuf & 0xff);
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
}

// ---------------------------------------------------------------- LZ77 optimal-ish parse

// Cost tables for one pass: litCost[s] for literal/length symbols (0..287), and the
// per-length / per-distance match costs (code length + extra bits).
function costTables(litLen, distLen) {
  const litCost = new Uint8Array(288);
  for (let i = 0; i < 288; i++) litCost[i] = litLen[i] > 0 ? litLen[i] : 15;
  const lenPart = new Uint16Array(259);
  for (let l = 3; l <= 258; l++) {
    const s = LEN_SYM_OF_LEN[l];
    lenPart[l] = litCost[s] + LEN_EXTRA[s - 257];
  }
  const distPart = new Uint16Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const s = DIST_SYM_OF_DIST[d];
    distPart[d] = (distLen[s] > 0 ? distLen[s] : 15) + DIST_EXTRA[s];
  }
  return { litCost, lenPart, distPart };
}

const _match = new Int32Array(2);

// Longest match at pos (maxLen bytes), searching at most `limit` chain links, stopping
// early at a match of `niceLen` bytes. Returns via _match: [length, distance].
function findMatch(data, pos, maxLen, limit, head, prev, niceLen) {
  let best = 0;
  let bestDist = 0;
  const h = ((data[pos] << 10) ^ (data[pos + 1] << 5) ^ data[pos + 2]) & 0x7fff;
  let c = head[h];
  let steps = 0;
  while (c >= 0 && c < pos && pos - c <= 32768 && steps < limit) {
    steps++;
    if (best < maxLen && data[c + best] === data[pos + best]) {
      let l = 0;
      while (l < maxLen && data[c + l] === data[pos + l]) l++;
      if (l > best) {
        best = l;
        bestDist = pos - c;
        if (l >= niceLen) break;
      }
    }
    c = prev[c & 32767];
  }
  _match[0] = best;
  _match[1] = bestDist;
}

// Parse `data` into symbols with lazy matching in zlib's style: a match is taken
// unless it costs more than the literals it covers (fixed-Huffman costs), and a
// literal is preferred when the next position's match is longer. Returns
// { sym, dist, len, m, litFreq, distFreq } where sym holds literal bytes (0..255) or
// length symbols (257..285), dist holds distances (0 for literals) and len the match
// lengths (0 for literals).
function lzParse(data, litCost, lenPart, distPart, chainLimit) {
  const n = data.length;
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(32768);
  const sym = new Uint16Array(n + 1);
  const dist = new Uint16Array(n + 1);
  const lenArr = new Uint16Array(n + 1);
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  let m = 0;
  const insert = (p) => {
    const h = ((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & 0x7fff;
    prev[p & 32767] = head[h];
    head[h] = p;
  };
  let pos = 0;
  while (pos < n) {
    if (pos + 2 >= n) {
      while (pos < n) {
        sym[m] = data[pos];
        dist[m] = 0;
        litFreq[data[pos]]++;
        m++;
        pos++;
      }
      break;
    }
    const maxLen = Math.min(258, n - pos);
    findMatch(data, pos, maxLen, chainLimit, head, prev, 128);
    let len = _match[0];
    let d = _match[1];
    if (len >= 3) {
      // Reject a match that costs more than the literals it covers (fixed costs).
      const cm = lenPart[len] + distPart[d];
      let cl = 0;
      for (let k = 0; k < len; k++) {
        cl += litCost[data[pos + k]];
        if (cl > cm) break;
      }
      if (cm >= cl) len = 0;
    }
    if (len >= 3 && len < 32) {
      // Lazy (zlib-style): defer when the next position's match is longer.
      const maxLen2 = Math.min(258, n - pos - 1);
      findMatch(data, pos + 1, maxLen2, chainLimit, head, prev, 128);
      if (_match[0] > len) {
        sym[m] = data[pos];
        dist[m] = 0;
        litFreq[data[pos]]++;
        m++;
        insert(pos);
        pos++;
        continue;
      }
    }
    if (len >= 3) {
      const ls = LEN_SYM_OF_LEN[len];
      sym[m] = ls;
      dist[m] = d;
      lenArr[m] = len;
      litFreq[ls]++;
      distFreq[DIST_SYM_OF_DIST[d]]++;
      m++;
      const end = pos + len;
      for (let p = pos; p < end; p++) if (p + 2 < n) insert(p);
      pos = end;
    } else {
      sym[m] = data[pos];
      dist[m] = 0;
      lenArr[m] = 0;
      litFreq[data[pos]]++;
      m++;
      insert(pos);
      pos++;
    }
  }
  litFreq[256]++;
  return { sym, dist, len: lenArr, m, litFreq, distFreq };
}

// Optimal-parse DP (zopfli-style, one pass): the cheapest way to cover the data
// (literal or match) under the given bit costs. Every position is visited and
// hashed, so match history is complete, but match searches run only at positions
// the caller marks allowed (the greedy parse's symbol starts), which keeps the
// pass fast; only lengths at length-symbol
// boundaries (plus the longest match) are relaxed, since a longer length inside a
// symbol's range costs the same bits. Returns symbols in the same format as
// lzParse. Deterministic: no clock, no randomness.
function dpParse(data, litCost, lenPart, distPart, chainLimit, allowed) {
  const n = data.length;
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(32768);
  const INF = 1000000000;
  const costs = new Int32Array(n + 1).fill(INF);
  const prevPos = new Int32Array(n + 1);
  const prevLen = new Uint16Array(n + 1);
  const prevDist = new Uint16Array(n + 1);
  costs[0] = 0;
  for (let pos = 0; pos < n; pos++) {
    const c = costs[pos];
    // Literal.
    const lc = c + litCost[data[pos]];
    if (lc < costs[pos + 1]) {
      costs[pos + 1] = lc;
      prevPos[pos + 1] = pos;
      prevLen[pos + 1] = 0;
    }
    if (pos + 2 < n && (allowed === null || allowed[pos] === 1)) {
      const maxLen = Math.min(258, n - pos);
      findMatch(data, pos, maxLen, chainLimit, head, prev, 128);
      const len = _match[0];
      const d = _match[1];
      if (len >= 3) {
        // Candidate lengths: the minimum of each length symbol up to len, plus len.
        let lastMin = -1;
        for (let k = 0; k < 29; k++) {
          const L = LEN_MIN[k];
          if (L > len) break;
          lastMin = L;
          const nc = c + lenPart[L] + distPart[d];
          if (nc < costs[pos + L]) {
            costs[pos + L] = nc;
            prevPos[pos + L] = pos;
            prevLen[pos + L] = L;
            prevDist[pos + L] = d;
          }
        }
        if (len !== lastMin) {
          const nc = c + lenPart[len] + distPart[d];
          if (nc < costs[pos + len]) {
            costs[pos + len] = nc;
            prevPos[pos + len] = pos;
            prevLen[pos + len] = len;
            prevDist[pos + len] = d;
          }
        }
      }
    }
    if (pos + 2 < n) {
      // Insert pos for future matches (every position, even ones the DP skips).
      const h = ((data[pos] << 10) ^ (data[pos + 1] << 5) ^ data[pos + 2]) & 0x7fff;
      prev[pos & 32767] = head[h];
      head[h] = pos;
    }
  }
  // Reconstruct the symbol stream by walking back from n.
  const sym = new Uint16Array(n + 1);
  const dist = new Uint16Array(n + 1);
  const lenArr = new Uint16Array(n + 1);
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  const rev = [];
  let at = n;
  while (at > 0) {
    const from = prevPos[at];
    rev.push([from, prevLen[at], prevDist[at]]);
    at = from;
  }
  rev.reverse();
  let m = 0;
  for (let i = 0; i < rev.length; i++) {
    const from = rev[i][0];
    const L = rev[i][1];
    const D = rev[i][2];
    if (L === 0) {
      sym[m] = data[from];
      dist[m] = 0;
      lenArr[m] = 0;
      litFreq[data[from]]++;
    } else {
      const ls = LEN_SYM_OF_LEN[L];
      sym[m] = ls;
      dist[m] = D;
      lenArr[m] = L;
      litFreq[ls]++;
      distFreq[DIST_SYM_OF_DIST[D]]++;
    }
    m++;
  }
  litFreq[256]++;
  return { sym, dist, len: lenArr, m, litFreq, distFreq };
}

// ---------------------------------------------------------------- Dynamic block planning

// RLE-encode the lit/dist code lengths (HLIT+HDIST values) for a dynamic header.
function rleLengths(lengths, count) {
  const syms = [];
  const extras = [];
  const freq = new Uint32Array(19);
  const push = (s, e) => {
    syms.push(s);
    extras.push(e);
    freq[s]++;
  };
  let i = 0;
  while (i < count) {
    const v = lengths[i];
    let run = 1;
    while (i + run < count && lengths[i + run] === v) run++;
    if (v === 0) {
      while (run >= 11) {
        const t = Math.min(run, 138);
        push(18, t - 11);
        run -= t;
        i += t;
      }
      if (run >= 3) {
        push(17, run - 3);
        i += run;
        run = 0;
      }
      while (run > 0) {
        push(0, 0);
        run--;
        i++;
      }
    } else {
      push(v, 0);
      i++;
      run--;
      while (run >= 3) {
        const t = Math.min(run, 6);
        push(16, t - 3);
        run -= t;
        i += t;
      }
      while (run > 0) {
        push(v, 0);
        run--;
        i++;
      }
    }
  }
  return { syms, extras, freq };
}

// Build one dynamic block's tables for symbols [from, to): returns its bit cost and
// everything needed to write it. `litLen`/`distLen` are the block's own lengths.
function planDynamicBlock(sym, dist, from, to) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  let maxLit = 256;
  let maxDist = 0;
  for (let i = from; i < to; i++) {
    const s = sym[i];
    litFreq[s]++;
    if (s > maxLit) maxLit = s;
    if (dist[i] !== 0) {
      const ds = DIST_SYM_OF_DIST[dist[i]];
      distFreq[ds]++;
      if (ds > maxDist) maxDist = ds;
    }
  }
  litFreq[256]++;
  const litLen = buildLengths(litFreq, 15);
  const distLen = buildLengths(distFreq, 15);
  // A distance code needs at least two codes: with none (no matches in this block)
  // or one, emit a dummy length-1 code so the code is complete.
  let distNz = 0;
  for (let i = 0; i < 30; i++) if (distLen[i] > 0) distNz++;
  if (distNz === 0) {
    distLen[0] = 1;
    distLen[1] = 1;
    if (maxDist < 1) maxDist = 1;
  } else if (distNz === 1) {
    for (let i = 0; i < 30; i++) {
      if (distLen[i] === 0) {
        distLen[i] = 1;
        if (i > maxDist) maxDist = i;
        break;
      }
    }
  }
  const hlit = maxLit + 1;
  const hdist = maxDist + 1;
  const lengths = new Uint8Array(hlit + hdist);
  lengths.set(litLen.subarray(0, hlit), 0);
  lengths.set(distLen.subarray(0, hdist), hlit);
  const rle = rleLengths(lengths, hlit + hdist);
  const clLen = buildLengths(rle.freq, 7);
  // A code-length code needs at least two symbols: add a dummy length-1 code.
  let clNz = 0;
  for (let i = 0; i < 19; i++) if (clLen[i] > 0) clNz++;
  if (clNz === 1) {
    for (let i = 0; i < 19; i++) {
      if (clLen[i] === 0) {
        clLen[i] = 1;
        break;
      }
    }
  }
  let hclen = 4;
  for (let i = 0; i < 19; i++) if (clLen[CL_ORDER[i]] > 0 && i + 1 > hclen) hclen = i + 1;
  const cl = canonicalCodes(clLen);
  // Exact header bits.
  let bits = 3 + 5 + 5 + 4 + 3 * hclen;
  for (let k = 0; k < rle.syms.length; k++) {
    const s = rle.syms[k];
    bits += clLen[s] + (s === 16 ? 2 : s === 17 ? 3 : s === 18 ? 7 : 0);
  }
  // Data bits.
  for (let i = from; i < to; i++) {
    const s = sym[i];
    bits += litLen[s];
    if (dist[i] !== 0) {
      const ds = DIST_SYM_OF_DIST[dist[i]];
      bits += distLen[ds] + DIST_EXTRA[ds];
      if (s >= 257) bits += LEN_EXTRA[s - 257];
    }
  }
  bits += litLen[256];
  return { bits, litLen, distLen, lit: canonicalCodes(litLen), dist: canonicalCodes(distLen), cl, clLen, hlit, hdist, hclen, rle };
}

// Bit cost of symbols [from, to) as one fixed-Huffman block (plus end block).
function fixedBlockBits(sym, dist, from, to) {
  let bits = 3;
  for (let i = from; i < to; i++) {
    const s = sym[i];
    bits += FIXED_LIT_LEN[s];
    if (dist[i] !== 0) {
      const ds = DIST_SYM_OF_DIST[dist[i]];
      bits += 5 + DIST_EXTRA[ds];
      if (s >= 257) bits += LEN_EXTRA[s - 257];
    }
  }
  bits += FIXED_LIT_LEN[256];
  return bits;
}

// Choose the block layout: dynamic 1/2/4 blocks or fixed 1 block, by exact bit cost.
function planBlocks(sym, dist, m) {
  const whole = planDynamicBlock(sym, dist, 0, m);
  let best = { kind: 'dynamic', blocks: [{ from: 0, to: m, plan: whole }], bits: whole.bits };
  const fixed = fixedBlockBits(sym, dist, 0, m);
  if (fixed < best.bits) best = { kind: 'fixed', blocks: [{ from: 0, to: m }], bits: fixed };
  for (const parts of [2, 4, 8, 16]) {
    const blocks = [];
    let bits = 0;
    let ok = true;
    for (let k = 0; k < parts; k++) {
      const from = Math.floor((m * k) / parts);
      const to = Math.floor((m * (k + 1)) / parts);
      if (to <= from) {
        ok = false;
        break;
      }
      const plan = planDynamicBlock(sym, dist, from, to);
      blocks.push({ from, to, plan });
      bits += plan.bits;
    }
    if (ok && bits < best.bits) best = { kind: 'dynamic', blocks, bits };
  }
  return best;
}

// Write one dynamic block's header and data.
function writeDynamicBlock(w, sym, dist, lenArr, blk, isLast) {
  const p = blk.plan;
  w.bits(isLast ? 1 : 0, 1);
  w.bits(2, 2);
  w.bits(p.hlit - 257, 5);
  w.bits(p.hdist - 1, 5);
  w.bits(p.hclen - 4, 4);
  for (let i = 0; i < p.hclen; i++) w.bits(p.clLen[CL_ORDER[i]], 3);
  for (let k = 0; k < p.rle.syms.length; k++) {
    const s = p.rle.syms[k];
    w.bits(p.cl.rev[s], p.clLen[s]);
    if (s === 16) w.bits(p.rle.extras[k], 2);
    else if (s === 17) w.bits(p.rle.extras[k], 3);
    else if (s === 18) w.bits(p.rle.extras[k], 7);
  }
  for (let i = blk.from; i < blk.to; i++) {
    const s = sym[i];
    w.bits(p.lit.rev[s], p.litLen[s]);
    if (dist[i] !== 0) {
      const ds = DIST_SYM_OF_DIST[dist[i]];
      if (s >= 257) w.bits(lenArr[i] - LEN_BASE[s - 257], LEN_EXTRA[s - 257]);
      w.bits(p.dist.rev[ds], p.distLen[ds]);
      w.bits(dist[i] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.bits(p.lit.rev[256], p.litLen[256]);
}

// Write one fixed-Huffman block.
function writeFixedBlock(w, sym, dist, lenArr, from, to, isLast) {
  w.bits(isLast ? 1 : 0, 1);
  w.bits(1, 2);
  const lit = canonicalCodes(FIXED_LIT_LEN);
  const dst = canonicalCodes(FIXED_DIST_LEN);
  for (let i = from; i < to; i++) {
    const s = sym[i];
    w.bits(lit.rev[s], FIXED_LIT_LEN[s]);
    if (dist[i] !== 0) {
      const ds = DIST_SYM_OF_DIST[dist[i]];
      if (s >= 257) w.bits(lenArr[i] - LEN_BASE[s - 257], LEN_EXTRA[s - 257]);
      w.bits(dst.rev[ds], 5);
      w.bits(dist[i] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.bits(lit.rev[256], FIXED_LIT_LEN[256]);
}

// Our own DEFLATE stream (a zlib stream) for `data`, or null on any failure.
// One parse with fixed-Huffman costs, then the best block layout.
function myDeflate(data) {
  try {
    const t = costTables(FIXED_LIT_LEN, FIXED_DIST_LEN);
    // Greedy lazy parse and optimal-parse DP; keep whichever plans smaller (the
    // analytic bit count is exact for the stream we will write).
    const g = lzParse(data, t.litCost, t.lenPart, t.distPart, 512);
    const planG = planBlocks(g.sym, g.dist, g.m);
    // Pruned DP: match searches only where the greedy parse starts a symbol
    // (match starts and literal positions) — the DP still walks every position
    // and hashes every position, so its history is complete.
    const allowed = new Uint8Array(data.length);
    {
      let p = 0;
      for (let k = 0; k < g.m; k++) {
        allowed[p] = 1;
        p += g.len[k] > 0 ? g.len[k] : 1;
      }
    }
    const d = dpParse(data, t.litCost, t.lenPart, t.distPart, 256, allowed);
    const planD = planBlocks(d.sym, d.dist, d.m);
    const useD = planD.bits < planG.bits;
    const p = useD ? d : g;
    const plan = useD ? planD : planG;
    const w = new BitWriter(data.length + 1024);
    if (plan.kind === 'fixed') {
      writeFixedBlock(w, p.sym, p.dist, p.len, 0, p.m, true);
    } else {
      for (let k = 0; k < plan.blocks.length; k++) {
        writeDynamicBlock(w, p.sym, p.dist, p.len, plan.blocks[k], k === plan.blocks.length - 1);
      }
    }
    w.flush();
    const deflated = w.buf.subarray(0, w.at);
    const out = new Uint8Array(deflated.length + 6);
    out[0] = 0x78;
    out[1] = 0xda;
    out.set(deflated, 2);
    const a = adler32(data);
    out[out.length - 4] = (a >>> 24) & 0xff;
    out[out.length - 3] = (a >>> 16) & 0xff;
    out[out.length - 2] = (a >>> 8) & 0xff;
    out[out.length - 1] = a & 0xff;
    return Buffer.from(out);
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------- Final compression

// zlib-only final compression (no own deflate): used for the runner-up form, whose
// own-deflate gain cannot overturn the winner once zlib already trails it.
function finalCompressZlib(data) {
  let best = deflateSync(data, { level: 9, memLevel: 8 });
  for (const opts of [
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  ]) {
    const z = deflateSync(data, opts);
    if (z.length < best.length) best = z;
  }
  return best;
}

// The smallest IDAT stream for filtered `data`: zlib level 9 (memLevel 8 default
// strategy, memLevel 9 filtered strategy) and our own deflate. Our stream is
// inflate-verified before it is trusted.
function finalCompress(data) {
  let best = deflateSync(data, { level: 9, memLevel: 8 });
  for (const opts of [
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  ]) {
    const z = deflateSync(data, opts);
    if (z.length < best.length) best = z;
  }
  const mine = myDeflate(data);
  if (mine !== null && mine.length < best.length) {
    try {
      const back = inflateSync(mine);
      if (back.length === data.length && Buffer.from(back).equals(Buffer.from(data))) best = mine;
    } catch (e) {
      // fall through with zlib's stream
    }
  }
  return best;
}

// ---------------------------------------------------------------- Per-image pipeline

function compressImage(rgba, width, height) {
  const { best, second } = screenForms(formsOf(rgba), width, height);
  let idat = finalCompress(best.data);
  let form = best.form;
  if (second !== null && second.form !== best.form) {
    // A different form may win under level 9 / our deflate: try it too, cheaply
    // (zlib only — its own-deflate gain cannot overturn the winner's lead here).
    const alt = finalCompressZlib(second.data);
    if (alt.length + chunkBytes(second.form) < idat.length + chunkBytes(form)) {
      idat = alt;
      form = second.form;
    }
  }
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', new Uint8Array(idat)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- Main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), compressImage(image.rgba, image.width, image.height));
}
