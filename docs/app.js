/* Ratline — national 311 rat complaint map.
   Static client: loads docs/data/manifest.json + per-city/per-year CSV chunks,
   filters in memory, draws complaints on a canvas layer, exports CSV. */

const DATA = 'data/';
const SHORT_TYPE = {
  rat_sighting: 'Rat sighting',
  rodent_control_request: 'Control request',
  rodent_proactive_baiting: 'Proactive baiting',
  rodent_infestation: 'Infestation',
  other_rodent: 'Other rodent',
};
const TYPE_COLORS = {
  rat_sighting: '#ff7a1a',
  rodent_control_request: '#3fc1e8',
  rodent_proactive_baiting: '#a48bff',
  rodent_infestation: '#ff4d78',
  other_rodent: '#7fd36b',
};
const typeColor = k => TYPE_COLORS[k] || '#f2a13c';
const DAY = 86400000;
const PROACTIVE_TYPE = 'rodent_proactive_baiting';

const $ = s => document.querySelector(s);
const fmt = n => Number(n).toLocaleString('en-US');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- date helpers (UTC day numbers) ----------
const ymdToDay = s => { const [y, m, d] = s.split('-').map(Number); return Math.floor(Date.UTC(y, m - 1, d) / DAY); };
const dayToYmd = d => new Date(d * DAY).toISOString().slice(0, 10);
const clampDay = d => Math.max(ymdToDay('2000-01-01'), Math.min(ymdToDay('2100-01-01'), d));

// ---------- string interning ----------
const intern = { map: new Map(), list: [] };
function internId(s) {
  let id = intern.map.get(s);
  if (id === undefined) { id = intern.list.length; intern.list.push(s); intern.map.set(s, id); }
  return id;
}

// ---------- state ----------
const state = {
  cities: new Set(),
  types: new Set(),
  from: '', to: '',          // YYYY-MM-DD
  geoOnly: true,
  mode: 'heat',              // 'heat' | 'type'
  fromDay: 0, toDay: 0,
};
let manifest = null;
let cityById = new Map();
let globalMin = '', globalMax = '';

// ---------- chunk cache ----------
// chunk: { key, n, id[], day:Int32Array, type:Uint8Array, orig:Uint16Array, detail:Uint16Array, lat:Float32Array, lon:Float32Array, geo:Uint8Array }
const chunkCache = new Map();
const chunkLoading = new Map();
const typeIndex = new Map(); // key -> index

function parseChunkCSV(text, key) {
  // header: id,date,type,type_orig,detail,lat,lon,src — rows contain quoted fields with commas
  const lines = text.split('\n');
  const n = lines.length - 2; // minus header and trailing empty
  const id = new Array(n), day = new Int32Array(n), type = new Uint8Array(n);
  const orig = new Uint16Array(n), detail = new Uint16Array(n), src = new Uint8Array(n);
  const lat = new Float32Array(n), lon = new Float32Array(n), geo = new Uint8Array(n);
  let k = 0;
  for (let li = 1; li < lines.length; li++) {
    const line = lines[li];
    if (!line) continue;
    // split 8 fields honoring double-quote escapes
    const f = [];
    let cur = '', q = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q) {
        if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; }
        else cur += c;
      } else if (c === '"') q = true;
      else if (c === ',') { f.push(cur); cur = ''; }
      else cur += c;
    }
    f.push(cur);
    id[k] = f[0];
    day[k] = ymdToDay(f[1]);
    type[k] = typeIndex.get(f[2]) ?? 0;
    orig[k] = internId(f[3] || '');
    detail[k] = internId(f[4] || '');
    src[k] = +f[7] || 0;
    if (f[5] !== '' && f[6] !== '') { lat[k] = +f[5]; lon[k] = +f[6]; geo[k] = 1; }
    else { lat[k] = NaN; lon[k] = NaN; }
    k++;
  }
  return { key, n: k, id, day, type, orig, detail, src, lat, lon, geo };
}

// variant: '' for complaints, '_proactive' for city-initiated proactive baiting
function loadChunk(cityId, year, variant = '') {
  const key = cityId + '/' + year + variant;
  if (chunkCache.has(key)) return Promise.resolve(chunkCache.get(key));
  if (chunkLoading.has(key)) return chunkLoading.get(key);
  const p = fetch(`${DATA}${cityId}/${year}${variant}.csv`)
    .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text(); })
    .then(t => { const ch = parseChunkCSV(t, key); chunkCache.set(key, ch); chunkLoading.delete(key); return ch; })
    .catch(e => { chunkLoading.delete(key); throw e; });
  chunkLoading.set(key, p);
  return p;
}

// ---------- heat map helpers ----------
const HEAT_LUT = (() => {
  const stops = [[0, 120, 20, 0, 0], [0.12, 190, 45, 4, 120], [0.4, 255, 112, 16, 195], [0.7, 255, 185, 72, 232], [1, 255, 240, 200, 255]];
  const lut = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const t = i / 255; let s = 0;
    while (s < stops.length - 2 && t > stops[s + 1][0]) s++;
    const a = stops[s], b = stops[s + 1], f = Math.max(0, Math.min(1, (t - a[0]) / (b[0] - a[0])));
    for (let k = 0; k < 4; k++) lut[i * 4 + k] = a[k + 1] + (b[k + 1] - a[k + 1]) * f;
  }
  return lut;
})();
function boxBlur(src, w, h, r) {
  const tmp = new Float32Array(src.length), out = new Float32Array(src.length), win = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    let sum = 0; const row = y * w;
    for (let x = -r; x <= r; x++) sum += src[row + Math.max(0, Math.min(w - 1, x))] * (x < 0 || x >= w ? 0 : 1);
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum / win;
      const add = x + r + 1, rem = x - r;
      sum += (add < w ? src[row + add] : 0) - (rem >= 0 ? src[row + rem] : 0);
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = -r; y <= r; y++) sum += y >= 0 && y < h ? tmp[y * w + x] : 0;
    for (let y = 0; y < h; y++) {
      out[y * w + x] = sum / win;
      const add = y + r + 1, rem = y - r;
      sum += (add < h ? tmp[add * w + x] : 0) - (rem >= 0 ? tmp[rem * w + x] : 0);
    }
  }
  return out;
}

