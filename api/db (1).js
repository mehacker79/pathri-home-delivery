// Shared database for Pathri Home Delivery (file name: api/db.js).
// Storage: Upstash Redis (Vercel -> Storage). Admin password: env ADMIN_PASSWORD (optional ADMIN_EMAIL).
const crypto = require('crypto');

const CATALOG = ['products', 'categories', 'shops', 'settings'];
const PRIVATE = ['orders', 'users', 'riders', 'transactions', 'tracking', 'settlements'];
const SHARED_SETTINGS = ['__offers__', '__payment_config__', '__referral_config__', '__support_config__', '__delivery_config__'];
const CLOSED = ['PICKED_UP', 'OUT_FOR_DELIVERY', 'REACHED_CUSTOMER', 'DELIVERED', 'CANCELLED'];

function env() {
  const e = process.env;
  const find = re => { const k = Object.keys(e).find(n => re.test(n) && e[n]); return k ? e[k].trim() : ''; };
  return {
    url: find(/(KV_REST_API_URL|UPSTASH_REDIS_REST_URL)$/),
    token: find(/(KV_REST_API_TOKEN|UPSTASH_REDIS_REST_TOKEN)$/),
    password: (e.ADMIN_PASSWORD || '').trim(),
    email: (e.ADMIN_EMAIL || '').trim().toLowerCase()
  };
}

async function redis(cfg, ...cmd) {
  const r = await fetch(cfg.url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + cfg.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd.map(String))
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.error) throw new Error(data.error || 'Database request failed (' + r.status + ')');
  return data.result;
}

const hgetall = async (db, key) => {
  const flat = (await db('HGETALL', key)) || [], out = {};
  for (let i = 0; i < flat.length; i += 2) out[flat[i]] = JSON.parse(flat[i + 1]);
  return out;
};
const hget = async (db, key, f) => { const v = await db('HGET', key, f); return v ? JSON.parse(v) : null; };

const mobileOf = v => String(v || '').replace(/\D/g, '').slice(-10);

/* ---------- login tokens ---------- */
const signKey = cfg => crypto.createHash('sha256').update('phd|' + cfg.password + '|' + cfg.token).digest();
function makeToken(cfg, role, id) {
  const body = Buffer.from(JSON.stringify({ r: role, id, exp: Date.now() + 30 * 864e5 })).toString('base64url');
  return body + '.' + crypto.createHmac('sha256', signKey(cfg)).update(body).digest('base64url');
}
function readToken(cfg, token) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) return null;
  const want = crypto.createHmac('sha256', signKey(cfg)).update(body).digest('base64url');
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  const p = JSON.parse(Buffer.from(body, 'base64url').toString());
  return p.exp > Date.now() ? p : null;
}

// same algorithm as the app (hashMpin)
function pinMatches(pin, u) {
  if (!u || !u.mpinHash || !u.mpinSalt) return false;
  if (u.mpinAlgorithm === 'WEAK-FALLBACK') {
    let h = 2166136261;
    const x = u.mpinSalt + ':' + pin;
    for (let i = 0; i < x.length; i++) { h ^= x.charCodeAt(i); h = Math.imul(h, 16777619); }
    return ('00000000' + (h >>> 0).toString(16)).slice(-8) === u.mpinHash;
  }
  const got = crypto.pbkdf2Sync(String(pin), Buffer.from(u.mpinSalt, 'hex'), 60000, 32, 'sha256').toString('hex');
  return got === u.mpinHash;
}

async function tooMany(db, key, max) {
  const n = await db('INCR', 'phd:rl:' + key);
  if (Number(n) === 1) await db('EXPIRE', 'phd:rl:' + key, 900);
  return Number(n) > max;
}

