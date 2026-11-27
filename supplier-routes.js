// ══════════════════════════════════════════════════════════════
// supplier-routes.js  (v1 — Session 14: supplier intelligence)
//
// Companion backend module for Sustainability ROI Builder v57+.
// Same pattern as data-routes.js: plain Express, Upstash cache,
// no new npm packages (Node 18+ fetch).
//
// ROUTES
//   POST /supplier/match     body {suppliers:[{name,country}]}  (max 25)
//        GLEIF (free, no key) -> up to 3 legal-entity candidates each.
//   POST /supplier/profile   body {name, lei, website}
//        DitchCarbon Climate Profile + free SBTi API. Needs
//        DITCHCARBON_API_KEY; without it returns {ok:false, code:'NO_KEY'}.
//   GET  /supplier/assets?name=..
//        Climate TRACE v7 (free, no key, BETA): owner search, then that
//        owner's emitting sources (assets) for the latest year with data.
//   POST /supplier/classify  body {suppliers:[{name,country}]}  (max 100)
//        Claude suggests a spend category and country for each name.
//   GET  /supplier/diag
//        Calls each outside service once with a known query and reports
//        what came back. Open it in a browser after deploying.
//
// DitchCarbon display terms (free tier): show the DitchCarbon logo next
// to any score or flag, and link each score to the company's public
// DitchCarbon profile. Bulk redistribution needs a licence.
// ══════════════════════════════════════════════════════════════

const crypto = require('crypto');

const TTL_30D = 30 * 24 * 60 * 60;
const TTL_7D = 7 * 24 * 60 * 60;
const TIMEOUT_MS = 15000;
const CLAUDE_MODEL = 'claude-sonnet-4-6'; // same model as /extract-bill

async function redis(cmd) {
  const url = process.env.UPSTASH_REDIS_REST_URL, token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  try {
    const r = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
    const j = await r.json();
    return j.error ? null : j.result;
  } catch (e) { return null; }
}
async function cacheGet(k) { const raw = await redis(['GET', k]); if (!raw) return null; try { return JSON.parse(raw); } catch (e) { return null; } }
async function cacheSet(k, v, ttl) { await redis(['SET', k, JSON.stringify(v), 'EX', String(ttl)]); }
const hash = (s) => crypto.createHash('sha1').update(String(s).toLowerCase()).digest('hex');

async function getJson(url, opts) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { ...(opts || {}), signal: ctrl.signal, headers: { Accept: 'application/json', ...((opts && opts.headers) || {}) } });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
    return { status: r.status, json, text };
  } finally { clearTimeout(t); }
}

function withCors(req, res, next) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
}

// ── Name similarity (for ranking candidates) ─────────────────────
const STOP = /\b(inc|incorporated|corp|corporation|co|company|llc|l\.l\.c|ltd|limited|plc|sa|ag|gmbh|nv|bv|the|holdings?|group|international)\b/g;
function normName(s) { return String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ').replace(STOP, ' ').replace(/\s+/g, ' ').trim(); }
function similarity(a, b) {
  a = normName(a); b = normName(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const bg = (s) => { const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); } return m; };
  const A = bg(a), B = bg(b); let inter = 0, na = 0, nb = 0;
  A.forEach((v) => (na += v)); B.forEach((v) => (nb += v));
  A.forEach((v, g) => { inter += Math.min(v, B.get(g) || 0); });
  return na + nb ? (2 * inter) / (na + nb) : 0;
}
const ISO3_TO_2 = { USA: 'US', CAN: 'CA', MEX: 'MX', GBR: 'GB', DEU: 'DE', FRA: 'FR', ITA: 'IT', ESP: 'ES', NLD: 'NL', BEL: 'BE', CHE: 'CH', AUT: 'AT', SWE: 'SE', NOR: 'NO', DNK: 'DK', FIN: 'FI', IRL: 'IE', POL: 'PL', CZE: 'CZ', PRT: 'PT', GRC: 'GR', HUN: 'HU', ROU: 'RO', TUR: 'TR', CHN: 'CN', JPN: 'JP', KOR: 'KR', TWN: 'TW', IND: 'IN', IDN: 'ID', MYS: 'MY', THA: 'TH', VNM: 'VN', PHL: 'PH', SGP: 'SG', AUS: 'AU', NZL: 'NZ', BRA: 'BR', ARG: 'AR', CHL: 'CL', COL: 'CO', PER: 'PE', ZAF: 'ZA', ISR: 'IL', SAU: 'SA', ARE: 'AE', EGY: 'EG', NGA: 'NG', KEN: 'KE', RUS: 'RU', UKR: 'UA', PAK: 'PK', BGD: 'BD' };

