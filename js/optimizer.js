// Ottimizzatore del giro: un solo furgone, finestre orarie, partenza e arrivo fissi.
// Funzione pura, senza dipendenze: gira nel Web Worker e nei test con Node.
//
// Nodi: 0 = partenza, 1..n = fermate, n+1 = arrivo.
// dur[i][j] = secondi di guida da i a j. Le finestre sono in secondi dalla mezzanotte.
// stops[k] (k = 0..n-1, nodo k+1): { service, from, to, pref }  pref: 0 prima, 1 automatico, 2 ultima.

const LATE_WEIGHT = 60;   // un minuto di ritardo "costa" come un'ora di guida in più
const PREF_WEIGHT = 1e7;  // vincolo prima/ultima quasi rigido

export function evaluate(seq, ctx) {
  const { dur, stops, startTime, endNode } = ctx;
  let t = startTime, prev = 0, late = 0, wait = 0, prefBad = 0, lastPref = 0;
  const etas = new Array(seq.length);
  for (let p = 0; p < seq.length; p++) {
    const node = seq[p], s = stops[node - 1];
    t += dur[prev][node];
    if (t < s.from) { wait += s.from - t; t = s.from; }
    if (t > s.to) late += t - s.to;
    etas[p] = t;
    t += s.service;
    if (s.pref < lastPref) prefBad++;
    lastPref = Math.max(lastPref, s.pref);
    prev = node;
  }
  t += dur[prev][endNode];
  const total = t - startTime;
  return { cost: total + late * LATE_WEIGHT + prefBad * PREF_WEIGHT, total, late, wait, end: t, etas };
}

function cost(seq, ctx) { return costArr(seq, seq.length, ctx); }

// Versione veloce del costo, senza allocazioni (usata migliaia di volte al secondo).
function costArr(a, n, ctx) {
  const { dur, stops, startTime, endNode } = ctx;
  let t = startTime, prev = 0, late = 0, prefBad = 0, lastPref = 0;
  for (let p = 0; p < n; p++) {
    const node = a[p], s = stops[node - 1];
    t += dur[prev][node];
    if (t < s.from) t = s.from;
    if (t > s.to) late += t - s.to;
    t += s.service;
    if (s.pref < lastPref) prefBad++;
    else lastPref = s.pref;
    prev = node;
  }
  t += dur[prev][endNode];
  return (t - startTime) + late * LATE_WEIGHT + prefBad * PREF_WEIGHT;
}

// Costruzione iniziale: vicino più prossimo, ma con un occhio alle scadenze.
function greedy(ctx, rnd) {
  const { dur, stops, startTime } = ctx;
  const left = new Set(stops.map((_, k) => k + 1));
  const seq = [];
  let t = startTime, prev = 0;
  while (left.size) {
    let best = -1, bestScore = Infinity;
    let minPref = 3;
    for (const node of left) minPref = Math.min(minPref, stops[node - 1].pref);
    for (const node of left) {
      const s = stops[node - 1];
      if (s.pref !== minPref) continue;
      let arr = t + dur[prev][node];
      const waitT = Math.max(0, s.from - arr);
      arr += waitT;
      const lateT = Math.max(0, arr - s.to);
      // urgenza: le fermate con scadenza vicina vanno favorite
      const slack = s.to === Infinity ? 1e9 : s.to - arr;
      const urgency = slack < 5400 ? (5400 - Math.max(slack, 0)) : 0;
      let score = dur[prev][node] + waitT + lateT * LATE_WEIGHT - urgency;
      if (rnd) score *= 1 + rnd() * 0.3;
      if (score < bestScore) { bestScore = score; best = node; }
    }
    const s = stops[best - 1];
    t += dur[prev][best];
    if (t < s.from) t = s.from;
    t += s.service;
    prev = best;
    seq.push(best);
    left.delete(best);
  }
  return seq;
}

