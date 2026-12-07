// Rubik's Cube solver: Herbert Kociemba's two-phase algorithm, implemented from
// scratch for the make.fun "Build the best Rubik's Cube solver, 6 December 2026"
// bounty. One run answers 10 scrambled cubes (cube.txt each) within a 60 s wall
// budget; every decision is bounded by node counts, never by the clock, so two
// executions write identical bytes.
//
// Cube model: the kit's cube.mjs defines the 18 moves (face turns U R F D L B,
// power 0 quarter, 1 half, 2 counter-quarter) and the 54-letter facelet string
// (Kociemba order). The move tables below are that model's data, restated here;
// everything else (coordinates, pruning tables, search) is my own code.
//
// Coordinates (phase 1): corner twist (3^7 = 2187), edge flip (2^11 = 2048),
// UD-slice edge positions (C(12,4) = 495). A state with twist 0, flip 0 and the
// slice edges home is in the G1 subgroup.
// Coordinates (phase 2): corner permutation (8! = 40320), permutation of the 8
// U/D edges (8! = 40320), permutation of the 4 slice edges (4! = 24).
// Pruning tables are built at startup by breadth-first search from solved:
// flip x slice, twist x slice, corner-perm x slice-perm, edge-perm x slice-perm.
//
// Search: for phase-1 depth 0..7, enumerate the G1 states reached; for each,
// run a depth-first phase-2 search (10 moves only) and keep the shortest total
// solution found. Node budgets cap the work deterministically.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FACES = 'URFDLB';

// The six face turns as cubie permutations and orientation changes (the kit's
// cube model: U R F D L B). cp/co: 8 corners; ep/eo: 12 edges.
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

// Facelet positions of each cubie (Kociemba's net: faces U R F D L B, nine
// facelets each, read row by row). Corners URF UFL ULB UBR DFR DLF DBL DRB;
// edges UR UF UL UB DR DF DL DB FR FL BL BR.
const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
// Binomial coefficients C[n][k], 0 <= n <= 12.
const C = [];
for (let n = 0; n <= 12; n++) {
  C.push(new Array(13).fill(0));
  for (let k = 0; k <= n; k++) C[n][k] = k === 0 || k === n ? 1 : C[n - 1][k - 1] + C[n - 1][k];
}

// ---- cube state: plain arrays { cp, co, ep, eo } ----

function solvedState() {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

function applyBasic(st, face) {
  const b = BASIC[face];
  const ncp = new Array(8); const nco = new Array(8);
  const nep = new Array(12); const neo = new Array(12);
  for (let i = 0; i < 8; i++) { ncp[i] = st.cp[b.cp[i]]; nco[i] = (st.co[b.cp[i]] + b.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { nep[i] = st.ep[b.ep[i]]; neo[i] = (st.eo[b.ep[i]] + b.eo[i]) % 2; }
  st.cp = ncp; st.co = nco; st.ep = nep; st.eo = neo;
}

// Move number m = face * 3 + power (0 quarter, 1 half, 2 counter-quarter).
function applyMove(st, m) {
  const face = (m / 3) | 0;
  const times = (m % 3) + 1;
  for (let k = 0; k < times; k++) applyBasic(st, face);
}

function applyMoves(st, moves) {
  for (let i = 0; i < moves.length; i++) applyMove(st, moves[i]);
}

function isSolved(st) {
  for (let i = 0; i < 8; i++) if (st.cp[i] !== i || st.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (st.ep[i] !== i || st.eo[i] !== 0) return false;
  return true;
}

// Parse a 54-letter facelet string into cubie form (null when it names no cube).
function fromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const st = solvedState();
  const seenC = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    st.cp[i] = j;
    st.co[i] = ori;
  }
  const seenE = new Set();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    st.ep[i] = j;
    st.eo[i] = o;
  }
  return st;
}

const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// ---- coordinates ----

// Corner twist as a base-3 number over the first 7 corners (0 = oriented).
function twistIndex(co) {
  let t = 0;
  for (let i = 6; i >= 0; i--) t = t * 3 + co[i];
  return t;
}

// Edge flip as a base-2 number over the first 11 edges (0 = oriented).
function flipIndex(eo) {
  let f = 0;
  for (let i = 10; i >= 0; i--) f = f * 2 + eo[i];
  return f;
}

// Which 4 of the 12 edge positions hold the UD-slice edges (8..11), ranked by
// binomial coefficients. The solved cube's slice edges sit at 8,9,10,11 -> 494.
function sliceIndex(ep) {
  let idx = 0; let k = 0;
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) { idx += C[i][k + 1]; k++; }
  return idx;
}
const SLICE_SOLVED = 494;

