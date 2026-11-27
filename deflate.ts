// deflate.ts — a from-scratch DEFLATE compressor (zlib stream out).
//
// Written for png-squeeze: no dependencies, no clock, no randomness, fully
// deterministic. Strategy per block (128 KiB): a lazy greedy LZ77 parse gives
// first symbol frequencies, a Huffman table is built from them, then a
// dynamic-programming optimal parse (costs from that table) re-parses the
// block, and the cheaper of dynamic-Huffman / fixed-Huffman / stored wins.
// A hash chain (bounded, most-recent first) finds matches; match lengths are
// compared four bytes at a time through shifted word views.

export const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
export const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
export const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
export const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_SYM_OF_LEN: Int16Array = (() => {
  const t = new Int16Array(259);
  for (let s = 0; s < 29; s++) {
    const span = 1 << LEN_EXTRA[s];
    for (let k = 0; k < span; k++) {
      const len = LEN_BASE[s] + k;
      if (len <= 258) t[len] = s;
    }
  }
  return t;
})();

const DIST_SYM_OF_DIST: Int16Array = (() => {
  const t = new Int16Array(32769);
  for (let s = 0; s < 30; s++) {
    const span = 1 << DIST_EXTRA[s];
    for (let k = 0; k < span; k++) {
      const d = DIST_BASE[s] + k;
      if (d <= 32768) t[d] = s;
    }
  }
  return t;
})();

// CRC-32 (ISO 3309, PNG's) of bytes[start, end).
const CRC_TABLE: Int32Array = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

export function crc32(bytes: Uint8Array, start: number = 0, end: number = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// Adler-32 (zlib's) of bytes.
export function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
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

// ---- Huffman code lengths -------------------------------------------------

export function buildLengths(freq: Uint32Array, maxBits: number): Uint8Array {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lens;
  if (syms.length === 1) {
    lens[syms[0]] = 1;
    return lens;
  }
  const m = syms.length;
  const cap = 2 * m;
  const nodeFreq = new Float64Array(cap);
  const nodeLeft = new Int32Array(cap).fill(-1);
  const nodeRight = new Int32Array(cap).fill(-1);
  const nodeSym = new Int32Array(cap).fill(-1);
  for (let i = 0; i < m; i++) {
    nodeFreq[i] = freq[syms[i]];
    nodeSym[i] = syms[i];
  }
  const heap: number[] = [];
  const less = (a: number, b: number): boolean =>
    nodeFreq[a] < nodeFreq[b] || (nodeFreq[a] === nodeFreq[b] && a < b);
  const push = (v: number): void => {
    heap.push(v);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i], heap[p])) break;
      const t = heap[i];
      heap[i] = heap[p];
      heap[p] = t;
      i = p;
    }
  };
  const pop = (): number => {
    const top = heap[0];
    const last = heap.pop() as number;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let s = i;
        if (l < heap.length && less(heap[l], heap[s])) s = l;
        if (r < heap.length && less(heap[r], heap[s])) s = r;
        if (s === i) break;
        const t = heap[i];
        heap[i] = heap[s];
        heap[s] = t;
        i = s;
      }
    }
    return top;
  };
  for (let i = 0; i < m; i++) push(i);
  let next = m;
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    nodeLeft[next] = a;
    nodeRight[next] = b;
    nodeFreq[next] = nodeFreq[a] + nodeFreq[b];
    push(next);
    next++;
  }
  const root = heap[0];
  const nodeDepth = new Int32Array(cap);
  const stack: number[] = [root];
  const depStack: number[] = [0];
  while (stack.length > 0) {
    const nd = stack.pop() as number;
    const dep = depStack.pop() as number;
    nodeDepth[nd] = dep;
    if (nodeSym[nd] >= 0) {
      lens[nodeSym[nd]] = dep;
      continue;
    }
    stack.push(nodeLeft[nd]);
    depStack.push(dep + 1);
    stack.push(nodeRight[nd]);
    depStack.push(dep + 1);
  }
  let maxDepth = 0;
  for (const s of syms) if (lens[s] > maxDepth) maxDepth = lens[s];
  if (maxDepth > maxBits) {
    const blCount = new Int32Array(maxBits + 1);
    // zlib's overflow counts every node (leaf or internal) deeper than the
    // limit, not just the leaves: that is what makes the fix-up below land
    // the Kraft sum exactly on 1.
    let overflow = 0;
    for (let nd = 0; nd < next; nd++) if (nodeDepth[nd] > maxBits) overflow++;
    for (const s of syms) {
      const d = lens[s];
      if (d > maxBits) blCount[maxBits]++;
      else blCount[d]++;
    }
    while (overflow > 0) {
      let bits = maxBits - 1;
      while (blCount[bits] === 0) bits--;
      blCount[bits] -= 1;
      blCount[bits + 1] += 2;
      blCount[maxBits] -= 1;
      overflow -= 2;
    }
    const order = syms.slice().sort((a, b) => freq[b] - freq[a] || a - b);
    let k = 0;
    for (let len = 1; len <= maxBits; len++) {
      for (let j = 0; j < blCount[len]; j++) lens[order[k++]] = len;
    }
  }
  return lens;
}