// ---------- map ----------
let map, canvasLayer;
const view = { lons: new Float32Array(0), mercYs: new Float32Array(0), chunkRef: [], rowRef: new Int32Array(0), n: 0 };
let viewAll = null; // last built view (all matching rows, including non-geo)

const mercY = lat => { const φ = lat * Math.PI / 180; return (1 - Math.log(Math.tan(Math.PI / 4 + φ / 2)) / Math.PI) / 2; };
const lonN = lon => (lon + 180) / 360;

function initMap() {
  map = L.map('map', { zoomControl: true, minZoom: 3, maxZoom: 18, worldCopyJump: true, preferCanvas: true, attributionControl: true });
  map.setView([39.5, -96], 4);
  // Esri Dark Gray Canvas: free tiles, no API key. Labels go in a pane beneath the complaint dots.
  map.createPane('basemap-labels');
  map.getPane('basemap-labels').style.zIndex = 250;
  map.getPane('basemap-labels').style.pointerEvents = 'none';
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19, minZoom: 3,
    attribution: 'Tiles &copy; Esri &mdash; Esri, HERE, Garmin, &copy; OpenStreetMap contributors',
  }).addTo(map);
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19, minZoom: 3, pane: 'basemap-labels',
  }).addTo(map);

  const DotLayer = L.Layer.extend({
    onAdd() {
      this._canvas = L.DomUtil.create('canvas', 'leaflet-layer');
      this._canvas.style.pointerEvents = 'none';
      map.getPanes().overlayPane.appendChild(this._canvas);
      map.on('moveend zoomend resize', this._reset, this);
      map.on('click', this._click, this);
      this._reset();
    },
    onRemove() {
      map.off('moveend zoomend resize', this._reset, this);
      map.off('click', this._click, this);
      L.DomUtil.remove(this._canvas);
    },
    _reset() {
      const size = map.getSize();
      const topLeft = map.containerPointToLayerPoint([0, 0]);
      L.DomUtil.setPosition(this._canvas, topLeft);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      this._canvas.width = Math.round(size.x * dpr);
      this._canvas.height = Math.round(size.y * dpr);
      this._canvas.style.width = size.x + 'px';
      this._canvas.style.height = size.y + 'px';
      this._dpr = dpr;
      this._draw();
    },
    _draw() {
      const c = this._canvas.getContext('2d');
      const dpr = this._dpr, w = this._canvas.width, h = this._canvas.height;
      c.setTransform(1, 0, 0, 1, 0, 0);
      c.clearRect(0, 0, w, h);
      const { lons, mercYs, typeAt, n } = view;
      if (!n) return;
      const zoom = map.getZoom();
      const world = 256 * Math.pow(2, zoom);
      const origin = map.getPixelOrigin();
      const ox = origin.x, oy = origin.y;
      if (state.mode === 'heat') {
        // density grid -> blur -> colour ramp scaled to what is in view, so hot spots stay readable at any zoom
        const cell = Math.max(2, Math.round(3 * dpr));
        const gw = Math.ceil(w / cell), gh = Math.ceil(h / cell);
        let g = new Float32Array(gw * gh);
        for (let i = 0; i < n; i++) {
          const gx = ((lons[i] * world - ox) * dpr / cell) | 0;
          if (gx < 0 || gx >= gw) continue;
          const gy = ((mercYs[i] * world - oy) * dpr / cell) | 0;
          if (gy < 0 || gy >= gh) continue;
          g[gy * gw + gx]++;
        }
        const br = zoom <= 6 ? 2 : zoom <= 9 ? 3 : zoom <= 11 ? 4 : 5;
        for (let k = 0; k < 3; k++) g = boxBlur(g, gw, gh, br);
        let max = 0;
        for (let i = 0; i < g.length; i++) if (g[i] > max) max = g[i];
        if (max > 0) {
          const img = new ImageData(gw, gh), px = img.data, lm = Math.log1p(max);
          for (let i = 0; i < g.length; i++) {
            const t = g[i] > max * 0.004 ? Math.log1p(g[i]) / lm : 0;
            const o = HEAT_LUT[Math.min(255, (t * 255) | 0) * 4 + 3] ? Math.min(255, (t * 255) | 0) * 4 : 0;
            px[i * 4] = HEAT_LUT[o]; px[i * 4 + 1] = HEAT_LUT[o + 1]; px[i * 4 + 2] = HEAT_LUT[o + 2]; px[i * 4 + 3] = t ? HEAT_LUT[o + 3] : 0;
          }
          const tmp = document.createElement('canvas'); tmp.width = gw; tmp.height = gh;
          tmp.getContext('2d').putImageData(img, 0, 0);
          c.imageSmoothingEnabled = true; c.imageSmoothingQuality = 'high';
          c.drawImage(tmp, 0, 0, gw * cell, gh * cell);
        }
      } else {
        // one colored mark per complaint, colored by standardized type
        const r = (zoom <= 7 ? 1.5 : zoom <= 10 ? 1.7 : zoom <= 11 ? 2.4 : 4) * dpr;
        const round = zoom >= 12;
        for (let t = 0; t < typeKeys.length; t++) {
          c.fillStyle = typeColor(typeKeys[t]);
          c.globalAlpha = zoom <= 8 ? 0.6 : zoom <= 11 ? 0.5 : 0.85;
          if (round) c.beginPath();
          for (let i = 0; i < n; i++) {
            if (typeAt[i] !== t) continue;
            const sx = (lons[i] * world - ox) * dpr;
            if (sx < -r || sx > w + r) continue;
            const sy = (mercYs[i] * world - oy) * dpr;
            if (sy < -r || sy > h + r) continue;
            if (round) { c.moveTo(sx + r, sy); c.arc(sx, sy, r, 0, 6.2832); }
            else c.fillRect(sx - r, sy - r, r * 2, r * 2);
          }
          if (round) c.fill();
        }
        c.globalAlpha = 1;
      }
      // keep screen-space cache for hit-testing
      this._hit = { world, ox, oy, dpr };
    },
    _click(e) {
      if (!this._hit || !view.n) return;
      const { world, ox, oy, dpr } = this._hit;
      const cp = e.containerPoint;
      // canvas pixel coordinates = container point × dpr (canvas is anchored at the container's top-left)
      const cx = cp.x * dpr, cy = cp.y * dpr;
      let best = -1, bestD = (11 * dpr) * (11 * dpr);
      const { lons, mercYs, n } = view;
      for (let i = 0; i < n; i++) {
        const sx = (lons[i] * world - ox) * dpr;
        if (sx < cx - 12 * dpr || sx > cx + 12 * dpr) continue;
        const sy = (mercYs[i] * world - oy) * dpr;
        if (sy < cy - 12 * dpr || sy > cy + 12 * dpr) continue;
        const dx = sx - cx, dy = sy - cy, d = dx * dx + dy * dy;
        if (d < bestD) { bestD = d; best = i; }
      }
      if (best < 0) return;
      const ch = view.chunkRef[view.chunkAt[best]];
      const ri = view.rowAt[best];
      openPopup(ch, ri);
    },
  });
  canvasLayer = new DotLayer();
  canvasLayer.addTo(map);
}