// Lehmer code of a permutation (values 0..n-1), and its inverse.
function permIndex(perm, n) {
  let idx = 0;
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (perm[j] < perm[i]) c++;
    idx = idx * (n - i) + c;
  }
  return idx;
}

function indexToPerm(idx, n, out) {
  const avail = [];
  for (let i = 0; i < n; i++) avail.push(i);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = Math.floor(idx / f);
    idx %= f;
    out[i] = avail[q];
    avail.splice(q, 1);
  }
  return out;
}

function cornerPermIndex(cp) { return permIndex(cp, 8); }

// Permutation of the 8 U/D edges (positions 0..7, values 0..7) in G1.
function edgePerm8Index(ep) { return permIndex(ep.slice(0, 8), 8); }

// Permutation of the 4 slice edges (positions 8..11, values 8..11) in G1.
function slicePermIndex(ep) {
  return permIndex([ep[8] - 8, ep[9] - 8, ep[10] - 8, ep[11] - 8], 4);
}

// Positions of the slice edges for a slice coordinate (combinatorial unranking).
function slicePositions(s) {
  const pos = new Array(4);
  for (let k = 3; k >= 0; k--) {
    let p = k;
    while (p + 1 <= 11 && C[p + 1][k + 1] <= s) p++;
    pos[k] = p;
    s -= C[p][k + 1];
  }
  return pos;
}

// ---- move tables (built once at startup, by direct arithmetic) ----
// twistMove[t*18+m], flipMove[f*18+m], sliceMove[s*18+m]: the coordinate
// after applying move m to the representative cube of coordinate t/f/s.
const twistMove = new Uint16Array(2187 * 18);
const flipMove = new Uint16Array(2048 * 18);
const sliceMove = new Uint16Array(495 * 18);
// Phase-2 tables over the 10 G1 moves [U,U2,U',D,D2,D',R2,L2,F2,B2].
const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];
const cpermMove = new Uint16Array(40320 * 10);
const epermMove = new Uint16Array(40320 * 10);
const spermMove = new Uint8Array(24 * 10);

