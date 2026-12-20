import { db, persist, usage } from './db.js';
import { search, reverse } from './geocode.js';
import { matrix, rowFrom, routeLine, haversine } from './routing.js';

/* ============ Utilità ============ */
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const pad2 = n => String(n).padStart(2, '0');
const todayStr = (d = new Date()) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const secOfDay = (d = new Date()) => d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
const hhmmToSec = s => { if (!s) return null; const [h, m] = s.split(':').map(Number); return h * 3600 + m * 60; };
const secToHHMM = s => { if (s == null || !isFinite(s)) return '–'; s = Math.round(s / 60) * 60; return `${pad2(Math.floor(s / 3600) % 24)}:${pad2(Math.floor(s % 3600 / 60))}`; };
const fmtDur = s => { const m = Math.round(s / 60); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${pad2(m % 60)}`; };
const fmtKm = m => `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`;
const DAYS = ['domenica', 'lunedì', 'martedì', 'mercoledì', 'giovedì', 'venerdì', 'sabato'];
const MONTHS = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
const dateLabel = ds => { const d = new Date(ds + 'T12:00'); return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`; };
const pkey = p => `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`;

function toast(msg, action, ms = 3500) {
  const el = $('#toast');
  el.innerHTML = `<span>${esc(msg)}</span>${action ? `<button>${esc(action.label)}</button>` : ''}`;
  el.hidden = false;
  if (action) el.querySelector('button').onclick = () => { el.hidden = true; action.run(); };
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { el.hidden = true; }, ms);
}
function busy(text) { $('#busy').hidden = !text; if (text) $('#busy-text').textContent = text; }

/* ============ Stato ============ */
const DEFAULTS = {
  depot: null,          // { lat, lon, title, sub }
  service: 2,           // minuti di sosta standard
  navApp: 'apple',      // apple | google | waze
};
let settings = { ...DEFAULTS };
let route = null;       // giro attivo
const photoUrls = new Map();

function newRoute() {
  const depot = settings.depot;
  return {
    id: uid(), date: todayStr(), createdAt: Date.now(), startedAt: null, finishedAt: null,
    start: depot, end: depot, stops: [], order: [], dirty: false, plan: null, matrix: null, line: null, summary: null,
  };
}

async function save() {
  if (route) await db.putRoute(route);
}

const stopById = id => route.stops.find(s => s.id === id);
const orderedStops = () => {
  const byId = new Map(route.stops.map(s => [s.id, s]));
  const out = route.order.map(id => byId.get(id)).filter(Boolean);
  for (const s of route.stops) if (!route.order.includes(s.id)) out.push(s);
  return out;
};
const pending = () => orderedStops().filter(s => s.status === 'pending');
const doneStops = () => route.stops.filter(s => s.status !== 'pending').sort((a, b) => a.doneAt - b.doneAt);
const stopNumber = s => { const i = route.order.indexOf(s.id); return i >= 0 ? i + 1 : route.order.length + 1 + route.stops.filter(x => !route.order.includes(x.id)).indexOf(s); };
const isPickup = s => s.type === 'pickup';
const statusText = s => s.status === 'ok' ? (isPickup(s) ? 'Ritirato' : 'Consegnato') : s.status === 'fail' ? (isPickup(s) ? 'Non ritirato' : 'Non consegnato') : 'Da fare';

/* ============ Matrice tempi (con cache) ============ */
function routePoints() {
  return [route.start, ...route.stops, route.end];
}
async function ensureMatrix() {
  const pts = routePoints();
  const keys = pts.map(pkey);
  const m = route.matrix;
  if (m && keys.every(k => m.keys.includes(k))) return m;
  const uniq = [...new Set(keys)];
  const uniqPts = uniq.map(k => pts[keys.indexOf(k)]);
  busy('Calcolo tempi di guida…');
  const res = await matrix(uniqPts, (d, t) => busy(`Calcolo tempi di guida… ${Math.round(d / t * 100)}%`));
  route.matrix = { keys: uniq, dur: res.dur, dist: res.dist, estimated: res.estimated };
  return route.matrix;
}
function mget(field, a, b) {
  const m = route.matrix;
  if (m) {
    const i = m.keys.indexOf(pkey(a)), j = m.keys.indexOf(pkey(b));
    if (i >= 0 && j >= 0) return m[field][i][j];
  }
  const d = haversine(a, b) * 1.35;
  return field === 'dur' ? d / (38 / 3.6) : d;
}

/* ============ Ottimizzazione ============ */
let worker = null;
function runOptimizer(input) {
  worker = worker || new Worker('js/opt-worker.js', { type: 'module' });
  return new Promise((resolve, reject) => {
    worker.onmessage = e => e.data.ok ? resolve(e.data.result) : reject(new Error(e.data.error));
    worker.onerror = e => reject(new Error(e.message || 'errore ottimizzatore'));
    worker.postMessage(input);
  });
}

/**
 * Calcola l'ordine migliore delle fermate ancora da fare.
 * opts.fromStop: id della fermata da cui ricominciare (diventa la prossima)
 * opts.fromGps: {lat, lon} posizione attuale
 */
async function optimizeRoute(opts = {}) {
  if (!route.start) { toast('Imposta prima la filiale nelle Impostazioni'); showView('settings'); return; }
  let todo = pending();
  if (!todo.length) { toast('Nessuna fermata da ottimizzare'); return; }
  try {
    await ensureMatrix();
    let origin = route.start, fixedFirst = null;
    const now = secOfDay();
    let startTime = now;
    if (opts.fromStop) {
      fixedFirst = stopById(opts.fromStop);
      todo = todo.filter(s => s.id !== fixedFirst.id);
      origin = fixedFirst;
      const prev = opts.fromGps || doneStops().at(-1) || route.start;
      startTime = now + mget('dur', prev, fixedFirst) + fixedFirst.service * 60;
    }
    const pts = [origin, ...todo, route.end];
    const n = pts.length;
    const dur = pts.map(a => pts.map(b => mget('dur', a, b)));
    if (opts.fromGps && !opts.fromStop) {
      busy('Calcolo dalla tua posizione…');
      const row = await rowFrom(opts.fromGps, pts.slice(1));
      dur[0] = [0, ...row.dur];
    }
    busy('Ottimizzo il giro…');
    const res = await runOptimizer({
      dur, startTime,
      timeLimitMs: Math.min(4000, 800 + todo.length * 25),
      stops: todo.map(s => ({ service: s.service * 60, from: hhmmToSec(s.from), to: hhmmToSec(s.to), pref: s.pref })),
    });
    void n;
    const newPending = res.order.map(i => todo[i].id);
    const done = doneStops().map(s => s.id);
    route.order = [...done, ...(fixedFirst ? [fixedFirst.id] : []), ...newPending];
    route.dirty = false;
    route.optimizedAt = Date.now();
    route.line = null;
    await save();
    busy(null);
    const late = computePlan().lateCount;
    render();
    fitMap();
    drawLine();
    toast(late ? `Giro calcolato: ${late === 1 ? '1 fermata' : late + ' fermate'} in ritardo sulla fascia oraria` : 'Giro calcolato ✓');
  } catch (e) {
    busy(null);
    console.error(e);
    toast('Errore nel calcolo: ' + e.message);
  }
}