function openPopup(ch, ri) {
  const city = cityById.get(ch.key.split('/')[0]);
  const lat = ch.lat[ri], lon = ch.lon[ri];
  const tKey = typeIndexKey(ch.type[ri]);
  const orig = intern.list[ch.orig[ri]] || '—';
  const detail = intern.list[ch.detail[ri]] || '';
  const source = (city.sources && city.sources[ch.src[ri]]) || city.sources?.[0] || { dataset_name: city.dataset_name };
  const html = `
    <div class="pop-title"><span class="pop-dot" style="background:${typeColor(tKey)}"></span>${esc(SHORT_TYPE[tKey] || tKey)}</div>
    <div class="pop-meta"><b>${esc(city.name)}, ${esc(city.state)}</b> · ${dayToYmd(ch.day[ri])}<br>
    Original label: ${esc(orig)}${detail ? ' — ' + esc(detail) : ''}<br>
    ${lat.toFixed(5)}, ${lon.toFixed(5)}</div>
    <div class="pop-id">ID ${esc(ch.id[ri])} · ${esc(source.dataset_name)}</div>`;
  L.popup({ maxWidth: 300, offset: [0, -2] }).setLatLng([lat, lon]).setContent(html).openOn(map);
}
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- view building ----------
let loadToken = 0;

async function refresh() {
  const token = ++loadToken;
  syncURL();
  // clamp dates
  if (state.fromDay > state.toDay) { state.fromDay = state.toDay; state.from = dayToYmd(state.fromDay); }
  const fromY = new Date(state.fromDay * DAY).getUTCFullYear();
  const toY = new Date(state.toDay * DAY).getUTCFullYear();

  // figure out which chunks are needed (proactive baiting files only when that type is enabled)
  const needed = [];
  const wantPro = state.types.has(PROACTIVE_TYPE);
  for (const cid of state.cities) {
    const c = cityById.get(cid);
    if (!c) continue;
    for (const y of Object.keys(c.years)) {
      const yi = +y;
      if (yi < fromY || yi > toY) continue;
      if (!chunkCache.has(cid + '/' + y)) needed.push([cid, y, '']);
    }
    if (wantPro) for (const y of Object.keys(c.proactive_years || {})) {
      const yi = +y;
      if (yi < fromY || yi > toY) continue;
      if (!chunkCache.has(cid + '/' + y + '_proactive')) needed.push([cid, y, '_proactive']);
    }
  }
  if (needed.length) {
    showLoading(`Loading ${needed.length} data file${needed.length > 1 ? 's' : ''}…`);
    let done = 0;
    const queue = [...needed];
    const workers = Array.from({ length: 4 }, async () => {
      for (;;) {
        const item = queue.shift();
        if (!item) break;
        try {
          await loadChunk(item[0], item[1], item[2]);
        } catch (e) {
          console.error('chunk failed', item, e);
          toast(`Could not load ${item[0]} ${item[1]} data.`);
        }
        done++;
        if (token === loadToken) showLoading(`Loading data… ${done}/${needed.length}`);
      }
    });
    await Promise.all(workers);
    if (token !== loadToken) return;
    hideLoading();
  }

  buildView();
  canvasLayer && canvasLayer._reset();
  renderStats();
  renderInsight();
  renderBreakdown();
  renderLegend();
  renderHistogram();
  renderExportHint();
}

