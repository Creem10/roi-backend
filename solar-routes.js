// solar-routes.js — v64 Session 21B: rooftop solar sizing for a facility
// GET /solar/building?lat=..&lon=..  → Google Solar API buildingInsights:findClosest (nearest building within ~50 m)
//   → compact summary: maximum rooftop array (kW, panels, area), modelled yield (kWh per kW per year, AC),
//     whole-roof area, imagery quality and date.
// GET /solar/diag → whether the key is set and whether a test building answers (no key value returned).
// Key (Render environment): GOOGLE_SOLAR_API_KEY. Restrict the key to the Solar API and set a daily quota cap.
// Terms (Google Maps Platform service terms §20): permitted for feasibility of energy systems at an address;
//   Solar Data may be cached up to 30 consecutive days, then deleted (fixed media such as a feasibility study
//   or proposal are exempt). Attribution: "Source: Includes solar data from Google".
const TTL_29D = 60 * 60 * 24 * 29; // stay inside the 30-day caching limit
const API = 'https://solar.googleapis.com/v1/buildingInsights:findClosest';
const DC_TO_AC = 0.85; // Google's documented default DC→AC derate for its yearly DC energy estimates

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
const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
function ymd(d) { return d && d.year ? `${d.year}-${String(d.month || 1).padStart(2, '0')}${d.day ? '-' + String(d.day).padStart(2, '0') : ''}` : null; }
function distM(a, b) { if (!a || !b) return null; const R = 6371000, r = Math.PI / 180; const dLat = (b.latitude - a.latitude) * r, dLon = (b.longitude - a.longitude) * r; const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * r) * Math.cos(b.latitude * r) * Math.sin(dLon / 2) ** 2; return Math.round(2 * R * Math.asin(Math.sqrt(x))); }

function summarize(j, q) {
  const sp = j.solarPotential || {};
  const panelW = num(sp.panelCapacityWatts) || 400;
  const configs = Array.isArray(sp.solarPanelConfigs) ? sp.solarPanelConfigs.filter((c) => c && c.panelsCount > 0 && num(c.yearlyEnergyDcKwh)) : [];
  const maxCfg = configs.length ? configs.reduce((a, c) => (c.panelsCount > a.panelsCount ? c : a)) : null;
  const panels = num(sp.maxArrayPanelsCount) || (maxCfg ? maxCfg.panelsCount : null);
  const maxKw = panels ? Math.round(panels * panelW / 100) / 10 : null;
  const cfgKw = maxCfg ? maxCfg.panelsCount * panelW / 1000 : null;
  const kwhPerKwAc = maxCfg && cfgKw ? Math.round(maxCfg.yearlyEnergyDcKwh / cfgKw * DC_TO_AC) : null;
  return {
    ok: true, found: true,
    maxKw, panels, panelW,
    maxArrayM2: num(sp.maxArrayAreaMeters2) ? Math.round(sp.maxArrayAreaMeters2) : null,
    roofM2: sp.wholeRoofStats && num(sp.wholeRoofStats.areaMeters2) ? Math.round(sp.wholeRoofStats.areaMeters2) : null,
    sunHoursPerYear: num(sp.maxSunshineHoursPerYear) ? Math.round(sp.maxSunshineHoursPerYear) : null,
    kwhPerKwAc, annualKwhAcMax: maxCfg ? Math.round(maxCfg.yearlyEnergyDcKwh * DC_TO_AC) : null,
    imageryQuality: j.imageryQuality || null, imageryDate: ymd(j.imageryDate),
    distanceM: distM(q, j.center), postalCode: j.postalCode || null,
    source: 'Google Solar API (Building Insights)', attribution: 'Source: Includes solar data from Google',
  };
}

