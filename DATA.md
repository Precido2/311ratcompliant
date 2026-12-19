# Data documentation

This file documents exactly what the dataset contains, where each piece comes from, and what it can and cannot be used for. Counts and date ranges change on every build; the live site's **Coverage & limitations** drawer shows the current numbers.

## The golden rule

**Complaint volume is not rat population.** Everything below should be read in that light. See "Interpretation limits."

## Standardized complaint types

| `standardized_type` | Meaning | Typical source labels |
|---|---|---|
| `rat_sighting` | A resident reports seeing live rats | NYC "Rodent" / "Rat Sighting", New Orleans "Rodent Complaint (Rats)", Cincinnati "Rats, in a building" etc. |
| `rodent_control_request` | A request for the city to bait, inspect, or treat for rodents | Chicago "Rodent Baiting/Rat Complaint", Washington DC "Rodent Inspection and Treatment", Baltimore "SW-Rat Rubout", Pittsburgh "Rodent Control", Cincinnati food-operation rodent complaints |
| `rodent_proactive_baiting` | City-initiated baiting, **not** a resident complaint | Baltimore "SW-Rat Rubout Proactive" |
| `rodent_infestation` | A report of infestation conditions at a property | Philadelphia "Infestation Residential", Cincinnati "Rats, Problem/Infestation" |
| `other_rodent` | Other rodent-related reports (e.g., mice) | NYC "Rodent" with descriptor "Mouse"/"Gerbil", New Orleans "Rodent Complaint (Mice & Rats)" |

The city's original label is always preserved in `original_type` (and `detail` where a descriptor exists), so no information is destroyed by standardization.

## City sources