function buildView() {
  const typeSet = state.types;
  const fromDay = state.fromDay, toDay = state.toDay, geoOnly = state.geoOnly;
  // first pass: count matches
  const chunks = [];
  let total = 0, geoTotal = 0;
  const cityCounts = new Map();
  const typeCounts = new Array(typeKeys.length).fill(0);
  const wantPro = typeSet.has(PROACTIVE_TYPE);
  for (const cid of state.cities) {
    const c = cityById.get(cid);
    if (!c) continue;
    const variants = [['', c.years]];
    if (wantPro) variants.push(['_proactive', c.proactive_years || {}]);
    for (const [variant, yrs] of variants) for (const y of Object.keys(yrs)) {
      const ch = chunkCache.get(cid + '/' + y + variant);
      if (!ch) continue;
      let cnt = 0, gcnt = 0;
      for (let i = 0; i < ch.n; i++) {
        const d = ch.day[i];
        if (d < fromDay || d > toDay) continue;
        if (!typeSet.has(typeIndexKey(ch.type[i]))) continue;
        if (ch.geo[i]) { gcnt++; cnt++; } else if (!geoOnly) cnt++; else continue;
        typeCounts[ch.type[i]]++;
        cityCounts.set(cid, (cityCounts.get(cid) || 0) + 1);
      }
      if (cnt || gcnt) chunks.push({ ch, cnt, gcnt });
      total += cnt; geoTotal += gcnt;
    }
  }
  // allocate
  const lons = new Float32Array(geoTotal), mercYs = new Float32Array(geoTotal);
  const chunkAt = new Int32Array(geoTotal), rowAt = new Int32Array(geoTotal), typeAt = new Uint8Array(geoTotal);
  let gi = 0;
  for (let ci = 0; ci < chunks.length; ci++) {
    const ch = chunks[ci].ch;
    for (let i = 0; i < ch.n; i++) {
      const d = ch.day[i];
      if (d < fromDay || d > toDay) continue;
      if (!typeSet.has(typeIndexKey(ch.type[i]))) continue;
      if (!ch.geo[i]) continue;
      lons[gi] = lonN(ch.lon[i]);
      mercYs[gi] = mercY(ch.lat[i]);
      chunkAt[gi] = ci;
      rowAt[gi] = i;
      typeAt[gi] = ch.type[i];
      gi++;
    }
  }
  // monthly histogram buckets (by month index)
  const fromM = monthIndex(state.fromDay), toM = monthIndex(state.toDay);
  const months = new Int32Array(Math.max(0, toM - fromM + 1));
  for (const { ch } of chunks) {
    for (let i = 0; i < ch.n; i++) {
      const d = ch.day[i];
      if (d < fromDay || d > toDay) continue;
      if (!typeSet.has(typeIndexKey(ch.type[i]))) continue;
      if (geoOnly && !ch.geo[i]) continue;
      months[monthIndex(d) - fromM]++;
    }
  }
  viewAll = { chunks, total, geoTotal, months, fromM, toM, cityCounts, typeCounts };
  view.lons = lons; view.mercYs = mercYs; view.n = gi;
  view.chunkRef = chunks.map(x => x.ch);
  view.chunkAt = chunkAt; view.rowAt = rowAt; view.typeAt = typeAt;
}

function typeIndexKey(idx) { return typeKeys[idx] || 'other_rodent'; }
let typeKeys = [];
function monthIndex(day) { const d = new Date(day * DAY); return d.getUTCFullYear() * 12 + d.getUTCMonth(); }

// ---------- UI: stats / loading ----------
function showLoading(t) { $('#loading').hidden = false; $('#loading-text').textContent = t; }
function hideLoading() { $('#loading').hidden = true; }
let toastTimer;
function toast(t) { const el = $('#map-toast'); el.textContent = t; el.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => el.hidden = true, 3500); }

function renderStats() {
  const v = viewAll;
  if (!v) return;
  const shown = state.geoOnly ? v.geoTotal : v.total;
  $('#stat-count').textContent = fmt(shown);
  const nCities = new Set(v.chunks.map(x => x.ch.key.split('/')[0])).size;
  $('#stat-geo').textContent = state.geoOnly
    ? `${fmt(v.geoTotal)} with coordinates`
    : `${fmt(v.geoTotal)} with coordinates · ${fmt(v.total - v.geoTotal)} without`;
  $('#stat-cities').textContent = `${nCities} ${nCities === 1 ? 'city' : 'cities'}`;
  $('#stat-count').parentElement.querySelector('.stat-label').textContent = state.geoOnly ? 'complaints on the map' : 'complaints in view';
  $('#map-legend').style.opacity = shown ? '1' : '0.35';
}

// ---------- UI: plain-English summary, breakdown, legend ----------
function renderInsight() {
  const v = viewAll, el = $('#insight');
  if (!v) return;
  const shown = state.geoOnly ? v.geoTotal : v.total;
  if (!shown) { el.textContent = 'No complaints match these filters. Try a wider date range, or turn on more cities or types.'; return; }
  const cities = [...v.cityCounts.entries()].sort((a, b) => b[1] - a[1]);
  const types = v.typeCounts.map((c, i) => [typeKeys[i], c]).sort((a, b) => b[1] - a[1]);
  const parts = [];
  if (cities.length > 1) {
    const [cid, cnt] = cities[0];
    parts.push(`<b>${esc(cityById.get(cid).name)}</b> has the most complaints here (${Math.round(100 * cnt / shown)}%).`);
  }
  const [tk, tc] = types[0];
  parts.push(`Most common report: <b>${esc(SHORT_TYPE[tk] || tk)}</b> (${Math.round(100 * tc / shown)}%).`);
  el.innerHTML = parts.join(' ');
}