module.exports = function registerSolarRoutes(app) {
  app.use('/solar', withCors);

  app.get('/solar/building', async (req, res) => {
    try {
      if (!process.env.GOOGLE_SOLAR_API_KEY) return res.status(503).json({ ok: false, code: 'NO_KEY', error: 'Rooftop solar lookup is not configured on the server.' });
      const lat = parseFloat(req.query.lat), lon = parseFloat(req.query.lon);
      if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return res.status(400).json({ ok: false, error: 'lat and lon are required.' });
      const key = `solar:v1:${lat.toFixed(5)}:${lon.toFixed(5)}`;
      const hit = await cacheGet(key); if (hit) return res.json({ ...hit, cached: true });
      let last = null;
      // Ask for the widest coverage first (LOW quality or better), then fall back to stricter settings if rejected
      for (const qual of ['LOW', 'MEDIUM', null]) {
        const url = `${API}?location.latitude=${lat}&location.longitude=${lon}${qual ? `&requiredQuality=${qual}` : ''}&key=${encodeURIComponent(process.env.GOOGLE_SOLAR_API_KEY)}`;
        const r = await getJson(url);
        if (r.status === 200 && r.json && r.json.solarPotential) {
          const out = { ...summarize(r.json, { latitude: lat, longitude: lon }), fetchedAt: new Date().toISOString() };
          await cacheSet(key, out, TTL_29D);
          return res.json({ ...out, cached: false });
        }
        const err = r.json && r.json.error;
        if (r.status === 404 || (err && err.status === 'NOT_FOUND')) {
          const out = { ok: true, found: false, reason: 'No building with solar data within about 50 m of these coordinates.', fetchedAt: new Date().toISOString() };
          await cacheSet(key, out, TTL_29D);
          return res.json({ ...out, cached: false });
        }
        last = err ? `${err.status || r.status}: ${String(err.message || '').slice(0, 160)}` : `HTTP ${r.status}`;
        if (r.status !== 400) break; // only retry on a rejected quality setting
      }
      res.status(502).json({ ok: false, error: 'Solar API error — ' + last });
    } catch (err) {
      console.error('[solar/building]', err);
      res.status(500).json({ ok: false, error: err.name === 'AbortError' ? 'The solar lookup timed out.' : 'Solar lookup failed.' });
    }
  });

  app.get('/solar/diag', async (req, res) => {
    const out = { ok: true, key: !!process.env.GOOGLE_SOLAR_API_KEY };
    if (out.key) {
      const r = await getJson(`${API}?location.latitude=37.4450&location.longitude=-122.1390&requiredQuality=LOW&key=${encodeURIComponent(process.env.GOOGLE_SOLAR_API_KEY)}`).catch((e) => ({ status: 0, json: { error: { message: e.message } } }));
      out.status = r.status;
      if (r.json && r.json.solarPotential) { const s = summarize(r.json, { latitude: 37.445, longitude: -122.139 }); out.sample = { maxKw: s.maxKw, kwhPerKwAc: s.kwhPerKwAc, imageryQuality: s.imageryQuality }; }
      else out.error = r.json && r.json.error ? String(r.json.error.message || r.json.error.status).slice(0, 200) : null;
      if (r.json && r.json.error) { // Google's machine-readable reason, e.g. SERVICE_DISABLED, API_KEY_SERVICE_BLOCKED, BILLING_DISABLED
        const info = (r.json.error.details || []).find((d) => d && d.reason) || {};
        out.reason = info.reason || r.json.error.status || null;
        if (info.metadata && info.metadata.consumer) out.project = String(info.metadata.consumer).replace(/^projects\//, '');
        out.fix = ({ SERVICE_DISABLED: 'Enable "Solar API" in the Google Cloud project that owns this key.', API_KEY_SERVICE_BLOCKED: 'Edit the key → API restrictions → add "Solar API".', BILLING_DISABLED: 'Link a billing account to the project.', API_KEY_INVALID: 'The key value in Render is wrong — re-copy it.', API_KEY_HTTP_REFERRER_BLOCKED: 'Edit the key → Application restrictions → None (the server sends no website referrer).', API_KEY_IP_ADDRESS_BLOCKED: 'Edit the key → Application restrictions → None (Render’s IP addresses change).' })[out.reason] || null;
      }
    }
    res.json(out);
  });
};
module.exports._test = { summarize };
