# png-squeeze-01 — lossless PNG compressor

[![bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/malik2112/png-squeeze-01-run-20261127-malik2112/rank.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/malik2112/png-squeeze-01-run-20261127-malik2112/reward.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)

A lossless PNG compressor for the make.fun competition
**png-squeeze-01-run-20261127** ("Squeeze screenshots into the smallest PNG"),
entered as **@malik2112**. Single file, zero dependencies, no network, no install:
plain JavaScript in `main.ts` (runs under any Node 22 as `node /bot/main.ts`).

It reads `/input/<id>/image.png` (or `$MAKEFUN_INPUT_DIR/<id>/image.png` locally)
and writes the recompressed PNG to `/output/<id>/image.png`
(`$MAKEFUN_OUTPUT_DIR`). Output is byte-for-byte lossless, including the RGB
values of fully transparent (alpha 0) pixels, and two runs are byte-identical
(no clock, no randomness anywhere).

## How it works

1. **Decode** the input PNG itself (inflate via `node:zlib`, unfilter, all colour
   types 0/2/3/4/6).
2. **Analyse** the pixels and build every legal colour form: palette (type 3 +
   `tRNS`) when there are ≤ 256 colours, grey (type 0) when R = G = B, RGB
   (type 2) when alpha is all 255, grey+alpha (type 4), RGBA (type 6), plus a
   `tRNS`-key form when only one transparent colour exists.
3. **Filter** each form per scanline (None/Sub/Up/Average/Paeth, plus
   minimum-sum, fewest-distinct-pairs and per-row brute-force choices) and
   **screen** every candidate with real zlib level 6, keeping the best two.
4. **Recompress** the winner with zlib level 9 (two memLevels, default and
   filtered strategies) and with its own optimal-parse DEFLATE: a lazy LZ77
   hash-chain parse in zlib's style plus a one-pass optimal-parse DP over
   fixed-Huffman costs, dynamic Huffman with block splitting. The smaller
   stream wins; the own stream is inflate-verified before use, so it can never
   produce an invalid file.
5. **Encode** the PNG itself (only IHDR/PLTE/tRNS/IDAT/IEND chunks, correct CRC,
   bit depth 8, non-interlaced).

## Run it

```sh
MAKEFUN_INPUT_DIR=<input-dir> MAKEFUN_OUTPUT_DIR=<output-dir> node main.ts
```

Node 22 or newer. No `npm install`, no network access.

## Practice-set result

| instance | bytes | points |
|----------|------:|-------:|
| i001 | 12,496 | 718.37 |
| i002 | 50,550 | 721.30 |
| i003 | 103,025 | 696.74 |
| i004 | 101,887 | 718.75 |
| i005 | 16,552 | 742.25 |
| i006 | 177,683 | 694.05 |
| i007 | 60,890 | 701.87 |
| i008 | 24,897 | 714.16 |

**Total: 713,436** (8/8 exact, passed = 1), versus the fixed-Paeth baseline
420,399. Wall time ~41 s for the 8-image practice set (limit 60 s); two runs
are byte-identical.
