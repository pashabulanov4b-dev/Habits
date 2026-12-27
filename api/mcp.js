// Конектор для Claude: https://<сайт>/api/mcp/<ключ>
import { redis, keys } from './_lib/redis.js';
import { makeMcp, serveMcp } from './_lib/mcp.js';

const KEY_RE = /^[a-f0-9]{40}$/;
const stringify = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, JSON.stringify(v)]));
const handle = redis && makeMcp({
  tasks: async (uid) => (await redis.hgetall(keys.tasks(uid))) || {},
  putTasks: (uid, w) => redis.hset(keys.tasks(uid), stringify(w)),
  places: async (uid) => (await redis.hgetall(keys.places(uid))) || {},
  putPlaces: (uid, w) => redis.hset(keys.places(uid), stringify(w)),
  sleep: async (uid) => (await redis.hgetall(keys.sleep(uid))) || {}
});

const HUD_RE = /^https:\/\/holo-stina[a-z0-9-]*-pavlik2\.vercel\.app$/;   // Голо-стіна читає звідси розклад
function hudCors(req, res) { const o = req.headers && req.headers.origin; if (o && HUD_RE.test(o)) { res.setHeader('Access-Control-Allow-Origin', o); res.setHeader('Vary', 'Origin'); res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type'); } return req.method === 'OPTIONS' ? (res.status(204).end(), true) : false; }
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (hudCors(req, res)) return;
  if (!redis) return res.status(500).json({ error: 'no db' });
  const key = String(req.query.key || '');
  const uid = KEY_RE.test(key) ? await redis.get(keys.mcp(key)) : null;
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
  const r = await serveMcp({ method: req.method, body: body || {}, uid }, handle);
  for (const [k, v] of Object.entries(r.headers || {})) res.setHeader(k, v);
  if (r.json) return res.status(r.status).json(r.json);
  res.status(r.status).end(r.body || '');
}