function renderBreakdown() {
  const v = viewAll;
  if (!v) return;
  const shown = state.geoOnly ? v.geoTotal : v.total;
  const bar = (name, count, color, extra = '') =>
    `<${extra ? 'button type="button" data-city="' + extra + '"' : 'div'} class="bar-row">
       <span class="bar-name">${name}</span>
       <span class="bar-track"><span class="bar-fill" style="width:${shown ? Math.max(1.5, 100 * count / shown) : 0}%;background:${color}"></span></span>
       <span class="bar-val">${fmt(count)} <i>${shown ? Math.round(100 * count / shown) : 0}%</i></span>
     </${extra ? 'button' : 'div'}>`;
  const cities = [...v.cityCounts.entries()].sort((a, b) => b[1] - a[1]);
  $('#by-city').innerHTML = cities.length
    ? cities.map(([cid, n]) => { const c = cityById.get(cid); return bar(`${esc(c.name)}, ${esc(c.state)}`, n, 'var(--amber)', cid); }).join('')
    : '<p class="hint">Nothing to show.</p>';
  $('#by-city').querySelectorAll('button[data-city]').forEach(b => b.addEventListener('click', () => fitToCities([b.dataset.city])));
  const types = v.typeCounts.map((c, i) => [typeKeys[i], c]).filter(x => x[1] > 0).sort((a, b) => b[1] - a[1]);
  $('#by-type').innerHTML = types.length
    ? types.map(([k, n]) => bar(esc(SHORT_TYPE[k] || k), n, typeColor(k))).join('')
    : '<p class="hint">Nothing to show.</p>';
}

function renderLegend() {
  const el = $('#legend-body');
  if (state.mode === 'heat') {
    el.innerHTML = `<div class="lg-title">Complaint density</div>
      <div class="lg-ramp"></div>
      <div class="lg-ends"><span>Few nearby</span><span>Many nearby</span></div>
      <div class="lg-note">Brighter = more complaints close together, relative to what is in view. Zoom in and click a spot for details.</div>`;
  } else {
    const tc = viewAll ? viewAll.typeCounts : [];
    const keys = typeKeys.filter((k, i) => state.types.has(k) && (tc[i] || 0) > 0);
    el.innerHTML = `<div class="lg-title">Complaint type</div>` +
      keys.map(k => `<div class="lg-row"><span class="lg-dot" style="background:${typeColor(k)}"></span>${esc(SHORT_TYPE[k] || k)}</div>`).join('') +
      `<div class="lg-note">One mark per complaint. Click a mark for details.</div>`;
  }
  document.querySelectorAll('.seg-btn').forEach(b => b.setAttribute('aria-pressed', b.dataset.mode === state.mode ? 'true' : 'false'));
}

function fitToCities(ids = state.cities) {
  let b = null;
  for (const id of ids) {
    const c = cityById.get(id);
    if (!c || !c.bbox) continue;
    b = b ? [Math.min(b[0], c.bbox[0]), Math.min(b[1], c.bbox[1]), Math.max(b[2], c.bbox[2]), Math.max(b[3], c.bbox[3])] : [...c.bbox];
  }
  if (b) map.fitBounds([[b[1], b[0]], [b[3], b[2]]], { padding: [30, 30], maxZoom: 13 });
}

