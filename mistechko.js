// Cloud saves for «Затишне містечко» (the Godot web game on mistechko.<domain>).
// A child remembers a code of 4 pictures out of 16; the code is the only key, so lookups of
// unknown codes and new saves are rate-limited per IP to make guessing impractical.
//
//   POST /api/mistechko/saves          {data}  -> 201 {code}
//   PUT  /api/mistechko/saves/<code>   {data}  -> 200 {ok}
//   GET  /api/mistechko/saves/<code>           -> 200 {data, updated}
import crypto from 'node:crypto';
import * as db from './db.js';

export const PICS = 16;
export const CODE_LEN = 4;
export const MAX_BODY = 450 * 1024; // nginx in front allows 512k
const CODE_RE = new RegExp(`^(?:(?:1[0-5]|[0-9])-){${CODE_LEN - 1}}(?:1[0-5]|[0-9])$`);
const MISSES_PER_WINDOW = 15;
const CREATES_PER_WINDOW = 10;
const WINDOW_MS = 10 * 60 * 1000;

const counters = new Map(); // `${kind}:${ip}` -> {n, since}
function bump(kind, ip, max) {
  const key = `${kind}:${ip}`;
  const now = Date.now();
  const c = counters.get(key) || { n: 0, since: now };
  if (now - c.since > WINDOW_MS) {
    c.n = 0;
    c.since = now;
  }
  c.n++;
  counters.set(key, c);
  if (counters.size > 50000) counters.clear();
  return c.n > max;
}
const over = (kind, ip, max) => {
  const c = counters.get(`${kind}:${ip}`);
  return !!c && Date.now() - c.since <= WINDOW_MS && c.n >= max;
};

export function resetLimits() {
  counters.clear();
}

/** CORS: the game's own subdomain next to this server (mistechko.<parent>), extra origins from
 *  MISTECHKO_ORIGINS, and localhost for development. */
export function allowedOrigin(req) {
  const origin = String(req.headers.origin || '');
  if (!origin) return null;
  let u;
  try {
    u = new URL(origin);
  } catch {
    return null;
  }
  const extra = String(process.env.MISTECHKO_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (extra.includes(origin)) return origin;
  if ((u.hostname === 'localhost' || u.hostname === '127.0.0.1') && (u.protocol === 'http:' || u.protocol === 'https:')) return origin;
  const host = String(req.headers.host || '').split(':')[0].toLowerCase();
  const parent = host.split('.').slice(1).join('.');
  if (u.protocol === 'https:' && parent.includes('.') && u.hostname === `mistechko.${parent}`) return origin;
  return null;
}

function send(res, origin, code, body) {
  const h = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Vary: 'Origin' };
  if (origin) h['Access-Control-Allow-Origin'] = origin;
  res.writeHead(code, h);
  res.end(body === undefined ? '' : JSON.stringify(body));
}

function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let chunks = [];
    req.on('data', (c) => {
      size += c.length;
      // Over the limit: drop what we have and keep draining, so the
      // client still gets a clean 413 instead of a reset socket.
      if (size > limit) chunks = null;
      else if (chunks) chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks) return reject(new Error('tooLarge'));
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('badJson'));
      }
    });
    req.on('error', reject);
  });
}

/** Keeps only the fields the game writes. */
export function cleanBundle(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
  const out = {
    v: 1,
    name: String(d.name || '').slice(0, 20),
    look: d.look && typeof d.look === 'object' && !Array.isArray(d.look) ? d.look : {},
    house: d.house && typeof d.house === 'object' && !Array.isArray(d.house) ? d.house : {},
    walls: {},
  };
  if (d.walls && typeof d.walls === 'object') {
    for (const [k, v] of Object.entries(d.walls).slice(0, 12)) {
      if (/^[a-z][a-z0-9_]{0,30}(\.meta)?$/.test(k) && typeof v === 'string') out.walls[k] = v;
    }
  }
  return out;
}

function newCode() {
  const parts = [];
  for (let i = 0; i < CODE_LEN; i++) parts.push(crypto.randomInt(PICS));
  return parts.join('-');
}

/** Returns true if the request was handled. */
export async function handle(req, res, p, ip) {
  if (!p.startsWith('/api/mistechko/')) return false;
  const origin = allowedOrigin(req);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...(origin ? { 'Access-Control-Allow-Origin': origin } : {}),
      'Access-Control-Allow-Methods': 'GET, POST, PUT',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    });
    res.end();
    return true;
  }
  try {
    if (p === '/api/mistechko/saves' && req.method === 'POST') {
      if (bump('create', ip, CREATES_PER_WINDOW)) return send(res, origin, 429, { error: 'tooMany' }), true;
      const data = cleanBundle((await readJson(req, MAX_BODY)).data);
      if (!data) return send(res, origin, 400, { error: 'badData' }), true;
      for (let attempt = 0; attempt < 50; attempt++) {
        const code = newCode();
        if (db.insertMistechkoSave(code, data)) return send(res, origin, 201, { code }), true;
      }
      return send(res, origin, 503, { error: 'full' }), true;
    }
    const m = p.match(/^\/api\/mistechko\/saves\/([0-9-]+)$/);
    if (m && (req.method === 'GET' || req.method === 'PUT')) {
      const code = m[1];
      if (over('miss', ip, MISSES_PER_WINDOW)) return send(res, origin, 429, { error: 'tooMany' }), true;
      if (!CODE_RE.test(code)) {
        bump('miss', ip, MISSES_PER_WINDOW);
        return send(res, origin, 404, { error: 'notFound' }), true;
      }
      if (req.method === 'GET') {
        const s = db.getMistechkoSave(code);
        if (!s) {
          bump('miss', ip, MISSES_PER_WINDOW);
          return send(res, origin, 404, { error: 'notFound' }), true;
        }
        return send(res, origin, 200, s), true;
      }
      const data = cleanBundle((await readJson(req, MAX_BODY)).data);
      if (!data) return send(res, origin, 400, { error: 'badData' }), true;
      if (!db.updateMistechkoSave(code, data)) {
        bump('miss', ip, MISSES_PER_WINDOW);
        return send(res, origin, 404, { error: 'notFound' }), true;
      }
      return send(res, origin, 200, { ok: true }), true;
    }
    return send(res, origin, 404, { error: 'notFound' }), true;
  } catch (e) {
    const tooLarge = e.message === 'tooLarge';
    if (!res.headersSent) send(res, origin, tooLarge ? 413 : 400, { error: tooLarge ? 'tooLarge' : 'badJson' });
    return true;
  }
}
