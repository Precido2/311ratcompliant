// Resumable fetcher: pulls rodent-related 311 complaints for each configured
// city and writes standardized rows to data/raw/<cityId>.jsonl.
//
// Socrata portals that block datacenter IPs (HTTP 403 to cloud runners) are
// transparently routed through the r.jina.ai reader proxy with small pages.
// ArcGIS / Carto / CKAN endpoints are fetched directly.
//
// Usage: node pipeline/fetch.mjs [--fresh] [cityId ...]

import fs from 'node:fs';
import path from 'node:path';
import { parseCSV } from './lib/csv.mjs';
import { directFetch, jinaFetch, looksBlocked, stripJina } from './lib/httpx.mjs';
import { CITIES } from './config/cities.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const RAW_DIR = path.join(ROOT, 'data', 'raw');
const STATE_FILE = path.join(ROOT, 'data', 'state.json');
fs.mkdirSync(RAW_DIR, { recursive: true });

const args = process.argv.slice(2);
const FRESH = args.includes('--fresh');
const only = args.filter(a => !a.startsWith('--'));
const sleep = ms => new Promise(r => setTimeout(r, ms));

const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : {};
const saveState = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));

// --- global jina concurrency limiter (3 concurrent, spaced) ---
let jinaActive = 0, jinaQueue = [];
let lastJinaStart = 0;
function jinaSlot() {
  return new Promise(res => {
    jinaQueue.push(res);
    pumpJina();
  });
}
const JINA_SLOTS = Number(process.env.JINA_SLOTS || 2);   // jina free tier ≈ 20 req/min
const JINA_SPACING_MS = Number(process.env.JINA_SPACING_MS || 3000);
function pumpJina() {
  if (jinaActive >= JINA_SLOTS || !jinaQueue.length) return;
  const since = Date.now() - lastJinaStart;
  if (since < JINA_SPACING_MS) return setTimeout(pumpJina, JINA_SPACING_MS - since);
  jinaActive++;
  lastJinaStart = Date.now();
  jinaQueue.shift()();
}
function releaseJina() { jinaActive--; pumpJina(); }

// Retry loop lives OUTSIDE the concurrency slot so a backing-off request
// never blocks the other slots.
async function jinaFetchLimited(url) {
  let lastErr = null;
  for (let attempt = 0; attempt < 14; attempt++) {
    await jinaSlot();
    let res = null;
    try { res = await jinaFetch(url, { tries: 1 }); }
    catch (e) { lastErr = e; }
    finally { releaseJina(); }
    if (res && res.ok) return res;
    if (res && (res.status === 400 || res.status === 404)) return res; // real query error — don't retry
    if (res) lastErr = new Error('jina status ' + res.status);
    await sleep(3500 + 2500 * Math.min(attempt + 1, 8) + Math.random() * 2500);
  }
  throw lastErr || new Error('jina fetch failed');
}

// ---------------------------------------------------------------- socrata

async function fetchSocrataPage(city, mode, offset, limit, whereOverride) {
  const q = new URLSearchParams();
  q.set('$select', city.select);
  const where = whereOverride ?? city.where;
  if (where) q.set('$where', where);
  q.set('$order', city.order);
  q.set('$limit', String(limit));
  q.set('$offset', String(offset));
  const url = `https://${city.domain}/resource/${city.dataset}.csv?${q.toString()}`;
  if (mode === 'direct') {
    const res = await directFetch(url);
    if (res.ok && !looksBlocked(res.status, res.text)) return { rows: parseCSV(res.text).rows };
    return { blocked: true };
  }
  const res = await jinaFetchLimited(url, {});
  if (!res.ok) return { blocked: res.status === 403, error: res.text.slice(0, 200) };
  return { rows: parseCSV(res.text).rows };
}

// Month windows from 'YYYY-MM' through 'YYYY-MM' inclusive → [['YYYY-MM-01','YYYY-MM-01'], ...]
function monthWindows(from, to) {
  const out = [];
  let [y, m] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  while (y < ty || (y === ty && m <= tm)) {
    const start = `${y}-${String(m).padStart(2, '0')}-01`;
    const ny = m === 12 ? y + 1 : y, nm = m === 12 ? 1 : m + 1;
    out.push([start, `${ny}-${String(nm).padStart(2, '0')}-01`]);
    y = ny; m = nm;
  }
  return out;
}