### New York City, NY — two datasets
- **2010–2019:** [`311 Service Requests from 2010 to 2019`](https://data.cityofnewyork.us/City-Government/311-Service-Requests-from-2010-to-2019/76ig-c548) (dataset `76ig-c548`).
- **2020–present:** [`311 Service Requests from 2020 to Present`](https://data.cityofnewyork.us/Social-Services/311-Service-Requests-from-2020-to-Present/erm2-nwe9) (dataset `erm2-nwe9`).
- **Selection (both):** `complaint_type in('Rodent','Rat Sighting')` — "Rat Sighting" was the pre-2015 type name.
- **Note:** NYC's "Rodent" type includes mice and other small rodent complaints; these are tagged `other_rodent` when the descriptor says so (e.g. "Mouse Sighting"), and "Condition Attracting Rodents" reports are tagged `rodent_infestation`. The build step deduplicates by complaint id across the two datasets. NYC has had a resident-facing rat complaint category continuously since 2010, so its series is the longest and most internally comparable.

### Chicago, IL — two datasets
- **Historical:** [`311 Service Requests - Rodent Baiting - Historical`](https://data.cityofchicago.org/service-requests/311-Service-Requests-Rodent-Baiting-Historical/97t6-zrhs) (dataset `97t6-zrhs`), covering the older 311 system.
- **Current:** [`311 Service Requests`](https://data.cityofchicago.org/Service-Requests/311-Service-Requests/v6vf-nfxy) (dataset `v6vf-nfxy`), filtered to `sr_type='Rodent Baiting/Rat Complaint'`.
- **Note:** The two datasets overlap around the 2018–2019 system transition; the build step deduplicates by service-request number. Chicago's volume is by far the largest, driven by the city's active alley-baiting program: many "requests" originate from city inspectors, not residents. Early records in the current dataset sometimes lack coordinates.

### Washington, DC — 311 City Service Requests (yearly layers)
- **Endpoint:** ArcGIS, `maps2.dcgis.dc.gov`, service `DCGIS_DATA/ServiceRequests`, one layer per year (2009 → present).
- **Selection:** `SERVICECODEDESCRIPTION LIKE '%Rodent%'` → "Rodent Inspection and Treatment" (health-department inspection and treatment requests).
- **Note:** Coordinates are provided by DC GIS at block level. Complaints are requests for inspection/treatment rather than sightings.

### Baltimore, MD — 311 Customer Service Requests (yearly + current layers)
- **Endpoint:** ArcGIS, `services1.arcgis.com`, the `311_Customer_Service_Requests_Yearly` service (2004–2022) plus per-year services for 2023, 2024, 2025 and the current-year service.
- **Selection:** `SRType LIKE '%Rat%'` → "SW-Rat Rubout" (resident complaints) and "SW-Rat Rubout Proactive" (city-initiated).
- **Note:** The two are separated by `standardized_type` so proactive baiting can be excluded. Baltimore's history goes back to 2004, the longest series in the dataset.

### Philadelphia, PA — public_cases_fc
- **Endpoint:** Carto SQL API, `phl.carto.com`, table `public_cases_fc` (Philly311 service requests).
- **Selection:** `service_name = 'Infestation Residential'` — the city's rodent/pest infestation complaint category.
- **Note:** This is an infestation-report category, not a sighting category; volume is comparatively low. Some older records lack coordinates.

### Pittsburgh, PA — Pittsburgh 311 Data
- **Endpoint:** CKAN datastore, WPRDC, resource `5202679a-d243-402e-b82a-63189995a942`.
- **Selection:** `subject ILIKE '%rodent%'` → "Rodent Control".
- **Note:** WPRDC suppresses precise location for some complaint types; those records carry no coordinates.

### New Orleans, LA — 311 OPCD Calls
- **Endpoint:** Socrata, `data.nola.gov`, dataset [`2jgv-pqrq`](https://data.nola.gov/311/311-OPCD-Calls-2012-Present/2jgv-pqrq).
- **Selection:** `request_type='Mosquito, Termite & Rodent Control'` and `request_reason in ('Rodent Complaint (Rats)','Rodent Complaint (Mice & Rats)')`.
- **Note:** The export starts in 2019 even though the dataset title says 2012. The "Mice & Rats" bucket is tagged `other_rodent`. Records without a geocode have latitude/longitude of 0,0 and are treated as missing.

### Cincinnati, OH — 311 (Non-Emergency) Service Requests
- **Endpoint:** Socrata, `data.cincinnati-oh.gov`, dataset [`gcej-gmiw`](https://data.cincinnati-oh.gov/Government/Cincinnati-311-Non-Emergency-Service-Requests/gcej-gmiw).
- **Selection:** the city's explicit rat and rodent complaint types ("Rats, in a building", "Rats, problem/infestation", food-operation and school rodent complaints, etc.).
- **Note:** The dataset claims history back to 2000, but rodent-typed records are sparse in the earliest years.

## Cities intentionally not covered (for now)

- **Boston, MA** — Analyze Boston left the Socrata platform; its 311 export is no longer available through a bulk API at the time of writing.
- **Los Angeles, CA** — the current MyLA311 export has no rodent request type (rodent issues fall into free-text or sanitation categories that cannot be filtered reliably).
- **San Francisco, CA** — current 311 cases route rodent reports into generic DPH categories without an explicit rodent service name; a reliable filter is not possible from the public export.
- **Seattle, WA** — no public 311 service-request export is currently published on its open-data portal.
- **Kansas City, MO** — the former 311 Socrata domain no longer resolves; the current portal has not been integrated.

These can be added in `pipeline/config/cities.mjs` when a suitable source appears.

## Missing coordinates

Records without latitude/longitude are **kept** in the dataset and in CSV exports (blank lat/lon columns) — they count in totals and the histogram when the "only with coordinates" switch is off, but they cannot be drawn on the map. The per-city share with coordinates is shown in the coverage table on the site and in `docs/data/manifest.json` after every build.

## Interpretation limits

1. **A complaint is not a rat.** Reporting behavior — portals, apps, public awareness campaigns, landlord requirements — drives volume as much as rodent activity does.
2. **Categories differ by city.** A NYC "Rodent" complaint and a Chicago "Rodent Baiting/Rat Complaint" are different behaviors. Compare within a type, or use the type filter.
3. **Program-generated records.** Chicago's baiting volume and Baltimore's proactive rubouts include city-initiated work; excluding them changes the picture materially.
4. **Geocode precision varies** from rooftop to block to neighborhood centroid; some cities round coordinates for privacy.
5. **Time series have breaks**: 311 system migrations (Chicago 2018–2019, New Orleans 2019, Baltimore's platform moves), category renames, and backfills can shift volumes for administrative rather than biological reasons.
6. **Population coverage is partial**: eight cities, chosen because they publish machine-readable rodent complaints — not because they are the rattiest or largest cities.

## Data licenses

Each source dataset carries its city's open-data license (commonly CC BY 4.0 or a public-domain dedication, with attribution to the city and its open-data program). The links in the table above are the authoritative source for each license. This repository's code is MIT-licensed; the records themselves remain under their cities' terms.