// DEFLATE packs Huffman codes most-significant bit first, while the other
// fields are least-significant bit first: reverse a code before writing it.
function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

function canonicalCodes(lens: Uint8Array): Uint32Array {
  let maxLen = 0;
  for (let i = 0; i < lens.length; i++) if (lens[i] > maxLen) maxLen = lens[i];
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < lens.length; i++) if (lens[i] > 0) blCount[lens[i]]++;
  const codes = new Uint32Array(lens.length);
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let len = 1; len <= maxLen; len++) {
    code = (code + blCount[len - 1]) << 1;
    nextCode[len] = code;
  }
  for (let i = 0; i < lens.length; i++) {
    if (lens[i] > 0) codes[i] = nextCode[lens[i]]++;
  }
  return codes;
}

function fixedLitLens(): Uint8Array {
  const l = new Uint8Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
}

function fixedDistLens(): Uint8Array {
  const l = new Uint8Array(30);
  l.fill(5);
  return l;
}

const FIXED_LIT = fixedLitLens();
const FIXED_DIST = fixedDistLens();

// ---- Bit writer -----------------------------------------------------------

function makeBitWriter(capacity: number): {
  writeBits: (v: number, n: number) => void;
  writeByte: (v: number) => void;
  writeBytes: (b: Uint8Array) => void;
  align: () => void;
  bitPos: () => number;
  bytes: () => Uint8Array;
} {
  let buf = new Uint8Array(Math.max(64, capacity));
  let pos = 0;
  let bitbuf = 0;
  let bitcnt = 0;
  const ensure = (n: number): void => {
    if (pos + n + 16 > buf.length) {
      const nb = new Uint8Array(Math.max(buf.length * 2, pos + n + 1024));
      nb.set(buf.subarray(0, pos));
      buf = nb;
    }
  };
  return {
    writeBits(v: number, n: number): void {
      ensure(4);
      bitbuf |= (v & ((1 << n) - 1)) << bitcnt;
      bitcnt += n;
      while (bitcnt >= 8) {
        buf[pos++] = bitbuf & 255;
        bitbuf >>>= 8;
        bitcnt -= 8;
      }
    },
    writeByte(v: number): void {
      ensure(1);
      buf[pos++] = v & 255;
    },
    writeBytes(b: Uint8Array): void {
      ensure(b.length);
      buf.set(b, pos);
      pos += b.length;
    },
    align(): void {
      if (bitcnt > 0) {
        ensure(1);
        buf[pos++] = bitbuf & 255;
        bitbuf = 0;
        bitcnt = 0;
      }
    },
    bitPos(): number {
      return pos * 8 + bitcnt;
    },
    bytes(): Uint8Array {
      return buf.subarray(0, pos);
    },
  };
}

type BitWriter = ReturnType<typeof makeBitWriter>;

// ---- Dynamic block header -------------------------------------------------

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface DynHeader {
  hlit: number;
  hdist: number;
  hclen: number;
  clLens: Uint8Array;
  clSyms: number[];
  clExtra: number[];
}