// ── GLEIF ─────────────────────────────────────────────────────────
const GLEIF = 'https://api.gleif.org/api/v1';
async function gleifCandidates(name, iso3) {
  const key = 'gleif:' + hash(name + '|' + (iso3 || ''));
  const hit = await cacheGet(key); if (hit) return hit;
  const fz = await getJson(`${GLEIF}/fuzzycompletions?field=entity.legalName&q=${encodeURIComponent(name)}`);
  const leis = [];
  ((fz.json && fz.json.data) || []).forEach((d) => {
    const id = d && d.relationships && d.relationships['lei-records'] && d.relationships['lei-records'].data && d.relationships['lei-records'].data.id;
    if (id && !leis.includes(id)) leis.push(id);
  });
  let out = [];
  if (leis.length) {
    const rec = await getJson(`${GLEIF}/lei-records?filter[lei]=${leis.slice(0, 8).join(',')}&page[size]=8`);
    out = ((rec.json && rec.json.data) || []).map((d) => {
      const a = d.attributes || {}, e = a.entity || {}, addr = e.legalAddress || e.headquartersAddress || {};
      return {
        lei: a.lei || d.id,
        legalName: (e.legalName && e.legalName.name) || '',
        country: addr.country || '',
        city: addr.city || '',
        active: String(e.status || '').toUpperCase() === 'ACTIVE',
      };
    }).filter((c) => c.lei && c.legalName);
    const want2 = iso3 ? ISO3_TO_2[String(iso3).toUpperCase()] : null;
    out.forEach((c) => {
      c.score = Math.round(Math.max(0, Math.min(1, similarity(name, c.legalName) + (want2 && c.country === want2 ? 0.15 : 0) + (c.active ? 0.05 : -0.2))) * 100) / 100;
    });
    out.sort((x, y) => y.score - x.score);
    out = out.slice(0, 3);
  }
  if (fz.status === 200) await cacheSet(key, out, TTL_30D);
  return out;
}

// ── DitchCarbon ───────────────────────────────────────────────────
const DC = 'https://api.ditchcarbon.com';
function firstItem(j) { if (Array.isArray(j)) return j[0] || null; if (j && Array.isArray(j.data)) return j.data[0] || null; if (j && Array.isArray(j.results)) return j.results[0] || null; if (j && Array.isArray(j.items)) return j.items[0] || null; return null; }
function pick(o, keys) { for (const k of keys) { if (o && o[k] != null && o[k] !== '') return o[k]; } return null; }

// ── Climate TRACE ─────────────────────────────────────────────────
const TRACE = 'https://api.climatetrace.org/v7';
function asList(j) { if (Array.isArray(j)) return j; if (j && Array.isArray(j.data)) return j.data; if (j && Array.isArray(j.items)) return j.items; return []; }

