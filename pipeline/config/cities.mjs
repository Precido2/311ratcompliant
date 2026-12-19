// City source configuration for the national 311 rat complaint map.
//
// Each city declares an adapter ('socrata' | 'arcgis' | 'carto' | 'ckan'),
// the query that selects rodent-related complaints, and a row mapper into
// the standardized schema:
//   { id, date (YYYY-MM-DD), typeStd, typeOrig, detail, lat, lon }
//
// typeStd values (standardized classification):
//   rat_sighting            resident reports observing live rats
//   rodent_control_request  request for municipal rodent control service (baiting/inspection/treatment)
//   rodent_proactive_baiting city-initiated proactive baiting (not a resident complaint)
//   rodent_infestation      report of infestation at a property
//   other_rodent            other rodent-related reports (e.g., mice)
//
// typeOrig preserves the city's own complaint classification verbatim.

export const STANDARDIZED_TYPES = [
  ['rat_sighting', 'Rat sighting (resident report)'],
  ['rodent_control_request', 'Rodent control request (baiting/inspection/treatment)'],
  ['rodent_proactive_baiting', 'Proactive baiting (city-initiated, not a complaint)'],
  ['rodent_infestation', 'Infestation reported at property'],
  ['other_rodent', 'Other rodent-related'],
];

const num = v => (v == null || v === '' ? null : Number(v));
const isoDate = v => (v ? String(v).slice(0, 10) : null);
const epochDate = ms => (ms == null ? null : new Date(Number(ms)).toISOString().slice(0, 10));