function dynamicHeader(litLens: Uint8Array, distLens: Uint8Array): DynHeader {
  let hlit = 288;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const total = hlit + hdist;
  const getLen = (i: number): number => (i < hlit ? litLens[i] : distLens[i - hlit]);
  const clSyms: number[] = [];
  const clExtra: number[] = [];
  let i = 0;
  while (i < total) {
    const len = getLen(i);
    let run = 1;
    while (i + run < total && getLen(i + run) === len) run++;
    if (len === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        clSyms.push(18);
        clExtra.push(take - 11);
        r -= take;
      }
      if (r >= 3) {
        clSyms.push(17);
        clExtra.push(r - 3);
        r = 0;
      }
      while (r > 0) {
        clSyms.push(0);
        clExtra.push(0);
        r--;
      }
    } else {
      clSyms.push(len);
      clExtra.push(0);
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        clSyms.push(16);
        clExtra.push(take - 3);
        r -= take;
      }
      while (r > 0) {
        clSyms.push(len);
        clExtra.push(0);
        r--;
      }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const s of clSyms) clFreq[s]++;
  const clLens = buildLengths(clFreq, 7);
  let used = 0;
  let onlySym = -1;
  for (let s = 0; s < 19; s++) {
    if (clLens[s] > 0) {
      used++;
      onlySym = s;
    }
  }
  if (used === 1) clLens[onlySym === 0 ? 1 : 0] = 1;
  if (used === 0) {
    clLens[0] = 1;
    clLens[1] = 1;
  }
  let hclen = 4;
  for (let k = 0; k < 19; k++) if (clLens[CL_ORDER[k]] > 0) hclen = k + 1;
  if (hclen < 4) hclen = 4;
  return { hlit, hdist, hclen, clLens, clSyms, clExtra };
}

function dynamicHeaderBits(h: DynHeader): number {
  let bits = 5 + 5 + 4 + 3 * h.hclen;
  for (let j = 0; j < h.clSyms.length; j++) {
    const s = h.clSyms[j];
    bits += h.clLens[s] + (s === 16 ? 2 : s === 17 ? 3 : s === 18 ? 7 : 0);
  }
  return bits;
}

function writeDynamicHeader(bw: BitWriter, h: DynHeader): void {
  bw.writeBits(h.hlit - 257, 5);
  bw.writeBits(h.hdist - 1, 5);
  bw.writeBits(h.hclen - 4, 4);
  for (let k = 0; k < h.hclen; k++) bw.writeBits(h.clLens[CL_ORDER[k]], 3);
  const clCodes = canonicalCodes(h.clLens);
  for (let j = 0; j < h.clSyms.length; j++) {
    const s = h.clSyms[j];
    bw.writeBits(reverseBits(clCodes[s], h.clLens[s]), h.clLens[s]);
    if (s === 16) bw.writeBits(h.clExtra[j], 2);
    else if (s === 17) bw.writeBits(h.clExtra[j], 3);
    else if (s === 18) bw.writeBits(h.clExtra[j], 7);
  }
}

// ---- Token streams ----------------------------------------------------------

interface Tokens {
  syms: Int32Array;
  dists: Int32Array;
  lens: Int32Array;
  count: number;
  litFreq: Uint32Array;
  distFreq: Uint32Array;
}

function hash3(d: Uint8Array, p: number, n: number): number {
  const a = d[p];
  const b = p + 1 < n ? d[p + 1] : 0;
  const c = p + 2 < n ? d[p + 2] : 0;
  return (Math.imul(((a << 16) | (b << 8) | c), 2654435761) >>> 16) & 65535;
}

// A padded copy of the block plus four shifted word views, so a match can be
// compared four bytes at a time whatever its alignment: view k's element i
// holds the block's bytes k+4i .. k+4i+3.
function paddedCopy(d: Uint8Array, n: number): { buf: Uint8Array; views: Uint32Array[] } {
  const stride = (n + 19) & ~3;
  const big = new Uint8Array(stride * 4);
  for (let k = 0; k < 4; k++) big.set(d.subarray(k, n), k * stride);
  const views: Uint32Array[] = [];
  for (let k = 0; k < 4; k++) views.push(new Uint32Array(big.buffer, k * stride, stride >> 2));
  return { buf: big.subarray(0, n + 16), views };
}

function matchLength(d: Uint8Array, views: Uint32Array[], pos: number, cand: number, maxLen: number): number {
  let len = 0;
  while (len < maxLen) {
    if (maxLen - len >= 4) {
      if (views[(pos + len) & 3][(pos + len) >> 2] !== views[(cand + len) & 3][(cand + len) >> 2]) break;
      len += 4;
    } else {
      if (d[pos + len] !== d[cand + len]) break;
      len++;
    }
  }
  while (len < maxLen && d[pos + len] === d[cand + len]) len++;
  return len;
}

