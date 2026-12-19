# Ratline 🐀 — a national map of 311 rat complaints

**Live map:** https://precido2.github.io/311ratcompliant/

Ratline consolidates rodent-related complaints reported through municipal **311 systems** across the United States into one interactive map. Every record keeps the city's original complaint label alongside a standardized one, so researchers, public health officials, and residents can compare rat reporting across cities without losing what was actually reported.

## What it does

- **Interactive map** of geolocated rat complaints, drawn on a canvas layer that stays fast even with hundreds of thousands of points.
- **Filter by city** (any combination of the covered cities) and **by any start/end date** in the available history.
- **Filter by standardized complaint type** (rat sighting, control request, proactive baiting, infestation, other).
- **Download the filtered dataset as CSV** for exactly the cities and date range you selected, with latitude/longitude, both the original and standardized complaint classifications, and the source dataset for every record.
- **Shareable views** — filters are stored in the URL.
- **Easy-to-read map** — city bubbles when zoomed out, numbered "busiest spot" badges when zoomed in, a density heat map or per-type colours, and a one-click "How to read this map" card.
- **Timelapse** — press play to watch complaints appear over time in a rolling window; scrub or change speed.
- **Rat-themed UI** — animated rats, paw prints and a gutter lane in the side panel, plus little rats scurrying around the busiest spots. The animated rats are decoration only (they do not represent real rat movement) and everything respects `prefers-reduced-motion`.

## Cities covered

Coverage as of the last data build (see [DATA.md](DATA.md) and the live site's "Coverage & limitations" drawer for live counts and exact date ranges):

| City | Source | History |
|---|---|---|
| Baltimore, MD | Open Baltimore (ArcGIS) — 311 Customer Service Requests, yearly layers 2004 → present | 2004–present |
| Chicago, IL | Chicago Data Portal (Socrata) — Rodent Baiting (historical) + 311 Service Requests (current) | 2008–present |
| Cincinnati, OH | Cincinnati Open Data (Socrata) — 311 Service Requests | 2000–present |
| New Orleans, LA | data.nola.gov (Socrata) — 311 OPCD Calls | 2019–present |
| New York City, NY | NYC Open Data (Socrata) — 311 Service Requests 2010–2019 + 2020–present | 2010–present |
| Philadelphia, PA | Carto (Analyze Philadelphia) — public_cases_fc | 2014–present |
| Pittsburgh, PA | WPRDC (CKAN) — Pittsburgh 311 Data | 2015–present |
| Washington, DC | DC Open Data (ArcGIS) — 311 City Service Requests, yearly layers 2009 → present | 2009–present |

Boston, Los Angeles, San Francisco, Seattle, and several other large cities are **not** covered yet — their 311 exports either moved off bulk-download portals or no longer expose a rodent category. See DATA.md for details.

## Read this before interpreting the map

**Complaint volume is not rat population.** A dot is a complaint, not a rat. Cities differ enormously in how easy it is to file a 311 report, which department fields rodent calls, whether residents or landlords tend to complain, and whether the city itself files proactive baiting requests (Baltimore's are tagged and filterable). Use these data to compare places over time, or neighborhoods within one city — not to rank cities by "how many rats they have." The site repeats this warning where users will see it.

Other limitations — records without coordinates, mixed mice/rat categories, geocode precision, category renames over time — are documented in [DATA.md](DATA.md) and in the app itself.

## How it works

```
data/raw/*.jsonl          docs/data/<city>/<year>.csv
   (gitignored)                    (committed)
        ▲                                  ▲
        │ fetch.mjs                       │ build.mjs
        │ (Socrata / ArcGIS /             │ (standardize, dedupe,
        │  Carto / CKAN adapters)         │  chunk by city+year)
┌───────┴────────┐               ┌────────┴────────┐
│ municipal 311  │               │  static site     │
│ open-data APIs │               │  Leaflet + canvas│
└────────────────┘               └─────────────────┘
```

- **`pipeline/config/cities.mjs`** — one entry per city: the API endpoint, the query that selects rodent complaints, and the mapping from the city's fields to the standardized schema.
- **`pipeline/fetch.mjs`** — fetches each source with paging and retries, writes standardized rows as JSONL. If a Socrata portal blocks the runner's IP (HTTP 403), it transparently retries through a reader proxy with smaller pages, so the pipeline works from datacenter IPs and CI runners as well as laptops.
- **`pipeline/build.mjs`** — validates, dedupes by complaint id, chunks the data per city per year, and writes `docs/data/` plus a `manifest.json` with counts, date ranges, and coverage stats.
- **`docs/`** — the web app: `index.html` + `app.js` + `style.css`. Fully static; the map, filters, histogram, and CSV export all run client-side against the committed data files. Hosted on GitHub Pages.
- **`.github/workflows/update-data.yml`** — a scheduled GitHub Action (weekly, also runnable manually) that re-runs the pipeline and commits the refreshed dataset, which is the repeatable process for picking up new complaint data as cities publish it.

### Standardized schema

Every record, in both the app and the CSV export:

| Column | Meaning |
|---|---|
| `complaint_id` | The city's own service-request / unique key |
| `city`, `state` | Standardized city name |
| `date` | Complaint date (`YYYY-MM-DD`) |
| `latitude`, `longitude` | WGS84 coordinates, blank when the source record has none |
| `standardized_type` | One of five cross-city types (see DATA.md) |
| `original_type` | The city's own complaint classification, verbatim |
| `detail` | City descriptor / reason, when one exists |
| `source_dataset`, `source_url` | The municipal dataset the record came from |

## Running it locally

Requires Node.js 20+ and no other dependencies.

```bash
git clone https://github.com/Precido2/311ratcompliant.git
cd 311ratcompliant

node pipeline/fetch.mjs          # pull every city (resumable)
node pipeline/build.mjs          # build docs/data/
node scripts/serve.mjs           # serve the app at http://localhost:8080
```

To refresh just one city: `node pipeline/fetch.mjs --fresh nyc`.

## Contributing a city

Want your city on the map? Add an entry to `pipeline/config/cities.mjs` describing its open-data endpoint and the rodent-related complaint types, run the fetch/build scripts, and open a PR. The four adapters cover Socrata, ArcGIS, Carto, and CKAN portals, which is most of the US municipal open-data landscape.

## License

Code and documentation: MIT (see [LICENSE](LICENSE)). The 311 records belong to the cities that published them and are mostly released under open licenses (CC BY 4.0 or public-domain dedications); check each source dataset's terms in [DATA.md](DATA.md) before redistributing.