// Ricerca locale: spostamento di segmenti (1-3 fermate, anche invertiti) e 2-opt.
// Per andare veloci prova prima solo le mosse verso fermate vicine; quando non trova
// più niente fa un giro completo su tutte le mosse.
function localSearch(seqIn, ctx, deadline) {
  const n = seqIn.length;
  const near = ctx.near;
  let seq = Int32Array.from(seqIn);
  const buf = new Int32Array(n);
  let cur = costArr(seq, n, ctx);
  let full = false;
  while (Date.now() < deadline) {
    let improved = false;
    for (let len = 1; len <= 3; len++) {
      for (let i = 0; i + len <= n; i++) {
        const a = seq[i], b = seq[i + len - 1];
        for (let rev = 0; rev < (len > 1 ? 2 : 1); rev++) {
          for (let j = 0; j <= n - len; j++) {
            if (j === i && !rev) continue;
            if (!full) {
              // vicini di inserimento nella sequenza senza il segmento
              const left = j > 0 ? seq[j - 1 < i ? j - 1 : j - 1 + len] : 0;
              const right = j < n - len ? seq[j < i ? j : j + len] : 0;
              const first = rev ? b : a, last = rev ? a : b;
              if (!(near[first][left] || near[last][right])) continue;
            }
            let w = 0;
            for (let p = 0; p < n; p++) {
              if (p >= i && p < i + len) continue;
              if (w === j) for (let q = 0; q < len; q++) buf[w++] = seq[rev ? i + len - 1 - q : i + q];
              buf[w++] = seq[p];
            }
            if (w === j) for (let q = 0; q < len; q++) buf[w++] = seq[rev ? i + len - 1 - q : i + q];
            const c = costArr(buf, n, ctx);
            if (c < cur - 1e-6) { seq.set(buf); cur = c; improved = true; break; }
          }
        }
      }
    }
    for (let i = 0; i < n - 1; i++) {
      const before = i > 0 ? seq[i - 1] : 0;
      for (let j = i + 1; j < n; j++) {
        if (!full && !near[before][seq[j]]) continue;
        for (let p = 0; p < n; p++) buf[p] = (p < i || p > j) ? seq[p] : seq[i + j - p];
        const c = costArr(buf, n, ctx);
        if (c < cur - 1e-6) { seq.set(buf); cur = c; improved = true; break; }
      }
    }
    if (improved) { full = false; continue; }
    if (full) break;
    full = true;
  }
  return { seq: Array.from(seq), cost: cur };
}

// near[i][j] = true se j è tra le K fermate più vicine a i (in entrambe le direzioni)
function buildNear(dur, n, K = 16) {
  const size = n + 2;
  const near = Array.from({ length: size }, () => new Uint8Array(size));
  for (let i = 0; i < size; i++) {
    const idx = [];
    for (let j = 1; j <= n; j++) if (j !== i) idx.push(j);
    idx.sort((x, y) => (dur[i][x] + dur[x][i]) - (dur[i][y] + dur[y][i]));
    for (let k = 0; k < Math.min(K, idx.length); k++) { near[i][idx[k]] = 1; near[idx[k]][i] = 1; }
  }
  // partenza e arrivo sempre considerati "vicini" (inserire in testa o in coda)
  for (let i = 0; i < size; i++) { near[i][0] = 1; near[0][i] = 1; near[i][n + 1] = 1; }
  return near;
}

function perturb(seq, rnd) {
  const s = seq.slice();
  const n = s.length;
  if (n < 8) {
    const a = Math.floor(rnd() * n), b = Math.floor(rnd() * n);
    [s[a], s[b]] = [s[b], s[a]];
    return s;
  }
  // double bridge
  const cuts = [0, 0, 0].map(() => 1 + Math.floor(rnd() * (n - 1))).sort((x, y) => x - y);
  const [a, b, c] = cuts;
  return s.slice(0, a).concat(s.slice(b, c), s.slice(a, b), s.slice(c));
}

function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * @param {object} input { dur: number[][], stops: [...], startTime: number, timeLimitMs?: number, seed?: number }
 * @returns {{ order: number[], ...evaluate }} order = indici delle fermate (0..n-1) nell'ordine di visita
 */
export function optimize(input) {
  const { dur, stops, startTime } = input;
  const n = stops.length;
  const norm = stops.map(s => ({
    service: s.service || 0,
    from: s.from == null ? -Infinity : s.from,
    to: s.to == null ? Infinity : s.to,
    pref: s.pref == null ? 1 : s.pref,
  }));
  const ctx = { dur, stops: norm, startTime, endNode: n + 1, near: buildNear(dur, n) };
  if (n === 0) return { order: [], ...evaluate([], ctx) };
  const deadline = Date.now() + (input.timeLimitMs ?? 1500);
  const rnd = mulberry32(input.seed ?? 12345);

  let best = localSearch(greedy(ctx, null), ctx, deadline);
  let cur = best;
  let iter = 0;
  while (Date.now() < deadline && n > 2) {
    iter++;
    const start = iter % 10 === 0 ? greedy(ctx, rnd) : perturb(cur.seq, rnd);
    const cand = localSearch(start, ctx, deadline);
    if (cand.cost < cur.cost) cur = cand;
    if (cand.cost < best.cost) best = cand;
    if (iter % 25 === 0) cur = best;
  }
  const ev = evaluate(best.seq, ctx);
  return { order: best.seq.map(node => node - 1), iterations: iter, ...ev };
}
