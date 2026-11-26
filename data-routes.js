// ══════════════════════════════════════════════════════════════
// data-routes.js  (v1 — Session 13B: facility location & tariffs)
//
// Companion backend module for Sustainability ROI Builder v55+.
// Same pattern as workspace-routes.js: plain Express routes, Upstash
// Redis for caching, no new npm packages (Node 18+ has fetch built in).
//
// ROUTES
//   POST /geo/geocode            body {address}
//        -> { ok:true, lat, lon, state, zip, matchedAddress, cached }
//        Source: US Census Geocoder (free, no key).
//
//   GET  /tariff/search?lat=..&lon=..&kw=..
//        -> { ok:true, tariffs:[{ id, name, utility, energyRate,
//             demandCharge, flatDemand, touDemandMax, hasTou,
//             fixedMonthly, fitsLoad, startDate, uri }], cached }
//        Source: NREL / OpenEI Utility Rate Database (free key).
//        Needs NREL_API_KEY on Render. Without it, returns
//        { ok:false, code:'NO_KEY' } and the tool keeps using the
//        EIA state-average rate.
//
// CACHING: results are stored in Upstash for 30 days, so repeat
// lookups are instant and the outside services are called rarely.
// If Upstash is unavailable, lookups still work (just uncached).
// ══════════════════════════════════════════════════════════════

const crypto = require('crypto');

const CACHE_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const OUTSIDE_TIMEOUT_MS = 12000;

async function redis(commandArray) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null; // caching is optional
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(commandArray),
    });
    const json = await resp.json();
    return json.error ? null : json.result;
  } catch (e) {
    return null;
  }
}
async function cacheGet(key) {
  const raw = await redis(['GET', key]);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}
async function cacheSet(key, value) {
  await redis(['SET', key, JSON.stringify(value), 'EX', String(CACHE_TTL_SECONDS)]);
}

async function fetchJson(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), OUTSIDE_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
    const text = await resp.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* handled below */ }
    return { status: resp.status, json, text };
  } finally {
    clearTimeout(timer);
  }
}

function withCors(req, res, next) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
}

// ── Tariff simplification ─────────────────────────────────────────
// URDB tariffs are detailed (tiers, periods, seasons). The tool needs
// three planning numbers: an average energy rate, a demand charge and
// whether the tariff is time-of-use. Anything we cannot read cleanly is
// returned as 0 so the tool falls back to its defaults.
function firstTierRate(period) {
  if (!Array.isArray(period) || !period.length) return 0;
  const t = period[0] || {};
  const r = Number(t.rate || 0) + Number(t.adj || 0);
  return isFinite(r) && r > 0 ? r : 0;
}
function scheduleWeightedEnergyRate(item) {
  const struct = item.energyratestructure;
  if (!Array.isArray(struct) || !struct.length) return 0;
  const rates = struct.map(firstTierRate);
  const counts = new Array(rates.length).fill(0);
  const tally = (sched, weight) => {
    if (!Array.isArray(sched)) return;
    sched.forEach((month) => Array.isArray(month) && month.forEach((p) => {
      if (Number.isInteger(p) && p >= 0 && p < counts.length) counts[p] += weight;
    }));
  };
  tally(item.energyweekdayschedule, 5);
  tally(item.energyweekendschedule, 2);
  const total = counts.reduce((a, b) => a + b, 0);
  if (!total) {
    const used = rates.filter((r) => r > 0);
    return used.length ? used.reduce((a, b) => a + b, 0) / used.length : 0;
  }
  return rates.reduce((a, r, i) => a + r * counts[i], 0) / total;
}
function maxFirstTier(struct) {
  if (!Array.isArray(struct)) return 0;
  return struct.reduce((m, p) => Math.max(m, firstTierRate(p)), 0);
}
function isTou(item) {
  const all = []
    .concat(...(Array.isArray(item.energyweekdayschedule) ? item.energyweekdayschedule : []))
    .filter((p) => Number.isInteger(p));
  return new Set(all).size > 1;
}
function simplifyTariff(item, kw) {
  const flatDemand = maxFirstTier(item.flatdemandstructure);
  const touDemandMax = maxFirstTier(item.demandratestructure);
  const units = String(item.fixedchargeunits || '').toLowerCase();
  let fixedMonthly = Number(item.fixedchargefirstmeter || 0) || 0;
  if (units.includes('day')) fixedMonthly *= 30.4;
  const minKw = Number(item.peakkwcapacitymin), maxKw = Number(item.peakkwcapacitymax);
  let fitsLoad = null;
  if (kw > 0 && (isFinite(minKw) || isFinite(maxKw))) {
    fitsLoad = (!isFinite(minKw) || kw >= minKw) && (!isFinite(maxKw) || maxKw <= 0 || kw <= maxKw);
  }
  return {
    id: String(item.label || ''),
    name: String(item.name || 'Unnamed tariff').slice(0, 160),
    utility: String(item.utility || '').slice(0, 120),
    energyRate: Math.round(scheduleWeightedEnergyRate(item) * 100000) / 100000,
    flatDemand: Math.round(flatDemand * 100) / 100,
    touDemandMax: Math.round(touDemandMax * 100) / 100,
    // Conservative: the higher of the two, not the sum (the two peaks may not coincide).
    demandCharge: Math.round(Math.max(flatDemand, touDemandMax) * 100) / 100,
    hasTou: isTou(item),
    fixedMonthly: Math.round(fixedMonthly * 100) / 100,
    fitsLoad,
    startDate: item.startdate ? new Date(Number(item.startdate) * 1000).toISOString().slice(0, 10) : null,
    uri: typeof item.uri === 'string' && item.uri.startsWith('https://') ? item.uri : (item.label ? `https://apps.openei.org/USURDB/rate/view/${encodeURIComponent(item.label)}` : null),
  };
}