export const CITIES = [
  {
    id: 'nyc',
    name: 'New York City',
    state: 'NY',
    population: 8_300_000,
    adapter: 'socrata',
    domain: 'data.cityofnewyork.us',
    dataset: 'erm2-nwe9',
    datasetName: '311 Service Requests from 2020 to Present',
    sourceUrl: 'https://data.cityofnewyork.us/Social-Services/311-Service-Requests-from-2020-to-Present/erm2-nwe9',
    where: "complaint_type in('Rodent','Rat Sighting')",
    select: 'unique_key,created_date,complaint_type,descriptor,latitude,longitude',
    order: 'unique_key',
    window: { field: 'created_date', from: '2020-01' },
    map: r => ({
      id: r.unique_key,
      date: isoDate(r.created_date),
      typeOrig: [r.complaint_type, r.descriptor].filter(Boolean).join(' - '),
      typeStd: /mouse|gerbil|hamster|squirrel/i.test(r.descriptor || '')
        ? 'other_rodent'
        : /condition attracting/i.test(r.descriptor || '') ? 'rodent_infestation' : 'rat_sighting',
      detail: r.descriptor || '',
      lat: num(r.latitude), lon: num(r.longitude),
    }),
  },
  {
    id: 'nyc_hist',
    mergeInto: 'nyc', // merged into one "New York City" city; per-record source index keeps the two datasets distinct
    name: 'New York City',
    state: 'NY',
    population: 8_300_000,
    adapter: 'socrata',
    domain: 'data.cityofnewyork.us',
    dataset: '76ig-c548',
    datasetName: '311 Service Requests from 2010 to 2019',
    sourceUrl: 'https://data.cityofnewyork.us/City-Government/311-Service-Requests-from-2010-to-2019/76ig-c548',
    where: "complaint_type in('Rodent','Rat Sighting')",
    select: 'unique_key,created_date,complaint_type,descriptor,latitude,longitude',
    order: 'unique_key',
    window: { field: 'created_date', from: '2010-01', to: '2019-12' },
    map: r => ({
      id: r.unique_key,
      date: isoDate(r.created_date),
      typeOrig: [r.complaint_type, r.descriptor].filter(Boolean).join(' - '),
      typeStd: /mouse|gerbil|hamster|squirrel/i.test(r.descriptor || '')
        ? 'other_rodent'
        : /condition attracting/i.test(r.descriptor || '') ? 'rodent_infestation' : 'rat_sighting',
      detail: r.descriptor || '',
      lat: num(r.latitude), lon: num(r.longitude),
    }),
  },
  {
    id: 'chicago_hist',
    name: 'Chicago',
    state: 'IL',
    population: 2_660_000,
    adapter: 'socrata',
    domain: 'data.cityofchicago.org',
    dataset: '97t6-zrhs',
    datasetName: '311 Service Requests - Rodent Baiting - Historical',
    sourceUrl: 'https://data.cityofchicago.org/service-requests/311-Service-Requests-Rodent-Baiting-Historical/97t6-zrhs',
    where: "type_of_service_request='Rodent Baiting/Rat Complaint'",
    select: 'service_request_number,creation_date,type_of_service_request,latitude,longitude',
    order: 'service_request_number',
    map: r => ({
      id: r.service_request_number,
      date: isoDate(r.creation_date),
      typeOrig: r.type_of_service_request,
      typeStd: 'rodent_control_request',
      detail: '',
      lat: num(r.latitude), lon: num(r.longitude),
    }),
  },
  {
    id: 'chicago_cur',
    mergeInto: 'chicago_hist', // one "Chicago" city in the app; per-record source index keeps datasets distinct
    name: 'Chicago',
    state: 'IL',
    population: 2_660_000,
    adapter: 'socrata',
    domain: 'data.cityofchicago.org',
    dataset: 'v6vf-nfxy',
    datasetName: '311 Service Requests',
    sourceUrl: 'https://data.cityofchicago.org/Service-Requests/311-Service-Requests/v6vf-nfxy',
    where: "sr_type='Rodent Baiting/Rat Complaint'",
    select: 'sr_number,sr_type,created_date,latitude,longitude',
    order: 'sr_number',
    window: { field: 'created_date', from: '2019-01' },
    map: r => ({
      id: r.sr_number,
      date: isoDate(r.created_date),
      typeOrig: r.sr_type,
      typeStd: 'rodent_control_request',
      detail: '',
      lat: num(r.latitude), lon: num(r.longitude),
    }),
  },
  {
    id: 'neworleans',
    name: 'New Orleans',
    state: 'LA',
    population: 380_000,
    adapter: 'socrata',
    domain: 'data.nola.gov',
    dataset: '2jgv-pqrq',
    datasetName: '311 OPCD Calls (2012-Present)',
    sourceUrl: 'https://data.nola.gov/311/311-OPCD-Calls-2012-Present/2jgv-pqrq',
    where: "request_type='Mosquito, Termite & Rodent Control' and request_reason in('Rodent Complaint (Rats)','Rodent Complaint (Mice & Rats)')",
    select: 'service_request,date_created,request_type,request_reason,latitude,longitude',
    order: 'service_request',
    map: r => ({
      id: r.service_request,
      date: isoDate(r.date_created),
      typeOrig: r.request_reason,
      typeStd: /mice/i.test(r.request_reason || '') ? 'other_rodent' : 'rat_sighting',
      detail: r.request_type,
      lat: num(r.latitude), lon: num(r.longitude),
    }),
  },
  {
    id: 'dc',
    name: 'Washington',
    state: 'DC',
    population: 680_000,
    adapter: 'arcgis',
    services: [
      {
        url: 'https://maps2.dcgis.dc.gov/dcgis/rest/services/DCGIS_DATA/ServiceRequests/FeatureServer',
        layerName: /^311 City Service Requests in (\d{4})$/,
      },
    ],
    where: "SERVICECODEDESCRIPTION LIKE '%Rodent%'",
    outFields: 'SERVICEREQUESTID,SERVICECODEDESCRIPTION,ADDDATE',
    order: 'SERVICEREQUESTID',
    map: r => ({
      id: r.SERVICEREQUESTID,
      date: epochDate(r.ADDDATE),
      typeOrig: r.SERVICECODEDESCRIPTION,
      typeStd: 'rodent_control_request',
      detail: '',
      lat: null, lon: null, // filled from feature geometry
    }),
  },
  {
    id: 'baltimore',
    name: 'Baltimore',
    state: 'MD',
    population: 570_000,
    adapter: 'arcgis',
    services: [
      {
        url: 'https://services1.arcgis.com/UWYHeuuJISiGmgXx/arcgis/rest/services/311_Customer_Service_Requests_Yearly/FeatureServer',
        layerName: /^311 Customer Service Requests (\d{4})$/,
      },
      { url: 'https://services1.arcgis.com/UWYHeuuJISiGmgXx/arcgis/rest/services/311_Customer_Service_Requests_2023/FeatureServer/0' },
      { url: 'https://services1.arcgis.com/UWYHeuuJISiGmgXx/arcgis/rest/services/311_Customer_Service_Requests_2024/FeatureServer/0' },
      { url: 'https://services1.arcgis.com/UWYHeuuJISiGmgXx/arcgis/rest/services/311_Customer_Service_Requests_2025/FeatureServer/0' },
      { url: 'https://services1.arcgis.com/UWYHeuuJISiGmgXx/arcgis/rest/services/311_Customer_Service_Requests_current/FeatureServer/0' },
    ],
    where: "SRType LIKE '%Rat%'",
    outFields: 'SRRecordID,ServiceRequestNum,SRType,CreatedDate',
    order: 'SRRecordID',
    map: r => ({
      id: r.ServiceRequestNum || r.SRRecordID,
      date: epochDate(r.CreatedDate),
      typeOrig: r.SRType,
      typeStd: /proactive/i.test(r.SRType || '') ? 'rodent_proactive_baiting' : 'rodent_control_request',
      detail: '',
      lat: null, lon: null,
    }),
  },
  {
    id: 'philadelphia',
    name: 'Philadelphia',
    state: 'PA',
    population: 1_550_000,
    adapter: 'carto',
    api: 'https://phl.carto.com/api/v2/sql',
    table: 'public_cases_fc',
    datasetName: 'Philly311 Service Requests (public_cases_fc)',
    sourceUrl: 'https://opendataphilly.org/datasets/philadelphia-311-service-requests/',
    where: "service_name = 'Infestation Residential'",
    select: 'service_request_id,requested_datetime,service_name,lat,lon',
    order: 'service_request_id',
    map: r => ({
      id: String(r.service_request_id),
      date: isoDate(r.requested_datetime),
      typeOrig: r.service_name,
      typeStd: 'rodent_infestation',
      detail: '',
      lat: num(r.lat), lon: num(r.lon),
    }),
  },
  {
    id: 'cincinnati',
    name: 'Cincinnati',
    state: 'OH',
    population: 310_000,
    adapter: 'socrata',
    domain: 'data.cincinnati-oh.gov',
    dataset: 'gcej-gmiw',
    datasetName: 'Cincinnati 311 (Non-Emergency) Service Requests',
    sourceUrl: 'https://data.cincinnati-oh.gov/Government/Cincinnati-311-Non-Emergency-Service-Requests/gcej-gmiw',
    where: "sr_type_desc in('RATS, IN A BUILDING','RATS, IN OR AROUND A BUILDING','RATS, OUTSIDE A BUILDING','RATS, PROBLEM/INFESTATION','RATS IN SEWER, REM REQ','INSTITUTION, RATS IN  BLDG','RATS, CHILDRENS HOSP REFERRAL','FOOD OPERATION, RODENTS','RESTAURANT, RODENTS','SCHOOL, RODENTS IN OR AROUND')",
    select: 'sr_number,sr_type_desc,date_created,latitude,longitude',
    order: 'sr_number',
    map: r => ({
      id: r.sr_number,
      date: isoDate(r.date_created),
      typeOrig: r.sr_type_desc,
      typeStd: /INFESTATION/i.test(r.sr_type_desc || '') ? 'rodent_infestation' : 'rat_sighting',
      detail: '',
      lat: num(r.latitude), lon: num(r.longitude),
    }),
  },
  {
    id: 'pittsburgh',
    name: 'Pittsburgh',
    state: 'PA',
    population: 300_000,
    adapter: 'ckan',
    api: 'https://data.wprdc.org/api/3/action/datastore_search_sql',
    resource: '5202679a-d243-402e-b82a-63189995a942',
    datasetName: 'Pittsburgh 311 Data',
    sourceUrl: 'https://data.wprdc.org/dataset/pittsburgh-311-data',
    where: `subject ILIKE '%rodent%'`,
    select: 'case_number,created_date_et,subject,latitude,longitude',
    order: 'case_number',
    map: r => ({
      id: r.case_number,
      date: isoDate(r.created_date_et),
      typeOrig: r.subject,
      typeStd: 'rodent_control_request',
      detail: '',
      lat: num(r.latitude), lon: num(r.longitude),
    }),
  },
];