/* ---------- permissions ---------- */
const NOT_OPEN = ['DELIVERED', 'CANCELLED', 'PAYMENT_PENDING', 'PAYMENT_REJECTED', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'REACHED_CUSTOMER'];
// a paid order nobody has taken yet; every rider can see it until one accepts
const openFor = (o, id) => !!o && !o.riderId && !String(o.riderName || '').trim() && !NOT_OPEN.includes(o.status) && !(o.rejectedBy || []).includes(id);
const riderOwns = (o, id, name) => !!o && (o.riderId === id || (!o.riderId && name && String(o.riderName || '').trim().toLowerCase() === name));

async function riderName(db, id) {
  const r = await hget(db, 'phd:riders', id);
  return r && r.isActive !== false ? String(r.name || '').trim().toLowerCase() : null;
}

// returns null when allowed, otherwise the reason
async function denied(db, who, op, old, next, ctx) {
  const c = op.c, keys = op.keys || [];
  const touched = list => keys.some(k => list.includes(k) && JSON.stringify(old && old[k]) !== JSON.stringify(next && next[k]));
  if (who.r === 'admin') return null;
  if (!who.id) return 'Login required';
  if (op.del) return 'Only Admin can delete';
  if (who.r === 'rider') {
    if (c === 'orders') {
      if (!old) return 'Not your order';
      if (riderOwns(old, who.id, ctx.name)) return !touched(['id', 'customerId', 'riderId', 'customer', 'onlineAmount']) ? null : 'Not allowed';
      if (!openFor(old, who.id)) return 'Another rider already took this order.';
      const ch = keys.filter(k => JSON.stringify(old[k]) !== JSON.stringify(next[k]));
      if (ch.includes('riderId')) { // accepting
        const okKeys = ['riderId', 'riderName', 'riderStatus', 'status', 'claimedAt'];
        const statusOk = !ch.includes('status') || (old.status === 'PLACED' && next.status === 'CONFIRMED');
        return next.riderId === who.id && ch.every(k => okKeys.includes(k)) && statusOk ? null : 'Not allowed';
      }
      // rejecting: only add my own id to the rejected list
      const added = (next.rejectedBy || []).filter(x => !(old.rejectedBy || []).includes(x));
      return ch.every(k => ['rejectedBy', 'rejections'].includes(k)) && added.every(x => x === who.id) ? null : 'Not allowed';
    }
    if (c === 'riders') return op.id === who.id && old && !touched(['isActive', 'mobile', 'role']) ? null : 'Not allowed';
    if (c === 'tracking' || c === 'transactions') {
      const o = await hget(db, 'phd:orders', next.orderId);
      return riderOwns(o, who.id, ctx.name) && (!old || old.orderId === next.orderId) ? null : 'Not your order';
    }
    return 'Not allowed';
  }
  if (who.r === 'customer') {
    if (c === 'users') return op.id === who.id && old && !touched(['mobile', 'isBlocked', 'referralRewardsEarned']) ? null : 'Not allowed';
    if (c === 'orders') {
      if (!old) {
        if (next.customerId !== who.id || next.riderId || !['PLACED', 'PAYMENT_PENDING'].includes(next.status)) return 'Invalid order';
        if (next.freeCode) {
          const used = Object.values(await hgetall(db, 'phd:orders')).some(o => o.freeCode === next.freeCode && o.status !== 'CANCELLED');
          if (used) return 'This code is already used';
        }
        return null;
      }
      if (old.customerId !== who.id) return 'Not your order';
      if (touched(['customerId', 'riderId', 'riderName', 'items', 'total'])) return 'Not allowed';
      if (touched(['status']) && (next.status !== 'CANCELLED' || CLOSED.includes(old.status))) return 'Order can no longer be changed';
      return null;
    }
    if (c === 'transactions') {
      const o = await hget(db, 'phd:orders', next.orderId);
      return o && o.customerId === who.id && (!old || old.orderId === next.orderId) ? null : 'Not your order';
    }
    return 'Not allowed';
  }
  return 'Not allowed';
}