/** Orari stimati per le fermate da fare, partendo da adesso (o dall'inizio previsto). */
function computePlan() {
  const list = pending();
  const done = doneStops();
  let t = secOfDay();
  let prev = done.at(-1) || route.start;
  const etas = {};
  let lateCount = 0, dist = 0;
  if (!prev) return { etas, lateCount, end: null, dist: 0 };
  for (const s of list) {
    t += mget('dur', prev, s);
    dist += mget('dist', prev, s);
    const from = hhmmToSec(s.from), to = hhmmToSec(s.to);
    if (from != null && t < from) t = from;
    const late = to != null && t > to;
    if (late) lateCount++;
    etas[s.id] = { t, late };
    t += s.service * 60;
    prev = s;
  }
  if (route.end) { t += mget('dur', prev, route.end); dist += mget('dist', prev, route.end); }
  return { etas, lateCount, end: t, dist };
}

function executedDistance() {
  let prev = route.start, d = 0;
  if (!prev) return 0;
  for (const s of doneStops()) { d += mget('dist', prev, s); prev = s; }
  if (route.end) d += mget('dist', prev, route.end);
  return d;
}

/* ============ Mappa ============ */
let map = null, markers = [], depotMarker = null, mapReady = false;

function initMap() {
  const center = settings.depot ? [settings.depot.lon, settings.depot.lat] : [12.0, 45.6];
  map = new maplibregl.Map({
    container: 'map',
    style: 'https://tiles.openfreemap.org/styles/dark',
    center, zoom: settings.depot ? 12 : 6,
    attributionControl: { compact: true },
    pitchWithRotate: false, dragRotate: false,
  });
  map.touchZoomRotate.disableRotation();
  map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true, showAccuracyCircle: false }), 'top-left');
  map.on('load', () => {
    mapReady = true;
    map.addSource('route', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({ id: 'route-casing', type: 'line', source: 'route', paint: { 'line-color': '#0b1220', 'line-width': 7 }, layout: { 'line-join': 'round', 'line-cap': 'round' } });
    map.addLayer({ id: 'route-line', type: 'line', source: 'route', paint: { 'line-color': '#3b82f6', 'line-width': 4 }, layout: { 'line-join': 'round', 'line-cap': 'round' } });
    if (route?.line) map.getSource('route').setData(route.line);
    renderMarkers(true);
  });
}

function renderMarkers(fit = false) {
  if (!map) return;
  markers.forEach(m => m.remove());
  markers = [];
  depotMarker?.remove();
  if (route?.start) {
    const el = document.createElement('div');
    el.className = 'pin depot';
    el.innerHTML = '<span>🏠</span>';
    depotMarker = new maplibregl.Marker({ element: el, anchor: 'bottom-left' }).setLngLat([route.start.lon, route.start.lat]).addTo(map);
  }
  if (!route) return;
  const plan = computePlan();
  const next = pending()[0];
  // prima le completate, poi le altre (così quelle da fare stanno sopra)
  const list = [...doneStops(), ...pending().reverse()];
  for (const s of list) {
    const el = document.createElement('div');
    const cls = ['pin'];
    if (isPickup(s)) cls.push('pickup');
    if (s.status === 'ok') cls.push('ok');
    if (s.status === 'fail') cls.push('fail');
    if (plan.etas[s.id]?.late) cls.push('late');
    if (next && s.id === next.id) cls.push('next');
    el.className = cls.join(' ');
    el.innerHTML = `<span>${s.status === 'ok' ? '✓' : s.status === 'fail' ? '✕' : stopNumber(s)}</span>`;
    el.addEventListener('click', ev => { ev.stopPropagation(); openStop(s.id); });
    markers.push(new maplibregl.Marker({ element: el, anchor: 'bottom-left' }).setLngLat([s.lon, s.lat]).addTo(map));
  }
  if (fit) fitMap();
}

function fitMap() {
  if (!map || !route) return;
  const pts = [...route.stops, route.start].filter(Boolean);
  if (!pts.length) return;
  if (pts.length === 1) { map.jumpTo({ center: [pts[0].lon, pts[0].lat], zoom: 13 }); return; }
  const b = new maplibregl.LngLatBounds();
  pts.forEach(p => b.extend([p.lon, p.lat]));
  map.fitBounds(b, { padding: 50, maxZoom: 15, duration: 0 });
}

async function drawLine() {
  if (!route || !route.start) return;
  const list = pending();
  if (!list.length) { setLine(null); return; }
  const prev = doneStops().at(-1) || route.start;
  const pts = [prev, ...list, route.end];
  const line = await routeLine(pts);
  route.line = line;
  setLine(line);
  save();
}
function setLine(line) {
  if (mapReady) map.getSource('route').setData(line || { type: 'FeatureCollection', features: [] });
}

