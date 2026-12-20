import { db, persist, usage } from './db.js';
import { search, reverse } from './geocode.js';
import { matrix, rowFrom, routeLine, haversine } from './routing.js';
import { icon } from './icons.js';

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
  theme: 'auto',        // auto | light | dark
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

/* ============ Tema chiaro / scuro ============ */
const darkMq = matchMedia('(prefers-color-scheme: dark)');
const isDark = () => settings.theme === 'dark' || (settings.theme === 'auto' && darkMq.matches);
function applyTheme() {
  const dark = isDark();
  document.documentElement.classList.toggle('dark', dark);
  document.querySelector('meta[name="theme-color"]:not([media])')?.remove();
  if (map) {
    const want = dark ? 'dark' : 'light';
    if (map._giroStyle !== want) { map._giroStyle = want; mapReady = false; map.setStyle(styleUrl()); }
  }
}
const styleUrl = () => `https://tiles.openfreemap.org/styles/${isDark() ? 'dark' : 'liberty'}`;
darkMq.addEventListener?.('change', applyTheme);

/* ============ Mappa ============ */
let map = null, markers = [], depotMarker = null, mapReady = false, geo = null;

function addRouteLayers() {
  mapReady = true;
  if (!map.getSource('route')) map.addSource('route', { type: 'geojson', data: route?.line || { type: 'FeatureCollection', features: [] } });
  const dark = isDark();
  map.addLayer({ id: 'route-casing', type: 'line', source: 'route', paint: { 'line-color': dark ? '#0a3d80' : '#ffffff', 'line-width': 9 }, layout: { 'line-join': 'round', 'line-cap': 'round' } });
  map.addLayer({ id: 'route-line', type: 'line', source: 'route', paint: { 'line-color': dark ? '#0a84ff' : '#007aff', 'line-width': 5 }, layout: { 'line-join': 'round', 'line-cap': 'round' } });
}

