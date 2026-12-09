// Видає (або оновлює) секретну адресу конектора для Claude. Старий ключ перестає працювати.
import { randomBytes } from 'node:crypto';
import { redis, keys, noDb } from './_lib/redis.js';
import { USER_RE } from './_lib/merge.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!redis) return noDb(res);
  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const uid = body.userId;
  if (!USER_RE.test(uid || '')) return res.status(400).json({ error: 'bad userId' });
  const old = await redis.get(keys.mcpOf(uid));
  if (body.revoke) {
    if (old) await redis.del(keys.mcp(old));
    await redis.del(keys.mcpOf(uid));
    return res.status(200).json({ ok: true });
  }
  if (old && !body.renew) return res.status(200).json({ key: old });
  const key = randomBytes(20).toString('hex');
  if (old) await redis.del(keys.mcp(old));
  await redis.set(keys.mcp(key), uid);
  await redis.set(keys.mcpOf(uid), key);
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ key });
}