/* ============ Rendering giro ============ */
function render() {
  if (!route) return;
  const head = $('#route-head');
  const all = route.stops.length;
  const done = route.stops.filter(s => s.status !== 'pending').length;
  const plan = computePlan();
  const list = pending();
  const est = route.matrix?.estimated;

  let chips = '';
  if (all) {
    chips += `<span class="chip">${done}/${all} fatte</span>`;
    if (list.length && plan.end != null) chips += `<span class="chip">Rientro ~${secToHHMM(plan.end)}</span>`;
    if (list.length) chips += `<span class="chip">${fmtKm(plan.dist)} rimasti</span>`;
    if (plan.lateCount) chips += `<span class="chip bad">${plan.lateCount} in ritardo</span>`;
    if (route.dirty && list.length) chips += `<span class="chip warn">Da ricalcolare</span>`;
    if (est) chips += `<span class="chip warn">Tempi stimati</span>`;
  }
  const started = !!route.startedAt;
  head.innerHTML = `
    <div class="rh-top">
      <div class="rh-title">${route.date === todayStr() ? 'Oggi' : dateLabel(route.date)}</div>
      <div class="rh-sub">${route.finishedAt ? 'Giro terminato' : started ? 'Iniziato alle ' + secToHHMM(secOfDay(new Date(route.startedAt))) : all ? 'Non ancora iniziato' : ''}</div>
    </div>
    ${all ? `<div class="progress"><div style="width:${all ? done / all * 100 : 0}%"></div></div>` : ''}
    <div class="chips">${chips}</div>`;

  // Azioni
  let actions = `<button class="btn" id="a-add">＋ Aggiungi</button>`;
  if (list.length) actions += `<button class="btn ${route.dirty || !route.optimizedAt ? 'primary' : ''}" id="a-opt">⚡ Ottimizza</button>`;
  if (all && !started && list.length) actions += `<button class="btn ok" id="a-start">▶ Inizia</button>`;
  if (started && !route.finishedAt) actions += `<button class="btn" id="a-finish">🏁 Termina</button>`;
  if (route.finishedAt) actions = `<button class="btn primary" id="a-new">＋ Nuovo giro</button>`;
  head.insertAdjacentHTML('beforeend', `<div class="actions" style="padding:10px 0 4px">${actions}</div>`);
  $('#a-add')?.addEventListener('click', () => openAdd());
  $('#a-opt')?.addEventListener('click', onOptimizeClick);
  $('#a-start')?.addEventListener('click', startRoute);
  $('#a-finish')?.addEventListener('click', finishRoute);
  $('#a-new')?.addEventListener('click', () => createNewRoute(true));

  // Prossima fermata
  const next = list[0];
  const nc = $('#next-card');
  if (next && started && !route.finishedAt) {
    const e = plan.etas[next.id];
    nc.innerHTML = `
      <div class="next">
        <div class="lbl">Prossima · n° ${stopNumber(next)}</div>
        <div class="addr">${esc(next.title)}</div>
        <div class="meta">${esc(next.sub)}${e ? ` · arrivo ~${secToHHMM(e.t)}` : ''}${windowText(next) ? ' · ' + windowText(next) : ''}</div>
        <div class="meta">${isPickup(next) ? '<span class="badge p">Ritiro</span>' : ''}${next.packages > 1 ? `<span class="badge">${next.packages} pacchi</span>` : ''}${e?.late ? '<span class="badge bad">in ritardo</span>' : ''}</div>
        ${next.notes ? `<div class="note">${esc(next.notes)}</div>` : ''}
        <div class="thumbs" id="next-thumbs"></div>
        <div class="row"><button class="btn primary big" id="n-nav">🧭 Naviga</button></div>
        <div class="row">
          <button class="btn ok big" id="n-ok">✓ ${isPickup(next) ? 'Ritirato' : 'Consegnato'}</button>
          <button class="btn bad big" id="n-fail">✕ ${isPickup(next) ? 'Non ritirato' : 'Non consegn.'}</button>
        </div>
      </div>`;
    fillThumbs($('#next-thumbs'), next);
    $('#n-nav').onclick = () => navigate(next);
    $('#n-ok').onclick = () => setStatus(next.id, 'ok');
    $('#n-fail').onclick = () => setStatus(next.id, 'fail');
    nc.querySelector('.addr').onclick = () => openStop(next.id);
  } else nc.innerHTML = '';

  // Lista
  const sl = $('#stop-list');
  if (!all) {
    sl.innerHTML = `<div class="empty"><div class="big">📦</div><p>Aggiungi le fermate di oggi e premi <b>Ottimizza</b> per creare il giro.</p>
      ${!settings.depot ? '<p class="small">Prima imposta la tua filiale in <b>Impostazioni</b>.</p>' : ''}
      <button class="btn" id="copy-prev">Copia fermate da un giro precedente</button></div>`;
    $('#copy-prev').onclick = () => { showView('storico'); toast('Apri un giro e premi “Copia fermate”'); };
  } else {
    let html = '';
    const rest = started && !route.finishedAt ? list.slice(1) : list;
    if (rest.length) {
      html += `<div class="list-title"><span>${started ? 'Dopo' : 'Fermate'} (${rest.length})</span></div>`;
      html += rest.map(s => stopRow(s, plan)).join('');
    }
    const d = doneStops().reverse();
    if (d.length) {
      html += `<div class="list-title"><span>Completate (${d.length})</span></div>`;
      html += d.map(s => stopRow(s, plan)).join('');
    }
    sl.innerHTML = html;
    sl.querySelectorAll('.stop').forEach(el => el.onclick = () => openStop(el.dataset.id));
  }
  renderMarkers();
}

function windowText(s) {
  if (s.from && s.to) return `${s.from}–${s.to}`;
  if (s.to) return `entro ${s.to}`;
  if (s.from) return `dalle ${s.from}`;
  return '';
}

function stopRow(s, plan) {
  const e = plan.etas[s.id];
  const cls = ['stop', isPickup(s) ? 'pickup' : '', s.status === 'ok' ? 'ok' : '', s.status === 'fail' ? 'fail' : ''].join(' ');
  const badges = [
    isPickup(s) ? '<span class="badge p">Ritiro</span>' : '',
    windowText(s) ? `<span class="badge w">${windowText(s)}</span>` : '',
    s.pref === 0 ? '<span class="badge">Prima</span>' : s.pref === 2 ? '<span class="badge">Ultima</span>' : '',
    s.photos?.length ? `<span class="badge">📷 ${s.photos.length}</span>` : '',
    s.notes ? '<span class="badge">📝</span>' : '',
  ].join('');
  const right = s.status !== 'pending'
    ? `<div class="eta">${secToHHMM(secOfDay(new Date(s.doneAt)))}<small>${statusText(s)}</small></div>`
    : e ? `<div class="eta ${e.late ? 'late' : ''}">${secToHHMM(e.t)}<small>${e.late ? 'ritardo' : 'arrivo'}</small></div>` : '';
  return `<div class="${cls}" data-id="${s.id}">
    <div class="num">${s.status === 'ok' ? '✓' : s.status === 'fail' ? '✕' : stopNumber(s)}</div>
    <div class="body"><div class="t">${esc(s.title)}</div><div class="s">${badges}${esc(s.notes || s.sub)}</div></div>
    ${right}</div>`;
}

/* ============ Azioni giro ============ */
async function onOptimizeClick() {
  const started = route.startedAt && doneStops().length;
  if (started) {
    // dopo alcune consegne: riparte dalla posizione attuale
    const pos = await getPosition().catch(() => null);
    await optimizeRoute(pos ? { fromGps: pos } : {});
  } else await optimizeRoute();
}

function getPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('GPS non disponibile'));
    navigator.geolocation.getCurrentPosition(p => resolve({ lat: p.coords.latitude, lon: p.coords.longitude }), reject,
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 });
  });
}

async function startRoute() {
  if (route.dirty || !route.optimizedAt) await optimizeRoute();
  route.startedAt = Date.now();
  await save();
  render();
  toast('Buon giro! 🚚');
}

async function finishRoute() {
  const left = pending().length;
  if (left && !confirm(`Mancano ${left} fermate. Terminare comunque il giro?`)) return;
  route.finishedAt = Date.now();
  route.summary = summarize(route);
  await save();
  render();
  toast('Giro salvato nello storico');
}