/* ---------- writing ---------- */
async function apply(db, who, ops) {
  const rejected = [], ctx = {};
  if (who.r === 'rider') { ctx.name = await riderName(db, who.id); if (ctx.name === null) return ops.map(o => ({ c: o.c, id: o.id, reason: 'Rider account disabled' })); }
  // orders first, so a transaction for a new order is checked after the order exists
  ops.sort((a, b) => (a.c === 'orders' ? 0 : 1) - (b.c === 'orders' ? 0 : 1));
  for (const op of ops.slice(0, 400)) {
    const { c, id } = op;
    const cat = CATALOG.includes(c);
    if (c === 'tracking' && op.del) continue; // only the latest point per order is kept
    if (!id || (!cat && !PRIVATE.includes(c)) || (c === 'settings' && !SHARED_SETTINGS.includes(id))) continue;
    const key = cat ? 'phd:cat' : 'phd:' + c;
    const field = cat ? c + '|' + id : c === 'tracking' ? String((op.full && op.full.orderId) || id) : id;
    let old = await hget(db, key, field);
    if (old && old._del) old = null;
    let next = null;
    if (!op.del) {
      if (!op.full || typeof op.full !== 'object') continue;
      if (old && c !== 'tracking') {
        next = { ...old };
        for (const k of op.keys || []) { if (k in op.full) next[k] = op.full[k]; else delete next[k]; }
      } else next = { ...op.full };
      next.id = id;
    }
    const why = await denied(db, who, op, c === 'tracking' && old && old.id !== id ? null : old, next, ctx);
    if (why) { rejected.push({ c, id, reason: why }); continue; }
    if (c === 'users' && next && (!old || old.mobile !== next.mobile)) {
      const taken = await hget(db, 'phd:users', id);
      const owner = await db('HGET', 'phd:mob', mobileOf(next.mobile));
      if (!taken && owner && owner !== id) { rejected.push({ c, id, reason: 'An account already exists for this mobile' }); continue; }
      await db('HSET', 'phd:mob', mobileOf(next.mobile), id);
    }
    if (c === 'users' && op.del && old) await db('HDEL', 'phd:mob', mobileOf(old.mobile));
    const seq = await db('INCR', 'phd:seq');
    if (cat) {
      await db('HSET', key, field, JSON.stringify(next || { id, _del: 1 }));
      await db('ZADD', 'phd:catz', seq, field);
    } else if (next) await db('HSET', key, field, JSON.stringify(next));
    else await db('HDEL', key, field);
  }
  return rejected;
}

/* ---------- reading ---------- */
async function catalogSince(db, who, since) {
  const fields = (await db('ZRANGEBYSCORE', 'phd:catz', '(' + since, '+inf')) || [];
  const out = [];
  for (let i = 0; i < fields.length; i += 100) {
    const part = fields.slice(i, i + 100);
    const values = await db('HMGET', 'phd:cat', ...part);
    part.forEach((f, n) => {
      if (!values[n]) return;
      const at = f.indexOf('|'), c = f.slice(0, at), id = f.slice(at + 1);
      let d = JSON.parse(values[n]);
      if (d._del) d = null;
      else if (c === 'settings' && id === '__offers__' && who.r !== 'admin') d = { ...d, codes: [] }; // free-order codes stay secret
      out.push({ c, id, d });
    });
  }
  return out;
}