// ---------- UI: histogram ----------
const SVGNS = 'http://www.w3.org/2000/svg';
function renderHistogram() {
  const svg = $('#histogram');
  const tip = $('#hist-tip');
  const v = viewAll;
  if (!v) return;
  svg.innerHTML = '';
  const W = svg.clientWidth || 348, H = 110;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const padB = 18, padT = 6;
  const nM = v.months.length;
  if (!nM) { $('#hist-hint').textContent = 'No complaints match these filters.'; return; }
  const byYear = nM > 54;
  let bars = [];
  if (byYear) {
    const map = new Map();
    for (let i = 0; i < nM; i++) { const y = Math.floor((v.fromM + i) / 12); map.set(y, (map.get(y) || 0) + v.months[i]); }
    bars = [...map.entries()].sort((a, b) => a[0] - b[0]).map(([y, c]) => ({ label: String(y), full: `Year ${y}`, c }));
  } else {
    const MN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    for (let i = 0; i < nM; i++) {
      const mi = v.fromM + i, y = Math.floor(mi / 12), m = mi % 12;
      bars.push({ label: MN[m], full: `${MN[m]} ${y}`, c: v.months[i], year: y, month: m });
    }
  }
  const max = Math.max(1, ...bars.map(b => b.c));
  const n = bars.length;
  const gap = n > 40 ? 1 : 2;
  const bw = Math.max(1, (W - gap * (n - 1)) / n);
  const plotH = H - padB - padT;

  // baseline
  const base = document.createElementNS(SVGNS, 'line');
  base.setAttribute('x1', 0); base.setAttribute('x2', W); base.setAttribute('y1', H - padB + 0.5); base.setAttribute('y2', H - padB + 0.5);
  base.setAttribute('stroke', 'var(--line)'); base.setAttribute('stroke-width', '1');
  svg.appendChild(base);

  let peak = { c: -1 };
  bars.forEach((b, i) => {
    if (b.c > peak.c) peak = b;
    if (!b.c) return;
    const h = Math.max(1.5, (b.c / max) * plotH);
    const x = i * (bw + gap), y = H - padB - h;
    const r = Math.min(3, bw / 2, h / 2);
    const p = document.createElementNS(SVGNS, 'path');
    p.setAttribute('d', `M${x},${H - padB} L${x},${y + r} Q${x},${y} ${x + r},${y} L${x + bw - r},${y} Q${x + bw},${y} ${x + bw},${y + r} L${x + bw},${H - padB} Z`);
    p.setAttribute('fill', 'var(--amber)');
    p.setAttribute('opacity', '0.82');
    p.dataset.i = i;
    svg.appendChild(p);
  });

  // year tick labels
  const tickEvery = n > 90 ? 12 : n > 40 ? 6 : n > 18 ? 3 : 1;
  if (byYear) {
    const step = Math.ceil(n / 7);
    bars.forEach((b, i) => { if (i % step === 0) addTick(svg, i * (bw + gap) + bw / 2, b.label, W); });
  } else {
    bars.forEach((b, i) => {
      if (b.month === 0 && (b.year % (tickEvery >= 12 ? 1 : 1) === 0) && (i === 0 || bars[i - 1].year !== b.year)) {
        const yearStep = n > 90 ? 2 : 1;
        if (b.year % yearStep === 0) addTick(svg, i * (bw + gap), String(b.year), W);
      }
    });
  }

  // hover overlay
  const hit = document.createElementNS(SVGNS, 'rect');
  hit.setAttribute('x', 0); hit.setAttribute('y', 0); hit.setAttribute('width', W); hit.setAttribute('height', H);
  hit.setAttribute('fill', 'transparent');
  hit.style.cursor = 'crosshair';
  svg.appendChild(hit);
  hit.addEventListener('mousemove', e => {
    const rect = svg.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const i = Math.max(0, Math.min(n - 1, Math.floor(x / (bw + gap))));
    const b = bars[i];
    tip.innerHTML = `${esc(b.full)}<br><span class="tip-num">${fmt(b.c)}</span> complaint${b.c === 1 ? '' : 's'}`;
    tip.hidden = false;
    const tx = Math.max(56, Math.min(W - 56, i * (bw + gap) + bw / 2));
    tip.style.left = tx + 'px';
    tip.style.top = (H - padB - Math.max(1.5, (b.c / max) * plotH)) + 'px';
    svg.querySelectorAll('path').forEach(p => p.setAttribute('opacity', p.dataset.i == i ? '1' : '0.55'));
  });
  hit.addEventListener('mouseleave', () => { tip.hidden = true; svg.querySelectorAll('path').forEach(p => p.setAttribute('opacity', '0.82')); });

  $('#h-hist').textContent = byYear ? 'Complaints per year' : 'Complaints per month';
  const gran = byYear ? 'year' : 'month';
  $('#hist-hint').textContent = `Peak: ${peak.full} with ${fmt(peak.c)} complaints. ${state.geoOnly ? 'Geolocated records only.' : 'All records.'}`;
  svg.setAttribute('aria-label', `${byYear ? 'Yearly' : 'Monthly'} complaint counts from ${dayToYmd(state.fromDay)} to ${dayToYmd(state.toDay)}; peak ${peak.full} with ${fmt(peak.c)} complaints.`);
}
function addTick(svg, x, label, W) {
  const t = document.createElementNS(SVGNS, 'text');
  t.setAttribute('x', Math.max(2, Math.min(W - 24, x))); t.setAttribute('y', 108);
  t.setAttribute('fill', 'var(--muted)'); t.setAttribute('font-size', '10.5');
  t.setAttribute('font-family', 'var(--sans)');
  t.textContent = label;
  svg.appendChild(t);
}

// ---------- UI: controls ----------
function renderCities() {
  const ul = $('#city-list');
  ul.innerHTML = '';
  const cities = [...manifest.cities].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  for (const c of cities) {
    const li = document.createElement('li');
    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.id = 'city-' + c.id; cb.checked = state.cities.has(c.id);
    cb.addEventListener('change', () => { cb.checked ? state.cities.add(c.id) : state.cities.delete(c.id); refresh(); if (state.cities.size) fitToCities(); });
    const label = document.createElement('label');
    label.htmlFor = cb.id; label.className = 'city-name';
    label.innerHTML = `${esc(c.name)}<span class="st">${esc(c.state)}</span>`;
    const count = document.createElement('span');
    count.className = 'city-count'; count.textContent = fmt(c.count); count.title = `${fmt(c.count)} records, ${c.min_date} to ${c.max_date}`;
    const zoom = document.createElement('button');
    zoom.type = 'button'; zoom.className = 'zoom-link'; zoom.textContent = '⌖'; zoom.title = `Zoom to ${c.name}`;
    zoom.setAttribute('aria-label', `Zoom map to ${c.name}`);
    zoom.addEventListener('click', () => { if (c.bbox) map.fitBounds([[c.bbox[1], c.bbox[0]], [c.bbox[3], c.bbox[2]]], { padding: [24, 24] }); });
    li.append(cb, label, count, zoom);
    ul.appendChild(li);
  }
}

function renderTypeChips() {
  const wrap = $('#type-chips');
  wrap.innerHTML = '';
  for (const t of manifest.standardized_types) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'chip';
    b.dataset.type = t.key;
    b.title = t.label;
    b.style.setProperty('--sw', typeColor(t.key));
    b.setAttribute('aria-pressed', state.types.has(t.key) ? 'true' : 'false');
    b.innerHTML = `<span class="swatch" aria-hidden="true"></span>${esc(SHORT_TYPE[t.key] || t.key)}`;
    b.addEventListener('click', () => {
      state.types.has(t.key) ? state.types.delete(t.key) : state.types.add(t.key);
      b.setAttribute('aria-pressed', state.types.has(t.key) ? 'true' : 'false');
      refresh();
    });
    wrap.appendChild(b);
  }
}