function summarize(r) {
  const stops = r.stops;
  return {
    stops: stops.length,
    ok: stops.filter(s => s.status === 'ok').length,
    fail: stops.filter(s => s.status === 'fail').length,
    skipped: stops.filter(s => s.status === 'pending').length,
    pickups: stops.filter(s => s.type === 'pickup').length,
    packages: stops.reduce((a, s) => a + (s.type === 'pickup' ? 0 : s.packages || 1), 0),
    km: executedDistance() / 1000,
    durationSec: r.startedAt ? Math.round(((r.finishedAt || Date.now()) - r.startedAt) / 1000) : 0,
  };
}

async function createNewRoute(ask) {
  if (ask && route && route.stops.length && !route.finishedAt) {
    if (!confirm('Il giro attuale non è terminato. Salvarlo nello storico e iniziarne uno nuovo?')) return;
    route.finishedAt = Date.now();
    route.summary = summarize(route);
    await save();
  }
  route = newRoute();
  await db.set('currentRoute', route.id);
  await save();
  setLine(null);
  render();
  fitMap();
}

async function setStatus(id, status) {
  const s = stopById(id);
  const prevStatus = s.status, prevAt = s.doneAt;
  s.status = status;
  s.doneAt = status === 'pending' ? null : Date.now();
  if (!route.startedAt && status !== 'pending') route.startedAt = Date.now();
  await save();
  closeSheets();
  render();
  if (pending().length === 0 && status !== 'pending') {
    toast('Tutte le fermate fatte! Premi Termina per chiudere il giro.', null, 5000);
  } else if (status !== 'pending') {
    toast(`${statusText(s)}: ${s.title}`, { label: 'Annulla', run: async () => { s.status = prevStatus; s.doneAt = prevAt; await save(); render(); } });
  }
  drawLine();
}

function navigate(s) {
  const ll = `${s.lat},${s.lon}`;
  const urls = {
    apple: `https://maps.apple.com/?daddr=${ll}&dirflg=d`,
    google: `https://www.google.com/maps/dir/?api=1&destination=${ll}&travelmode=driving`,
    waze: `https://waze.com/ul?ll=${ll}&navigate=yes`,
  };
  const url = urls[settings.navApp] || urls.apple;
  if (settings.navApp === 'apple') location.href = url; else window.open(url, '_blank');
}

/* ============ Aggiunta fermate ============ */
let addMode = 'stop'; // stop | depot | change:<id>
let addTimer = null;

function openAdd(mode = 'stop') {
  addMode = mode;
  $('#add-input').value = '';
  $('#add-results').innerHTML = '';
  $('#add-hint').hidden = true;
  $('#add-input').placeholder = mode === 'depot' ? 'Indirizzo della filiale…' : "Scrivi l'indirizzo…";
  openSheet('#sheet-add');
  setTimeout(() => $('#add-input').focus(), 50);
}

$('#add-input').addEventListener('input', e => {
  const q = e.target.value.trim();
  clearTimeout(addTimer);
  if (q.length < 3) { $('#add-results').innerHTML = ''; return; }
  addTimer = setTimeout(() => doSearch(q), 350);
});
$('#add-input').addEventListener('keydown', e => {
  if (e.key === 'Enter') { const first = $('#add-results .result'); if (first) first.click(); }
});

async function doSearch(q) {
  const near = settings.depot || route?.start;
  try {
    const res = await search(q, near);
    if (!res.length) { $('#add-results').innerHTML = `<div class="empty small">Nessun risultato. Prova a scrivere via, numero e paese, oppure usa <b>Mappa</b>.</div>`; return; }
    $('#add-results').innerHTML = res.map((r, i) => `<button class="result" data-i="${i}">
      <div class="t">${esc(r.title)}</div><div class="s">${esc(r.sub)}</div>
      ${!r.exact ? '<div class="warn">Senza numero civico: controlla il punto sulla mappa</div>' : ''}</button>`).join('');
    $('#add-results').querySelectorAll('.result').forEach(b => b.onclick = () => pickResult(res[+b.dataset.i]));
  } catch (e) {
    if (e.name === 'AbortError') return;
    $('#add-results').innerHTML = `<div class="empty small">Ricerca non disponibile (${esc(e.message)}). Controlla la connessione o usa <b>Mappa</b>.</div>`;
  }
}

async function pickResult(r) {
  if (addMode === 'depot') {
    settings.depot = { lat: r.lat, lon: r.lon, title: r.title, sub: r.sub };
    await db.set('settings', settings);
    if (route && !route.startedAt) { route.start = settings.depot; route.end = settings.depot; route.matrix = null; route.dirty = true; await save(); }
    closeSheets();
    renderSettings(); render(); renderMarkers(true);
    toast('Filiale salvata');
    return;
  }
  if (addMode.startsWith('change:')) {
    const s = stopById(addMode.slice(7));
    Object.assign(s, { title: r.title, sub: r.sub, lat: r.lat, lon: r.lon });
    route.dirty = true;
    await save();
    closeSheets(); render(); openStop(s.id);
    return;
  }
  const s = {
    id: uid(), title: r.title, sub: r.sub, lat: r.lat, lon: r.lon,
    type: 'delivery', packages: 1, notes: '', from: '', to: '', service: settings.service, pref: 1,
    status: 'pending', doneAt: null, photos: [], createdAt: Date.now(),
  };
  route.stops.push(s);
  route.dirty = true;
  await save();
  render();
  // resta nel foglio per aggiungere velocemente la prossima
  $('#add-input').value = '';
  $('#add-results').innerHTML = `<div class="hint">✓ Aggiunta: <b>${esc(s.title)}</b> · <a href="#" id="edit-last" style="color:#93c5fd">dettagli, orario, foto</a></div>`;
  $('#edit-last').onclick = ev => { ev.preventDefault(); openStop(s.id); };
  $('#add-input').focus();
}

$('#add-voice').onclick = () => {
  $('#add-input').focus();
  showHint('Tocca il <b>microfono 🎙️</b> in basso a destra della tastiera e detta l\'indirizzo (es. “via Roma 5 Castelfranco”).');
};
$('#add-scan').onclick = () => {
  $('#add-input').focus();
  showHint('Tieni premuto nel campo di testo e scegli <b>“Scansiona testo”</b> (o l\'icona 📷 sulla tastiera): inquadra l\'indirizzo sull\'etichetta e tocca <b>Inserisci</b>.');
};
$('#add-map').onclick = () => startPick(addMode);

function showHint(html) { const h = $('#add-hint'); h.innerHTML = html; h.hidden = false; }