function findBest(
  d: Uint8Array,
  views: Uint32Array[],
  pos: number,
  n: number,
  head: Int32Array,
  prev: Int32Array,
  limit: number,
  rowLen: number,
  out: Int32Array,
): void {
  const maxLen = Math.min(258, n - pos);
  let bestLen = 2;
  let bestDist = 0;
  // Best length among candidates no farther than a later chain candidate can
  // be: the distance-1 run and earlier chain entries. Only those dominate a
  // later chain candidate, so only they drive the pre-filter below. (A row
  // match may be longer but sits farther away, so it must never hide a
  // shorter, closer chain match.)
  let chainBestLen = 0;
  // A run at distance 1 is the cheapest match there is: check it first, so
  // a tie never picks a farther distance.
  if (pos > 0 && d[pos] === d[pos - 1]) {
    const len = matchLength(d, views, pos, pos - 1, maxLen);
    if (len > bestLen) {
      bestLen = len;
      bestDist = 1;
      chainBestLen = len;
      if (len >= maxLen) {
        out[0] = bestLen;
        out[1] = bestDist;
        return;
      }
    }
  }
  // Same column in a previous row is the most valuable match in filtered
  // image data: try those distances first, they often sit far back in the
  // hash chain.
  if (rowLen > 0) {
    for (let k = 1; k <= 3; k++) {
      const dist = k * rowLen;
      if (dist > pos || dist > 32768) break;
      const len = matchLength(d, views, pos, pos - dist, maxLen);
      if (len > bestLen || (len === bestLen && dist < bestDist)) {
        bestLen = len;
        bestDist = dist;
        if (len >= maxLen) break;
      }
    }
  }
  let cand = head[hash3(d, pos, n)];
  let cnt = 0;
  while (cand >= 0 && cnt < limit) {
    const dist = pos - cand;
    if (dist > 32768) break;
    // A candidate can only beat the best close length so far if it still
    // matches at that offset: one byte decides, so a deep chain stays cheap.
    const need = chainBestLen >= maxLen ? maxLen - 1 : chainBestLen;
    const len =
      chainBestLen >= 3 && d[pos + need] !== d[cand + need]
        ? 0
        : matchLength(d, views, pos, cand, maxLen);
    if (len > bestLen || (len === bestLen && dist < bestDist)) {
      bestLen = len;
      bestDist = dist;
      if (len >= maxLen) break;
    }
    if (len > chainBestLen) chainBestLen = len;
    if (cnt >= 3 && chainBestLen >= 128) break;
    if (cnt >= 6 && chainBestLen >= 32) break;
    cand = prev[cand];
    cnt++;
  }
  out[0] = bestLen;
  out[1] = bestDist;
}

// Lazy greedy parse: at each position take the longest match unless the next
// position starts a longer one.
export function parseGreedy(dIn: Uint8Array, n: number, rowLen: number): Tokens {
  const { buf: d, views } = paddedCopy(dIn, n);
  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const syms = new Int32Array(n + 1);
  const dists = new Int32Array(n + 1);
  const lens = new Int32Array(n + 1);
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  let count = 0;
  let lastIns = -1;
  const insert = (q: number): void => {
    const h = hash3(d, q, n);
    prev[q] = head[h];
    head[h] = q;
  };
  const best = new Int32Array(2);
  let pos = 0;
  while (pos < n) {
    if (pos + 2 >= n) {
      while (pos < n) {
        const b = d[pos];
        syms[count] = b;
        dists[count] = 0;
        lens[count] = 0;
        litFreq[b]++;
        count++;
        pos++;
      }
      break;
    }
    for (let q = lastIns + 1; q < pos; q++) insert(q);
    lastIns = pos - 1;
    findBest(d, views, pos, n, head, prev, 512, rowLen, best);
    const blen = best[0];
    const bdist = best[1];
    if (blen >= 3) {
      insert(pos);
      lastIns = pos;
      if (pos + 3 < n) {
        findBest(d, views, pos + 1, n, head, prev, 512, rowLen, best);
        if (best[0] > blen) {
          const b = d[pos];
          syms[count] = b;
          dists[count] = 0;
          lens[count] = 0;
          litFreq[b]++;
          count++;
          pos++;
          continue;
        }
      }
      const ls = LEN_SYM_OF_LEN[blen];
      syms[count] = 257 + ls;
      dists[count] = bdist;
      lens[count] = blen;
      litFreq[257 + ls]++;
      distFreq[DIST_SYM_OF_DIST[bdist]]++;
      count++;
      pos += blen;
    } else {
      const b = d[pos];
      syms[count] = b;
      dists[count] = 0;
      lens[count] = 0;
      litFreq[b]++;
      count++;
      pos++;
    }
  }
  litFreq[256]++;
  return { syms, dists, lens, count, litFreq, distFreq };
}