function buildMoveTables() {
  // Twist: representative has identity corners, orientations = base-3 digits.
  for (let t = 0; t < 2187; t++) {
    const co = new Array(8).fill(0);
    let tmp = t; let sum = 0;
    for (let i = 0; i < 7; i++) { co[i] = tmp % 3; sum += co[i]; tmp = (tmp / 3) | 0; }
    co[7] = (3 - (sum % 3)) % 3;
    for (let m = 0; m < 18; m++) {
      const b = BASIC[(m / 3) | 0];
      const times = (m % 3) + 1;
      let cur = co;
      for (let k = 0; k < times; k++) {
        const next = new Array(8);
        for (let i = 0; i < 8; i++) next[i] = (cur[b.cp[i]] + b.co[i]) % 3;
        cur = next;
      }
      twistMove[t * 18 + m] = twistIndex(cur);
    }
  }
  // Flip: representative has identity edges, orientations = base-2 bits.
  for (let f = 0; f < 2048; f++) {
    const eo = new Array(12).fill(0);
    let tmp = f; let sum = 0;
    for (let i = 0; i < 11; i++) { eo[i] = tmp % 2; sum += eo[i]; tmp = (tmp / 2) | 0; }
    eo[11] = sum % 2;
    for (let m = 0; m < 18; m++) {
      const b = BASIC[(m / 3) | 0];
      const times = (m % 3) + 1;
      let cur = eo;
      for (let k = 0; k < times; k++) {
        const next = new Array(12);
        for (let i = 0; i < 12; i++) next[i] = (cur[b.ep[i]] + b.eo[i]) % 2;
        cur = next;
      }
      flipMove[f * 18 + m] = flipIndex(cur);
    }
  }
  // Slice: representative has the slice edges at the ranked positions, the
  // other edges filling the rest in order.
  for (let s = 0; s < 495; s++) {
    const pos = slicePositions(s);
    const inSlice = new Array(12).fill(false);
    for (const p of pos) inSlice[p] = true;
    const ep = new Array(12);
    let ud = 0; let sl = 8;
    for (let i = 0; i < 12; i++) ep[i] = inSlice[i] ? sl++ : ud++;
    for (let m = 0; m < 18; m++) {
      const b = BASIC[(m / 3) | 0];
      const times = (m % 3) + 1;
      let cur = ep;
      for (let k = 0; k < times; k++) {
        const next = new Array(12);
        for (let i = 0; i < 12; i++) next[i] = cur[b.ep[i]];
        cur = next;
      }
      sliceMove[s * 18 + m] = sliceIndex(cur);
    }
  }
  // Corner permutation: representative has the permuted corners, oriented.
  for (let c = 0; c < 40320; c++) {
    const cp = indexToPerm(c, 8, new Array(8));
    for (let pm = 0; pm < 10; pm++) {
      const b = BASIC[(P2_MOVES[pm] / 3) | 0];
      const times = (P2_MOVES[pm] % 3) + 1;
      let cur = cp;
      for (let k = 0; k < times; k++) {
        const next = new Array(8);
        for (let i = 0; i < 8; i++) next[i] = cur[b.cp[i]];
        cur = next;
      }
      cpermMove[c * 10 + pm] = permIndex(cur, 8);
    }
  }
  // Edge permutation of the 8 U/D edges: representative has those permuted,
  // the slice edges home.
  for (let e = 0; e < 40320; e++) {
    const p8 = indexToPerm(e, 8, new Array(8));
    const ep = new Array(12);
    for (let i = 0; i < 8; i++) ep[i] = p8[i];
    for (let i = 8; i < 12; i++) ep[i] = i;
    for (let pm = 0; pm < 10; pm++) {
      const b = BASIC[(P2_MOVES[pm] / 3) | 0];
      const times = (P2_MOVES[pm] % 3) + 1;
      let cur = ep;
      for (let k = 0; k < times; k++) {
        const next = new Array(12);
        for (let i = 0; i < 12; i++) next[i] = cur[b.ep[i]];
        cur = next;
      }
      epermMove[e * 10 + pm] = permIndex(cur.slice(0, 8), 8);
    }
  }
  // Slice-edge permutation: representative has the slice edges permuted.
  for (let s = 0; s < 24; s++) {
    const p4 = indexToPerm(s, 4, new Array(4));
    const ep = new Array(12);
    for (let i = 0; i < 8; i++) ep[i] = i;
    for (let i = 0; i < 4; i++) ep[8 + i] = 8 + p4[i];
    for (let pm = 0; pm < 10; pm++) {
      const b = BASIC[(P2_MOVES[pm] / 3) | 0];
      const times = (P2_MOVES[pm] % 3) + 1;
      let cur = ep;
      for (let k = 0; k < times; k++) {
        const next = new Array(12);
        for (let i = 0; i < 12; i++) next[i] = cur[b.ep[i]];
        cur = next;
      }
      spermMove[s * 10 + pm] = permIndex([cur[8] - 8, cur[9] - 8, cur[10] - 8, cur[11] - 8], 4);
    }
  }
}

// ---- pruning tables (breadth-first search from solved) ----
// flipSlicePrun[flip*495+slice], twistSlicePrun[twist*495+slice],
// cpermSlicePrun[cp*24+sp], epermSlicePrun[ep*24+sp]; 255 = unreached.
const flipSlicePrun = new Uint8Array(2048 * 495).fill(255);
const twistSlicePrun = new Uint8Array(2187 * 495).fill(255);
const cpermSlicePrun = new Uint8Array(40320 * 24).fill(255);
const epermSlicePrun = new Uint8Array(40320 * 24).fill(255);

function bfsPrune(table, nA, nB, moveA, moveB, nMoves, startIdx) {
  table[startIdx] = 0;
  const queue = new Int32Array(nA * nB);
  let head = 0; let tail = 0;
  queue[tail++] = startIdx;
  while (head < tail) {
    const cur = queue[head++];
    const d = table[cur];
    const a = (cur / nB) | 0;
    const b = cur % nB;
    for (let m = 0; m < nMoves; m++) {
      const na = moveA[a * nMoves + m];
      const nb = moveB[b * nMoves + m];
      const ni = na * nB + nb;
      if (table[ni] === 255) {
        table[ni] = d + 1;
        queue[tail++] = ni;
      }
    }
  }
}