/* Scelta punto sulla mappa */
let pickMode = null;
function startPick(mode) {
  pickMode = mode;
  closeSheets();
  showView('giro');
  $('#view-giro').classList.add('picking');
  $('#pick-ui').hidden = false;
  setTimeout(() => map.resize(), 50);
}
function endPick() {
  $('#view-giro').classList.remove('picking');
  $('#pick-ui').hidden = true;
  setTimeout(() => map.resize(), 50);
}
$('#pick-cancel').onclick = endPick;
$('#pick-ok').onclick = async () => {
  const c = map.getCenter();
  endPick();
  const r = await reverse(c.lat, c.lng);
  addMode = pickMode;
  await pickResult({ ...r, lat: c.lat, lon: c.lng });
  if (pickMode === 'stop') closeSheets();
};

/* ============ Dettaglio fermata ============ */
let openStopId = null;

function openStop(id) {
  openStopId = id;
  renderStop();
  openSheet('#sheet-stop');
}

function renderStop() {
  const s = stopById(openStopId);
  if (!s) return;
  const body = $('#stop-body');
  const plan = computePlan();
  const e = plan.etas[s.id];
  const seg = (name, opts, val) => `<div class="seg" data-f="${name}">${opts.map(([v, l]) => `<button data-v="${v}" class="${String(val) === String(v) ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  body.innerHTML = `
    <div class="sd-head">
      <div class="muted small">N° ${stopNumber(s)} · ${statusText(s)}${e ? ` · arrivo ~${secToHHMM(e.t)}` : ''}</div>
      <div class="sd-addr">${esc(s.title)}</div>
      <div class="sd-sub">${esc(s.sub)}</div>
    </div>
    <div class="sd-status">
      ${s.status === 'pending' ? `
        <button class="btn ok" data-st="ok">✓ ${isPickup(s) ? 'Ritirato' : 'Consegnato'}</button>
        <button class="btn bad" data-st="fail">✕ ${isPickup(s) ? 'Non ritirato' : 'Non consegnato'}</button>`
      : `<button class="btn" data-st="pending">↺ Rimetti da fare</button>`}
    </div>
    ${s.status === 'pending' ? `<div class="sd-status">
      <button class="btn primary" id="sd-nav">🧭 Naviga</button>
      <button class="btn" id="sd-restart">⤴ Ricomincia da qui</button></div>` : ''}
    <div class="field col">
      <label for="sd-notes">Note</label>
      <textarea id="sd-notes" class="input" placeholder="Es. ritiro cartaceo, pacco pesante, entrare dalla stradina a destra…">${esc(s.notes)}</textarea>
    </div>
    <div class="field col">
      <div class="lab">Foto (${s.photos.length})</div>
      <div class="photos" id="sd-photos"></div>
    </div>
    <div class="field"><div class="lab">Tipo</div>${seg('type', [['delivery', 'Consegna'], ['pickup', 'Ritiro']], s.type)}</div>
    <div class="field"><div class="lab">Pacchi</div>
      <div class="stepper"><button data-pk="-1">−</button><span>${s.packages}</span><button data-pk="1">+</button></div></div>
    <div class="field col">
      <div class="lab">Orario di arrivo</div>
      <div class="times" style="margin-top:8px">
        <span class="muted">dalle</span><input type="time" id="sd-from" value="${esc(s.from)}">
        <span class="muted">alle</span><input type="time" id="sd-to" value="${esc(s.to)}">
      </div>
      <div class="muted small" style="margin-top:6px">Lascia vuoto per “qualsiasi orario”. Solo “alle” = entro quell'ora (es. chiusura negozio).</div>
    </div>
    <div class="field"><div class="lab">Ordine</div>${seg('pref', [[0, 'Prima'], [1, 'Automatico'], [2, 'Ultima']], s.pref)}</div>
    <div class="field"><div class="lab">Tempo di sosta</div>
      <div class="stepper"><button data-sv="-1">−</button><span>${s.service} min</span><button data-sv="1">+</button></div></div>
    <button class="link-row" id="sd-change">Cambia indirizzo <span>›</span></button>
    <button class="link-row" id="sd-dup">Duplica fermata <span>›</span></button>
    <button class="link-row danger" id="sd-del">Rimuovi fermata <span>›</span></button>
  `;
  body.querySelectorAll('[data-st]').forEach(b => b.onclick = () => setStatus(s.id, b.dataset.st));
  $('#sd-nav')?.addEventListener('click', () => navigate(s));
  $('#sd-restart')?.addEventListener('click', async () => { closeSheets(); await optimizeRoute({ fromStop: s.id }); });
  const notes = $('#sd-notes');
  notes.onchange = notes.onblur = async () => { if (s.notes !== notes.value) { s.notes = notes.value; await save(); render(); } };
  body.querySelectorAll('.seg').forEach(g => g.querySelectorAll('button').forEach(b => b.onclick = async () => {
    const f = g.dataset.f;
    s[f] = f === 'pref' ? +b.dataset.v : b.dataset.v;
    if (f === 'pref') route.dirty = true;
    await save(); renderStop(); render();
  }));
  body.querySelectorAll('[data-pk]').forEach(b => b.onclick = async () => { s.packages = Math.max(1, s.packages + +b.dataset.pk); await save(); renderStop(); });
  body.querySelectorAll('[data-sv]').forEach(b => b.onclick = async () => { s.service = Math.max(0, s.service + +b.dataset.sv); route.dirty = true; await save(); renderStop(); render(); });
  const timeChange = async () => {
    s.from = $('#sd-from').value; s.to = $('#sd-to').value;
    route.dirty = true; await save(); render();
  };
  $('#sd-from').onchange = timeChange; $('#sd-to').onchange = timeChange;
  $('#sd-change').onclick = () => openAdd('change:' + s.id);
  $('#sd-dup').onclick = async () => {
    const copy = { ...s, id: uid(), photos: [], status: 'pending', doneAt: null, createdAt: Date.now() };
    route.stops.push(copy); route.dirty = true; await save(); render(); openStop(copy.id); toast('Fermata duplicata');
  };
  $('#sd-del').onclick = async () => {
    if (!confirm('Rimuovere questa fermata?')) return;
    for (const pid of s.photos) await db.deletePhoto(pid);
    route.stops = route.stops.filter(x => x.id !== s.id);
    route.order = route.order.filter(x => x !== s.id);
    await save(); closeSheets(); render(); drawLine();
  };
  renderPhotos(s);
}

async function photoUrl(id) {
  if (photoUrls.has(id)) return photoUrls.get(id);
  const p = await db.getPhoto(id);
  if (!p) return null;
  const url = URL.createObjectURL(p.blob);
  photoUrls.set(id, url);
  return url;
}

async function fillThumbs(el, s) {
  if (!el || !s.photos?.length) return;
  for (const id of s.photos) {
    const url = await photoUrl(id);
    if (!url) continue;
    const img = document.createElement('img');
    img.src = url; img.onclick = () => viewPhoto(s, id);
    el.appendChild(img);
  }
}

async function renderPhotos(s) {
  const el = $('#sd-photos');
  el.innerHTML = '';
  for (const id of s.photos) {
    const url = await photoUrl(id);
    if (!url) continue;
    const img = document.createElement('img');
    img.src = url; img.alt = 'Foto'; img.onclick = () => viewPhoto(s, id);
    el.appendChild(img);
  }
  const add = document.createElement('button');
  add.className = 'add-photo'; add.textContent = '＋'; add.setAttribute('aria-label', 'Aggiungi foto');
  add.onclick = () => $('#photo-input').click();
  el.appendChild(add);
}

$('#photo-input').addEventListener('change', async e => {
  const files = [...e.target.files];
  e.target.value = '';
  const s = stopById(openStopId);
  if (!s || !files.length) return;
  busy('Salvo le foto…');
  try {
    for (const f of files) {
      const blob = await compress(f);
      const id = uid();
      await db.putPhoto({ id, stopId: s.id, routeId: route.id, blob, createdAt: Date.now() });
      s.photos.push(id);
    }
    await save();
  } catch (err) { toast('Errore foto: ' + err.message); }
  busy(null);
  renderStop(); render();
});

async function compress(file, max = 1600, q = 0.72) {
  let bmp;
  try { bmp = await createImageBitmap(file); }
  catch {
    bmp = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = URL.createObjectURL(file); });
  }
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return await new Promise(res => c.toBlob(b => res(b || file), 'image/jpeg', q));
}

let viewing = null;
async function viewPhoto(s, id, readOnly = false) {
  viewing = { s, id };
  $('#photo-big').src = await photoUrl(id);
  $('#pv-delete').hidden = readOnly;
  $('#photo-viewer').hidden = false;
}
$('#pv-close').onclick = () => { $('#photo-viewer').hidden = true; };
$('#pv-delete').onclick = async () => {
  if (!viewing || !confirm('Eliminare questa foto?')) return;
  const { s, id } = viewing;
  s.photos = s.photos.filter(x => x !== id);
  await db.deletePhoto(id);
  await save();
  $('#photo-viewer').hidden = true;
  renderStop(); render();
};

/* ============ Fogli e viste ============ */
function openSheet(sel) {
  document.querySelectorAll('.sheet').forEach(s => { if ('#' + s.id !== sel) s.hidden = true; });
  $('#sheet-backdrop').hidden = false;
  $(sel).hidden = false;
  $(sel).scrollTop = 0;
}
function closeSheets() {
  document.activeElement?.blur?.();
  document.querySelectorAll('.sheet').forEach(s => s.hidden = true);
  $('#sheet-backdrop').hidden = true;
}
$('#sheet-backdrop').onclick = closeSheets;
document.querySelectorAll('[data-close]').forEach(b => b.onclick = closeSheets);

function showView(name) {
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + name));
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.view === name));
  if (name === 'giro') setTimeout(() => map?.resize(), 30);
  if (name === 'storico') renderHistory();
  if (name === 'stats') renderStats();
  if (name === 'settings') renderSettings();
}
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => showView(b.dataset.view));
$('#btn-map-size').onclick = () => { $('#view-giro').classList.toggle('map-big'); setTimeout(() => map.resize(), 300); };

/* ============ Storico ============ */
async function pastRoutes() {
  const all = await db.allRoutes();
  return all.filter(r => r.stops.length).sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
}

async function renderHistory() {
  const list = await pastRoutes();
  const el = $('#hist-list');
  if (!list.length) { el.innerHTML = '<div class="empty">Ancora nessun giro salvato.</div>'; return; }
  let html = '', curMonth = '';
  for (const r of list) {
    const m = r.date.slice(0, 7);
    if (m !== curMonth) { curMonth = m; const [y, mm] = m.split('-'); html += `<div class="month">${MONTHS[+mm - 1]} ${y}</div>`; }
    const sm = r.summary || summarizeLoose(r);
    html += `<button class="card hist-item" data-id="${r.id}">
      <div><div class="d">${dateLabel(r.date)}${r.id === route?.id ? ' · in corso' : ''}</div>
      <div class="m">${sm.ok}/${sm.stops} fatte${sm.fail ? ` · ${sm.fail} non riuscite` : ''}${sm.km ? ` · ${sm.km.toFixed(0)} km` : ''}${sm.durationSec ? ` · ${fmtDur(sm.durationSec)}` : ''}</div></div>
      <span class="muted">›</span></button>`;
  }
  el.innerHTML = html;
  el.querySelectorAll('.hist-item').forEach(b => b.onclick = () => openRoute(b.dataset.id));
}

function summarizeLoose(r) {
  const st = r.stops;
  return { stops: st.length, ok: st.filter(s => s.status === 'ok').length, fail: st.filter(s => s.status === 'fail').length, km: 0, durationSec: 0 };
}

let histTimer = null;
$('#hist-search').addEventListener('input', e => {
  clearTimeout(histTimer);
  histTimer = setTimeout(() => histSearch(e.target.value.trim().toLowerCase()), 250);
});
async function histSearch(q) {
  const el = $('#hist-results');
  if (q.length < 2) { el.innerHTML = ''; $('#hist-list').hidden = false; return; }
  $('#hist-list').hidden = true;
  const list = await pastRoutes();
  const hits = [];
  for (const r of list) for (const s of r.stops) {
    if ((s.title + ' ' + s.sub + ' ' + (s.notes || '')).toLowerCase().includes(q)) hits.push({ r, s });
  }
  el.innerHTML = hits.length ? `<div class="month">${hits.length} risultati</div>` + hits.slice(0, 200).map(({ r, s }) => `
    <button class="card hist-item" data-id="${r.id}">
      <div><div class="d">${esc(s.title)}</div>
      <div class="m">${dateLabel(r.date)} ${r.date.slice(0, 4)} · ${statusText(s)}${s.doneAt ? ' alle ' + secToHHMM(secOfDay(new Date(s.doneAt))) : ''}</div>
      ${s.notes ? `<div class="m">📝 ${esc(s.notes)}</div>` : ''}</div><span class="muted">›</span></button>`).join('')
    : '<div class="empty">Nessun risultato</div>';
  el.querySelectorAll('.hist-item').forEach(b => b.onclick = () => openRoute(b.dataset.id));
}

async function openRoute(id) {
  const r = await db.getRoute(id);
  if (!r) return;
  const sm = r.summary || summarizeLoose(r);
  const byOrder = [...r.stops].sort((a, b) => (a.doneAt || Infinity) - (b.doneAt || Infinity));
  $('#route-body').innerHTML = `
    <div class="sd-head">
      <div class="sd-addr">${dateLabel(r.date)} ${r.date.slice(0, 4)}</div>
      <div class="sd-sub">${r.startedAt ? `${secToHHMM(secOfDay(new Date(r.startedAt)))} – ${r.finishedAt ? secToHHMM(secOfDay(new Date(r.finishedAt))) : '…'} · ` : ''}${sm.ok}/${sm.stops} fatte${sm.km ? ` · ${sm.km.toFixed(1)} km` : ''}</div>
    </div>
    <div class="sd-status">
      ${r.id !== route?.id ? '<button class="btn" id="rt-copy">Copia fermate nel giro di oggi</button>' : ''}
      ${r.id !== route?.id ? '<button class="btn danger" id="rt-del">Elimina</button>' : ''}
    </div>
    ${byOrder.map((s, i) => `<div class="stop ${s.type === 'pickup' ? 'pickup' : ''} ${s.status === 'ok' ? 'ok' : ''} ${s.status === 'fail' ? 'fail' : ''}" data-id="${s.id}">
      <div class="num">${i + 1}</div>
      <div class="body"><div class="t">${esc(s.title)}</div><div class="s">${statusText(s)}${s.doneAt ? ' alle ' + secToHHMM(secOfDay(new Date(s.doneAt))) : ''} · ${esc(s.sub)}</div>
      ${s.notes ? `<div class="s">📝 ${esc(s.notes)}</div>` : ''}
      <div class="thumbs" data-thumbs="${s.id}"></div></div></div>`).join('')}`;
  openSheet('#sheet-route');
  for (const s of r.stops) {
    const el = document.querySelector(`[data-thumbs="${s.id}"]`);
    for (const pid of s.photos || []) {
      const url = await photoUrl(pid);
      if (!url) continue;
      const img = document.createElement('img'); img.src = url; img.onclick = () => viewPhoto(s, pid, true);
      el.appendChild(img);
    }
  }
  $('#rt-copy')?.addEventListener('click', async () => {
    if (!route || route.finishedAt) await createNewRoute(false);
    for (const s of r.stops) {
      route.stops.push({ ...s, id: uid(), photos: [], status: 'pending', doneAt: null, createdAt: Date.now() });
    }
    route.dirty = true;
    await save();
    closeSheets(); showView('giro'); render(); fitMap();
    toast(`${r.stops.length} fermate copiate. Premi Ottimizza.`);
  });
  $('#rt-del')?.addEventListener('click', async () => {
    if (!confirm('Eliminare definitivamente questo giro e le sue foto?')) return;
    for (const s of r.stops) for (const pid of s.photos || []) await db.deletePhoto(pid);
    await db.deleteRoute(r.id);
    closeSheets(); renderHistory();
  });
}

/* ============ Statistiche ============ */
let statsPeriod = 'week';
document.querySelectorAll('#stats-period button').forEach(b => b.onclick = () => {
  statsPeriod = b.dataset.p;
  document.querySelectorAll('#stats-period button').forEach(x => x.classList.toggle('on', x === b));
  renderStats();
});

function weekStart(d) { const x = new Date(d); const day = (x.getDay() + 6) % 7; x.setDate(x.getDate() - day); x.setHours(0, 0, 0, 0); return x; }

async function renderStats() {
  const routes = (await pastRoutes()).map(r => ({ r, sm: r.summary || (r.id === route?.id ? summarize(r) : summarizeLoose(r)) }));
  const now = new Date();
  let from;
  if (statsPeriod === 'week') from = weekStart(now);
  else if (statsPeriod === 'month') from = new Date(now.getFullYear(), now.getMonth(), 1);
  else if (statsPeriod === 'year') from = new Date(now.getFullYear(), 0, 1);
  else from = new Date(2000, 0, 1);
  const fromStr = todayStr(from);
  const sel = routes.filter(x => x.r.date >= fromStr);
  const days = new Set(sel.map(x => x.r.date)).size;
  const sum = k => sel.reduce((a, x) => a + (x.sm[k] || 0), 0);
  // la durata conta solo per i giri veri (almeno 30 minuti)
  const durDays = sel.filter(x => x.sm.durationSec > 1800);
  const durSum = durDays.reduce((a, x) => a + x.sm.durationSec, 0);
  const stops = sum('stops'), ok = sum('ok'), km = sum('km'), pk = sum('pickups');
  const dur = durSum, durStops = durDays.reduce((a, x) => a + x.sm.stops, 0);
  const avg = (v, d = 0) => days ? (v / days).toFixed(d) : '–';
  const label = { week: 'questa settimana', month: 'questo mese', year: "quest'anno", all: 'in totale' }[statsPeriod];

  let html = `<div class="muted small" style="margin-bottom:8px">Dati ${label} · ${days} giorni lavorati</div>
    <div class="kpis">
      <div class="kpi"><div class="v">${stops}</div><div class="l">fermate</div></div>
      <div class="kpi"><div class="v">${avg(stops)}</div><div class="l">fermate al giorno</div></div>
      <div class="kpi"><div class="v">${km.toFixed(0)}</div><div class="l">km</div></div>
      <div class="kpi"><div class="v">${avg(km)}</div><div class="l">km al giorno</div></div>
      <div class="kpi"><div class="v">${stops ? Math.round(ok / stops * 100) : 0}%</div><div class="l">riuscite (${ok})</div></div>
      <div class="kpi"><div class="v">${durDays.length ? fmtDur(dur / durDays.length) : '–'}</div><div class="l">durata media giro</div></div>
      <div class="kpi"><div class="v">${pk}</div><div class="l">ritiri</div></div>
      <div class="kpi"><div class="v">${dur ? (durStops / (dur / 3600)).toFixed(1) : '–'}</div><div class="l">fermate all'ora</div></div>
    </div>`;

  // Grafico: fermate per giorno (settimana/mese), per settimana (anno), per mese (sempre)
  const buckets = new Map();
  let keyOf, labelOf, order = [];
  if (statsPeriod === 'week' || statsPeriod === 'month') {
    const end = new Date(now); const cur = new Date(from);
    while (cur <= end) { order.push(todayStr(cur)); cur.setDate(cur.getDate() + 1); }
    keyOf = r => r.date; labelOf = k => statsPeriod === 'week' ? DAYS[new Date(k + 'T12:00').getDay()].slice(0, 3) : String(+k.slice(8));
  } else if (statsPeriod === 'year') {
    const cur = weekStart(from);
    while (cur <= now) { order.push(todayStr(cur)); cur.setDate(cur.getDate() + 7); }
    keyOf = r => todayStr(weekStart(new Date(r.date + 'T12:00'))); labelOf = k => `${+k.slice(8)}/${+k.slice(5, 7)}`;
  } else {
    const ms = [...new Set(routes.map(x => x.r.date.slice(0, 7)))].sort();
    order = ms.slice(-24);
    keyOf = r => r.date.slice(0, 7); labelOf = k => MONTHS[+k.slice(5) - 1].slice(0, 3) + ' ' + k.slice(2, 4);
  }
  for (const x of sel) { const k = keyOf(x.r); const b = buckets.get(k) || { stops: 0, km: 0 }; b.stops += x.sm.stops; b.km += x.sm.km || 0; buckets.set(k, b); }
  const max = Math.max(1, ...order.map(k => buckets.get(k)?.stops || 0));
  if (order.length) {
    html += `<div class="section-title">Fermate ${statsPeriod === 'year' ? 'per settimana' : statsPeriod === 'all' ? 'per mese' : 'per giorno'}</div>
      <div class="card"><div class="bars">${order.map((k, i) => {
        const v = buckets.get(k)?.stops || 0;
        const showLbl = order.length <= 12 || i % Math.ceil(order.length / 10) === 0;
        return `<div class="b"><em>${v && order.length <= 16 ? v : ''}</em><i style="height:${v / max * 100}%"></i><span>${showLbl ? labelOf(k) : ''}</span></div>`;
      }).join('')}</div></div>`;
  }
  // Riepilogo mensile (tabella) per rispondere ai responsabili
  const months = new Map();
  for (const x of routes) { const k = x.r.date.slice(0, 7); const b = months.get(k) || { days: 0, stops: 0, km: 0, ok: 0 }; b.days++; b.stops += x.sm.stops; b.km += x.sm.km || 0; b.ok += x.sm.ok; months.set(k, b); }
  if (months.size) {
    html += `<div class="section-title">Riepilogo mensile</div><div class="card">` +
      [...months.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([k, b]) => `
        <div class="set-row"><div><div class="l">${MONTHS[+k.slice(5) - 1]} ${k.slice(0, 4)}</div>
        <div class="d">${b.days} giorni · media ${(b.stops / b.days).toFixed(0)} fermate e ${(b.km / b.days).toFixed(0)} km al giorno</div></div>
        <div style="text-align:right"><b>${b.stops}</b><div class="d">${b.km.toFixed(0)} km</div></div></div>`).join('') + '</div>';
  }
  $('#stats-body').innerHTML = html;
}

/* ============ Impostazioni ============ */
async function renderSettings() {
  const u = await usage();
  const navOpts = [['apple', 'Mappe Apple'], ['google', 'Google Maps'], ['waze', 'Waze']];
  $('#settings-body').innerHTML = `
    <div class="section-title">Filiale (partenza e rientro)</div>
    <div class="card">
      ${settings.depot ? `<div class="l"><b>${esc(settings.depot.title)}</b></div><div class="muted small">${esc(settings.depot.sub)}</div>` : '<div class="muted">Non impostata</div>'}
      <div style="margin-top:10px"><button class="btn small" id="set-depot">${settings.depot ? 'Cambia' : 'Imposta'} filiale</button></div>
    </div>
    <div class="section-title">Navigatore</div>
    <div class="seg" id="set-nav" style="display:flex">${navOpts.map(([v, l]) => `<button style="flex:1" data-v="${v}" class="${settings.navApp === v ? 'on' : ''}">${l}</button>`).join('')}</div>
    <div class="muted small" style="margin-top:6px">Il tasto “Naviga” apre questa app sulla prossima fermata.</div>
    <div class="section-title">Sosta standard per fermata</div>
    <div class="stepper"><button id="sv-m">−</button><span>${settings.service} min</span><button id="sv-p">+</button></div>
    <div class="section-title">Dati e backup</div>
    <div class="card">
      <div class="muted small">I dati restano solo su questo telefono${u ? ` (${(u.usage / 1048576).toFixed(1)} MB usati)` : ''}. Fai un backup ogni tanto e salvalo su File o iCloud Drive.</div>
      <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap">
        <button class="btn small" id="bk-export">Esporta backup</button>
        <button class="btn small" id="bk-export-ph">Backup con foto</button>
        <button class="btn small" id="bk-import">Importa backup</button>
      </div>
    </div>
    <div class="section-title">Informazioni</div>
    <div class="muted small">Giro · mappe © OpenStreetMap, OpenFreeMap · percorsi OSRM · indirizzi Photon (komoot).</div>
  `;
  $('#set-depot').onclick = () => openAdd('depot');
  $('#set-nav').querySelectorAll('button').forEach(b => b.onclick = async () => { settings.navApp = b.dataset.v; await db.set('settings', settings); renderSettings(); });
  $('#sv-m').onclick = async () => { settings.service = Math.max(0, settings.service - 1); await db.set('settings', settings); renderSettings(); };
  $('#sv-p').onclick = async () => { settings.service += 1; await db.set('settings', settings); renderSettings(); };
  $('#bk-export').onclick = () => exportBackup(false);
  $('#bk-export-ph').onclick = () => exportBackup(true);
  $('#bk-import').onclick = () => $('#import-input').click();
}

const blobToDataUrl = b => new Promise(res => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(b); });
async function exportBackup(withPhotos) {
  busy('Preparo il backup…');
  const data = { app: 'giro', version: 1, exportedAt: new Date().toISOString(), settings, routes: await db.allRoutes(), photos: [] };
  if (withPhotos) for (const p of await db.allPhotos()) data.photos.push({ ...p, blob: await blobToDataUrl(p.blob) });
  const file = new File([JSON.stringify(data)], `giro-backup-${todayStr()}${withPhotos ? '-foto' : ''}.json`, { type: 'application/json' });
  busy(null);
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'Backup Giro' }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = file.name; a.click();
}
$('#import-input').addEventListener('change', async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (data.app !== 'giro') throw new Error('file non valido');
    if (!confirm(`Importare ${data.routes.length} giri${data.photos.length ? ` e ${data.photos.length} foto` : ''}? I giri con lo stesso codice verranno sovrascritti.`)) return;
    busy('Importo…');
    for (const r of data.routes) await db.putRoute(r);
    for (const p of data.photos) await db.putPhoto({ ...p, blob: await (await fetch(p.blob)).blob() });
    if (data.settings && !settings.depot) { settings = { ...DEFAULTS, ...data.settings }; await db.set('settings', settings); }
    busy(null);
    toast('Backup importato');
    renderSettings();
  } catch (err) { busy(null); toast('Importazione non riuscita: ' + err.message); }
});

/* ============ Avvio ============ */
async function boot() {
  settings = { ...DEFAULTS, ...(await db.get('settings')) };
  const curId = await db.get('currentRoute');
  route = curId ? await db.getRoute(curId) : null;
  if (!route) { route = newRoute(); await db.set('currentRoute', route.id); await save(); }
  if (!route.start && settings.depot) { route.start = route.end = settings.depot; await save(); }
  initMap();
  render();
  persist();
  if (!settings.depot) { showView('settings'); toast('Benvenuto! Imposta prima la tua filiale.', null, 5000); }
  // aggiorna gli orari stimati ogni minuto
  setInterval(() => { if (document.visibilityState === 'visible' && $('#view-giro').classList.contains('active') && !document.querySelector('.sheet:not([hidden])')) render(); }, 60000);
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
}

boot();
