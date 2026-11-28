// risk-routes.js — v59 Session 18A: physical-risk screening for US facilities
// GET /risk/site?lat=..&lon=..  → FEMA National Risk Index census tract containing the point
//   (FEMA's public ArcGIS layer, no key) → overall ratings, composite expected-annual-loss rate
//   for buildings, and per-hazard ratings and building loss rates. County layer as a fallback.
// GET /risk/diag → live check of the FEMA layer (no keys involved).
// Terms: FEMA data are provided as-is, for planning; cite the dataset version and access date and
// state that the product is not endorsed by FEMA. Results cached in Upstash for 30 days.
const TTL_30D = 60 * 60 * 24 * 30;
const BASE = 'https://services.arcgis.com/XG15cJAlne2vxtgt/arcgis/rest/services';
const LAYERS = [
  { level: 'tract', url: `${BASE}/National_Risk_Index_Census_Tracts/FeatureServer/0/query`, id: 'TRACTFIPS' },
  { level: 'county', url: `${BASE}/National_Risk_Index_Counties/FeatureServer/0/query`, id: 'STCOFIPS' },
];
// v1.20 prefixes (IFLD = inland flooding, formerly RFLD riverine flooding — both accepted)
const HAZ = [['AVLN', 'Avalanche'], ['CFLD', 'Coastal flooding'], ['CWAV', 'Cold wave'], ['DRGT', 'Drought'], ['ERQK', 'Earthquake'],
  ['HAIL', 'Hail'], ['HWAV', 'Heat wave'], ['HRCN', 'Hurricane'], ['ISTM', 'Ice storm'], ['IFLD', 'Inland flooding'], ['RFLD', 'Riverine flooding'],
  ['LNDS', 'Landslide'], ['LTNG', 'Lightning'], ['SWND', 'Strong wind'], ['TRND', 'Tornado'], ['TSUN', 'Tsunami'], ['VLCN', 'Volcanic activity'],
  ['WFIR', 'Wildfire'], ['WNTW', 'Winter weather']];
const RATED = ['Very High', 'Relatively High', 'Relatively Moderate', 'Relatively Low', 'Very Low'];

function withCors(req, res, next) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
}
async function redis(cmd) {
  const url = process.env.UPSTASH_REDIS_REST_URL, tok = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !tok) return null;
  try {
    const r = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
    const j = await r.json(); return j && j.result !== undefined ? j.result : null;
  } catch (e) { return null; }
}
async function cacheGet(k) { const v = await redis(['GET', k]); if (!v) return null; try { return JSON.parse(v); } catch (e) { return null; } }
async function cacheSet(k, v, ttl) { await redis(['SET', k, JSON.stringify(v), 'EX', String(ttl)]); }
async function getJson(url, ms) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms || 20000);
  try { const r = await fetch(url, { signal: ctl.signal }); let j = null; try { j = await r.json(); } catch (e) {} return { status: r.status, json: j }; }
  finally { clearTimeout(t); }
}
const numOrNull = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
const ratingOrNull = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

function decodeFeature(a) {
  const hazards = [];
  HAZ.forEach(([code, label]) => {
    if (!(`${code}_RISKR` in a) && !(`${code}_ALRB` in a)) return;
    const h = { code, label, riskRating: ratingOrNull(a[`${code}_RISKR`]), ealRating: ratingOrNull(a[`${code}_EALR`]), ealRateBuilding: numOrNull(a[`${code}_ALRB`]) };
    if ((h.ealRateBuilding || 0) > 0 || RATED.includes(h.riskRating)) hazards.push(h);
  });
  let comp = numOrNull(a.ALR_VALB);
  if (comp === null) { const s = hazards.map((h) => h.ealRateBuilding || 0).reduce((x, y) => x + y, 0); comp = s > 0 ? s : null; }
  return { riskRating: ratingOrNull(a.RISK_RATNG), ealRating: ratingOrNull(a.EAL_RATNG), ealRateBuilding: comp, hazards,
    version: ratingOrNull(a.NRI_VER), countyName: ratingOrNull(a.COUNTY), state: ratingOrNull(a.STATEABBRV) };
}
function queryUrl(layer, lat, lon) {
  return `${layer.url}?geometry=${lon},${lat}&geometryType=esriGeometryPoint&inSR=4326&spatialRel=esriSpatialRelIntersects&outFields=*&returnGeometry=false&f=json`;
}

module.exports = function registerRiskRoutes(app) {
  app.use('/risk', withCors);

  app.get('/risk/site', async (req, res) => {
    try {
      const lat = parseFloat(req.query.lat), lon = parseFloat(req.query.lon);
      if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return res.status(400).json({ ok: false, error: 'lat and lon are required.' });
      // FEMA's index covers the 50 states, DC and US territories
      const inUS = (lat > 17 && lat < 72 && lon > -180 && lon < -64) || (lat > 13 && lat < 21 && lon > 144 && lon < 146) || (lat > -15 && lat < -10 && lon > -172 && lon < -168);
      if (!inUS) return res.json({ ok: true, covered: false, reason: 'outside_us' });
      const key = `risk:v2:${lat.toFixed(4)}:${lon.toFixed(4)}`;
      const hit = await cacheGet(key); if (hit) return res.json({ ...hit, cached: true });
      let lastErr = null;
      for (const layer of LAYERS) {
        const r = await getJson(queryUrl(layer, lat, lon));
        if (r.json && r.json.error) { lastErr = r.json.error.message || 'FEMA layer error'; continue; }
        const f = r.json && Array.isArray(r.json.features) ? r.json.features[0] : null;
        if (!f || !f.attributes) continue;
        const a = f.attributes;
        const out = { ok: true, covered: true, level: layer.level, id: String(a[layer.id] || ''), source: 'FEMA National Risk Index', accessed: new Date().toISOString().slice(0, 10), ...decodeFeature(a) };
        await cacheSet(key, out, TTL_30D);
        return res.json({ ...out, cached: false });
      }
      if (lastErr) return res.status(502).json({ ok: false, error: 'FEMA risk service error: ' + lastErr });
      res.json({ ok: true, covered: false, reason: 'not_in_index' });
    } catch (err) {
      console.error('[risk/site]', err);
      res.status(500).json({ ok: false, error: err.name === 'AbortError' ? 'FEMA risk service timed out.' : 'Risk lookup failed.' });
    }
  });

  app.get('/risk/diag', async (req, res) => {
    try {
      const r = await getJson(queryUrl(LAYERS[0], 38.5816, -121.4944));
      const f = r.json && r.json.features && r.json.features[0];
      res.json({ ok: !!f, status: r.status, error: r.json && r.json.error ? r.json.error.message : null,
        sample: f ? (({ riskRating, ealRateBuilding, version, hazards }) => ({ riskRating, ealRateBuilding, version, hazards: hazards.length }))(decodeFeature(f.attributes)) : null });
    } catch (e) { res.json({ ok: false, error: e.message }); }
  });
};
module.exports._test = { decodeFeature };
