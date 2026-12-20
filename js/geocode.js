// Ricerca indirizzi: Photon (komoot), basato su OpenStreetMap, gratuito e senza chiave.
// I risultati sono favoriti vicino alla filiale (bias di posizione).

const PHOTON = 'https://photon.komoot.io';

function label(p) {
  const street = p.street ? `${p.street}${p.housenumber ? ', ' + p.housenumber : ''}` : '';
  const named = p.name && p.name !== p.street ? p.name : '';
  const title = [named, street].filter(Boolean).join(', ') || p.city || p.county || '';
  const sub = [p.postcode, p.city || p.town || p.village || p.district, p.county && p.county !== p.city ? p.countycode || '' : '']
    .filter(Boolean).join(' ');
  return { title, sub: sub || [p.state, p.country].filter(Boolean).join(', ') };
}

function toResult(f) {
  const p = f.properties;
  const { title, sub } = label(p);
  return {
    title, sub,
    lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0],
    exact: !!p.housenumber,
  };
}

let ctrl = null;

// Photon a volte propone vie diverse con lo stesso numero civico: riordiniamo
// i risultati mettendo prima quelli che contengono più parole cercate.
const STOP = new Set(['via', 'viale', 'v', 'piazza', 'p', 'za', 'corso', 'c', 'so', 'vicolo', 'largo', 'strada', 'str', 'di', 'del', 'della', 'dei', 'delle', 'degli', 'da', 'e', 'a', 'in']);
const norm = t => t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ');
function rerank(q, results) {
  const words = norm(q).split(/\s+/).filter(w => w && !STOP.has(w) && !/^\d+[a-z]?$/.test(w));
  const num = (q.match(/\b(\d+[a-zA-Z]?)\b/) || [])[1];
  if (!words.length) return results;
  return results.map((r, i) => {
    const hay = norm(r.title + ' ' + r.sub);
    const found = words.filter(w => hay.includes(w)).length / words.length;
    const numOk = num && norm(r.title).split(/\s+/).includes(num.toLowerCase()) ? 0.2 : 0;
    return { r, score: found + numOk - i * 0.001 };
  }).sort((a, b) => b.score - a.score).map(x => x.r);
}

/** Cerca un indirizzo. near = {lat, lon} per favorire i risultati in zona. */
export async function search(q, near) {
  ctrl?.abort();
  ctrl = new AbortController();
  const params = new URLSearchParams({ q, limit: '8' });
  if (near) { params.set('lat', near.lat); params.set('lon', near.lon); params.set('location_bias_scale', '0.3'); }
  // limitiamo all'Italia e dintorni (bbox ampio)
  params.set('bbox', '6.5,36.5,18.6,47.2');
  const signal = ctrl.signal;
  // il servizio gratuito ogni tanto non risponde: riprova un paio di volte
  let res, lastErr;
  for (let k = 0; k < 3; k++) {
    try {
      res = await fetch(`${PHOTON}/api/?${params}`, { signal });
      if (res.ok) break;
      lastErr = new Error('Ricerca non disponibile (' + res.status + ')');
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      lastErr = e;
    }
    res = null;
    await new Promise(r => setTimeout(r, 800 * (k + 1)));
    if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  }
  if (!res) throw lastErr;
  const data = await res.json();
  const seen = new Set();
  return rerank(q, data.features.map(toResult)).filter(r => {
    const k = r.title + '|' + r.sub;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Indirizzo più vicino a un punto della mappa. */
export async function reverse(lat, lon) {
  try {
    const res = await fetch(`${PHOTON}/reverse?lat=${lat}&lon=${lon}&limit=1`);
    const data = await res.json();
    if (data.features?.length) {
      const r = toResult(data.features[0]);
      return { ...r, lat, lon };
    }
  } catch { /* offline */ }
  return { title: `Punto sulla mappa`, sub: `${lat.toFixed(5)}, ${lon.toFixed(5)}`, lat, lon, exact: false };
}