// Lengths the optimal parse also tries for the best match at a position, so
// a slightly shorter match can line up with the next good match instead of
// only the full length or 3.
const SPARSE_LENS = [3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192];

// Optimal parse: forward dynamic programming over positions, edge costs from
// the Huffman lengths, matches from a bounded hash chain plus the distance-1
// run. Each candidate relaxes its full length and length 3.
export function parseOptimal(dIn: Uint8Array, n: number, litLens: Uint8Array, distLens: Uint8Array, rowLen: number, chainBase: number = 64): Tokens {
  const lenCostByLen = new Float64Array(259);
  for (let len = 3; len <= 258; len++) {
    const s = LEN_SYM_OF_LEN[len];
    lenCostByLen[len] = litLens[257 + s] + LEN_EXTRA[s];
  }
  const distCostByDist = new Float64Array(32769);
  for (let dist = 1; dist <= 32768; dist++) {
    const s = DIST_SYM_OF_DIST[dist];
    distCostByDist[dist] = distLens[s] + DIST_EXTRA[s];
  }
  const { buf: d, views } = paddedCopy(dIn, n);
  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const cost = new Float64Array(n + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  const prevPos = new Int32Array(n + 1);
  const prevLen = new Uint16Array(n + 1);
  const prevDist = new Uint16Array(n + 1);
  const insert = (q: number): void => {
    const h = hash3(d, q, n);
    prev[q] = head[h];
    head[h] = q;
  };
  for (let pos = 0; pos < n; pos++) {
    const c = cost[pos];
    if (c !== Infinity) {
      const litC = c + litLens[d[pos]];
      if (litC < cost[pos + 1]) {
        cost[pos + 1] = litC;
        prevPos[pos + 1] = pos;
        prevLen[pos + 1] = 0;
        prevDist[pos + 1] = 0;
      }
      if (pos + 2 < n) {
        const maxLen = Math.min(258, n - pos);
        let chainLimit = chainBase;
        let runLen = 0;
        let obLen = 0;
        let obDist = 0;
        if (pos > 0 && d[pos] === d[pos - 1]) {
          runLen = matchLength(d, views, pos, pos - 1, maxLen);
          if (runLen >= 3) {
            if (runLen > obLen) {
              obLen = runLen;
              obDist = 1;
            }
            const t = pos + runLen;
            const nc = c + lenCostByLen[runLen] + distCostByDist[1];
            if (nc < cost[t]) {
              cost[t] = nc;
              prevPos[t] = pos;
              prevLen[t] = runLen;
              prevDist[t] = 1;
            }
            if (runLen > 3) {
              const t3 = pos + 3;
              const nc3 = c + lenCostByLen[3] + distCostByDist[1];
              if (nc3 < cost[t3]) {
                cost[t3] = nc3;
                prevPos[t3] = pos;
                prevLen[t3] = 3;
                prevDist[t3] = 1;
              }
            }
            if (runLen >= 258) chainLimit = 0;
            else if (runLen >= 32) chainLimit = 4;
          }
        }
        // Same column in a previous row: try those distances explicitly.
        if (rowLen > 0 && chainLimit > 0) {
          for (let k = 1; k <= 3; k++) {
            const dist = k * rowLen;
            if (dist > pos || dist > 32768) break;
            const len = matchLength(d, views, pos, pos - dist, maxLen);
            if (len >= 3) {
              if (len > obLen || (len === obLen && dist < obDist)) {
                obLen = len;
                obDist = dist;
              }
              const t = pos + len;
              const nc = c + lenCostByLen[len] + distCostByDist[dist];
              if (nc < cost[t]) {
                cost[t] = nc;
                prevPos[t] = pos;
                prevLen[t] = len;
                prevDist[t] = dist;
              }
              if (len > 3) {
                const t3 = pos + 3;
                const nc3 = c + lenCostByLen[3] + distCostByDist[dist];
                if (nc3 < cost[t3]) {
                  cost[t3] = nc3;
                  prevPos[t3] = pos;
                  prevLen[t3] = 3;
                  prevDist[t3] = dist;
                }
              }
              if (len >= maxLen) break;
            }
          }
        }
        if (chainLimit > 0) {
          let cand = head[hash3(d, pos, n)];
          let cnt = 0;
          let bestLen = 0;
          while (cand >= 0 && cnt < chainLimit) {
            const dist = pos - cand;
            if (dist > 32768) break;
            // Pre-filter: a candidate can only beat the best length so far
            // if it still matches at that offset.
            const len =
              bestLen >= 3 && bestLen < maxLen && d[pos + bestLen] !== d[cand + bestLen]
                ? 0
                : matchLength(d, views, pos, cand, maxLen);
            if (len >= 3) {
              if (len > obLen || (len === obLen && dist < obDist)) {
                obLen = len;
                obDist = dist;
              }
              const t = pos + len;
              const nc = c + lenCostByLen[len] + distCostByDist[dist];
              if (nc < cost[t]) {
                cost[t] = nc;
                prevPos[t] = pos;
                prevLen[t] = len;
                prevDist[t] = dist;
              }
              if (len > 3) {
                const t3 = pos + 3;
                const nc3 = c + lenCostByLen[3] + distCostByDist[dist];
                if (nc3 < cost[t3]) {
                  cost[t3] = nc3;
                  prevPos[t3] = pos;
                  prevLen[t3] = 3;
                  prevDist[t3] = dist;
                }
              }
              if (len > bestLen) bestLen = len;
              if (len >= maxLen) break;
            }
            if (cnt >= 3 && bestLen >= 128) break;
            if (cnt >= 6 && bestLen >= 32) break;
            cand = prev[cand];
            cnt++;
          }
        }
        // Shorter cuts of the best match, so it can end where the next good
        // match starts.
        if (obLen > 4) {
          const dc = distCostByDist[obDist];
          let prevL = -1;
          for (let si = 0; si < SPARSE_LENS.length; si++) {
            const l = SPARSE_LENS[si];
            if (l < 3 || l >= obLen || l === prevL) continue;
            prevL = l;
            const t = pos + l;
            const nc = c + lenCostByLen[l] + dc;
            if (nc < cost[t]) {
              cost[t] = nc;
              prevPos[t] = pos;
              prevLen[t] = l;
              prevDist[t] = obDist;
            }
          }
          for (let dl = 8; dl >= 1; dl >>= 1) {
            const l = obLen - dl;
            if (l < 3 || l >= obLen || l === prevL) continue;
            prevL = l;
            const t = pos + l;
            const nc = c + lenCostByLen[l] + dc;
            if (nc < cost[t]) {
              cost[t] = nc;
              prevPos[t] = pos;
              prevLen[t] = l;
              prevDist[t] = obDist;
            }
          }
        }
      }
    }
    insert(pos);
  }
  // Reconstruct backwards, then reverse into token arrays.
  const rS: number[] = [];
  const rD: number[] = [];
  const rL: number[] = [];
  let p = n;
  while (p > 0) {
    const pp = prevPos[p];
    const l = prevLen[p];
    if (l === 0) {
      rS.push(d[p - 1]);
      rD.push(0);
      rL.push(0);
    } else {
      rS.push(257 + LEN_SYM_OF_LEN[l]);
      rD.push(prevDist[p]);
      rL.push(l);
    }
    p = pp;
  }
  const count = rS.length;
  const syms = new Int32Array(count);
  const dists = new Int32Array(count);
  const lens = new Int32Array(count);
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let i = 0; i < count; i++) {
    const j = count - 1 - i;
    const s = rS[j];
    syms[i] = s;
    dists[i] = rD[j];
    lens[i] = rL[j];
    litFreq[s]++;
    if (s >= 257) distFreq[DIST_SYM_OF_DIST[rD[j]]]++;
  }
  litFreq[256]++;
  return { syms, dists, lens, count, litFreq, distFreq };
}