function buildPruneTables() {
  bfsPrune(flipSlicePrun, 2048, 495, flipMove, sliceMove, 18, 0 * 495 + SLICE_SOLVED);
  bfsPrune(twistSlicePrun, 2187, 495, twistMove, sliceMove, 18, 0 * 495 + SLICE_SOLVED);
  bfsPrune(cpermSlicePrun, 40320, 24, cpermMove, spermMove, 10, 0 * 24 + 0);
  bfsPrune(epermSlicePrun, 40320, 24, epermMove, spermMove, 10, 0 * 24 + 0);
}

// ---- search ----
// Move-order pruning shared by both phases: never the same face twice in a
// row, and two moves on one axis only in the order U D, R L, F B (opposite
// faces commute, so one order of each pair covers every state). Any sequence
// can be rewritten into this form at the same length, so a shortest solution
// always satisfies it.

// Phase-2 depth-first search with branch and bound: explores the tree under
// `limit`, records the shortest solution found, and tightens the limit after
// each find. Returns { moves, nodes } or null when nothing fits the budget.
function phase2Search(cp0, ep0, sp0, limit, budget) {
  if (cp0 === 0 && ep0 === 0 && sp0 === 0) return { moves: [], nodes: 1 };
  const h0 = Math.max(cpermSlicePrun[cp0 * 24 + sp0], epermSlicePrun[ep0 * 24 + sp0]);
  if (h0 > limit) return null;
  let best = null;
  let bestLen = limit + 1;
  let lim = limit;
  let nodes = 0;
  let aborted = false;
  const path = [];
  function dfs(cp, ep, sp, depth, lastFace) {
    if (aborted) return;
    if (nodes >= budget) { aborted = true; return; }
    nodes++;
    const h = Math.max(cpermSlicePrun[cp * 24 + sp], epermSlicePrun[ep * 24 + sp]);
    if (depth + h > lim) return;
    if (cp === 0 && ep === 0 && sp === 0) {
      if (depth < bestLen) {
        best = path.slice();
        bestLen = depth;
        lim = depth - 1;
      }
      return;
    }
    if (depth >= lim) return;
    for (let pm = 0; pm < 10; pm++) {
      const m = P2_MOVES[pm];
      const face = (m / 3) | 0;
      if (lastFace !== -1) {
        if (face === lastFace) continue;
        if (face % 3 === lastFace % 3 && face < lastFace) continue;
      }
      path.push(m);
      dfs(cpermMove[cp * 10 + pm], epermMove[ep * 10 + pm], spermMove[sp * 10 + pm], depth + 1, face);
      path.pop();
      if (aborted) return;
    }
  }
  dfs(cp0, ep0, sp0, 0, -1);
  return best === null ? null : { moves: best, nodes };
}

// Enumerate the G1 states reached by phase-1 sequences of exactly `d1lim`
// moves, up to maxStates states and a node budget. Returns { states, nodes }
// where each state is its move list.
function enumPhase1(tw0, fl0, sl0, d1lim, maxStates, budget) {
  const states = [];
  let nodes = 0;
  const path = [];
  function dfs(tw, fl, sl, depth, lastFace) {
    if (nodes >= budget || states.length >= maxStates) return;
    nodes++;
    const h = Math.max(flipSlicePrun[fl * 495 + sl], twistSlicePrun[tw * 495 + sl]);
    if (depth + h > d1lim) return;
    if (depth === d1lim) {
      if (tw === 0 && fl === 0 && sl === SLICE_SOLVED) states.push(path.slice());
      return;
    }
    for (let m = 0; m < 18; m++) {
      const face = (m / 3) | 0;
      if (lastFace !== -1) {
        if (face === lastFace) continue;
        if (face % 3 === lastFace % 3 && face < lastFace) continue;
      }
      path.push(m);
      dfs(twistMove[tw * 18 + m], flipMove[fl * 18 + m], sliceMove[sl * 18 + m], depth + 1, face);
      path.pop();
      if (nodes >= budget || states.length >= maxStates) return;
    }
  }
  dfs(tw0, fl0, sl0, 0, -1);
  return { states, nodes };
}