module.exports = function registerSupplierRoutes(app) {
  const express = require('express');
  app.use('/supplier', withCors);

  // ── Entity matching ───────────────────────────────────────────
  app.post('/supplier/match', express.json({ limit: '200kb' }), async (req, res) => {
    const list = Array.isArray(req.body && req.body.suppliers) ? req.body.suppliers.slice(0, 25) : [];
    if (!list.length) return res.status(400).json({ ok: false, error: 'No supplier names sent.' });
    try {
      const results = [];
      for (const s of list) {
        const name = String((s && s.name) || '').trim().slice(0, 160);
        if (name.length < 2) { results.push({ name, candidates: [] }); continue; }
        try { results.push({ name, candidates: await gleifCandidates(name, s.country) }); }
        catch (e) { results.push({ name, candidates: [], error: e.name === 'AbortError' ? 'timed out' : 'lookup failed' }); }
      }
      res.json({ ok: true, results });
    } catch (err) {
      console.error('[supplier/match]', err);
      res.status(500).json({ ok: false, error: 'Entity matching failed: ' + err.message });
    }
  });

  // ── Climate profile + SBTi target ─────────────────────────────
  app.post('/supplier/profile', express.json({ limit: '50kb' }), async (req, res) => {
    const name = String((req.body && req.body.name) || '').trim().slice(0, 160);
    const lei = String((req.body && req.body.lei) || '').trim().slice(0, 20);
    const website = String((req.body && req.body.website) || '').trim().slice(0, 200);
    if (!name && !lei) return res.status(400).json({ ok: false, error: 'Send a name or LEI.' });
    if (!process.env.DITCHCARBON_API_KEY) return res.status(503).json({ ok: false, code: 'NO_KEY', error: 'Server is missing DITCHCARBON_API_KEY. In Render, go to your service → Environment and add it.' });
    const key = 'dc:' + hash((lei || '') + '|' + name);
    try {
      const hit = await cacheGet(key);
      if (hit) return res.json({ ...hit, cached: true });
      const auth = { Authorization: `Bearer ${process.env.DITCHCARBON_API_KEY}`, 'Content-Type': 'application/json' };
      const body = { name, external_id: key.slice(3, 15) };
      if (lei) body.lei_number = lei;
      if (website) body.website = website;
      const prof = await getJson(`${DC}/organizations`, { method: 'POST', headers: auth, body: JSON.stringify(body) });
      let profile = null;
      const p = prof.json && (prof.json.matching_organization || prof.json.score != null) ? prof.json : firstItem(prof.json);
      if (prof.status === 200 && p) {
        const mo = p.matching_organization || {};
        profile = {
          name: mo.name || p.name || name,
          link: typeof mo.link === 'string' && mo.link.startsWith('http') ? mo.link : null,
          industry: (mo.industry && (typeof mo.industry === 'string' ? mo.industry : mo.industry.name)) || (typeof p.industry === 'string' ? p.industry : null),
          score: typeof p.score === 'number' ? p.score : null,
          industryPercentile: typeof p.industry_score_percentile === 'number' ? p.industry_score_percentile : null,
          relationship: p.organization_relationship_type || null,
          initiatives: p.initiatives && typeof p.initiatives === 'object' ? p.initiatives : {},
          reductionActions: !!p.reduction_action_present,
        };
      } else if (prof.status === 401 || prof.status === 403) {
        return res.status(502).json({ ok: false, error: 'DitchCarbon rejected the API key (status ' + prof.status + ').' });
      }
      const q = lei ? `lei=${encodeURIComponent(lei)}` : `company_name=${encodeURIComponent(name)}`;
      const sb = await getJson(`${DC}/sbti_companies?${q}&page=1`, { headers: auth });
      let sbti = null;
      const it = sb.status === 200 ? firstItem(sb.json) : null;
      if (it) {
        // v57.1: the live API nests target details in it.sbti_rows; read the item and its rows, field names matched loosely
        const rows = Array.isArray(it.sbti_rows) ? it.sbti_rows.filter((r) => r && typeof r === 'object') : [];
        const near = rows.find((r) => Object.keys(r).some((k) => /near/i.test(k)) || /near/i.test(JSON.stringify(Object.values(r)))) || rows[0] || {};
        const srcs = [it, near, ...rows];
        const rx = (re, avoid) => { for (const o of srcs) for (const k of Object.keys(o)) { const v = o[k]; if (re.test(k) && !(avoid && avoid.test(k)) && v != null && v !== '' && typeof v !== 'object') return v; } return null; };
        const nm = Array.isArray(it.names) ? it.names[0] : null;
        sbti = {
          company: pick(it, ['company_name', 'name']) || (typeof nm === 'string' ? nm : (nm && nm.name) || null),
          status: rx(/near.*status|target.*status|^status$|action/i, /long|net.?zero/i) || rx(/status/i, /long|net.?zero/i),
          classification: rx(/classification|ambition|temperature/i, /long|net.?zero/i),
          year: rx(/near.*year|target.*year|^year$/i, /long|net.?zero|base|commit|date/i),
          longTermStatus: rx(/long.*status/i),
          netZeroCommitted: rx(/net.?zero.*(commit|status)/i),
          netZeroYear: rx(/net.?zero.*year/i),
          rows: rows.length,
        };
      }
      const out = { ok: true, profile, sbti, found: !!(profile || sbti) };
      await cacheSet(key, out, TTL_30D);
      res.json({ ...out, cached: false });
    } catch (err) {
      console.error('[supplier/profile]', err);
      res.status(500).json({ ok: false, error: 'Profile lookup failed: ' + (err.name === 'AbortError' ? 'timed out' : err.message) });
    }
  });

  // ── Climate TRACE assets for an owner ─────────────────────────
  app.get('/supplier/assets', async (req, res) => {
    const name = String(req.query.name || '').trim().slice(0, 160);
    if (name.length < 2) return res.status(400).json({ ok: false, error: 'Send a company name.' });
    const key = 'trace:' + hash(name);
    try {
      const hit = await cacheGet(key);
      if (hit) return res.json({ ...hit, cached: true });
      const ow = await getJson(`${TRACE}/owners?name=${encodeURIComponent(name)}&limit=10`);
      if (ow.status !== 200) return res.status(502).json({ ok: false, error: 'Climate TRACE did not answer (status ' + ow.status + '). Its API is in beta.' });
      const owners = asList(ow.json).filter((o) => o && o.id != null && o.name)
        .map((o) => ({ id: o.id, name: o.name, score: similarity(name, o.name) }))
        .sort((a, b) => b.score - a.score);
      const best = owners[0] && owners[0].score >= 0.6 ? owners[0] : null;
      let assets = [], year = null;
      if (best) {
        const thisYear = new Date().getUTCFullYear();
        for (const y of [thisYear - 1, thisYear - 2, thisYear - 3]) {
          const src = await getJson(`${TRACE}/sources?ownerIds=${encodeURIComponent(best.id)}&gas=co2e_100yr&year=${y}&limit=25`);
          const items = src.status === 200 ? asList(src.json) : [];
          if (items.length) {
            year = y;
            assets = items.map((s) => ({
              id: s.id, name: String(s.name || '').slice(0, 140), sector: s.sector || '', subsector: s.subsector || '',
              country: s.country || '', t: Number(s.emissionsQuantity) || 0,
              lat: s.centroid && isFinite(s.centroid.latitude) ? s.centroid.latitude : null,
              lon: s.centroid && isFinite(s.centroid.longitude) ? s.centroid.longitude : null,
            })).sort((a, b) => b.t - a.t);
            break;
          }
        }
      }
      const out = { ok: true, owner: best ? { id: best.id, name: best.name } : null, alternatives: owners.slice(1, 4).map((o) => o.name),
        year, assets: assets.slice(0, 10), assetCount: assets.length, total: Math.round(assets.reduce((a, s) => a + s.t, 0)) };
      await cacheSet(key, out, TTL_7D);
      res.json({ ...out, cached: false });
    } catch (err) {
      console.error('[supplier/assets]', err);
      res.status(500).json({ ok: false, error: 'Climate TRACE lookup failed: ' + (err.name === 'AbortError' ? 'timed out' : err.message) });
    }
  });

  // ── Category / country suggestions from Claude ───────────────
  const BUCKETS = ['it', 'office', 'food', 'professional', 'facilities', 'marketing', 'other'];
  app.post('/supplier/classify', express.json({ limit: '200kb' }), async (req, res) => {
    const list = Array.isArray(req.body && req.body.suppliers) ? req.body.suppliers.slice(0, 100) : [];
    if (!list.length) return res.status(400).json({ ok: false, error: 'No supplier names sent.' });
    if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ ok: false, error: 'Server is missing ANTHROPIC_API_KEY.' });
    const lines = list.map((s, i) => `${i + 1}. ${String(s.name || '').slice(0, 120)}${s.hint ? ' — ' + String(s.hint).slice(0, 80) : ''}`).join('\n');
    const prompt = `For each supplier below, choose the purchasing category a mid-size company most likely buys from it, and the ISO 3166-1 alpha-3 country where that supply most likely originates (use "USA" when unsure for US-based companies).
Categories: it (computers, software, cloud), office (stationery, consumables), food (catering, cafeteria), professional (legal, accounting, consulting), facilities (cleaning, repairs, maintenance), marketing (advertising, print), other (raw materials, ingredients, packaging, equipment, anything else).
Return ONLY a JSON array with one object per supplier, in the same order: [{"i":1,"category":"other","country":"USA","confidence":"high|medium|low"}]. No other text.

${lines}`;
    try {
      const r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: 4000, messages: [{ role: 'user', content: prompt }] }),
      });
      if (!r.ok) return res.status(502).json({ ok: false, error: `Claude's API returned status ${r.status}.` });
      const data = await r.json();
      const text = ((data.content || []).find((b) => b.type === 'text') || {}).text || '';
      let arr;
      try { arr = JSON.parse(text.replace(/```json|```/g, '').trim()); } catch (e) { return res.status(502).json({ ok: false, error: 'Could not read the suggestions.' }); }
      const out = list.map((s, i) => {
        const a = (Array.isArray(arr) ? (arr.find((x) => x && Number(x.i) === i + 1) || (arr.every((x) => x && x.i == null) ? arr[i] : null)) : null) || {};
        const cat = BUCKETS.includes(String(a.category)) ? a.category : 'other';
        const ctry = /^[A-Z]{3}$/.test(String(a.country || '')) ? a.country : 'USA';
        return { category: cat, country: ctry, confidence: ['high', 'medium', 'low'].includes(a.confidence) ? a.confidence : 'low' };
      });
      res.json({ ok: true, suggestions: out });
    } catch (err) {
      console.error('[supplier/classify]', err);
      res.status(500).json({ ok: false, error: 'Suggestion request failed: ' + err.message });
    }
  });

  // ── Diagnostics: confirms the live API shapes after deploying ──
  app.get('/supplier/diag', async (req, res) => {
    const out = {};
    const probe = async (label, fn) => { try { out[label] = await fn(); } catch (e) { out[label] = { ok: false, error: e.message }; } };
    await probe('gleif', async () => { const r = await getJson(`${GLEIF}/fuzzycompletions?field=entity.legalName&q=${encodeURIComponent('Cargill')}`); return { status: r.status, items: ((r.json && r.json.data) || []).length, firstKeys: Object.keys(((r.json && r.json.data) || [])[0] || {}) }; });
    await probe('climateTrace', async () => { const r = await getJson(`${TRACE}/owners?name=${encodeURIComponent('Cargill')}&limit=3`); const l = asList(r.json); return { status: r.status, items: l.length, firstKeys: Object.keys(l[0] || {}) }; });
    await probe('ditchcarbon', async () => {
      if (!process.env.DITCHCARBON_API_KEY) return { ok: false, code: 'NO_KEY' };
      const r = await getJson(`${DC}/sbti_companies?company_name=${encodeURIComponent('Cargill')}&page=1`, { headers: { Authorization: `Bearer ${process.env.DITCHCARBON_API_KEY}` } });
      const it = firstItem(r.json); const row = it && Array.isArray(it.sbti_rows) ? it.sbti_rows[0] : null;
      return { status: r.status, firstKeys: Object.keys(it || (r.json && typeof r.json === 'object' ? r.json : {})).slice(0, 30), sbtiRowSample: row && typeof row === 'object' ? Object.fromEntries(Object.entries(row).filter(([, v]) => v == null || typeof v !== 'object').slice(0, 25)) : null };
    });
    await probe('ditchcarbonProfile', async () => {
      if (!process.env.DITCHCARBON_API_KEY) return { ok: false, code: 'NO_KEY' };
      const r = await fetch(`${DC}/organizations`, { method: 'POST', headers: { Authorization: `Bearer ${process.env.DITCHCARBON_API_KEY}`, 'Content-Type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ name: 'Cargill', hq_region: 'US' }) });
      let j = null; try { j = await r.json(); } catch (e) {}
      const mo = j && j.matching_organization;
      return { status: r.status, firstKeys: Object.keys(j || {}).slice(0, 30), score: j && j.score != null ? j.score : null, hasLink: !!(mo && mo.link) };
    });
    res.json({ ok: true, checkedAt: new Date().toISOString(), ...out });
  });
};

module.exports._test = { similarity, normName };