export function streamBits(t: Tokens, litLens: Uint8Array, distLens: Uint8Array): number {
  let bits = litLens[256];
  for (let i = 0; i < t.count; i++) {
    const s = t.syms[i];
    if (s < 256) bits += litLens[s];
    else {
      const ls = s - 257;
      bits += litLens[s] + LEN_EXTRA[ls];
      const ds = DIST_SYM_OF_DIST[t.dists[i]];
      bits += distLens[ds] + DIST_EXTRA[ds];
    }
  }
  return bits;
}

function emitTokens(bw: BitWriter, t: Tokens, litLens: Uint8Array, distLens: Uint8Array): void {
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);
  for (let i = 0; i < t.count; i++) {
    const s = t.syms[i];
    bw.writeBits(reverseBits(litCodes[s], litLens[s]), litLens[s]);
    if (s >= 257) {
      const ls = s - 257;
      const len = t.lens[i];
      if (LEN_EXTRA[ls] > 0) bw.writeBits(len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = DIST_SYM_OF_DIST[t.dists[i]];
      bw.writeBits(reverseBits(distCodes[ds], distLens[ds]), distLens[ds]);
      if (DIST_EXTRA[ds] > 0) bw.writeBits(t.dists[i] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeBits(reverseBits(litCodes[256], litLens[256]), litLens[256]);
}

function ensureDistLens(lens: Uint8Array): void {
  let any = false;
  for (let i = 0; i < lens.length; i++) if (lens[i] > 0) any = true;
  if (!any) lens[0] = 1;
}

const BLOCK = 524288;

function compressBlock(d: Uint8Array, n: number, isFinal: boolean, rowLen: number, bw: BitWriter): void {
  const greedy = parseGreedy(d, n, rowLen);
  const lensG = buildLengths(greedy.litFreq, 15);
  const distG = buildLengths(greedy.distFreq, 15);
  ensureDistLens(distG);
  const opt = parseOptimal(d, n, lensG, distG, rowLen);
  const lensO = buildLengths(opt.litFreq, 15);
  const distO = buildLengths(opt.distFreq, 15);
  ensureDistLens(distO);
  const hG = dynamicHeader(lensG, distG);
  const hO = dynamicHeader(lensO, distO);
  const bitsA = 3 + dynamicHeaderBits(hG) + streamBits(greedy, lensG, distG);
  const bitsB = 3 + dynamicHeaderBits(hO) + streamBits(opt, lensO, distO);
  const bitsC = 3 + streamBits(opt, FIXED_LIT, FIXED_DIST);
  const bitsStored = 3 + 32 + n * 8 + 7;
  let best = bitsA;
  let which = 0;
  if (bitsB < best) {
    best = bitsB;
    which = 1;
  }
  if (bitsC < best) {
    best = bitsC;
    which = 2;
  }
  if (bitsStored < best) which = 3;
  if (which === 3) {
    bw.writeBits(isFinal ? 1 : 0, 1);
    bw.writeBits(0, 2);
    bw.align();
    bw.writeByte(n & 255);
    bw.writeByte((n >> 8) & 255);
    bw.writeByte(~n & 255);
    bw.writeByte((~n >> 8) & 255);
    bw.writeBytes(d.subarray(0, n));
    return;
  }
  if (which === 0) {
    bw.writeBits(isFinal ? 1 : 0, 1);
    bw.writeBits(2, 2);
    writeDynamicHeader(bw, hG);
    emitTokens(bw, greedy, lensG, distG);
  } else if (which === 1) {
    bw.writeBits(isFinal ? 1 : 0, 1);
    bw.writeBits(2, 2);
    writeDynamicHeader(bw, hO);
    emitTokens(bw, opt, lensO, distO);
  } else {
    bw.writeBits(isFinal ? 1 : 0, 1);
    bw.writeBits(1, 2);
    emitTokens(bw, opt, FIXED_LIT, FIXED_DIST);
  }
}

// Compress `data` into one zlib stream (header 0x78 0x9c, Adler-32 trailer).
// `rowLen` is the filtered row length (stride + 1) when the data is filtered
// PNG rows, 0 when unknown: it lets the match finder try the same column in
// previous rows directly.
export function compressDeflate(data: Uint8Array, rowLen: number = 0): Uint8Array {
  const bw = makeBitWriter(data.length + 1024);
  bw.writeByte(0x78);
  bw.writeByte(0x9c);
  let off = 0;
  do {
    const n = Math.min(BLOCK, data.length - off);
    const isFinal = off + n >= data.length;
    compressBlock(data.subarray(off, off + n), n, isFinal, rowLen, bw);
    off += n;
  } while (off < data.length);
  bw.align();
  const body = bw.bytes();
  const out = new Uint8Array(body.length + 4);
  out.set(body);
  const view = new DataView(out.buffer);
  view.setUint32(body.length, adler32(data));
  return out;
}
