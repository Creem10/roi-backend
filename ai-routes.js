// ai-routes.js — v60 Session 18C: AI data layer (v62 — Session 19: tighter source rules; links not returned by the tools are removed)
// POST /ai/ask   {question, context}  → Claude answers a question about a site or the inventory, using
//                Data Commons (hosted MCP server, https://api.datacommons.org/mcp) as its tools. The backend
//                acts as the MCP client because the hosted server needs an X-API-Key header.
// POST /travel/flights {flights:[{origin,destination,cabin,trips,roundTrip}]} → Google Travel Impact Model
//                typical-flight emissions per passenger, summed per row.
// GET  /ai/diag  → which keys are present (true/false only) and whether Data Commons answers tools/list.
// Keys (Render environment): ANTHROPIC_API_KEY (already set), DATACOMMONS_API_KEY, TIM_API_KEY. Optional AI_MODEL.
// Guardrail: Claude explains and cites; it never returns changed figures for the tool — any change goes through inputs.
const crypto = require('crypto');

const DC_MCP = 'https://api.datacommons.org/mcp';
const TIM = 'https://travelimpactmodel.googleapis.com/v1/flights:computeTypicalFlightEmissions';
const MODEL = () => process.env.AI_MODEL || 'claude-sonnet-4-6';
const TTL_7D = 60 * 60 * 24 * 7, TTL_30D = 60 * 60 * 24 * 30;

function withCors(req, res, next) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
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
const hash = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex').slice(0, 24);
async function timed(url, opt, ms) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms || 30000);
  try { return await fetch(url, { ...opt, signal: ctl.signal }); } finally { clearTimeout(t); }
}

// ── Minimal MCP client (streamable HTTP, JSON-RPC 2.0) ───────────
class McpClient {
  constructor(url, headers) { this.url = url; this.headers = headers; this.session = null; this.n = 0; }
  async rpc(method, params, notify) {
    const body = { jsonrpc: '2.0', method, ...(params ? { params } : {}), ...(notify ? {} : { id: ++this.n }) };
    const h = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18', ...this.headers };
    if (this.session) h['Mcp-Session-Id'] = this.session;
    const r = await timed(this.url, { method: 'POST', headers: h, body: JSON.stringify(body) }, 45000);
    const sid = r.headers.get('mcp-session-id'); if (sid) this.session = sid;
    if (notify) return null;
    if (r.status >= 400) { const t = await r.text().catch(() => ''); throw new Error(`MCP ${method} HTTP ${r.status} ${t.slice(0, 160)}`); }
    const ct = r.headers.get('content-type') || '';
    let msg = null;
    if (ct.includes('text/event-stream')) {
      const text = await r.text();
      for (const block of text.split(/\r?\n\r?\n/)) {
        const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
        if (!data) continue;
        try { const j = JSON.parse(data); if (j.id === body.id) { msg = j; break; } } catch (e) {}
      }
    } else { msg = await r.json(); }
    if (!msg) throw new Error(`MCP ${method}: no response`);
    if (msg.error) throw new Error(`MCP ${method}: ${msg.error.message || 'error'}`);
    return msg.result;
  }
  async init() {
    await this.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'roi-builder', version: '1.0' } });
    await this.rpc('notifications/initialized', null, true);
  }
}
let TOOLS_CACHE = null, TOOLS_AT = 0;
async function dcClient() {
  const c = new McpClient(DC_MCP, { 'X-API-Key': process.env.DATACOMMONS_API_KEY });
  await c.init();
  if (!TOOLS_CACHE || Date.now() - TOOLS_AT > 3600e3) {
    const r = await c.rpc('tools/list', {});
    TOOLS_CACHE = (r && r.tools) || []; TOOLS_AT = Date.now();
  }
  return { c, tools: TOOLS_CACHE };
}
function toolResultText(result) {
  if (!result) return '';
  const parts = (result.content || []).map((p) => (p.type === 'text' ? p.text : JSON.stringify(p))).join('\n');
  return (parts || JSON.stringify(result.structuredContent || result)).slice(0, 12000);
}

const SYSTEM = `You are the data assistant inside a sustainability ROI tool used by consultants and finance teams.
Answer the user's question about the site or company described in the context, using the Data Commons tools for public statistics (climate, weather, energy, demographics, economy).
Rules:
- Explain and cite. Never present a new value for any figure the tool calculated (emissions, savings, payback, expected loss). If the user wants a figure changed, say which input to change in the tool instead.
- Use tools for facts; do not state statistics from memory. If Data Commons has no data for something, say so in one short sentence and do not fill the gap from memory.
- Hazard ratings in the context come from the tool's FEMA National Risk Index screening; you may refer to them as "the FEMA screening in this tool".
- For each statistic, name its source and year as the tool results give them.
- Sources line: end with "Sources:" followed only by sources that appear in this conversation's tool results (or "FEMA National Risk Index screening in this tool" for context hazard ratings). Never add a source, dataset or URL from memory. Only include a URL if it appears verbatim in a tool result.
- Format: under 180 words, plain sentences. You may use **bold** for at most two key figures and a short "- " bullet list. No headings, no tables.`;

