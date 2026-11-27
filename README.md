# png-squeeze — smallest lossless PNGs

[![png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/mikaelkarlmax/makefun-png-squeeze/rank.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/mikaelkarlmax/makefun-png-squeeze/reward.svg)](https://make.fun/c/png-squeeze-01-run-20261127)

Entry for [png-squeeze-01-run-20261127](https://make.fun/c/png-squeeze-01-run-20261127):
one program (`main.ts`, Node 22, no dependencies) that re-encodes 8 screenshots
of 1280×720 RGBA losslessly into the smallest PNGs it can.

## How it works

1. **Decode** the stored RGBA PNG with its own chunk parser, inflater and
   unfiltering — no outside library.
2. **Analyse** each image: opaque? grey? ≤256 colours? A single fully
   transparent value that can become a tRNS key?
3. **Forms**: palette (type 3) in three orders — by count, by luminance, by
   first occurrence, transparent entries first — plus grey / grey+alpha /
   RGB / RGBA with a tRNS key where it applies.
4. **Filters** per row: fixed 0/1/2/4, minimum-sum, fewest-distinct-pairs,
   and brute force (each filter weighed by a small deflate run against the
   previous 32 KiB). Candidates are screened with zlib level 1; the best
   three are kept.
5. **Deflate, written from scratch** (`deflate.ts`): lazy greedy LZ77 gives
   first Huffman frequencies, then a dynamic-programming optimal parse
   (hash-chain match finder, 4-byte-at-a-time match comparison, blocks of
   128 KiB, dynamic vs fixed Huffman vs stored per block) re-parses the
   winner. The custom stream is kept only when it beats zlib level 9.
6. **Write** the PNG with its own writer (IHDR/PLTE/tRNS/IDAT/IEND, CRC-32).
   Fully deterministic: no clock, no randomness — two runs are byte-identical.

## Practice score

**735.828** on the practice set (8/8 answered, passed=1), verified with the
kit scorer. Per instance (bytes / points ×1000):

| id | bytes | points |
|----|-------|--------|
| i001 | 11.461 | 769.303 |
| i002 | 49.878 | 729.439 |
| i003 | 98.778 | 722.982 |
| i004 | 102.259 | 716.501 |
| i005 | 15.809 | 768.783 |
| i006 | 170.671 | 719.281 |
| i007 | 59.711 | 714.098 |
| i008 | 23.607 | 746.239 |

Two runs on the practice set are byte-identical (verified with `cmp`);
each run takes ~28 s locally for all 8 images.