function initMap() {
  const center = settings.depot ? [settings.depot.lon, settings.depot.lat] : [12.0, 45.6];
  map = new maplibregl.Map({
    container: 'map', style: styleUrl(), center, zoom: settings.depot ? 12 : 6,
    attributionControl: { compact: true }, pitchWithRotate: false, dragRotate: false,
  });
  map._giroStyle = isDark() ? 'dark' : 'light';
  map.touchZoomRotate.disableRotation();
  geo = new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true, showAccuracyCircle: false });
  map.addControl(geo, 'top-left');
  geo.on('trackuserlocationstart', () => $('#btn-locate').classList.add('active'));
  geo.on('trackuserlocationend', () => $('#btn-locate').classList.remove('active'));
  map.on('style.load', () => { addRouteLayers(); });
  map.once('load', () => { renderMarkers(true); document.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show'); });
  $('#btn-locate').onclick = () => geo.trigger();
  $('#btn-fit').onclick = () => fitMap(true);
}

function makePin(cls, html) {
  const el = document.createElement('div');
  el.className = 'pin ' + cls;
  el.innerHTML = html;
  return el;
}

function renderMarkers(fit = false) {
  if (!map) return;
  markers.forEach(m => m.remove());
  markers = [];
  depotMarker?.remove();
  if (route?.start) {
    depotMarker = new maplibregl.Marker({ element: makePin('depot', icon('house')) }).setLngLat([route.start.lon, route.start.lat]).addTo(map);
  }
  if (!route) return;
  const plan = computePlan();
  const next = route.startedAt ? pending()[0] : null;
  // prima le completate, poi le altre (così quelle da fare stanno sopra)
  for (const s of [...doneStops(), ...pending().reverse()]) {
    const cls = [];
    if (isPickup(s)) cls.push('pickup');
    if (s.status === 'ok') cls.push('ok');
    if (s.status === 'fail') cls.push('fail');
    if (s.status === 'pending' && plan.etas[s.id]?.late) cls.push('late');
    if (next && s.id === next.id) cls.push('next');
    const el = makePin(cls.join(' '), s.status === 'ok' ? icon('check') : s.status === 'fail' ? icon('xmark') : String(stopNumber(s)));
    el.setAttribute('aria-label', `Fermata ${stopNumber(s)}: ${s.title}`);
    el.addEventListener('click', ev => { ev.stopPropagation(); openStop(s.id); });
    markers.push(new maplibregl.Marker({ element: el }).setLngLat([s.lon, s.lat]).addTo(map));
  }
  if (fit) fitMap();
}

function mapPadding() {
  const panel = $('#panel');
  const vh = window.innerHeight;
  const top = panel.getBoundingClientRect().top;
  const bottom = Math.max(60, vh - top + 20);
  return { top: 70, bottom: Math.min(bottom, vh - 160), left: 36, right: 72 };
}

function fitMap(animate = false) {
  if (!map || !route) return;
  const pts = [...route.stops, route.start].filter(Boolean);
  if (!pts.length) return;
  if (pts.length === 1) { map.jumpTo({ center: [pts[0].lon, pts[0].lat], zoom: 13 }); return; }
  const b = new maplibregl.LngLatBounds();
  pts.forEach(p => b.extend([p.lon, p.lat]));
  map.fitBounds(b, { padding: mapPadding(), maxZoom: 15, duration: animate ? 500 : 0 });
}

async function drawLine() {
  if (!route || !route.start) return;
  const list = pending();
  if (!list.length) { setLine(null); return; }
  const prev = doneStops().at(-1) || route.start;
  const line = await routeLine([prev, ...list, route.end]);
  route.line = line;
  setLine(line);
  save();
}
function setLine(line) {
  const src = map?.getSource('route');
  if (src) src.setData(line || { type: 'FeatureCollection', features: [] });
}

/* ============ Pannello a scatti sopra la mappa ============ */
// tre altezze come in Mappe: basso (riassunto e prossima fermata), metà, alto
let detent = 'low';
function panelHeights() {
  const vh = window.innerHeight;
  const avail = vh - (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--tabs-h')) || 62) - 40 - safeTop();
  const empty = !route?.stops.length ? $('#stop-list').offsetHeight : 0;
  const head = $("#route-head").offsetHeight + $("#next-card").offsetHeight + empty + 36;
  const low = Math.min(Math.max(head, 170), avail * 0.78);
  return { low, mid: Math.max(low, avail * 0.6), high: avail - 8 };
}
function safeTop() {
  const v = getComputedStyle(document.documentElement).getPropertyValue('--safe-t');
  return parseFloat(v) || 0;
}
function setDetent(d, animate = true) {
  detent = d;
  const panel = $('#panel');
  panel.classList.toggle('dragging', !animate);
  panel.style.height = panelHeights()[d] + 'px';
  panel.dataset.detent = d;
  if (d === 'low') $('#panel-scroll').scrollTop = 0;
}
function initPanelDrag() {
  const panel = $('#panel');
  let startY = 0, startH = 0, dragging = false, moved = false;
  const down = e => {
    if (e.target.closest('button, a, input, textarea')) return;
    dragging = true; moved = false;
    startY = e.clientY; startH = panel.offsetHeight;
    panel.classList.add('dragging');
    try { panel.setPointerCapture?.(e.pointerId); } catch {}
  };
  const move = e => {
    if (!dragging) return;
    const dy = startY - e.clientY;
    if (Math.abs(dy) > 4) moved = true;
    const h = panelHeights();
    panel.style.height = Math.max(h.low * 0.6, Math.min(h.high, startH + dy)) + 'px';
  };
  const up = e => {
    if (!dragging) return;
    dragging = false;
    panel.classList.remove('dragging');
    const h = panelHeights();
    const cur = panel.offsetHeight;
    const v = startY - e.clientY;
    if (!moved) { setDetent(detent === 'low' ? 'mid' : 'low'); return; }
    // scatto verso la posizione più vicina, con un aiuto nella direzione del gesto
    const target = cur + v * 0.3;
    const best = Object.entries(h).sort((a, b) => Math.abs(a[1] - target) - Math.abs(b[1] - target))[0][0];
    setDetent(best);
  };
  for (const el of [$('#grab-zone'), $('#route-head')]) {
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }
  window.addEventListener('resize', () => setDetent(detent, false));
}

/* ============ Rendering giro ============ */
function render() {
  if (!route) return;
  const head = $('#route-head');
  const all = route.stops.length;
  const done = route.stops.filter(s => s.status !== 'pending').length;
  const plan = computePlan();
  const list = pending();
  const started = !!route.startedAt;
  const finished = !!route.finishedAt;

  const title = route.date === todayStr() ? 'Oggi' : dateLabel(route.date);
  const sub = finished ? 'Giro terminato'
    : started ? `Iniziato alle ${secToHHMM(secOfDay(new Date(route.startedAt)))}`
    : all ? `${all} ${all === 1 ? 'fermata' : 'fermate'} · non ancora iniziato`
    : (settings.depot ? 'Nessuna fermata' : 'Imposta la filiale per iniziare');
  let line = '';
  if (all) {
    if (started) line += `<span><b>${done}</b> di ${all} fatte</span>`;
    if (list.length && plan.end != null) line += `<span>rientro <b>${secToHHMM(plan.end)}</b></span>`;
    if (list.length) line += `<span><b>${fmtKm(plan.dist)}</b> da fare</span>`;
    if (plan.lateCount) line += `<span class="bad">${plan.lateCount} in ritardo</span>`;
    if (route.dirty && list.length && route.optimizedAt) line += `<span class="warn">da ricalcolare</span>`;
    if (route.matrix?.estimated) line += `<span class="warn">tempi stimati</span>`;
  }
  // durante il giro l'intestazione è compatta: la scheda "Prossima" deve stare tutta in vista
  const live = started && !finished && list.length > 0;
  let actions = '';
  if (finished) actions = `<button class="btn filled" id="a-new">${icon('plus')}Nuovo giro</button>`;
  else if (started && !list.length) actions = `<button class="btn green" id="a-finish">${icon('flag')}Termina il giro</button>`;
  else if (!live) {
    if (list.length) actions += `<button class="btn ${route.dirty || !route.optimizedAt ? 'filled' : 'tinted'}" id="a-opt">${icon('bolt')}Ottimizza</button>`;
    if (all && !started && list.length) actions += `<button class="btn green" id="a-start">${icon('play')}Inizia</button>`;
  }
  head.innerHTML = `
    <div class="rh">
      <div class="rh-top">
        <div style="flex:1;min-width:0"><div class="rh-title">${title}${live ? `<span class="rh-since">dalle ${secToHHMM(secOfDay(new Date(route.startedAt)))}</span>` : ''}</div>${live ? '' : `<div class="rh-sub">${sub}</div>`}</div>
        ${live ? `<button class="round-btn ${route.dirty ? '' : 'soft'}" id="a-opt" aria-label="Ricalcola il giro">${icon('bolt')}</button>` : ''}
        ${finished ? '' : `<button class="round-btn" id="a-add" aria-label="Aggiungi fermata">${icon('plus')}</button>`}
      </div>
      ${all && started ? `<div class="progress" role="progressbar" aria-label="Fermate fatte" aria-valuenow="${done}" aria-valuemax="${all}"><div style="width:${done / all * 100}%"></div></div>` : ''}
      ${all ? `<div class="stats-line">${line}</div>` : ''}
    </div>
    ${actions ? `<div class="actions">${actions}</div>` : ''}`;
  $('#a-add')?.addEventListener('click', () => openAdd());
  $('#a-opt')?.addEventListener('click', onOptimizeClick);
  $('#a-start')?.addEventListener('click', startRoute);
  $('#a-finish')?.addEventListener('click', finishRoute);
  $('#a-new')?.addEventListener('click', () => createNewRoute(true));

  // Prossima fermata
  const next = list[0];
  const nc = $('#next-card');
  if (next && started && !finished) {
    const e = plan.etas[next.id];
    const late = e?.late;
    const enter = render.lastNext && render.lastNext !== next.id;
    render.lastNext = next.id;
    nc.innerHTML = `
      <div class="next ${isPickup(next) ? 'pickup' : ''} ${late ? 'late' : ''} ${enter ? 'enter' : ''}">
        <div class="next-top" id="next-open">
          <div class="next-num">${stopNumber(next)}</div>
          <div class="next-main">
            <div class="next-addr">${esc(next.title)}</div>
            <div class="next-sub">${esc(next.sub)}</div>
          </div>
          ${e ? `<div class="next-eta ${late ? 'late' : ''}"><div class="t">${secToHHMM(e.t)}</div><div class="l">${late ? 'in ritardo' : 'arrivo'}</div></div>` : ''}
        </div>
        ${tagsFor(next, true)}
        ${next.notes ? `<div class="note">${esc(next.notes)}</div>` : ''}
        <div class="thumbs" id="next-thumbs"></div>
        <div class="next-actions">
          <button class="btn filled" id="n-nav">${icon('nav')}Naviga</button>
          <button class="btn green" id="n-ok">${icon('check')}${isPickup(next) ? 'Ritirato' : 'Consegnato'}</button>
          <button class="btn red-t" id="n-fail">${icon('xmark')}${isPickup(next) ? 'Non ritirato' : 'Non consegnato'}</button>
        </div>
      </div>`;
    fillThumbs($('#next-thumbs'), next);
    $('#n-nav').onclick = () => navigate(next);
    $('#n-ok').onclick = () => setStatus(next.id, 'ok');
    $('#n-fail').onclick = () => setStatus(next.id, 'fail');
    $('#next-open').onclick = () => openStop(next.id);
  } else nc.innerHTML = '';

  // Lista
  const sl = $('#stop-list');
  if (!all) {
    sl.innerHTML = `<div class="empty">
      <div class="ill">${icon('box')}</div>
      <h3>${settings.depot ? 'Prepara il giro di oggi' : 'Benvenuto in Giro'}</h3>
      <p>${settings.depot ? 'Aggiungi le fermate con il tasto +, poi premi Ottimizza.' : 'Per prima cosa imposta la tua filiale: è il punto di partenza e di rientro.'}</p>
      ${settings.depot ? `<button class="btn tinted" id="copy-prev">${icon('copy')}Copia da un giro precedente</button>`
        : `<button class="btn filled" id="go-depot">${icon('house')}Imposta la filiale</button>`}</div>`;
    $('#copy-prev')?.addEventListener('click', () => { showView('storico'); toast('Apri un giro e premi “Copia nel giro di oggi”'); });
    $('#go-depot')?.addEventListener('click', () => openAdd('depot'));
  } else {
    let html = '';
    const rest = started && !finished ? list.slice(1) : list;
    if (rest.length) {
      html += `<div class="group-title"><span>${started && !finished ? 'Dopo' : 'Fermate'}</span><span>${rest.length}</span></div>`;
      html += `<div class="group">${rest.map(s => stopRow(s, plan)).join('')}</div>`;
    }
    const d = doneStops().reverse();
    if (d.length) {
      html += `<div class="group-title"><span>Completate</span><span>${d.length}</span></div>`;
      html += `<div class="group">${d.map(s => stopRow(s, plan)).join('')}</div>`;
    }
    if (live) html += `<div class="form" style="margin:18px 12px 0"><button class="link-row danger" id="a-finish2">${icon('flag')}<span>Termina il giro</span></button></div>`;
    sl.innerHTML = html;
    sl.querySelectorAll('.row').forEach(el => el.onclick = () => openStop(el.dataset.id));
    $('#a-finish2')?.addEventListener('click', finishRoute);
  }
  renderMarkers();
  requestAnimationFrame(() => setDetent(detent));
}

function windowText(s) {
  if (s.from && s.to) return `${s.from}–${s.to}`;
  if (s.to) return `entro ${s.to}`;
  if (s.from) return `dalle ${s.from}`;
  return '';
}

function tagsFor(s, big = false) {
  const t = [
    big && isPickup(s) ? `<span class="tag p">${icon('pickup')}Ritiro</span>` : '',
    windowText(s) ? `<span class="tag w">${icon('clock')}${windowText(s)}</span>` : '',
    s.packages > 1 ? `<span class="tag b">${icon('box')}${s.packages} pacchi</span>` : '',
    s.pref === 0 ? '<span class="tag">Prima</span>' : s.pref === 2 ? '<span class="tag">Ultima</span>' : '',
  ].join('');
  return big ? (t ? `<div class="tags">${t}</div>` : '') : t;
}

function stopRow(s, plan) {
  const e = plan.etas[s.id];
  const done = s.status !== 'pending';
  const cls = ['row', isPickup(s) ? 'pickup' : '', s.status === 'ok' ? 'ok' : '', s.status === 'fail' ? 'fail' : '', done ? 'done' : ''].join(' ');
  const small = [
    isPickup(s) ? '<span class="tag p">Ritiro</span>' : '',
    windowText(s) ? `<span class="tag w">${windowText(s)}</span>` : '',
    s.photos?.length ? `<span class="tag">${s.photos.length} foto</span>` : '',
  ].join('');
  const right = done
    ? `<div class="eta">${secToHHMM(secOfDay(new Date(s.doneAt)))}<small>${statusText(s)}</small></div>`
    : e ? `<div class="eta ${e.late ? 'late' : ''}">${secToHHMM(e.t)}<small>${e.late ? 'ritardo' : 'arrivo'}</small></div>` : '';
  return `<button class="${cls}" data-id="${s.id}">
    <div class="n">${s.status === 'ok' ? icon('check') : s.status === 'fail' ? icon('xmark') : stopNumber(s)}</div>
    <div class="body"><div class="t">${esc(s.title)}</div><div class="s">${small}<span>${esc(s.notes || s.sub)}</span></div></div>
    ${right}</button>`;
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
  // il pannello cresce con la scheda della prossima fermata: riadatta la mappa allo spazio rimasto
  setTimeout(() => fitMap(true), 500);
  toast('Giro iniziato. Buon lavoro!');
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
  $('#add-input').placeholder = mode === 'depot' ? 'Indirizzo della filiale' : mode.startsWith('change:') ? 'Nuovo indirizzo' : 'Indirizzo della fermata';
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
    if (!res.length) { $('#add-results').innerHTML = `<div class="empty small"><p>Nessun risultato. Prova con via, numero e paese, oppure usa Mappa.</p></div>`; return; }
    $('#add-results').innerHTML = '<div class="group">' + res.map((r, i) => `<button class="result" data-i="${i}">
      <div class="t">${esc(r.title)}</div><div class="s">${esc(r.sub)}</div>
      ${!r.exact ? '<div class="w">Senza numero civico: controlla il punto sulla mappa</div>' : ''}</button>`).join('') + '</div>';
    $('#add-results').querySelectorAll('.result').forEach(b => b.onclick = () => pickResult(res[+b.dataset.i]));
  } catch (e) {
    if (e.name === 'AbortError') return;
    $('#add-results').innerHTML = `<div class="empty small"><p>La ricerca non risponde (${esc(e.message)}). Riprova tra poco o usa Mappa.</p></div>`;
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
  $('#add-results').innerHTML = `<div class="hint">Aggiunta <b>${esc(s.title)}</b>. <a href="#" id="edit-last">Orario, note e foto</a></div>`;
  $('#edit-last').onclick = ev => { ev.preventDefault(); openStop(s.id); };
  $('#add-input').focus();
}

$('#add-voice').onclick = () => {
  $('#add-input').focus();
  showHint('Tocca il <b>microfono</b> in basso a destra della tastiera e detta l\'indirizzo, per esempio “via Roma 5 Castelfranco”.');
};
$('#add-scan').onclick = () => {
  $('#add-input').focus();
  showHint('Tocca il campo di ricerca, poi <b>Scansiona testo</b> sopra la tastiera: inquadra l\'indirizzo sull\'etichetta e tocca <b>Inserisci</b>.');
};
$('#add-map').onclick = () => startPick(addMode);

function showHint(html) { const h = $('#add-hint'); h.innerHTML = html; h.hidden = false; }

/* Scelta punto sulla mappa */
let pickMode = null;
function startPick(mode) {
  pickMode = mode;
  closeSheets();
  showView('giro');
  document.body.classList.add('picking');
  $('#pick-ui').hidden = false;
  setTimeout(() => map.resize(), 50);
}
function endPick() {
  document.body.classList.remove('picking');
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
  const seg = (name, opts, val) => `<div class="segmented" data-f="${name}">${opts.map(([v, l]) => `<button data-v="${v}" class="${String(val) === String(v) ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  const pending = s.status === 'pending';
  body.innerHTML = `
    <div class="sd-head">
      <div class="sd-addr">${esc(s.title)}</div>
      <div class="sd-sub">${esc(s.sub)}</div>
      <div class="tags"><span class="tag ${s.status === 'ok' ? 'ok' : s.status === 'fail' ? 'bad' : 'b'}">N° ${stopNumber(s)} · ${statusText(s)}${!pending && s.doneAt ? ` alle ${secToHHMM(secOfDay(new Date(s.doneAt)))}` : ''}</span>${pending && e ? `<span class="tag ${e.late ? 'bad' : ''}">${icon('clock')}arrivo ${secToHHMM(e.t)}</span>` : ''}${isPickup(s) ? `<span class="tag p">Ritiro</span>` : ''}</div>
    </div>
    <div class="sd-actions">
      ${pending ? `
        <div class="next-actions full">
          <button class="btn filled" id="sd-nav">${icon('nav')}Naviga</button>
          <button class="btn green" data-st="ok">${icon('check')}${isPickup(s) ? 'Ritirato' : 'Consegnato'}</button>
          <button class="btn red-t" data-st="fail">${icon('xmark')}${isPickup(s) ? 'Non ritirato' : 'Non consegnato'}</button>
        </div>
        <button class="btn tinted full" id="sd-restart">${icon('restart')}Ricomincia il giro da qui</button>`
      : `<button class="btn tinted full" data-st="pending">${icon('restart')}Rimetti da fare</button>`}
    </div>
    <div class="form"><div class="f col">
      <textarea id="sd-notes" placeholder="Note: ritiro cartaceo, pacco pesante, entrare dalla stradina…" aria-label="Note">${esc(s.notes)}</textarea>
    </div></div>
    <div class="form"><div class="f col">
      <div class="lab">Foto${s.photos.length ? ` · ${s.photos.length}` : ''}</div>
      <div class="photos" id="sd-photos"></div>
    </div></div>
    <div class="form">
      <div class="f"><div class="lab">Tipo</div>${seg('type', [['delivery', 'Consegna'], ['pickup', 'Ritiro']], s.type)}</div>
      <div class="f"><div class="lab">Pacchi</div>
        <div class="stepper"><span>${s.packages}</span><div class="sb"><button data-pk="-1" aria-label="Meno">−</button><button data-pk="1" aria-label="Più">+</button></div></div></div>
      <div class="f"><div class="lab">Ordine</div>${seg('pref', [[0, 'Prima'], [1, 'Auto'], [2, 'Ultima']], s.pref)}</div>
      <div class="f"><div class="lab">Sosta</div>
        <div class="stepper"><span>${s.service} min</span><div class="sb"><button data-sv="-1" aria-label="Meno">−</button><button data-sv="1" aria-label="Più">+</button></div></div></div>
    </div>
    <div class="group-title" style="padding-left:32px"><span>Orario di arrivo</span></div>
    <div class="form" style="margin-top:0">
      <div class="f"><div class="lab">Dalle</div><div class="times"><input type="time" id="sd-from" value="${esc(s.from)}" aria-label="Dalle"></div></div>
      <div class="f"><div class="lab">Alle</div><div class="times"><input type="time" id="sd-to" value="${esc(s.to)}" aria-label="Alle"></div></div>
    </div>
    <div class="form-foot">Vuoto = qualsiasi orario. Solo “Alle” = entro quell'ora, per esempio la chiusura del negozio.</div>
    <div class="form">
      <button class="link-row" id="sd-change">${icon('pin')}<span>Cambia indirizzo</span></button>
      <button class="link-row" id="sd-dup">${icon('copy')}<span>Duplica fermata</span></button>
      <button class="link-row danger" id="sd-del">${icon('trash')}<span>Rimuovi fermata</span></button>
    </div>
  `;
  body.querySelectorAll('[data-st]').forEach(b => b.onclick = () => setStatus(s.id, b.dataset.st));
  $('#sd-nav')?.addEventListener('click', () => navigate(s));
  $('#sd-restart')?.addEventListener('click', async () => { closeSheets(); await optimizeRoute({ fromStop: s.id }); });
  const notes = $('#sd-notes');
  notes.onchange = notes.onblur = async () => { if (s.notes !== notes.value) { s.notes = notes.value; await save(); render(); } };
  body.querySelectorAll('.segmented').forEach(g => g.querySelectorAll('button').forEach(b => b.onclick = async () => {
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
  add.className = 'add-photo'; add.innerHTML = icon('camera'); add.setAttribute('aria-label', 'Aggiungi foto');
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
  if (name === 'giro') setTimeout(() => { map?.resize(); setDetent(detent, false); }, 30);
  if (name === 'storico') renderHistory();
  if (name === 'stats') renderStats();
  if (name === 'settings') renderSettings();
}
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => showView(b.dataset.view));

/* ============ Storico ============ */
async function pastRoutes() {
  const all = await db.allRoutes();
  return all.filter(r => r.stops.length).sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
}

const MON3 = ['gen', 'feb', 'mar', 'apr', 'mag', 'giu', 'lug', 'ago', 'set', 'ott', 'nov', 'dic'];
function histRow(r) {
  const sm = r.summary || summarizeLoose(r);
  const d = new Date(r.date + 'T12:00');
  const bits = [`${sm.ok} fatte`];
  if (sm.km) bits.push(`${sm.km.toFixed(0)} km`);
  if (sm.durationSec > 1800) bits.push(fmtDur(sm.durationSec));
  return `<button class="row" data-id="${r.id}">
    <div class="day"><small>${DAYS[d.getDay()].slice(0, 3)}</small><b>${d.getDate()}</b></div>
    <div class="body"><div class="t">${sm.stops} fermate${r.id === route?.id && !r.finishedAt ? ' · in corso' : ''}</div>
    <div class="s"><span>${bits.join(' · ')}</span></div></div>
    ${sm.fail ? `<span class="tag bad">${sm.fail}</span>` : ''}${icon('chevron', 'chev')}</button>`;
}

async function renderHistory() {
  const list = await pastRoutes();
  const el = $('#hist-list');
  if (!list.length) {
    el.innerHTML = `<div class="empty"><div class="ill">${icon('clock')}</div><h3>Nessun giro salvato</h3><p>Quando termini un giro lo trovi qui, con tutte le fermate, le note e le foto.</p></div>`;
    return;
  }
  const byMonth = new Map();
  for (const r of list) { const m = r.date.slice(0, 7); if (!byMonth.has(m)) byMonth.set(m, []); byMonth.get(m).push(r); }
  let html = '';
  for (const [m, rs] of byMonth) {
    const [y, mm] = m.split('-');
    html += `<div class="sec">${MONTHS[+mm - 1]} ${y}</div><div class="group hist">${rs.map(histRow).join('')}</div>`;
  }
  el.innerHTML = html;
  el.querySelectorAll('.row').forEach(b => b.onclick = () => openRoute(b.dataset.id));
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
  el.innerHTML = hits.length ? `<div class="sec">${hits.length === 1 ? '1 risultato' : hits.length + ' risultati'}</div><div class="group">` + hits.slice(0, 200).map(({ r, s }) => `
    <button class="row ${s.status === 'ok' ? 'ok' : s.status === 'fail' ? 'fail' : ''}" data-id="${r.id}">
      <div class="n">${s.status === 'ok' ? icon('check') : s.status === 'fail' ? icon('xmark') : icon('pin')}</div>
      <div class="body"><div class="t">${esc(s.title)}</div>
      <div class="s"><span>${dateLabel(r.date)} ${r.date.slice(0, 4)} · ${statusText(s)}${s.doneAt ? ' alle ' + secToHHMM(secOfDay(new Date(s.doneAt))) : ''}</span></div>
      ${s.notes ? `<div class="s"><span>${esc(s.notes)}</span></div>` : ''}</div>${icon('chevron', 'chev')}</button>`).join('') + '</div>'
    : `<div class="empty"><p>Nessuna fermata trovata per “${esc(q)}”.</p></div>`;
  el.querySelectorAll('.row').forEach(b => b.onclick = () => openRoute(b.dataset.id));
}

async function openRoute(id) {
  const r = await db.getRoute(id);
  if (!r) return;
  const sm = r.summary || summarizeLoose(r);
  const byOrder = [...r.stops].sort((a, b) => (a.doneAt || Infinity) - (b.doneAt || Infinity));
  $('#route-body').innerHTML = `
    <div class="sd-head">
      <div class="sd-addr">${dateLabel(r.date)} ${r.date.slice(0, 4)}</div>
      <div class="sd-sub">${r.startedAt ? `${secToHHMM(secOfDay(new Date(r.startedAt)))}–${r.finishedAt ? secToHHMM(secOfDay(new Date(r.finishedAt))) : 'in corso'} · ` : ''}${sm.ok} di ${sm.stops} fatte${sm.fail ? ` · ${sm.fail} non riuscite` : ''}${sm.km ? ` · ${sm.km.toFixed(1)} km` : ''}</div>
    </div>
    ${r.id !== route?.id ? `<div class="sd-actions">
      <button class="btn tinted full" id="rt-copy">${icon('copy')}Copia nel giro di oggi</button></div>` : ''}
    <div class="group-title" style="padding-left:32px"><span>Fermate in ordine di consegna</span></div>
    <div class="group" style="margin:0 16px">${byOrder.map((s, i) => `<div class="row ${s.type === 'pickup' ? 'pickup' : ''} ${s.status === 'ok' ? 'ok' : ''} ${s.status === 'fail' ? 'fail' : ''}" style="cursor:default">
      <div class="n">${s.status === 'pending' ? i + 1 : s.status === 'ok' ? icon('check') : icon('xmark')}</div>
      <div class="body"><div class="t">${esc(s.title)}</div><div class="s"><span>${statusText(s)}${s.doneAt ? ' alle ' + secToHHMM(secOfDay(new Date(s.doneAt))) : ''} · ${esc(s.sub)}</span></div>
      ${s.notes ? `<div class="note" style="font-size:14px;padding:6px 10px;margin-top:6px">${esc(s.notes)}</div>` : ''}
      <div class="thumbs" data-thumbs="${s.id}"></div></div></div>`).join('')}</div>
    ${r.id !== route?.id ? `<div class="form"><button class="link-row danger" id="rt-del">${icon('trash')}<span>Elimina questo giro</span></button></div>` : ''}`;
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
  if (!routes.length) {
    $('#stats-body').innerHTML = `<div class="empty"><div class="ill">${icon('chart')}</div><h3>Ancora nessun dato</h3><p>Dopo il primo giro terminato trovi qui fermate, chilometri e medie per settimana, mese e anno.</p></div>`;
    return;
  }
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

  const metric = (l, v, sub = '') => `<div class="row" style="cursor:default"><div class="body"><div class="t" style="font-weight:500">${l}</div></div>
    <div class="eta" style="font-size:17px">${v}${sub ? `<small>${sub}</small>` : ''}</div></div>`;
  let html = `
    <div class="kpis">
      <div class="kpi accent"><div class="l">Fermate</div><div class="v">${stops}</div></div>
      <div class="kpi"><div class="l">Chilometri</div><div class="v">${km.toFixed(0)}<small>km</small></div></div>
    </div>
    <div class="sec">Medie ${label}</div>
    <div class="group">
      ${metric('Giorni lavorati', days)}
      ${metric('Fermate al giorno', avg(stops))}
      ${metric('Km al giorno', avg(km))}
      ${metric('Riuscite', stops ? Math.round(ok / stops * 100) + '%' : '–', `${ok} di ${stops}`)}
      ${metric('Ritiri', pk)}
      ${metric('Durata media del giro', durDays.length ? fmtDur(dur / durDays.length) : '–')}
      ${metric("Fermate all'ora", dur ? (durStops / (dur / 3600)).toFixed(1) : '–')}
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
    html += `<div class="sec">Fermate ${statsPeriod === 'year' ? 'per settimana' : statsPeriod === 'all' ? 'per mese' : 'per giorno'}</div>
      <div class="chart"><div class="bars">${order.map((k, i) => {
        const v = buckets.get(k)?.stops || 0;
        const showLbl = order.length <= 12 || i % Math.ceil(order.length / 10) === 0;
        return `<div class="b ${v ? '' : 'zero'}"><em>${v && order.length <= 16 ? v : ''}</em><i style="height:${v / max * 100}%"></i><span>${showLbl ? labelOf(k) : ''}</span></div>`;
      }).join('')}</div></div>`;
  }
  // Riepilogo mensile (tabella) per rispondere ai responsabili
  const months = new Map();
  for (const x of routes) { const k = x.r.date.slice(0, 7); const b = months.get(k) || { days: 0, stops: 0, km: 0, ok: 0 }; b.days++; b.stops += x.sm.stops; b.km += x.sm.km || 0; b.ok += x.sm.ok; months.set(k, b); }
  if (months.size) {
    html += `<div class="sec">Riepilogo mensile</div><div class="group">` +
      [...months.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([k, b]) => `
        <div class="row month-row" style="cursor:default"><div class="body"><div class="t">${MONTHS[+k.slice(5) - 1]} ${k.slice(0, 4)}</div>
        <div class="s"><span>${b.days} giorni · ${(b.stops / b.days).toFixed(0)} fermate e ${(b.km / b.days).toFixed(0)} km al giorno</span></div></div>
        <div class="r"><b>${b.stops}</b><small>${b.km.toFixed(0)} km</small></div></div>`).join('') + '</div>';
  }
  $('#stats-body').innerHTML = html;
}

/* ============ Impostazioni ============ */
async function renderSettings() {
  const u = await usage();
  const seg = (id, opts, val) => `<div class="segmented wide" id="${id}" style="margin:0">${opts.map(([v, l]) => `<button data-v="${v}" class="${val === v ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  $('#settings-body').innerHTML = `
    <div class="sec">Filiale · partenza e rientro</div>
    <div class="group">
      <button class="row" id="set-depot">
        <div class="n" style="background:var(--fill2);color:var(--label)">${icon('house')}</div>
        <div class="body"><div class="t">${settings.depot ? esc(settings.depot.title) : 'Imposta la filiale'}</div>
        <div class="s"><span>${settings.depot ? esc(settings.depot.sub) : 'Necessaria per calcolare il giro'}</span></div></div>${icon('chevron', 'chev')}</button>
    </div>
    <div class="sec">Navigatore per “Naviga”</div>
    ${seg('set-nav', [['apple', 'Mappe'], ['google', 'Google Maps'], ['waze', 'Waze']], settings.navApp)}
    <div class="sec">Aspetto</div>
    ${seg('set-theme', [['auto', 'Automatico'], ['light', 'Chiaro'], ['dark', 'Scuro']], settings.theme)}
    <div class="sec">Fermate</div>
    <div class="group">
      <div class="row" style="cursor:default"><div class="body"><div class="t" style="font-weight:500">Sosta standard</div></div>
        <div class="stepper"><span>${settings.service} min</span><div class="sb"><button id="sv-m" aria-label="Meno">−</button><button id="sv-p" aria-label="Più">+</button></div></div></div>
    </div>
    <div class="sec">Dati e backup</div>
    <div class="group">
      <button class="link-row" id="bk-export">${icon('share')}<span>Esporta backup</span></button>
      <button class="link-row" id="bk-export-ph">${icon('photo')}<span>Esporta backup con foto</span></button>
      <button class="link-row" id="bk-import">${icon('download')}<span>Importa backup</span></button>
    </div>
    <p class="small muted" style="margin:8px 4px 0">I dati restano solo su questo iPhone${u ? ` (${(u.usage / 1048576).toFixed(1)} MB)` : ''}. Ogni tanto esporta un backup e salvalo in File o su iCloud Drive.</p>
    <p class="small muted" style="margin:22px 4px 0">Giro · mappe © OpenStreetMap, OpenFreeMap · percorsi OSRM · indirizzi Photon (komoot)</p>
  `;
  $('#set-depot').onclick = () => openAdd('depot');
  $('#set-nav').querySelectorAll('button').forEach(b => b.onclick = async () => { settings.navApp = b.dataset.v; await db.set('settings', settings); renderSettings(); });
  $('#set-theme').querySelectorAll('button').forEach(b => b.onclick = async () => { settings.theme = b.dataset.v; await db.set('settings', settings); applyTheme(); renderSettings(); });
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
  document.querySelectorAll('[data-icon]').forEach(el => { el.innerHTML = icon(el.dataset.icon); });
  applyTheme();
  initMap();
  initPanelDrag();
  render();
  persist();
  // aggiorna gli orari stimati ogni minuto
  setInterval(() => { if (document.visibilityState === 'visible' && $('#view-giro').classList.contains('active') && !document.querySelector('.sheet:not([hidden])')) render(); }, 60000);
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
}

boot();