// Keep only URLs that appear in the tool results; collect the URLs the tools returned
const URL_RE = /https?:\/\/[^\s)\]"'<>,]+/g;
function trimUrl(u) { return u.replace(/[.;:]+$/, ''); }
function checkSources(answer, toolTexts) {
  const corpus = toolTexts.join('\n');
  const lc = corpus.toLowerCase();
  const returned = [...new Set((corpus.match(URL_RE) || []).map(trimUrl))].slice(0, 8);
  const known = (u) => {
    const t = trimUrl(u);
    let host = '';
    try { host = new URL(/^https?:/i.test(t) ? t : 'https://' + t).hostname.replace(/^www\./, '').toLowerCase(); } catch (e) {}
    return lc.includes(t.toLowerCase()) || (host && lc.includes(host));
  };
  let removed = 0;
  const kept = [];
  // 1) full links: keep (behind placeholders) only those the tools returned
  let text = answer.replace(URL_RE, (u) => { if (known(u)) { kept.push(u); return `\u0000${kept.length - 1}\u0000`; } removed++; return ''; });
  // 2) bare web addresses such as "hazards.fema.gov/nri/"
  text = text.replace(/\b(?:[a-z0-9-]+\.)+(?:gov|org|com|edu|net|int|io|earth)(?:\/[^\s)\]"'<>,;]*)?/gi, (u) => { if (known(u)) return u; removed++; return ''; });
  text = text.replace(/\u0000(\d+)\u0000/g, (m, i) => kept[+i]);
  text = text.replace(/\(\s*\)/g, '').replace(/[ \t]+\n/g, '\n').replace(/ {2,}/g, ' ').replace(/ ([;,.])/g, '$1')
    .replace(/\s+(?:via|at|from|see)(?=[;,.]|\s*$)/gim, ''); // words left stranded by a removed link
  return { answer: text.trim(), returned, removed };
}

async function claude(messages, tools) {
  const r = await timed('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: MODEL(), max_tokens: 1200, system: SYSTEM, messages, ...(tools && tools.length ? { tools } : {}) }),
  }, 60000);
  const j = await r.json();
  if (!r.ok) throw new Error((j && j.error && j.error.message) || `Claude HTTP ${r.status}`);
  return j;
}
function cleanContext(ctx) {
  // only small, non-sensitive fields reach the model
  const s = JSON.stringify(ctx || {});
  return s.length > 4000 ? s.slice(0, 4000) : s;
}

