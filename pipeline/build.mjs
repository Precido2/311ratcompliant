// Build step: reads data/raw/<sourceId>.jsonl (standardized rows) and writes
// the static dataset consumed by the web app in docs/data/:
//   docs/data/<cityId>/<year>.csv             compact per-city, per-year chunks
//   docs/data/<cityId>/<year>_proactive.csv   city-initiated proactive baiting (separate so it is opt-in)
//   docs/data/manifest.json                   coverage, counts, date ranges, sources
//
// Chunk columns: id,date,type,type_orig,detail,lat,lon,src
//   src = index into the city's `sources` array in the manifest.
//
// Usage: node pipeline/build.mjs

import fs from 'node:fs';
import path from 'node:path';
import { CITIES, STANDARDIZED_TYPES } from './config/cities.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const RAW_DIR = path.join(ROOT, 'data', 'raw');
const OUT_DIR = path.join(ROOT, 'docs', 'data');
const PROACTIVE = 'rodent_proactive_baiting';

fs.rmSync(OUT_DIR, { recursive: true, force: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

const HEADER = 'id,date,type,type_orig,detail,lat,lon,src';
const esc = v => {
  if (v == null) return '';
  const s = String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};

const manifest = {
  generated_at: new Date().toISOString(),
  standardized_types: STANDARDIZED_TYPES.map(([key, label]) => ({ key, label })),
  cities: [],
};

let grandTotal = 0, grandGeo = 0, grandPro = 0;
const typeTotals = {};

// group configs that belong to the same city (e.g. Chicago historical + current)
const groups = new Map();
for (const c of CITIES) {
  const gid = c.mergeInto || c.id;
  if (!groups.has(gid)) groups.set(gid, []);
  groups.get(gid).push(c);
}

for (const [gid, members] of groups) {
  const first = members[0];
  const sources = members.map(m => ({
    dataset_name: m.datasetName || m.dataset || m.table || '',
    source_url: m.sourceUrl || '',
  }));
  const seen = new Set();
  const byYear = new Map();      // year -> lines (non-proactive)
  const byYearPro = new Map();   // year -> lines (proactive baiting)
  let count = 0, geo = 0, minDate = '9999', maxDate = '0000';
  let minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
  const types = {};
  let proCount = 0;

  members.forEach((city, srcIdx) => {
    const file = path.join(RAW_DIR, city.id + '.jsonl');
    if (!fs.existsSync(file)) { console.log(`[${city.id}] no raw data — skipped`); return; }
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      if (!r.id || !r.date || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) continue;
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      const hasGeo = r.lat != null && r.lon != null && isFinite(r.lat) && isFinite(r.lon);
      const year = r.date.slice(0, 4);
      const proactive = r.type_std === PROACTIVE;
      const target = proactive ? byYearPro : byYear;
      if (!target.has(year)) target.set(year, []);
      target.get(year).push([r.id, r.date, r.type_std, r.type_orig || '', r.detail || '', hasGeo ? r.lat : '', hasGeo ? r.lon : '', srcIdx].map(esc).join(','));
      if (!proactive) count++; else proCount++;
      if (hasGeo && !proactive) geo++;
      if (r.date < minDate) minDate = r.date;
      if (r.date > maxDate) maxDate = r.date;
      if (!proactive) { types[r.type_std] = (types[r.type_std] || 0) + 1; typeTotals[r.type_std] = (typeTotals[r.type_std] || 0) + 1; }
      if (hasGeo) {
        if (r.lat < minLat) minLat = r.lat; if (r.lat > maxLat) maxLat = r.lat;
        if (r.lon < minLon) minLon = r.lon; if (r.lon > maxLon) maxLon = r.lon;
      }
    }
  });
  if (!count && !proCount) { console.log(`[${gid}] no valid rows — skipped`); continue; }

  const dir = path.join(OUT_DIR, gid);
  fs.mkdirSync(dir, { recursive: true });
  const years = {}, proactive_years = {};
  for (const year of [...byYear.keys()].sort()) {
    const lines = byYear.get(year).sort();
    fs.writeFileSync(path.join(dir, year + '.csv'), HEADER + '\n' + lines.join('\n') + '\n');
    years[year] = lines.length;
  }
  for (const year of [...byYearPro.keys()].sort()) {
    const lines = byYearPro.get(year).sort();
    fs.writeFileSync(path.join(dir, year + '_proactive.csv'), HEADER + '\n' + lines.join('\n') + '\n');
    proactive_years[year] = lines.length;
  }
  const platform = first.adapter === 'socrata' ? 'Socrata' : first.adapter === 'arcgis' ? 'ArcGIS' : first.adapter === 'carto' ? 'Carto' : first.adapter === 'ckan' ? 'CKAN' : first.adapter;
  manifest.cities.push({
    id: gid,
    name: first.name,
    state: first.state,
    population: first.population,
    dataset_name: sources.map(s => s.dataset_name).join(' + '),
    source_url: sources[0].source_url || '',
    sources,
    platform,
    count, geolocated: geo, missing_coords: count - geo,
    proactive_count: proCount,
    min_date: minDate, max_date: maxDate,
    bbox: geo ? [minLon, minLat, maxLon, maxLat] : null,
    years, proactive_years, types,
  });
  grandTotal += count; grandGeo += geo; grandPro += proCount;
  console.log(`[${gid}] ${count} complaints (${geo} geolocated, ${count - geo} missing coords${proCount ? `, plus ${proCount} proactive baiting in separate files` : ''}), ${minDate} → ${maxDate}, ${Object.keys(years).length + Object.keys(proactive_years).length} year files`);
}

manifest.totals = { complaints: grandTotal, geolocated: grandGeo, missing_coords: grandTotal - grandGeo, proactive: grandPro, by_type: typeTotals };
if (!grandTotal) {
  console.log('\nNo raw data found — leaving existing docs/data untouched.');
  process.exit(0);
}
fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 1));
console.log(`\nTOTAL: ${grandTotal} records, ${grandGeo} geolocated (${(100 * grandGeo / grandTotal).toFixed(1)}%), ${manifest.cities.length} cities`);