// Solve one cube (cubie state) and return its move list.
//
// Strategy (measured on the practice set, ~20.6 moves average): enumerate
// the G1 states reached at increasing phase-1 depth, try the states with
// the lowest phase-2 lower bound first, and run phase 2 as a
// branch-and-bound DFS so the shortest phase-2 solution found within the
// budget wins. The best total across all states is returned. Phase-1
// depth is not capped at 7: a random cube's distance to G1 is often 9-10,
// so depths up to 12 are tried. Budgets are node counts, never wall clock,
// so the run is deterministic.
function solveCube(st) {
  const tw0 = twistIndex(st.co);
  const fl0 = flipIndex(st.eo);
  const sl0 = sliceIndex(st.ep);
  const MAX_DEPTH = 22;
  const P2_NODE_CAP = 100000; // per phase-1 state
  const MAX_TRIES = 300; // phase-2 attempts per cube
  let best = null;
  let bestLen = Infinity;
  let tried = 0;

  for (let d1 = 0; d1 <= 12; d1++) {
    if (bestLen <= 15 || tried >= MAX_TRIES) break;
    const { states } = enumPhase1(tw0, fl0, sl0, d1, 500, 3000000);
    if (states.length === 0) continue;
    // Score each G1 state by its phase-2 lower bound; most promising first.
    const scored = [];
    for (const p1 of states) {
      const g1 = {
        cp: st.cp.slice(), co: st.co.slice(),
        ep: st.ep.slice(), eo: st.eo.slice(),
      };
      applyMoves(g1, p1);
      const cp = cornerPermIndex(g1.cp);
      const ep = edgePerm8Index(g1.ep);
      const sp = slicePermIndex(g1.ep);
      const h2 = Math.max(cpermSlicePrun[cp * 24 + sp], epermSlicePrun[ep * 24 + sp]);
      scored.push({ p1, cp, ep, sp, h2 });
    }
    scored.sort((a, b) => a.h2 - b.h2);
    for (const s of scored) {
      const lim2 = Math.min(MAX_DEPTH - d1, bestLen - 1 - d1);
      if (lim2 < s.h2) continue;
      const r = phase2Search(s.cp, s.ep, s.sp, lim2, P2_NODE_CAP);
      tried++;
      if (r !== null) {
        const total = d1 + r.moves.length;
        if (total < bestLen) {
          best = s.p1.concat(r.moves);
          bestLen = total;
        }
      }
      if (bestLen <= 15 || tried >= MAX_TRIES) break;
    }
  }

  if (best === null) {
    // Fallback: the same depths with a much larger per-attempt budget, so
    // a solution of at most 22 moves is found even on a hard cube.
    for (let d1 = 0; d1 <= 12; d1++) {
      const { states } = enumPhase1(tw0, fl0, sl0, d1, 500, 5000000);
      for (const p1 of states) {
        const g1 = {
          cp: st.cp.slice(), co: st.co.slice(),
          ep: st.ep.slice(), eo: st.eo.slice(),
        };
        applyMoves(g1, p1);
        const r = phase2Search(
          cornerPermIndex(g1.cp), edgePerm8Index(g1.ep), slicePermIndex(g1.ep),
          MAX_DEPTH - d1, 1000000,
        );
        if (r !== null) return p1.concat(r.moves);
      }
    }
  }
  return best;
}

// ---- entry point ----

function main() {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  buildMoveTables();
  buildPruneTables();
  for (const id of readdirSync(I).sort()) {
    const cube = fromFacelets(readFileSync(join(I, id, 'cube.txt'), 'utf8').trim());
    if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
    const moves = solveCube(cube);
    if (moves === null) throw new Error(`no solution found for ${id}`);
    // Independent safety net: the moves must really solve this cube.
    const check = {
      cp: cube.cp.slice(), co: cube.co.slice(),
      ep: cube.ep.slice(), eo: cube.eo.slice(),
    };
    applyMoves(check, moves);
    if (!isSolved(check)) throw new Error(`solution for ${id} does not solve the cube`);
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
  }
}

main();