module.exports = function registerDataRoutes(app) {
  const express = require('express');
  app.use('/geo', withCors);
  app.use('/tariff', withCors);

  // ── Address -> coordinates ────────────────────────────────────
  app.post('/geo/geocode', express.json({ limit: '50kb' }), async (req, res) => {
    const address = String((req.body && req.body.address) || '').trim().slice(0, 300);
    if (address.length < 3) return res.status(400).json({ ok: false, error: 'Enter a street address or ZIP code.' });
    const key = 'geo:' + crypto.createHash('sha1').update(address.toLowerCase()).digest('hex');
    try {
      const hit = await cacheGet(key);
      if (hit) return res.json({ ...hit, cached: true });
      const url = 'https://geocoding.geo.census.gov/geocoder/locations/onelineaddress'
        + `?address=${encodeURIComponent(address)}&benchmark=Public_AR_Current&format=json`;
      const { status, json } = await fetchJson(url);
      const matches = json && json.result && json.result.addressMatches;
      if (status !== 200 || !Array.isArray(matches)) {
        return res.status(502).json({ ok: false, error: 'The address service did not answer. Try again, or type latitude and longitude directly.' });
      }
      if (!matches.length) {
        return res.json({ ok: false, error: 'Address not found. Check the street and ZIP, or type latitude and longitude directly.' });
      }
      const m = matches[0];
      const c = m.addressComponents || {};
      const out = {
        ok: true,
        lat: Number(m.coordinates && m.coordinates.y),
        lon: Number(m.coordinates && m.coordinates.x),
        state: typeof c.state === 'string' ? c.state.toUpperCase().slice(0, 2) : null,
        zip: typeof c.zip === 'string' ? c.zip.slice(0, 10) : null,
        matchedAddress: String(m.matchedAddress || '').slice(0, 200),
      };
      if (!isFinite(out.lat) || !isFinite(out.lon)) return res.json({ ok: false, error: 'Address found but without coordinates.' });
      await cacheSet(key, out);
      res.json({ ...out, cached: false });
    } catch (err) {
      console.error('[geo/geocode] error:', err);
      res.status(500).json({ ok: false, error: 'Address lookup failed: ' + (err.name === 'AbortError' ? 'timed out' : err.message) });
    }
  });

  // ── Coordinates -> commercial tariffs ─────────────────────────
  app.get('/tariff/search', async (req, res) => {
    const lat = Number(req.query.lat), lon = Number(req.query.lon), kw = Number(req.query.kw) || 0;
    if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      return res.status(400).json({ ok: false, error: 'Missing or invalid coordinates.' });
    }
    if (!process.env.NREL_API_KEY) {
      return res.status(503).json({ ok: false, code: 'NO_KEY', error: 'Server is missing NREL_API_KEY. In Render, go to your service → Environment and add it.' });
    }
    const key = `tariff:${lat.toFixed(3)}:${lon.toFixed(3)}`;
    try {
      let items = await cacheGet(key);
      let cached = !!items;
      if (!items) {
        const url = 'https://api.openei.org/utility_rates?version=7&format=json&detail=full&approved=true'
          + `&sector=Commercial&limit=100&lat=${lat}&lon=${lon}&api_key=${encodeURIComponent(process.env.NREL_API_KEY)}`;
        const { status, json, text } = await fetchJson(url);
        if (status !== 200 || !json || !Array.isArray(json.items)) {
          console.error('[tariff/search] URDB answer:', status, String(text).slice(0, 300));
          const msg = json && json.error && json.error.message ? json.error.message : `status ${status}`;
          return res.status(502).json({ ok: false, error: 'The tariff database did not answer (' + msg + ').' });
        }
        items = json.items;
        await cacheSet(key, items);
      }
      const now = Date.now() / 1000;
      const active = items.filter((it) => !it.enddate || Number(it.enddate) > now);
      // Newest version of each tariff name per utility only.
      const newest = new Map();
      active.forEach((it) => {
        const k = `${it.utility}|${it.name}`;
        const prev = newest.get(k);
        if (!prev || Number(it.startdate || 0) > Number(prev.startdate || 0)) newest.set(k, it);
      });
      const tariffs = [...newest.values()].map((it) => simplifyTariff(it, kw))
        .sort((a, b) => (b.fitsLoad === true) - (a.fitsLoad === true) || (b.energyRate > 0) - (a.energyRate > 0) || a.name.localeCompare(b.name))
        .slice(0, 12);
      res.json({ ok: true, tariffs, cached });
    } catch (err) {
      console.error('[tariff/search] error:', err);
      res.status(500).json({ ok: false, error: 'Tariff lookup failed: ' + (err.name === 'AbortError' ? 'timed out' : err.message) });
    }
  });
};

module.exports._test = { simplifyTariff, scheduleWeightedEnergyRate };
