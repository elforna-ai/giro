// Tempi e distanze di guida: server pubblico OSRM (dati OpenStreetMap), gratuito.
// Il server accetta al massimo 100 punti per richiesta: la matrice si calcola a blocchi.
// Se il servizio non risponde si usa una stima in linea d'aria, così l'app funziona sempre.

const OSRM = 'https://router.project-osrm.org';
const BLOCK = 50;

export function haversine(a, b) {
  const R = 6371e3, t = Math.PI / 180;
  const dLat = (b.lat - a.lat) * t, dLon = (b.lon - a.lon) * t;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * t) * Math.cos(b.lat * t) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

// stima: percorso stradale ~1,35 volte la linea d'aria, 38 km/h di media
function estimate(a, b) {
  const d = haversine(a, b) * 1.35;
  return { dur: d / (38 / 3.6), dist: d };
}

const fmt = p => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`;

async function fetchJson(url, tries = 3) {
  let lastErr;
  for (let k = 0; k < tries; k++) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20000);
      const res = await fetch(url, { signal: ctrl.signal });
      clearTimeout(timer);
      if (res.status === 429) throw new Error('troppe richieste');
      const data = await res.json();
      if (data.code !== 'Ok') throw new Error(data.message || data.code);
      return data;
    } catch (e) {
      lastErr = e;
      await new Promise(r => setTimeout(r, 1200 * (k + 1)));
    }
  }
  throw lastErr;
}

/**
 * Matrice completa tra i punti (lista di {lat, lon}).
 * Ritorna { dur, dist, estimated } con dur in secondi e dist in metri.
 * onProgress(fatti, totali) per la barra di avanzamento.
 */
export async function matrix(points, onProgress) {
  const n = points.length;
  const dur = Array.from({ length: n }, () => new Array(n).fill(0));
  const dist = Array.from({ length: n }, () => new Array(n).fill(0));
  const blocks = [];
  for (let s = 0; s < n; s += BLOCK) blocks.push([s, Math.min(n, s + BLOCK)]);
  const jobs = [];
  for (const a of blocks) for (const b of blocks) jobs.push([a, b]);
  let done = 0, estimated = false;
  for (const [[a0, a1], [b0, b1]] of jobs) {
    // punti della richiesta: blocco sorgenti + blocco destinazioni (senza doppioni)
    const idx = [];
    for (let i = a0; i < a1; i++) idx.push(i);
    if (b0 !== a0) for (let j = b0; j < b1; j++) idx.push(j);
    const srcPos = [], dstPos = [];
    for (let i = a0; i < a1; i++) srcPos.push(idx.indexOf(i));
    for (let j = b0; j < b1; j++) dstPos.push(idx.indexOf(j));
    const url = `${OSRM}/table/v1/driving/${idx.map(i => fmt(points[i])).join(';')}` +
      `?sources=${srcPos.join(';')}&destinations=${dstPos.join(';')}&annotations=duration,distance`;
    try {
      const data = await fetchJson(url);
      for (let si = 0; si < srcPos.length; si++) {
        for (let di = 0; di < dstPos.length; di++) {
          const i = a0 + si, j = b0 + di;
          const d = data.durations[si][di], m = data.distances[si][di];
          if (d == null || m == null) {
            const e = estimate(points[i], points[j]);
            dur[i][j] = e.dur; dist[i][j] = e.dist; estimated = true;
          } else { dur[i][j] = d; dist[i][j] = m; }
        }
      }
    } catch (e) {
      console.warn('OSRM non disponibile, uso stima', e);
      estimated = true;
      for (let i = a0; i < a1; i++) for (let j = b0; j < b1; j++) {
        const est = estimate(points[i], points[j]);
        dur[i][j] = i === j ? 0 : est.dur; dist[i][j] = i === j ? 0 : est.dist;
      }
    }
    done++;
    onProgress?.(done, jobs.length);
  }
  return { dur, dist, estimated };
}

/** Tempi e distanze da un punto verso tutti gli altri (per ripartire dalla posizione GPS). */
export async function rowFrom(origin, points) {
  const dur = new Array(points.length), dist = new Array(points.length);
  for (let s = 0; s < points.length; s += 99) {
    const chunk = points.slice(s, s + 99);
    const url = `${OSRM}/table/v1/driving/${[origin, ...chunk].map(fmt).join(';')}` +
      `?sources=0&annotations=duration,distance`;
    try {
      const data = await fetchJson(url);
      chunk.forEach((p, k) => {
        const d = data.durations[0][k + 1], m = data.distances[0][k + 1];
        if (d == null) { const e = estimate(origin, p); dur[s + k] = e.dur; dist[s + k] = e.dist; }
        else { dur[s + k] = d; dist[s + k] = m; }
      });
    } catch {
      chunk.forEach((p, k) => { const e = estimate(origin, p); dur[s + k] = e.dur; dist[s + k] = e.dist; });
    }
  }
  return { dur, dist };
}

/** Linea del percorso da disegnare sulla mappa (GeoJSON LineString) e distanza totale. */
export async function routeLine(points) {
  if (points.length < 2) return null;
  const coords = [];
  let distance = 0, duration = 0;
  const STEP = 60;
  for (let s = 0; s < points.length - 1; s += STEP - 1) {
    const chunk = points.slice(s, s + STEP);
    if (chunk.length < 2) break;
    const url = `${OSRM}/route/v1/driving/${chunk.map(fmt).join(';')}?overview=full&geometries=geojson&continue_straight=false`;
    try {
      const data = await fetchJson(url, 2);
      const r = data.routes[0];
      coords.push(...(coords.length ? r.geometry.coordinates.slice(1) : r.geometry.coordinates));
      distance += r.distance; duration += r.duration;
    } catch {
      chunk.forEach(p => coords.push([p.lon, p.lat]));
    }
  }
  return { type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: { distance, duration } };
}