async function fetchSocrata(city, st, onRows) {
  // decide mode on first page
  let mode = st.mode || 'direct';
  if (!st.mode) {
    const first = await fetchSocrataPage(city, 'direct', 0, 50000);
    if (first.blocked) {
      mode = 'jina';
      console.log(`  [${city.id}] direct access blocked (403) — using r.jina.ai proxy, 1000-row pages`);
    }
  }
  st.mode = mode;
  saveState();
  const pageSize = mode === 'direct' ? 50000 : 1000;

  // Windowed paging: big datasets (tens of millions of rows) are too slow to
  // OFFSET-scan, so we page month by month on the indexed date column instead.
  if (city.window) {
    const now = new Date();
    const toMonth = city.window.to || `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const wins = monthWindows(city.window.from, toMonth);
    let wi = st.win || 0, woff = st.woff || 0;
    for (; wi < wins.length; wi++) {
      const [start, end] = wins[wi];
      const where = `${city.where} AND ${city.window.field} >= '${start}T00:00:00' AND ${city.window.field} < '${end}T00:00:00'`;
      for (;;) {
        let res;
        for (let attempt = 0; attempt < 4; attempt++) {
          try { res = await fetchSocrataPage(city, mode, woff, pageSize, where); break; }
          catch (e) { if (attempt === 3) throw e; await sleep(8000 * (attempt + 1)); }
        }
        if (res.error) throw new Error(res.error);
        if (res.blocked) throw new Error('still blocked in ' + mode);
        const rows = res.rows;
        if (!rows.length) break;
        onRows(rows.map(city.map));
        woff += rows.length;
        st.win = wi; st.woff = woff;
        st.count = (st.count || 0) + rows.length;
        st.updated = new Date().toISOString();
        saveState();
        if (rows.length < pageSize) break;
      }
      wi++; woff = 0;
      st.win = wi; st.woff = 0;
      saveState();
      if (wi % 12 === 0) console.log(`  [${city.id}] through ${wins[Math.min(wi, wins.length - 1)][0].slice(0, 7)} (${st.count || 0} rows)`);
    }
    st.done = true;
    return;
  }

  let offset = st.offset || 0;
  for (;;) {
    let res;
    for (let attempt = 0; attempt < 4; attempt++) {
      try { res = await fetchSocrataPage(city, mode, offset, pageSize); break; }
      catch (e) { if (attempt === 3) throw e; await sleep(8000 * (attempt + 1)); }
    }
    if (res.error) throw new Error(res.error);
    if (res.blocked) throw new Error('still blocked in ' + mode);
    const rows = res.rows;
    if (!rows.length) { st.done = true; break; }
    onRows(rows.map(city.map));
    offset += rows.length;
    st.offset = offset;
    st.count = (st.count || 0) + rows.length;
    st.updated = new Date().toISOString();
    saveState();
    if (rows.length < pageSize) { st.done = true; break; }
    if (mode === 'jina' && offset % 25000 === 0) console.log(`  [${city.id}] ${offset} rows...`);
  }
}

// ---------------------------------------------------------------- arcgis

async function arcgisLayers(service) {
  const res = await directFetch(service.url + '?f=json');
  if (!res.ok) throw new Error('service metadata failed: ' + res.status);
  const meta = JSON.parse(res.text);
  if (service.layerName) {
    const out = [];
    for (const l of meta.layers || []) {
      const m = l.name.match(service.layerName);
      if (m) out.push({ id: l.id, label: m[1] });
    }
    return out;
  }
  return [{ id: String(service.url).split('/').pop(), label: 'single' }];
}

async function fetchArcgisPage(service, layerId, city, offset) {
  const base = `${service.url}/${layerId}/query`;
  const q = new URLSearchParams({
    where: city.where,
    outFields: city.outFields,
    orderByFields: city.order,
    resultRecordCount: '2000',
    resultOffset: String(offset),
    outSR: '4326',
    f: 'json',
  });
  const res = await directFetch(`${base}?${q.toString()}`);
  if (!res.ok) throw new Error(`arcgis ${res.status}: ${res.text.slice(0, 200)}`);
  const j = JSON.parse(res.text);
  if (j.error) throw new Error('arcgis error: ' + JSON.stringify(j.error).slice(0, 200));
  return j;
}

async function fetchArcgis(city, st, onRows) {
  const layerLists = [];
  for (const s of city.services) {
    for (const l of await arcgisLayers(s)) layerLists.push({ service: { ...s, url: s.url.includes('/FeatureServer/') ? s.url.slice(0, s.url.lastIndexOf('/')) : s.url }, layerId: l.id, label: l.label });
  }
  st.layers = st.layers || {};
  const doneLayers = new Set(st.completedLayers || []);
  for (const L of layerLists) {
    if (doneLayers.has(L.label)) continue;
    let offset = st.layers[L.label]?.offset || 0;
    for (;;) {
      const j = await fetchArcgisPage(L.service, L.layerId, city, offset);
      const feats = j.features || [];
      if (!feats.length) break;
      onRows(feats.map(f => {
        const row = city.map(f.attributes);
        if (f.geometry && isFinite(f.geometry.x) && isFinite(f.geometry.y)) { row.lon = f.geometry.x; row.lat = f.geometry.y; }
        row._layer = L.label;
        return row;
      }));
      offset += feats.length;
      st.layers[L.label] = { offset };
      st.count = (st.count || 0) + feats.length;
      st.updated = new Date().toISOString();
      saveState();
      // Servers cap pages below the requested 2000 (DC caps at 1000) and signal
      // more data with exceededTransferLimit — only stop when the page is short
      // AND the server says there is nothing more.
      if (feats.length < 2000 && !j.exceededTransferLimit) break;
    }
    doneLayers.add(L.label);
    st.completedLayers = [...doneLayers];
    saveState();
  }
  st.done = true;
}

// ---------------------------------------------------------------- carto

async function fetchCarto(city, st, onRows) {
  let offset = st.offset || 0;
  for (;;) {
    const sql = `SELECT ${city.select} FROM ${city.table} WHERE ${city.where} ORDER BY ${city.order} LIMIT 1000 OFFSET ${offset}`;
    const res = await directFetch(`${city.api}?q=${encodeURIComponent(sql)}&format=json`);
    if (!res.ok) throw new Error(`carto ${res.status}: ${res.text.slice(0, 200)}`);
    const j = JSON.parse(res.text);
    const rows = j.rows || [];
    if (!rows.length) break;
    onRows(rows.map(city.map));
    offset += rows.length;
    st.offset = offset; st.count = (st.count || 0) + rows.length;
    st.updated = new Date().toISOString();
    saveState();
    if (rows.length < 1000) break;
  }
  st.done = true;
}

// ---------------------------------------------------------------- ckan

async function fetchCkan(city, st, onRows) {
  let offset = st.offset || 0;
  for (;;) {
    const cols = city.select.split(',').map(c => `"${c.trim()}"`).join(',');
    const sqlQ = `SELECT ${cols} FROM "${city.resource}" WHERE ${city.where} ORDER BY "${city.order}" LIMIT 32000 OFFSET ${offset}`;
    const res = await directFetch(`${city.api}?sql=${encodeURIComponent(sqlQ)}`);
    if (!res.ok) throw new Error(`ckan ${res.status}: ${res.text.slice(0, 300)}`);
    const j = JSON.parse(res.text);
    if (!j.success) throw new Error('ckan: ' + res.text.slice(0, 300));
    const rows = j.result.records || [];
    if (!rows.length) break;
    onRows(rows.map(city.map));
    offset += rows.length;
    st.offset = offset; st.count = (st.count || 0) + rows.length;
    st.updated = new Date().toISOString();
    saveState();
    if (rows.length < 32000) break;
  }
  st.done = true;
}

// ---------------------------------------------------------------- main

function validRow(r, cityId) {
  if (!r.id || !r.date || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) return null;
  const lat = Number(r.lat), lon = Number(r.lon);
  const hasGeo = isFinite(lat) && isFinite(lon) && !(lat === 0 && lon === 0) &&
    lat >= 24 && lat <= 50 && lon >= -125 && lon <= -66;
  return {
    id: String(r.id), city: cityId, date: r.date,
    type_std: r.typeStd || 'other_rodent',
    type_orig: (r.typeOrig || '').slice(0, 120),
    detail: (r.detail || '').slice(0, 120),
    lat: hasGeo ? lat : null, lon: hasGeo ? lon : null,
    ...(r._layer ? { layer: r._layer } : {}),
  };
}

async function runCity(city) {
  const rawFile = path.join(RAW_DIR, city.id + '.jsonl');
  let st = state[city.id] || {};
  if (FRESH) { st = {}; try { fs.rmSync(rawFile); } catch {} }
  delete st.error;
  if (st.done) { console.log(`[${city.id}] already complete (${st.count} rows)`); return; }
  console.log(`[${city.id}] fetching...`);
  const append = rows => {
    const lines = rows.map(r => { const v = validRow(r, city.id); return v ? JSON.stringify(v) : null; })
      .filter(Boolean).join('\n');
    if (lines) fs.appendFileSync(rawFile, lines + '\n');
  };
  try {
    if (city.adapter === 'socrata') await fetchSocrata(city, st, append);
    else if (city.adapter === 'arcgis') await fetchArcgis(city, st, append);
    else if (city.adapter === 'carto') await fetchCarto(city, st, append);
    else if (city.adapter === 'ckan') await fetchCkan(city, st, append);
    else throw new Error('unknown adapter ' + city.adapter);
    st.finished = new Date().toISOString();
    state[city.id] = st;
    saveState();
    console.log(`[${city.id}] done: ${st.count} rows`);
  } catch (e) {
    st.error = String(e.message || e).slice(0, 300);
    state[city.id] = st;
    saveState();
    console.log(`[${city.id}] ERROR: ${st.error}`);
  }
}

const targets = only.length ? CITIES.filter(c => only.includes(c.id)) : CITIES;
if (only.length) for (const id of only) if (!CITIES.find(c => c.id === id)) { console.error('unknown city ' + id); process.exit(1); }

// run cities through a small worker pool (jina requests share a global limiter)
const queue = [...targets];
const POOL = Number(process.env.FETCH_POOL || 6); // jina requests stay capped by the global limiter regardless
const workers = Array.from({ length: POOL }, async () => {
  for (;;) {
    const c = queue.shift();
    if (!c) break;
    state[c.id] = state[c.id] || {};
    await runCity(c);
  }
});
await Promise.all(workers);
saveState();
console.log('ALL DONE');