async function privateSnapshot(db, who) {
  if (!who.id && who.r !== 'admin') return null;
  const all = async c => Object.values(await hgetall(db, 'phd:' + c));
  if (who.r === 'admin') {
    const out = {};
    for (const c of PRIVATE) out[c] = await all(c);
    return out;
  }
  const orders = await all('orders');
  if (who.r === 'rider') {
    const name = await riderName(db, who.id);
    if (name === null) throw Object.assign(new Error('Rider account disabled. Ask Admin.'), { code: 401 });
    const mine = orders.filter(o => riderOwns(o, who.id, name)), ids = new Set(mine.map(o => o.id));
    return {
      orders: mine.concat(orders.filter(o => openFor(o, who.id))),
      riders: [await hget(db, 'phd:riders', who.id)].filter(Boolean),
      transactions: (await all('transactions')).filter(t => ids.has(t.orderId)),
      tracking: (await all('tracking')).filter(t => ids.has(t.orderId))
    };
  }
  const me = await hget(db, 'phd:users', who.id);
  if (!me) throw Object.assign(new Error('Account not found. Please log in again.'), { code: 401 });
  const mine = orders.filter(o => o.customerId === who.id), ids = new Set(mine.map(o => o.id));
  const riderIds = new Set(mine.map(o => o.riderId).filter(Boolean));
  return {
    users: [me],
    orders: mine,
    transactions: (await all('transactions')).filter(t => ids.has(t.orderId)),
    tracking: (await all('tracking')).filter(t => ids.has(t.orderId)),
    riders: (await all('riders')).filter(r => riderIds.has(r.id))
      .map(r => ({ id: r.id, name: r.name, mobile: r.mobile, isActive: r.isActive, isOnline: r.isOnline, gpsSharing: r.gpsSharing }))
  };
}