function setDates(from, to, opts = {}) {
  state.from = from; state.to = to;
  state.fromDay = ymdToDay(from); state.toDay = ymdToDay(to);
  $('#date-from').value = from; $('#date-to').value = to;
  const err = state.fromDay > state.toDay;
  $('#date-error').hidden = !err;
  if (err) return;
  updatePresetChips();
  refresh();
}

function presetRange(preset) {
  const to = globalMax;
  const toD = new Date(ymdToDay(to) * DAY);
  if (preset === 'all') return [globalMin, globalMax];
  const years = preset === '12m' ? 1 : preset === '3y' ? 3 : 5;
  const fromD = new Date(Date.UTC(toD.getUTCFullYear() - years, toD.getUTCMonth(), toD.getUTCDate() + 1));
  const from = fromD.toISOString().slice(0, 10);
  return [from < globalMin ? globalMin : from, to];
}
function updatePresetChips() {
  document.querySelectorAll('.presets .chip').forEach(b => {
    const [f, t] = presetRange(b.dataset.preset);
    b.setAttribute('aria-pressed', f === state.from && t === state.to ? 'true' : 'false');
  });
}

// ---------- export ----------
function renderExportHint() {
  const v = viewAll;
  if (!v) return;
  const n = state.geoOnly ? v.geoTotal : v.total;
  $('#export-btn').textContent = `Download CSV · ${fmt(n)} rows`;
  $('#export-btn').disabled = n === 0;
  $('#export-hint').textContent = state.geoOnly
    ? `Exports every complaint currently shown, with latitude and longitude. Turn off "Only show complaints with coordinates" to include the ${fmt(v.total - v.geoTotal)} records without coordinates.`
    : `Exports every complaint matching your filters, including the ${fmt(v.total - v.geoTotal)} records without coordinates (blank latitude/longitude).`;
}