module.exports = function registerAiRoutes(app) {
  const express = require('express'); // routes are registered before the global JSON parser, so each POST parses its own body
  app.use('/ai', withCors);
  app.use('/travel', withCors);

  app.post('/ai/ask', express.json({ limit: '50kb' }), async (req, res) => {
    try {
      if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ ok: false, code: 'NO_KEY', error: 'AI is not configured on the server.' });
      const q = String((req.body && req.body.question) || '').trim().slice(0, 500);
      if (q.length < 4) return res.status(400).json({ ok: false, error: 'Ask a question.' });
      const ctx = cleanContext(req.body && req.body.context);
      const key = `ai:v2:${hash({ q, ctx, m: MODEL() })}`;
      const hit = await cacheGet(key); if (hit) return res.json({ ...hit, cached: true });

      let dc = null, tools = [], dcNote = null;
      if (process.env.DATACOMMONS_API_KEY) {
        try { dc = await dcClient(); tools = dc.tools.map((t) => ({ name: t.name, description: String(t.description || '').slice(0, 1000), input_schema: t.inputSchema || { type: 'object', properties: {} } })); }
        catch (e) { dcNote = 'Data Commons could not be reached: ' + e.message; }
      } else dcNote = 'Data Commons is not connected (no DATACOMMONS_API_KEY).';

      const messages = [{ role: 'user', content: `Context from the tool (JSON):\n${ctx}\n\n${dcNote ? `Note: ${dcNote} Answer only from the context and say that public data could not be checked.\n\n` : ''}Question: ${q}` }];
      let calls = 0, answer = '';const toolTexts = [];
      for (let turn = 0; turn < 8; turn++) {
        const resp = await claude(messages, tools);
        const uses = (resp.content || []).filter((b) => b.type === 'tool_use');
        answer = (resp.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
        if (resp.stop_reason !== 'tool_use' || !uses.length || !dc) break;
        messages.push({ role: 'assistant', content: resp.content });
        const results = [];
        for (const u of uses) {
          calls++;
          let text, isError = false;
          try { const r = await dc.c.rpc('tools/call', { name: u.name, arguments: u.input || {} }); text = toolResultText(r); isError = !!(r && r.isError); if (!isError) toolTexts.push(text); }
          catch (e) { text = 'Tool error: ' + e.message; isError = true; }
          results.push({ type: 'tool_result', tool_use_id: u.id, content: text, ...(isError ? { is_error: true } : {}) });
        }
        messages.push({ role: 'user', content: results });
      }
      if (!answer) answer = 'No answer was produced. Try rephrasing the question.';
      const chk = checkSources(answer, toolTexts); // v62: drop links the tools never returned
      const out = { ok: true, answer: chk.answer, sources: chk.returned, removedLinks: chk.removed, toolCalls: calls, dataCommons: !!dc, note: dcNote, model: MODEL() };
      if (dc) await cacheSet(key, out, TTL_7D);
      res.json({ ...out, cached: false });
    } catch (err) {
      console.error('[ai/ask]', err);
      res.status(500).json({ ok: false, error: err.name === 'AbortError' ? 'The AI request timed out.' : ('AI request failed: ' + err.message).slice(0, 200) });
    }
  });

  app.post('/travel/flights', express.json({ limit: '200kb' }), async (req, res) => {
    try {
      if (!process.env.TIM_API_KEY) return res.status(503).json({ ok: false, code: 'NO_KEY', error: 'Travel Impact Model is not configured on the server.' });
      const rows = Array.isArray(req.body && req.body.flights) ? req.body.flights.slice(0, 300) : [];
      const iata = (s) => String(s || '').trim().toUpperCase();
      const valid = rows.map((f) => ({ origin: iata(f.origin), destination: iata(f.destination), cabin: ['economy', 'premiumEconomy', 'business', 'first'].includes(f.cabin) ? f.cabin : 'economy', trips: Math.max(0, Math.min(100000, +f.trips || 0)), roundTrip: f.roundTrip !== false }))
        .filter((f) => /^[A-Z]{3}$/.test(f.origin) && /^[A-Z]{3}$/.test(f.destination) && f.origin !== f.destination);
      const markets = new Map();
      valid.forEach((f) => { markets.set(`${f.origin}-${f.destination}`, 1); if (f.roundTrip) markets.set(`${f.destination}-${f.origin}`, 1); });
      const per = {}, need = [];
      for (const m of markets.keys()) { const c = await cacheGet(`tim:v1:${m}`); if (c) per[m] = c; else need.push(m); }
      let modelVersion = null;
      for (let i = 0; i < need.length; i += 900) {
        const chunk = need.slice(i, i + 900);
        const r = await timed(`${TIM}?key=${encodeURIComponent(process.env.TIM_API_KEY)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ markets: chunk.map((m) => ({ origin: m.slice(0, 3), destination: m.slice(4) })) }) }, 30000);
        const j = await r.json().catch(() => null);
        if (!r.ok) return res.status(502).json({ ok: false, error: 'Travel Impact Model error: ' + ((j && j.error && j.error.message) || r.status) });
        if (j && j.modelVersion) modelVersion = j.modelVersion;
        for (const t of (j && j.typicalFlightEmissions) || []) {
          const m = `${t.market.origin}-${t.market.destination}`;
          per[m] = t.emissionsGramsPerPax || null;
          if (per[m]) await cacheSet(`tim:v1:${m}`, per[m], TTL_30D);
        }
      }
      const out = valid.map((f) => {
        const a = per[`${f.origin}-${f.destination}`], b = f.roundTrip ? per[`${f.destination}-${f.origin}`] : null;
        const g = (x) => (x && typeof x[f.cabin] === 'number' ? x[f.cabin] : null);
        const ga = g(a), gb = f.roundTrip ? g(b) : 0;
        const ok = ga !== null && (gb !== null);
        return { ...f, kgPerTrip: ok ? (ga + (gb || 0)) / 1000 : null, kgTotal: ok ? (ga + (gb || 0)) / 1000 * f.trips : null, found: ok };
      });
      res.json({ ok: true, flights: out, rejected: rows.length - valid.length, modelVersion, source: 'Google Travel Impact Model (typical flight emissions)' });
    } catch (err) {
      console.error('[travel/flights]', err);
      res.status(500).json({ ok: false, error: 'Flight emissions lookup failed.' });
    }
  });

  app.get('/ai/diag', async (req, res) => {
    const out = { ok: true, keys: { anthropic: !!process.env.ANTHROPIC_API_KEY, datacommons: !!process.env.DATACOMMONS_API_KEY, tim: !!process.env.TIM_API_KEY }, model: MODEL() };
    if (process.env.DATACOMMONS_API_KEY) {
      try { const d = await dcClient(); out.dataCommonsTools = d.tools.map((t) => t.name); } catch (e) { out.dataCommonsError = e.message.slice(0, 200); }
    }
    res.json(out);
  });
};
module.exports._test = { McpClient, toolResultText, checkSources };
