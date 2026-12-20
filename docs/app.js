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
const TAU = Math.PI * 2;
const REDUCED = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
const lsGet = k => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode: ignore */ } };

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
// timelapse: while active, only complaints dated inside [lo, hi] (UTC day numbers) are drawn
const tl = { active: false, playing: false, pos: 0, win: 30, lo: 0, hi: 0, max: 0, raf: 0, last: 0, count: 0 };
let hotLayer = null, hubLayer = null;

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
const view = { lons: new Float32Array(0), mercYs: new Float32Array(0), dayAt: new Int32Array(0), chunkRef: [], rowRef: new Int32Array(0), n: 0 };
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

  hotLayer = L.layerGroup().addTo(map);
  hubLayer = L.layerGroup().addTo(map);
  map.on('zoomend', renderHubs);
  map.on('click', e => { pawStamp(e.containerPoint); if (!$('#howto').hidden) showHowto(false); });

  const DotLayer = L.Layer.extend({
    onAdd() {
      const pane = map.getPanes().overlayPane;
      this._canvas = L.DomUtil.create('canvas', 'leaflet-layer');
      this._canvas.style.pointerEvents = 'none';
      L.DomUtil.addClass(this._canvas, 'leaflet-zoom-animated');
      this._fx = L.DomUtil.create('canvas', 'leaflet-layer fx-layer leaflet-zoom-animated');   // scurrying rats live here
      this._fx.style.pointerEvents = 'none';
      pane.appendChild(this._canvas);
      pane.appendChild(this._fx);
      fx.ctx = this._fx.getContext('2d');
      map.on('moveend zoomend resize', this._reset, this);
      map.on('zoomanim', this._animateZoom, this);
      map.on('click', this._click, this);
      this._reset();
      fxStart();
    },
    onRemove() {
      map.off('moveend zoomend resize', this._reset, this);
      map.off('zoomanim', this._animateZoom, this);
      map.off('click', this._click, this);
      fxStop();
      L.DomUtil.remove(this._canvas);
      L.DomUtil.remove(this._fx);
    },
    _animateZoom(e) {
      const scale = map.getZoomScale(e.zoom);
      const offset = map._latLngBoundsToNewLayerBounds(map.getBounds(), e.zoom, e.center).min;
      L.DomUtil.setTransform(this._canvas, offset, scale);
      L.DomUtil.setTransform(this._fx, offset, scale);
    },
    _reset() {
      const size = map.getSize();
      const topLeft = map.containerPointToLayerPoint([0, 0]);
      fx.tl = topLeft;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      for (const cv of [this._canvas, this._fx]) {
        L.DomUtil.setPosition(cv, topLeft);
        cv.width = Math.round(size.x * dpr);
        cv.height = Math.round(size.y * dpr);
        cv.style.width = size.x + 'px';
        cv.style.height = size.y + 'px';
      }
      fx.w = size.x; fx.h = size.y; fx.dpr = dpr;
      this._dpr = dpr;
      this._draw();
    },
    _draw() {
      const c = this._canvas.getContext('2d');
      const dpr = this._dpr, w = this._canvas.width, h = this._canvas.height;
      c.setTransform(1, 0, 0, 1, 0, 0);
      c.clearRect(0, 0, w, h);
      const { lons, mercYs, typeAt, dayAt, n } = view;
      const zoom = map.getZoom();
      this._fx.style.opacity = zoom >= 16 ? '0' : '1';
      if (!n) { this._setSpots([]); tl.count = 0; return; }
      const world = 256 * Math.pow(2, zoom);
      const origin = map.getPixelOrigin();
      const ox = origin.x, oy = origin.y;
      const windowed = tl.active, wlo = tl.lo, whi = tl.hi;
      const heat = state.mode === 'heat';
      let inWin = 0;

      // density grid -> blur. Drives the heat map and, in either mode, the "busiest spots" badges.
      if (heat || (!windowed && zoom <= 15)) {
        const cellCss = heat ? 3 : 6;
        const cell = Math.max(2, Math.round(cellCss * dpr));
        const gw = Math.ceil(w / cell), gh = Math.ceil(h / cell);
        let g = new Float32Array(gw * gh);
        for (let i = 0; i < n; i++) {
          if (windowed) { const d = dayAt[i]; if (d < wlo || d > whi) continue; inWin++; }
          const gx = ((lons[i] * world - ox) * dpr / cell) | 0;
          if (gx < 0 || gx >= gw) continue;
          const gy = ((mercYs[i] * world - oy) * dpr / cell) | 0;
          if (gy < 0 || gy >= gh) continue;
          g[gy * gw + gx]++;
        }
        const brPx = zoom <= 6 ? 6 : zoom <= 9 ? 9 : zoom <= 11 ? 12 : 15;
        const br = Math.max(1, Math.round(brPx / cellCss));
        for (let k = 0; k < 3; k++) g = boxBlur(g, gw, gh, br);
        let max = 0;
        for (let i = 0; i < g.length; i++) if (g[i] > max) max = g[i];
        const rawMax = max;
        // during playback keep the colour scale steady so the glow doesn't flicker frame to frame
        if (windowed) { tl.max = Math.max(max, tl.max * 0.93); max = tl.max; }
        if (heat && max > 0) {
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
        if (!windowed) {
          this._setSpots(zoom <= 15 && rawMax > 0
            ? findHotspots(g, gw, gh, cell / dpr, rawMax, { lons, mercYs, n, world, ox, oy })
            : []);
        }
      } else if (!windowed) {
        this._setSpots([]);
      }

      if (!heat) {
        // one coloured mark per complaint, coloured by standardized type
        const r = (zoom <= 7 ? 1.5 : zoom <= 10 ? 1.7 : zoom <= 11 ? 2.4 : 4) * dpr;
        const round = zoom >= 12;
        for (let t = 0; t < typeKeys.length; t++) {
          c.fillStyle = typeColor(typeKeys[t]);
          c.globalAlpha = zoom <= 8 ? 0.6 : zoom <= 11 ? 0.5 : 0.85;
          if (round) c.beginPath();
          for (let i = 0; i < n; i++) {
            if (typeAt[i] !== t) continue;
            if (windowed) { const d = dayAt[i]; if (d < wlo || d > whi) continue; inWin++; }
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
      if (windowed) tl.count = inWin;
      // keep screen-space cache for hit-testing
      this._hit = { world, ox, oy, dpr };
    },
    _setSpots(spots) {
      const z = map.getZoom();
      const sigPos = spots.map(s => { const q = map.project(s.latlng, z); return Math.round(q.x / 16) + ',' + Math.round(q.y / 16); }).join('|') + '@' + z;
      const sigAll = sigPos + '#' + spots.map(s => s.count).join(',');
      if (sigAll !== this._sigAll) { this._sigAll = sigAll; syncHotspots(spots); }
      if (sigPos !== this._sigPos) { this._sigPos = sigPos; fxSpawn(spots); }
    },
    _click(e) {
      if (!this._hit || !view.n) return;
      const { world, ox, oy, dpr } = this._hit;
      const cp = e.containerPoint;
      // canvas pixel coordinates = container point × dpr (canvas is anchored at the container's top-left)
      const cx = cp.x * dpr, cy = cp.y * dpr;
      let best = -1, bestD = (11 * dpr) * (11 * dpr);
      const { lons, mercYs, dayAt, n } = view;
      for (let i = 0; i < n; i++) {
        const sx = (lons[i] * world - ox) * dpr;
        if (sx < cx - 12 * dpr || sx > cx + 12 * dpr) continue;
        const sy = (mercYs[i] * world - oy) * dpr;
        if (sy < cy - 12 * dpr || sy > cy + 12 * dpr) continue;
        if (tl.active) { const d = dayAt[i]; if (d < tl.lo || d > tl.hi) continue; }
        const dx = sx - cx, dy = sy - cy, d = dx * dx + dy * dy;
        if (d < bestD) { bestD = d; best = i; }
      }
      if (best < 0) return;
      const ch = view.chunkRef[view.chunkAt[best]];
      const ri = view.rowAt[best];
      openPopup(ch, ri, best);
    },
  });
  canvasLayer = new DotLayer();
  canvasLayer.addTo(map);
}

// ---------- rat art (inline SVG so CSS can animate legs, tail, ears and whiskers) ----------
function ratSvg(cls = '') {
  return `<svg class="rat ${cls}" viewBox="-24 0 72 32" aria-hidden="true" focusable="false"><g class="r-all">
    <path class="r-tail" d="M4.2 21.4C-1 23.2-3 17-9 18.6S-16 25.4-23 20.4"/>
    <rect class="r-leg r-leg-b r-far" x="8" y="23.5" width="3.1" height="7.6" rx="1.55"/>
    <rect class="r-leg r-leg-a r-far" x="31" y="23.5" width="3.1" height="7.6" rx="1.55"/>
    <path class="r-body" d="M3 21.5c-.4-6.6 5.6-12 13.4-12 4.6 0 7.8 1.6 9.6 4.2l5.2-.4c1.8 0 3.4.8 4.4 2.2l4.9 1.3c.8.2.9 1.3.1 1.7l-3.3 1.6c-1 3.9-5.4 6.9-11.6 7.1-6.3.2-15.1-.2-19.1-2.3-2.2-1.1-3.4-2-3.6-3.4z"/>
    <rect class="r-leg r-leg-a" x="12.4" y="23.5" width="3.3" height="7.8" rx="1.65"/>
    <rect class="r-leg r-leg-b" x="35" y="23.5" width="3.3" height="7.8" rx="1.65"/>
    <g class="r-ear-g"><circle class="r-ear" cx="19.2" cy="9.4" r="4.3"/><circle class="r-ear-in" cx="19.5" cy="9.7" r="2.5"/></g>
    <circle class="r-eye" cx="31.4" cy="17.1" r="1.3"/><circle class="r-glint" cx="31.8" cy="16.7" r=".4"/>
    <circle class="r-nose" cx="41.6" cy="18.5" r="1.15"/>
    <g class="r-whisk"><path d="M38.4 19.4L47 17M38.6 20.1L47.4 20.3M38.2 20.8L46 23.6"/></g>
  </g></svg>`;
}
const PAW_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><ellipse cx="12" cy="16.2" rx="5.2" ry="4.4"/><ellipse cx="5.2" cy="10.4" rx="2.2" ry="2.9" transform="rotate(-18 5.2 10.4)"/><ellipse cx="9.6" cy="5.8" rx="2.2" ry="3" transform="rotate(-6 9.6 5.8)"/><ellipse cx="14.6" cy="5.8" rx="2.2" ry="3" transform="rotate(6 14.6 5.8)"/><ellipse cx="18.9" cy="10.4" rx="2.2" ry="2.9" transform="rotate(18 18.9 10.4)"/></svg>';

function pawStamp(pt) {
  if (REDUCED || !map) return;
  const el = document.createElement('div');
  el.className = 'paw-stamp';
  el.style.left = pt.x + 'px'; el.style.top = pt.y + 'px';
  el.style.setProperty('--r', (Math.random() * 60 - 30).toFixed(0) + 'deg');
  el.innerHTML = PAW_SVG;
  map.getContainer().appendChild(el);
  setTimeout(() => el.remove(), 1200);
}

// header rat, gutter lane, paw-print trail, loader rat
function initDecor() {
  const logo = $('#brand-rat'); if (logo) logo.innerHTML = ratSvg('idle');
  const lr = $('#load-rat'); if (lr) lr.innerHTML = ratSvg('run');
  const lane = $('#scurry');
  if (lane) {
    const cfg = [
      { rtl: 0, dur: 11, delay: -3, s: 0.9 }, { rtl: 1, dur: 15, delay: -10, s: 0.7 },
      { rtl: 0, dur: 20, delay: -15, s: 0.6 }, { rtl: 1, dur: 9, delay: -4, s: 1 },
    ];
    lane.innerHTML = cfg.map(c => `<div class="runner ${c.rtl ? 'rtl' : ''}" style="--dur:${c.dur}s;--delay:${c.delay}s;--s:${c.s}">${ratSvg('run')}</div>`).join('');
  }
  const trail = $('#trail');
  if (trail) trail.innerHTML = Array.from({ length: 15 }, (_, i) => `<span style="--i:${i};--off:${i % 2 ? '4px' : '-4px'}">${PAW_SVG}</span>`).join('');
}

// ---------- busiest spots: local peaks of the density grid, ranked by how many complaints sit under them ----------
function findHotspots(g, gw, gh, cellCss, max, ctx) {
  const thr = max * 0.18, cand = [];
  for (let y = 1; y < gh - 1; y++) for (let x = 1; x < gw - 1; x++) {
    const i = y * gw + x, v = g[i];
    if (v >= thr && v >= g[i - 1] && v >= g[i + 1] && v >= g[i - gw] && v >= g[i + gw]) cand.push(i);
  }
  cand.sort((a, b) => g[b] - g[a]);
  const picks = [], minD2 = 78 * 78;
  for (const i of cand) {
    const x = ((i % gw) + 0.5) * cellCss, y = (((i / gw) | 0) + 0.5) * cellCss;
    let ok = true;
    for (const p of picks) { const dx = p.x - x, dy = p.y - y; if (dx * dx + dy * dy < minD2) { ok = false; break; } }
    if (!ok) continue;
    picks.push({ x, y, count: 0 });
    if (picks.length >= 6) break;
  }
  if (!picks.length) return [];
  // count the real complaints within 40 px of each peak
  const { lons, mercYs, n, world, ox, oy } = ctx, r2 = 40 * 40;
  const wCss = fx.w + 50, hCss = fx.h + 50;
  for (let i = 0; i < n; i++) {
    const sx = lons[i] * world - ox; if (sx < -50 || sx > wCss) continue;
    const sy = mercYs[i] * world - oy; if (sy < -50 || sy > hCss) continue;
    for (const p of picks) { const dx = sx - p.x, dy = sy - p.y; if (dx * dx + dy * dy < r2) { p.count++; break; } }
  }
  const spots = picks.filter(p => p.count >= 12).sort((a, b) => b.count - a.count);
  const top = spots.length ? spots[0].count : 1;
  spots.forEach((p, k) => {
    p.rank = k + 1; p.strength = p.count / top;
    p.latlng = map.containerPointToLatLng([p.x, p.y]);
    const c = cityAt(p.latlng.lat, p.latlng.lng);
    p.cityName = c ? c.name : '';
  });
  return spots;
}
function cityAt(lat, lon) {
  for (const id of state.cities) {
    const c = cityById.get(id);
    if (c && c.bbox && lon >= c.bbox[0] && lon <= c.bbox[2] && lat >= c.bbox[1] && lat <= c.bbox[3]) return c;
  }
  return null;
}
function syncHotspots(spots) {
  if (!hotLayer) return;
  hotLayer.clearLayers();
  const z = map.getZoom();
  if (z < 9 || z > 15) return;     // city bubbles take over when zoomed out
  for (const s of spots) {
    const label = `<b>${esc(s.cityName || 'Busy spot')}</b> · ${fmt(s.count)} nearby`;
    const icon = L.divIcon({
      className: 'hot', iconSize: [0, 0],
      html: `<div class="hot-badge ${s.rank <= 3 ? 'top' : ''}"><span class="hot-dot"><span class="hot-ring"></span><span class="hot-num">${s.rank}</span></span><span class="hot-label">${label}</span></div>`,
    });
    const m = L.marker(s.latlng, { icon, keyboard: true, riseOnHover: true, title: `Busy spot ${s.rank}: ${fmt(s.count)} complaints nearby. Click to zoom in.` });
    m.on('click', () => map.flyTo(s.latlng, Math.min(map.getMaxZoom(), z + 2), { duration: 0.8 }));
    hotLayer.addLayer(m);
  }
}

// ---------- city bubbles for the zoomed-out view (nearby cities merge into one bubble) ----------
function renderHubs() {
  if (!hubLayer) return;
  hubLayer.clearLayers();
  const v = viewAll;
  if (!v || !v.centroids || !map || map.getZoom() > 8) return;
  const items = [];
  for (const [cid, n] of v.cityCounts) {
    const cen = v.centroids.get(cid);
    if (!cen || !n) continue;
    items.push({ cid, n, lat: cen[0], lon: cen[1], p: map.latLngToContainerPoint(cen) });
  }
  items.sort((a, b) => b.n - a.n);
  const clusters = [];
  for (const it of items) {
    const cl = clusters.find(c => Math.hypot(c.p.x - it.p.x, c.p.y - it.p.y) < 84);
    if (cl) cl.items.push(it); else clusters.push({ p: it.p, items: [it] });
  }
  if (!clusters.length) return;
  for (const cl of clusters) {
    cl.n = cl.items.reduce((a, i) => a + i.n, 0);
    cl.lat = cl.items.reduce((a, i) => a + i.lat * i.n, 0) / cl.n;
    cl.lon = cl.items.reduce((a, i) => a + i.lon * i.n, 0) / cl.n;
  }
  const maxN = Math.max(...clusters.map(c => c.n));
  for (const cl of clusters) {
    const d = Math.round(34 + 30 * Math.sqrt(cl.n / maxN));
    const names = cl.items.map(i => cityById.get(i.cid).name);
    const label = names.length === 1 ? names[0] : names.length === 2 ? `${names[0]} + ${names[1]}` : `${names[0]} +${names.length - 1} more`;
    const icon = L.divIcon({
      className: 'hub', iconSize: [0, 0],
      html: `<div class="hub-b"><div class="hub-disc" style="--d:${d}px">${ratSvg('run')}</div><div class="hub-name">${esc(label)}<span>${fmt(cl.n)}</span></div></div>`,
    });
    const m = L.marker([cl.lat, cl.lon], { icon, keyboard: true, riseOnHover: true, title: `${names.join(', ')}: ${fmt(cl.n)} complaints. Click to zoom in.` });
    m.on('click', () => fitToCities(cl.items.map(i => i.cid)));
    hubLayer.addLayer(m);
  }
}

// ---------- scurrying rats: a few per busy spot, darting and pausing to sniff ----------
const fx = { rats: [], raf: 0, last: 0, ctx: null, w: 0, h: 0, dpr: 1, tl: null };
function fxStart() {
  if (REDUCED || fx.raf) return;
  fx.last = performance.now();
  fx.raf = requestAnimationFrame(fxFrame);
}
function fxStop() { cancelAnimationFrame(fx.raf); fx.raf = 0; fx.rats = []; }
function fxSpawn(spots) {
  const rats = [];
  for (const s of spots) {
    const k = s.strength > 0.66 ? 4 : s.strength > 0.35 ? 3 : 2;
    const R = 24 + 30 * s.strength;
    for (let j = 0; j < k && rats.length < 22; j++) {
      const a = Math.random() * TAU, d = Math.sqrt(Math.random()) * R;
      rats.push({
        ll: s.latlng, cx: 0, cy: 0, R, x: Math.cos(a) * d, y: Math.sin(a) * d, tx: 0, ty: 0,
        ang: Math.random() * TAU, speed: 55 + Math.random() * 60, phase: Math.random() * 6,
        state: 'pause', t: Math.random() * 0.9, size: 0.8 + Math.random() * 0.3, seed: Math.random() * 10,
      });
    }
  }
  fx.rats = rats;
  if (REDUCED) fxDraw(0);
}
function fxStep(r, dt) {
  if (r.state === 'pause') {
    r.t -= dt;
    if (r.t <= 0) {
      const a = Math.random() * TAU, d = Math.sqrt(Math.random()) * r.R;
      r.tx = r.cx + Math.cos(a) * d; r.ty = r.cy + Math.sin(a) * d; r.state = 'move';
    }
    return;
  }
  const dx = r.tx - r.x, dy = r.ty - r.y, dist = Math.hypot(dx, dy);
  if (dist < 3) { r.state = 'pause'; r.t = 0.25 + Math.random() * 1.2; return; }
  let da = Math.atan2(dy, dx) - r.ang;
  da = Math.atan2(Math.sin(da), Math.cos(da));
  r.ang += da * Math.min(1, dt * 9);
  const sp = r.speed * Math.min(1, dist / 30 + 0.35);
  const stepLen = Math.min(dist, sp * dt);
  r.x += Math.cos(r.ang) * stepLen; r.y += Math.sin(r.ang) * stepLen;
  r.phase += dt * sp * 0.28;
}
function fxFrame(now) {
  fx.raf = requestAnimationFrame(fxFrame);
  if (now - fx.last < 30 || document.hidden) return;
  const dt = Math.min(0.06, (now - fx.last) / 1000);
  fx.last = now;
  for (const r of fx.rats) fxStep(r, dt);
  fxDraw(now);
}
function fxDraw(now) {
  const c = fx.ctx; if (!c) return;
  c.setTransform(fx.dpr, 0, 0, fx.dpr, 0, 0);
  c.clearRect(0, 0, fx.w, fx.h);
  if (!fx.tl) return;
  for (const r of fx.rats) {
    // anchor is a real map coordinate, so rats stay on their spot through pans and zooms
    const p = map.latLngToLayerPoint(r.ll);
    c.save();
    c.translate(p.x - fx.tl.x, p.y - fx.tl.y);
    drawRat(c, r, now / 1000);
    c.restore();
  }
}
// top-down rat, nose pointing along +x
function drawRat(c, r, t) {
  const moving = r.state === 'move';
  const sw = moving ? Math.sin(r.phase * 2) : 0;
  const sway = Math.sin(t * (moving ? 9 : 2.5) + r.seed);
  c.save();
  c.translate(r.x, r.y); c.rotate(r.ang); c.scale(r.size, r.size);
  c.lineCap = 'round';
  c.shadowColor = 'rgba(0,0,0,.6)'; c.shadowBlur = 6; c.shadowOffsetY = 2;
  c.strokeStyle = '#e9a5ab'; c.lineWidth = 1.5;
  c.beginPath(); c.moveTo(-8, 0); c.bezierCurveTo(-13, 3.5 * sway, -17, -3.5 * sway, -24, 3 * sway); c.stroke();
  c.shadowColor = 'transparent';
  c.fillStyle = '#9d8f77';
  for (const [x, side, ph] of [[4.5, -1, 1], [4.5, 1, -1], [-3.5, -1, -1], [-3.5, 1, 1]]) {
    c.beginPath(); c.ellipse(x + sw * ph * 2.4, side * 4.4, 2, 1.1, 0, 0, TAU); c.fill();
  }
  c.fillStyle = '#d9ccb3';
  c.beginPath(); c.ellipse(-0.5, 0, 8.8, 4.7, 0, 0, TAU); c.fill();
  c.beginPath(); c.moveTo(5.5, -3.4); c.quadraticCurveTo(12, -3.6, 14.8, 0); c.quadraticCurveTo(12, 3.6, 5.5, 3.4); c.closePath(); c.fill();
  for (const sd of [-1, 1]) {
    c.fillStyle = '#b3a58b'; c.beginPath(); c.arc(6, sd * 3.5, 2.2, 0, TAU); c.fill();
    c.fillStyle = '#e9a5ab'; c.beginPath(); c.arc(6, sd * 3.5, 1.2, 0, TAU); c.fill();
  }
  c.fillStyle = '#0d1210';
  for (const sd of [-1, 1]) { c.beginPath(); c.arc(10, sd * 1.7, 0.65, 0, TAU); c.fill(); }
  c.fillStyle = '#e9a5ab'; c.beginPath(); c.arc(14.6, 0, 0.9, 0, TAU); c.fill();
  c.strokeStyle = 'rgba(235,225,205,.7)'; c.lineWidth = 0.4;
  for (const sd of [-1, 1]) { c.beginPath(); c.moveTo(13, sd * 0.7); c.lineTo(17.5, sd * 3.2); c.moveTo(13.4, sd * 0.3); c.lineTo(18, sd * 1.1); c.stroke(); }
  c.restore();
}

// ---------- timelapse ----------
const PLAY_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5v11l9-5.5z"/></svg>';
const PAUSE_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 2.5h3.2v11H3.5zM9.3 2.5h3.2v11H9.3z"/></svg>';
const fmtMD = day => new Date(day * DAY).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
function tlSetPos(p) {
  const span = Math.max(1, state.toDay - state.fromDay);
  tl.win = Math.max(14, Math.min(1000, Math.round(span / 12)));     // window = 1/12 of the range
  const hiMin = Math.min(state.toDay, state.fromDay + tl.win - 1);
  tl.pos = Math.max(0, Math.min(1, p));
  tl.hi = Math.round(hiMin + (state.toDay - hiMin) * tl.pos);
  tl.lo = Math.max(state.fromDay, tl.hi - tl.win + 1);
}
function tlUI() {
  const playBtn = $('#tl-play');
  playBtn.innerHTML = tl.playing ? PAUSE_ICON : PLAY_ICON;
  playBtn.setAttribute('aria-label', tl.playing ? 'Pause timelapse' : 'Play timelapse');
  $('#tl-exit').hidden = !tl.active;
  $('#map-wrap').classList.toggle('tl-on', tl.active);
  if (tl.active) {
    $('#tl-date').textContent = `${fmtMD(tl.lo)} – ${fmtMD(tl.hi)}`;
    $('#tl-count').textContent = `${fmt(tl.count)} complaint${tl.count === 1 ? '' : 's'} in this window`;
    $('#tl-range').value = Math.round(tl.pos * 1000);
  } else {
    $('#tl-date').textContent = 'Watch it over time';
    $('#tl-count').textContent = '';
    $('#tl-range').value = 0;
  }
}
function tlApply() { canvasLayer && canvasLayer._draw(); tlUI(); }
function tlStart() {
  if (state.toDay <= state.fromDay) { toast('Pick a longer date range to play a timelapse.'); return; }
  if (!tl.active || tl.pos >= 0.999) { tl.max = 0; tlSetPos(0); }
  tl.active = true; tl.playing = true; tl.last = 0;
  map.closePopup(); showHowto(false);
  tlApply();
  cancelAnimationFrame(tl.raf); tl.raf = requestAnimationFrame(tlTick);
}
function tlPause() { tl.playing = false; cancelAnimationFrame(tl.raf); tlUI(); }
function tlExit() {
  tl.playing = false; tl.active = false; tl.max = 0;
  cancelAnimationFrame(tl.raf);
  canvasLayer && canvasLayer._draw();
  tlUI();
}
function tlTick(now) {
  if (!tl.playing) return;
  tl.raf = requestAnimationFrame(tlTick);
  if (now - tl.last < 120) return;                // each frame redraws the whole density grid
  tl.last = now;
  tl.pos += (+$('#tl-speed').value) / 140;
  if (tl.pos >= 1) { tlSetPos(1); tlApply(); tlPause(); return; }
  tlSetPos(tl.pos); tlApply();
}
function nearbyCount(idx, lat, meters) {
  const { lons, mercYs, dayAt, n } = view;
  const rN = meters / (40075016.686 * Math.cos(lat * Math.PI / 180));
  const r2 = rN * rN, x0 = lons[idx], y0 = mercYs[idx];
  let c = 0;
  for (let i = 0; i < n; i++) {
    const dx = lons[i] - x0; if (dx > rN || dx < -rN) continue;
    const dy = mercYs[i] - y0; if (dy > rN || dy < -rN) continue;
    if (dx * dx + dy * dy > r2) continue;
    if (tl.active) { const d = dayAt[i]; if (d < tl.lo || d > tl.hi) continue; }
    c++;
  }
  return Math.max(0, c - 1);
}

function openPopup(ch, ri, vi = -1) {
  const city = cityById.get(ch.key.split('/')[0]);
  const lat = ch.lat[ri], lon = ch.lon[ri];
  const tKey = typeIndexKey(ch.type[ri]);
  const orig = intern.list[ch.orig[ri]] || '—';
  const detail = intern.list[ch.detail[ri]] || '';
  const source = (city.sources && city.sources[ch.src[ri]]) || city.sources?.[0] || { dataset_name: city.dataset_name };
  const near = vi >= 0 ? nearbyCount(vi, lat, 250) : 0;
  const nearHtml = near > 0
    ? `<div class="pop-near">${fmt(near)} more complaint${near === 1 ? '' : 's'} within 250 m</div>`
    : `<div class="pop-meta" style="margin-top:8px;color:var(--faint)">No other complaints within 250 m</div>`;
  const html = `
    <div class="pop-head"><div class="pop-rat">${ratSvg('')}</div>
      <div><div class="pop-title"><span class="pop-dot" style="background:${typeColor(tKey)}"></span>${esc(SHORT_TYPE[tKey] || tKey)}</div>
      <div class="pop-sub"><b>${esc(city.name)}, ${esc(city.state)}</b> · ${dayToYmd(ch.day[ri])}</div></div></div>
    <div class="pop-meta pop-sub">Original label: ${esc(orig)}${detail ? ' — ' + esc(detail) : ''}</div>
    ${nearHtml}
    <div class="pop-foot"><a href="https://www.google.com/maps/search/?api=1&amp;query=${lat.toFixed(6)},${lon.toFixed(6)}" target="_blank" rel="noopener">Open in Google Maps ↗</a><span class="pop-id" title="${esc(source.dataset_name)}">ID ${esc(ch.id[ri])}</span></div>`;
  L.popup({ maxWidth: 320, offset: [0, -2] }).setLatLng([lat, lon]).setContent(html).openOn(map);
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
  renderHubs();
  if (tl.active) { tlSetPos(tl.pos); tlApply(); }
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
  const dayAt = new Int32Array(geoTotal);
  const cSum = new Map();   // city id -> [sum lat, sum lon, n]; drives the city bubbles
  let gi = 0;
  for (let ci = 0; ci < chunks.length; ci++) {
    const ch = chunks[ci].ch;
    const cid = ch.key.split('/')[0];
    let cs = cSum.get(cid);
    if (!cs) { cs = [0, 0, 0]; cSum.set(cid, cs); }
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
      dayAt[gi] = d;
      cs[0] += ch.lat[i]; cs[1] += ch.lon[i]; cs[2]++;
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
  const centroids = new Map([...cSum].filter(([, v]) => v[2] > 0).map(([k, v]) => [k, [v[0] / v[2], v[1] / v[2]]]));
  viewAll = { chunks, total, geoTotal, months, fromM, toM, cityCounts, typeCounts, centroids };
  view.lons = lons; view.mercYs = mercYs; view.dayAt = dayAt; view.n = gi;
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

let shownCount = 0, countRaf = 0;
function setCount(n) {
  const el = $('#stat-count');
  cancelAnimationFrame(countRaf);
  if (REDUCED || Math.abs(n - shownCount) < 2) { shownCount = n; el.textContent = fmt(n); return; }
  const from = shownCount, t0 = performance.now(), dur = 750;
  const tick = now => {
    const k = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - k, 3);
    shownCount = Math.round(from + (n - from) * e);
    el.textContent = fmt(shownCount);
    if (k < 1) countRaf = requestAnimationFrame(tick);
  };
  countRaf = requestAnimationFrame(tick);
}

function renderStats() {
  const v = viewAll;
  if (!v) return;
  const shown = state.geoOnly ? v.geoTotal : v.total;
  setCount(shown);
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
  const help = '<button type="button" class="lg-help" id="lg-help" title="How to read this map" aria-label="How to read this map">?</button>';
  const spots = `<div class="lg-row lg-extra" style="margin-top:6px"><span class="lg-badge">1</span><span>Busiest spots in view. Click to zoom in.</span></div>
      <div class="lg-row lg-extra"><span class="lg-rat">${ratSvg('run')}</span><span>Little rats are decoration, not real rat movement.</span></div>`;
  if (state.mode === 'heat') {
    el.innerHTML = `<div class="lg-title"><span>Complaint density</span>${help}</div>
      <div class="lg-ramp"></div>
      <div class="lg-ends"><span>Few nearby</span><span>Many nearby</span></div>
      ${spots}
      <div class="lg-note">Brighter = more complaints close together, relative to what is in view. Zoom in and click a spot for details.</div>`;
  } else {
    const tc = viewAll ? viewAll.typeCounts : [];
    const keys = typeKeys.filter((k, i) => state.types.has(k) && (tc[i] || 0) > 0);
    el.innerHTML = `<div class="lg-title"><span>Complaint type</span>${help}</div>` +
      keys.map(k => `<div class="lg-row"><span class="lg-dot" style="background:${typeColor(k)}"></span>${esc(SHORT_TYPE[k] || k)}</div>`).join('') +
      spots +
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
    p.setAttribute('class', 'hbar');
    p.style.animationDelay = Math.min(i, 70) * 7 + 'ms';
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
function renderJump() {
  const nav = $('#map-jump');
  const cities = [...manifest.cities].sort((a, b) => b.count - a.count);
  nav.innerHTML = '<button type="button" class="jump-chip all" data-j="*">All cities</button>' +
    cities.map(c => `<button type="button" class="jump-chip" data-j="${esc(c.id)}">${esc(c.name)}</button>`).join('');
  nav.addEventListener('click', e => {
    const b = e.target.closest('.jump-chip');
    if (!b) return;
    if (b.dataset.j === '*') { fitToCities(manifest.cities.map(c => c.id)); return; }
    const id = b.dataset.j;
    if (!state.cities.has(id)) { state.cities.add(id); renderCities(); refresh(); }
    fitToCities([id]);
  });
}
function showHowto(show) {
  $('#howto').hidden = !show;
  if (!show) lsSet('ratline-howto-seen', '1');
}

async function boot() {
  initDecor();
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
  renderJump();
  $('#timelapse').hidden = false;
  tlUI();
  if (!lsGet('ratline-howto-seen')) showHowto(true);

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

  // timelapse + how-to
  $('#tl-play').addEventListener('click', () => { tl.playing ? tlPause() : tlStart(); });
  $('#tl-exit').addEventListener('click', tlExit);
  $('#tl-range').addEventListener('input', e => {
    if (!tl.active) { tl.active = true; tl.max = 0; }
    map.closePopup();
    tl.playing = false; cancelAnimationFrame(tl.raf);
    tlSetPos(e.target.value / 1000);
    tlApply();
  });
  $('#map-legend').addEventListener('click', e => { if (e.target.closest('#lg-help')) showHowto(true); });
  $('#howto-x').addEventListener('click', () => showHowto(false));
  $('#howto-ok').addEventListener('click', () => showHowto(false));

  await refresh();
  // debug/test handle (also handy for researchers poking at the data in devtools)
  window.__ratline = { map, view, viewAll: () => viewAll, state, chunkCache, refresh, exportCSV };
}

boot().catch(e => { console.error(e); document.body.insertAdjacentHTML('beforeend', `<div style="position:fixed;inset:auto 16px 16px 16px;z-index:999;background:#3a1d14;border:1px solid #a14b32;padding:12px 16px;border-radius:10px">Could not load the dataset manifest. ${esc(e.message)}</div>`); });