/* ---------- actions ---------- */
async function handle(cfg, db, body, ip) {
  const action = body.action;
  if (action === 'login') {
    if (body.role === 'admin') {
      if (await tooMany(db, 'admin:' + ip, 10)) return [429, { error: 'Too many attempts. Try again after 15 minutes.' }];
      const email = String(body.email || '').trim().toLowerCase();
      const a = crypto.createHash('sha256').update(String(body.password || '').trim()).digest();
      const b = crypto.createHash('sha256').update(cfg.password).digest();
      if (!crypto.timingSafeEqual(a, b) || (cfg.email && email !== cfg.email)) return [401, { error: 'Email or password is incorrect.' }];
      await db('DEL', 'phd:rl:admin:' + ip);
      return [200, { token: makeToken(cfg, 'admin', 'admin'), id: 'admin', fresh: !Number(await db('GET', 'phd:seq')) }];
    }
    const mobile = mobileOf(body.mobile), rider = body.role === 'rider';
    if (await tooMany(db, mobile, 8)) return [429, { error: 'Too many attempts. Try again after 15 minutes.' }];
    let u = null;
    if (rider) u = Object.values(await hgetall(db, 'phd:riders')).find(r => mobileOf(r.mobile) === mobile) || null;
    else { const id = await db('HGET', 'phd:mob', mobile); u = id ? await hget(db, 'phd:users', id) : null; }
    if (rider && u && u.isActive === false) return [401, { error: 'This rider account is disabled. Ask Admin to enable it.' }];
    if (u && u.mustResetMPIN) return [401, { error: 'Use Forgot PIN to set a new PIN.' }];
    if (!u || !pinMatches(body.pin, u)) return [401, { error: 'Mobile number or PIN is incorrect.' }];
    await db('DEL', 'phd:rl:' + mobile);
    return [200, { token: makeToken(cfg, rider ? 'rider' : 'customer', u.id), id: u.id }];
  }

  if (action === 'check') {
    if (await tooMany(db, 'check:' + ip, 60)) return [429, { error: 'Too many attempts. Try again later.' }];
    const out = {};
    if (body.mobile) {
      const id = await db('HGET', 'phd:mob', mobileOf(body.mobile));
      const u = id ? await hget(db, 'phd:users', id) : null;
      out.exists = !!u;
      out.mustReset = !!(u && u.mustResetMPIN);
    }
    const code = String(body.code || '').trim().toUpperCase();
    if (code) {
      const offers = await hget(db, 'phd:cat', 'settings|__offers__');
      out.freeCode = ((offers && offers.codes) || []).find(x => x.code === code) || null;
      if (out.freeCode) out.used = Object.values(await hgetall(db, 'phd:orders')).some(o => o.freeCode === code && o.status !== 'CANCELLED');
      const u = Object.values(await hgetall(db, 'phd:users')).find(x => String(x.referralCode || '').toUpperCase() === code);
      out.referrer = u ? { id: u.id, referralCode: u.referralCode, name: String(u.name || '').split(' ')[0] } : null;
    }
    return [200, out];
  }

  if (action === 'signup') {
    if (await tooMany(db, 'signup:' + ip, 20)) return [429, { error: 'Too many attempts. Try again later.' }];
    const u = body.record, mobile = mobileOf(u && u.mobile);
    if (!u || !u.id || mobile.length !== 10 || !u.mpinHash) return [400, { error: 'Incomplete details.' }];
    if (await hget(db, 'phd:users', u.id)) return [409, { error: 'Please try again.' }];
    if (!Number(await db('HSETNX', 'phd:mob', mobile, u.id))) return [409, { error: 'An account already exists for this mobile.' }];
    const clean = { ...u, referralRewardsAvailable: 0, referralRewardsEarned: 0, cancellationDues: 0 };
    delete clean.membership; delete clean.membershipRequest; delete clean.membershipHistory;
    await db('HSET', 'phd:users', u.id, JSON.stringify(clean));
    await db('INCR', 'phd:seq');
    return [200, { token: makeToken(cfg, 'customer', u.id), id: u.id }];
  }

  if (action === 'resetPin') {
    // only works after Admin has pressed "Reset MPIN" for this customer
    const mobile = mobileOf(body.mobile);
    if (await tooMany(db, 'reset:' + mobile, 5)) return [429, { error: 'Too many attempts. Try again later.' }];
    const id = await db('HGET', 'phd:mob', mobile);
    const u = id ? await hget(db, 'phd:users', id) : null;
    if (!u || !u.mustResetMPIN) return [403, { error: 'First ask Admin to reset your PIN.' }];
    const p = body.pin || {};
    Object.assign(u, { mpinSalt: p.salt, mpinHash: p.hash, mpinIterations: p.iterations, mpinAlgorithm: p.algorithm, mustResetMPIN: false });
    await db('HSET', 'phd:users', id, JSON.stringify(u));
    await db('INCR', 'phd:seq');
    return [200, { ok: true }];
  }

  if (action === 'sync') {
    let who = { r: 'guest', id: '' };
    if (body.token) {
      who = readToken(cfg, body.token);
      if (!who) return [401, { error: 'Session expired. Please log in again.' }];
    }
    const since = Math.max(0, Number(body.since) || 0);
    const ops = Array.isArray(body.ops) ? body.ops : [];
    const rejected = ops.length ? await apply(db, who, ops) : [];
    const seq = Number(await db('GET', 'phd:seq')) || 0;
    if (seq === since && !ops.length && !body.full) return [200, { seq, same: true }];
    const catalog = await catalogSince(db, who, seq < since ? 0 : since);
    // send back the server copy of rejected catalog records so the app can undo them
    for (const r of rejected.filter(r => CATALOG.includes(r.c))) {
      const d = await hget(db, 'phd:cat', r.c + '|' + r.id);
      if (d && !catalog.some(x => x.c === r.c && x.id === r.id)) catalog.push({ c: r.c, id: r.id, d: d._del ? null : d });
    }
    return [200, { seq, catalog, private: await privateSnapshot(db, who), rejected }];
  }

  return [400, { error: 'Unknown action' }];
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const cfg = env();
  const missing = [];
  if (!cfg.url || !cfg.token) missing.push('database');
  if (!cfg.password) missing.push('ADMIN_PASSWORD');
  if (req.method === 'GET') return res.status(200).json({ ready: !missing.length, missing });
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (missing.length) return res.status(503).json({ error: 'Database is not set up yet: ' + missing.join(', '), missing });
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const ip = String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim() || 'x';
    const [code, data] = await handle(cfg, (...c) => redis(cfg, ...c), body, ip);
    res.status(code).json(data);
  } catch (e) {
    res.status(e.code === 401 ? 401 : 502).json({ error: e.message || 'Database error' });
  }
};