function exportCSV() {
  const v = viewAll;
  if (!v) return;
  const typeSet = state.types;
  const geoOnly = state.geoOnly;
  const q = s => { s = String(s ?? ''); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const out = ['complaint_id,city,state,source_dataset,source_url,date,standardized_type,original_type,detail,latitude,longitude'];
  for (const entry of v.chunks) {
    const ch = entry.ch;
    const c = cityById.get(ch.key.split('/')[0]);
    const prefixes =(c.sources || [{ dataset_name: c.dataset_name, source_url: c.source_url }]).map(s => `${c.name},${c.state},${q(s.dataset_name)},${q(s.source_url || '')}`);
    for (let i = 0; i < ch.n; i++) {
      const d = ch.day[i];
      if (d < state.fromDay || d > state.toDay) continue;
      const tk = typeIndexKey(ch.type[i]);
      if (!typeSet.has(tk)) continue;
      if (geoOnly && !ch.geo[i]) continue;
      const hasGeo = ch.geo[i] === 1;
      out.push(`${q(ch.id[i])},${prefixes[ch.src[i]] || prefixes[0]},${dayToYmd(d)},${tk},${q(intern.list[ch.orig[i]])},${q(intern.list[ch.detail[i]])},${hasGeo ? ch.lat[i].toFixed(6) : ''},${hasGeo ? ch.lon[i].toFixed(6) : ''}`);
    }
  }
  const blob = new Blob([out.join('\n') + '\n'], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `ratline-311-complaints_${state.from}_to_${state.to}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast(`Exported ${fmt(out.length - 1)} complaints as CSV`);
}

// ---------- URL state ----------
function syncURL() {
  const p = new URLSearchParams();
  const allCities = manifest.cities.map(c => c.id);
  const sel = [...state.cities];
  if (sel.length !== allCities.length) p.set('c', sel.join(','));
  p.set('from', state.from); p.set('to', state.to);
  if (state.types.size !== manifest.standardized_types.length) p.set('t', [...state.types].join(','));
  if (!state.geoOnly) p.set('geo', '0');
  if (state.mode !== 'heat') p.set('m', state.mode);
  const qs = p.toString();
  history.replaceState(null, '', qs ? '?' + qs : location.pathname);
}
function readURL() {
  const p = new URLSearchParams(location.search);
  const allCities = manifest.cities.map(c => c.id);
  if (p.get('c')) state.cities = new Set(p.get('c').split(',').filter(id => allCities.includes(id)));
  else state.cities = new Set(allCities);
  if (p.get('t')) state.types = new Set(p.get('t').split(',').filter(k => typeIndex.has(k)));
  else state.types = new Set(manifest.standardized_types.map(t => t.key).filter(k => k !== PROACTIVE_TYPE));
  state.geoOnly = p.get('geo') !== '0';
  state.mode = p.get('m') === 'type' ? 'type' : 'heat';
  let from = p.get('from'), to = p.get('to');
  const valid = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
  if (valid(from) && valid(to) && ymdToDay(from) <= ymdToDay(to)) {
    from = from < globalMin ? globalMin : from > globalMax ? globalMax : from;
    to = to < globalMin ? globalMin : to > globalMax ? globalMax : to;
  } else { [from, to] = presetRange('12m'); }
  state.from = from; state.to = to; state.fromDay = ymdToDay(from); state.toDay = ymdToDay(to);
  $('#date-from').value = from; $('#date-to').value = to;
  $('#date-from').min = globalMin; $('#date-from').max = globalMax;
  $('#date-to').min = globalMin; $('#date-to').max = globalMax;
  $('#geo-only').checked = state.geoOnly;
  updatePresetChips();
}

// ---------- about drawer ----------
function fillAbout() {
  const t = manifest.standardized_types;
  const desc = {
    rat_sighting: 'Resident reports of seeing live rats — New York City "Rodent"/"Rat Sighting", New Orleans "Rodent Complaint", Cincinnati "Rats…" types.',
    rodent_control_request: 'Requests for a city service to bait, inspect, or treat rodents — Chicago "Rodent Baiting/Rat Complaint", Washington "Rodent Inspection and Treatment", Baltimore "SW-Rat Rubout", Pittsburgh "Rodent Control".',
    rodent_proactive_baiting: 'City-initiated proactive baiting — Baltimore "SW-Rat Rubout Proactive". Not a resident complaint.',
    rodent_infestation: 'Reports of an infestation at a property — Philadelphia "Infestation Residential", Cincinnati "Rats, Problem/Infestation".',
    other_rodent: 'Other rodent-related reports, including mice — e.g. New York City "Rodent" complaints whose descriptor is Mouse or Gerbil.',
  };
  $('#about-types').innerHTML = '<ul>' + t.map(x => `<li><strong>${esc(SHORT_TYPE[x.key] || x.key)}</strong> — ${esc(desc[x.key] || x.label)}</li>`).join('') + '</ul>';
  const tb = $('#coverage-table tbody');
  tb.innerHTML = '';
  for (const c of manifest.cities) {
    const tr = document.createElement('tr');
    const geoPct = c.count ? Math.round(100 * c.geolocated / c.count) : 0;
    const srcLinks = (c.sources || [{ dataset_name: c.dataset_name, source_url: c.source_url }])
      .map(s => s.source_url ? `<a href="${esc(s.source_url)}" target="_blank" rel="noopener">${esc(s.dataset_name)}</a>` : esc(s.dataset_name)).join('<br>');
    tr.innerHTML = `<td><strong>${esc(c.name)}, ${esc(c.state)}</strong></td>
      <td>${srcLinks}</td>
      <td class="num">${esc(c.min_date)} to ${esc(c.max_date)}</td>
      <td class="num">${fmt(c.count)}${c.proactive_count ? `<br><span style="color:var(--faint)">+ ${fmt(c.proactive_count)} proactive baiting</span>` : ''}</td>
      <td class="num">${fmt(c.geolocated)} (${geoPct}%)</td>`;
    tb.appendChild(tr);
  }
  const tr = document.createElement('tr');
  tr.innerHTML = `<td><strong>All sources</strong></td><td></td><td></td><td class="num"><strong>${fmt(manifest.totals.complaints)}</strong></td><td class="num"><strong>${fmt(manifest.totals.geolocated)} (${Math.round(100 * manifest.totals.geolocated / manifest.totals.complaints)}%)</strong></td>`;
  tb.appendChild(tr);
}
function openAbout() {
  $('#about').hidden = false; $('#about-backdrop').hidden = false;
  $('#close-about').focus();
  document.addEventListener('keydown', aboutKey);
}
function closeAbout() {
  $('#about').hidden = true; $('#about-backdrop').hidden = true;
  document.removeEventListener('keydown', aboutKey);
  $('#open-about').focus();
}
function aboutKey(e) { if (e.key === 'Escape') closeAbout(); }

// ---------- boot ----------
async function boot() {
  const res = await fetch(DATA + 'manifest.json');
  manifest = await res.json();
  cityById = new Map(manifest.cities.map(c => [c.id, c]));
  typeKeys = manifest.standardized_types.map(t => t.key);
  typeKeys.forEach((k, i) => typeIndex.set(k, i));
  globalMin = manifest.cities.reduce((m, c) => c.min_date < m ? c.min_date : m, '9999');
  globalMax = manifest.cities.reduce((m, c) => c.max_date > m ? c.max_date : m, '0000');

  readURL();
  renderCities();
  renderTypeChips();
  initMap();
  fitToCities();
  fillAbout();

  // controls
  $('#date-from').addEventListener('change', e => { if (e.target.value) setDates(e.target.value, state.to); });
  $('#date-to').addEventListener('change', e => { if (e.target.value) setDates(state.from, e.target.value); });
  document.querySelectorAll('.presets .chip').forEach(b => b.addEventListener('click', () => { const [f, t] = presetRange(b.dataset.preset); setDates(f, t); }));
  document.querySelectorAll('.seg-btn').forEach(b => b.addEventListener('click', () => {
    state.mode = b.dataset.mode; syncURL(); renderLegend(); canvasLayer && canvasLayer._draw();
  }));
  $('#geo-only').addEventListener('change', e => { state.geoOnly = e.target.checked; refresh(); });
  $('#cities-all').addEventListener('click', () => { state.cities = new Set(manifest.cities.map(c => c.id)); renderCities(); refresh(); fitToCities(); });
  $('#cities-none').addEventListener('click', () => { state.cities = new Set(); renderCities(); refresh(); });
  $('#export-btn').addEventListener('click', exportCSV);
  $('#open-about').addEventListener('click', openAbout);
  $('#close-about').addEventListener('click', closeAbout);
  $('#about-backdrop').addEventListener('click', closeAbout);
  window.addEventListener('resize', () => { renderHistogram(); });

  await refresh();
  // debug/test handle (also handy for researchers poking at the data in devtools)
  window.__ratline = { map, view, viewAll: () => viewAll, state, chunkCache, refresh, exportCSV };
}

boot().catch(e => { console.error(e); document.body.insertAdjacentHTML('beforeend', `<div style="position:fixed;inset:auto 16px 16px 16px;z-index:999;background:#3a1d14;border:1px solid #a14b32;padding:12px 16px;border-radius:10px">Could not load the dataset manifest. ${esc(e.message)}</div>`); });
