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
    email: (e.ADMIN_EMAIL || '').trim().toLowerCase(),
    brevoKey: (e.BREVO_API_KEY || '').trim(),
    sender: (e.BREVO_SENDER_EMAIL || '').trim(),
    senderName: (e.BREVO_SENDER_NAME || 'Pathri Home Delivery').trim(),
    brevoUrl: (e.BREVO_API_URL || 'https://api.brevo.com/v3/smtp/email').trim()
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
const emailOf = v => String(v || '').trim().toLowerCase();
const validEmail = v => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v) && v.length <= 120;
const maskEmail = e => { const [a, b] = e.split('@'); return a.slice(0, 1) + '***' + (a.length > 1 ? a.slice(-1) : '') + '@' + b; };

// customer lookup by mobile (10 digits) or email
async function findUser(db, ident) {
  const raw = String(ident || '').trim();
  let id = null;
  if (raw.includes('@')) {
    const em = emailOf(raw);
    id = await db('HGET', 'phd:em', em);
    if (!id) { // accounts made before email login existed
      const hit = Object.values(await hgetall(db, 'phd:users')).find(x => emailOf(x.email) === em);
      id = hit ? hit.id : null;
    }
  } else id = await db('HGET', 'phd:mob', mobileOf(raw));
  return id ? await hget(db, 'phd:users', id) : null;
}

/* ---------- email OTP (Brevo) ---------- */
async function sendMail(cfg, to, subject, html) {
  if (!cfg.brevoKey || !cfg.sender) throw Object.assign(new Error('Email service is not set up yet.'), { code: 503 });
  const r = await fetch(cfg.brevoUrl, {
    method: 'POST',
    headers: { 'api-key': cfg.brevoKey, 'Content-Type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ sender: { email: cfg.sender, name: cfg.senderName }, to: [{ email: to }], subject, htmlContent: html })
  });
  if (!r.ok) {
    let why = '';
    try { why = (await r.text()).slice(0, 300); } catch (_) {}
    console.error('Brevo send failed', r.status, why);
    throw Object.assign(new Error('Could not send the email (code ' + r.status + '). Please try again in a minute.'), { code: 502 });
  }
}
const otpHash = (cfg, purpose, email, code) => crypto.createHmac('sha256', signKey(cfg)).update('otp|' + purpose + '|' + email + '|' + code).digest('hex');

async function otpSend(cfg, db, purpose, email, ip) {
  if (await tooMany(db, 'otpip:' + ip, 30)) return [429, { error: 'Too many attempts. Try again later.' }];
  if (await db('GET', 'phd:otplock:' + purpose + ':' + email)) return [429, { error: otpLockedMsg(await db('TTL', 'phd:otplock:' + purpose + ':' + email)) }];
  if (await tooMany(db, 'otpem:' + email, 6)) return [429, { error: 'Too many OTP requests. Try again after 15 minutes.' }];
  if (!Number(await db('SETNX', 'phd:otpcd:' + email, '1'))) return [429, { error: 'Please wait a minute before asking for another OTP.' }];
  await db('EXPIRE', 'phd:otpcd:' + email, 45);
  const code = String(crypto.randomInt(100000, 1000000));
  try {
    await sendMail(cfg, email, 'Your Pathri Home Delivery code: ' + code,
      '<div style="font-family:Arial,sans-serif;max-width:420px"><h2 style="color:#1f6b3a">Pathri Home Delivery</h2>' +
      '<p>Your one-time code is</p><p style="font-size:32px;letter-spacing:6px;font-weight:700">' + code + '</p>' +
      '<p>It works for 10 minutes. Do not share it with anyone, even if they say they are from Pathri Home Delivery.</p>' +
      '<p style="color:#777;font-size:12px">If you did not ask for this, ignore this email.</p></div>');
  } catch (e) { await db('DEL', 'phd:otpcd:' + email); return [e.code || 502, { error: e.message }]; }
  await db('SET', 'phd:otp:' + purpose + ':' + email, JSON.stringify({ h: otpHash(cfg, purpose, email, code), tries: 0 }), 'EX', '600');
  return [200, { sent: true, to: maskEmail(email) }];
}
function otpLockedMsg(ttl) { const m = Math.max(1, Math.ceil(Number(ttl) / 60)); return 'Too many wrong OTP attempts. Try again after ' + m + ' minute' + (m > 1 ? 's' : '') + '.'; }
// null when the code is right (and used up), otherwise the message to show
async function otpCheck(cfg, db, purpose, email, code) {
  const key = 'phd:otp:' + purpose + ':' + email;
  const lockKey = 'phd:otplock:' + purpose + ':' + email;
  if (await db('GET', lockKey)) return otpLockedMsg(await db('TTL', lockKey));
  const raw = await db('GET', key);
  if (!raw) return 'OTP expired or not requested. Please request a new OTP.';
  const d = JSON.parse(raw);
  if (d.tries >= 5) { await db('DEL', key); await db('SET', lockKey, '1', 'EX', 900); return otpLockedMsg(900); }
  const a = Buffer.from(otpHash(cfg, purpose, email, String(code || '').trim())), b = Buffer.from(d.h);
  if (!crypto.timingSafeEqual(a, b)) {
    d.tries++;
    if (d.tries >= 5) { await db('DEL', key); await db('SET', lockKey, '1', 'EX', 900); return 'Too many wrong OTP attempts. Locked for 15 minutes.'; }
    await db('SET', key, JSON.stringify(d), 'KEEPTTL');
    return 'OTP is incorrect. ' + (5 - d.tries) + ' attempt' + (5 - d.tries > 1 ? 's' : '') + ' left.';
  }
  await db('DEL', key);
  return null;
}

/* ---------- login tokens ---------- */
const signKey = cfg => crypto.createHash('sha256').update('phd|' + cfg.password + '|' + cfg.token).digest();
function makeToken(cfg, role, id, v) {
  const body = Buffer.from(JSON.stringify({ r: role, id, v: v === undefined ? undefined : String(v), exp: Date.now() + 30 * 864e5 })).toString('base64url');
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

// a customer's old sessions stop working once their PIN was reset with an email OTP
async function sessionOk(db, who) {
  if (who.r !== 'customer') return true;
  const u = await hget(db, 'phd:users', who.id);
  return !!u && String(u.pinResetAt || 0) === String(who.v === undefined ? 0 : who.v);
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
        if (old.shopApproval && old.shopApproval.status !== 'APPROVED' && old.shopApproval.status !== 'NOT_REQUIRED') return 'Shop is not approved yet';
        const okKeys = ['riderId', 'riderName', 'riderStatus', 'status', 'claimedAt', 'itemApproval'];
        if (ch.includes('itemApproval')) { const ia = next.itemApproval || {}; if (!old.itemApproval || old.itemApproval.status !== 'PENDING' || ia.status !== 'APPROVED' || ia.byId !== who.id || Object.keys(ia).some(k => !['status', 'by', 'byId', 'at'].includes(k))) return 'Not allowed'; }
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
    if (c === 'users') return op.id === who.id && old && !touched(['mobile', 'email', 'isBlocked', 'pinResetAt', 'referralRewardsEarned']) ? null : 'Not allowed';
    if (c === 'orders') {
      if (!old) {
        if (next.customerId !== who.id || next.riderId || !['PLACED', 'PAYMENT_PENDING'].includes(next.status)) return 'Invalid order';
        const sa = next.shopApproval && next.shopApproval.status, ia = next.itemApproval && next.itemApproval.status;
        if (next.shopSelectionMode === 'known-shop' && sa !== 'PENDING') return 'Shop needs approval';
        if (sa && !['PENDING', 'NOT_REQUIRED'].includes(sa)) return 'Invalid order';
        if (ia && !['PENDING', 'NOT_REQUIRED'].includes(ia)) return 'Invalid order';
        if (next.freeCode) {
          const used = Object.values(await hgetall(db, 'phd:orders')).some(o => o.freeCode === next.freeCode && o.status !== 'CANCELLED');
          if (used) return 'This code is already used';
        }
        return null;
      }
      if (old.customerId !== who.id) return 'Not your order';
      if (touched(['customerId', 'riderId', 'riderName', 'items', 'total', 'shopApproval', 'itemApproval', 'fees', 'shop', 'shopSelectionMode'])) return 'Not allowed';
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
    if (c === 'users' && next && emailOf(next.email) && (!old || emailOf(old.email) !== emailOf(next.email))) {
      const em = emailOf(next.email), owner = await db('HGET', 'phd:em', em);
      if (owner && owner !== id) { rejected.push({ c, id, reason: 'An account already exists for this email' }); continue; }
      if (old && emailOf(old.email)) await db('HDEL', 'phd:em', emailOf(old.email));
      await db('HSET', 'phd:em', em, id);
    }
    if (c === 'users' && op.del && old) { await db('HDEL', 'phd:mob', mobileOf(old.mobile)); if (emailOf(old.email)) await db('HDEL', 'phd:em', emailOf(old.email)); }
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
    const rider = body.role === 'rider', ident = String(body.id || body.mobile || '').trim();
    const mobile = ident.includes('@') && !rider ? emailOf(ident) : mobileOf(ident);
    if (await tooMany(db, mobile, 8)) return [429, { error: 'Too many attempts. Try again after 15 minutes.' }];
    let u = null;
    if (rider) u = Object.values(await hgetall(db, 'phd:riders')).find(r => mobileOf(r.mobile) === mobile) || null;
    else u = await findUser(db, ident);
    if (rider && u && u.isActive === false) return [401, { error: 'This rider account is disabled. Ask Admin to enable it.' }];
    if (u && u.mustResetMPIN) return [401, { error: 'Use Forgot PIN to set a new PIN.' }];
    const lk = 'phd:lk:' + (rider ? 'r:' : 'c:') + mobile;
    if (Number(await db('GET', lk) || 0) >= 5) {
      const mins = Math.max(1, Math.ceil(Number(await db('TTL', lk)) / 60));
      return [429, { error: 'Too many wrong PIN attempts. Locked for ' + mins + ' more minute' + (mins > 1 ? 's' : '') + '. Use Forgot PIN to reset it.', locked: true }];
    }
    if (!u || !pinMatches(body.pin, u)) {
      const n = Number(await db('INCR', lk));
      if (n === 1) await db('EXPIRE', lk, 900);
      if (n >= 5) { await db('EXPIRE', lk, 900); return [429, { error: 'Too many wrong PIN attempts. Locked for 15 minutes. Use Forgot PIN to reset it.', locked: true, justLocked: true }]; }
      return [401, { error: (rider ? 'Mobile number' : 'Mobile number / email') + ' or PIN is incorrect. ' + (5 - n) + ' attempt' + (5 - n > 1 ? 's' : '') + ' left.' }];
    }
    await db('DEL', lk);
    await db('DEL', 'phd:rl:' + mobile);
    return [200, { token: makeToken(cfg, rider ? 'rider' : 'customer', u.id, rider ? undefined : (u.pinResetAt || 0)), id: u.id }];
  }

  if (action === 'check') {
    if (await tooMany(db, 'check:' + ip, 60)) return [429, { error: 'Too many attempts. Try again later.' }];
    const out = {};
    if (body.mobile || body.ident) {
      const u = await findUser(db, body.ident || body.mobile);
      out.exists = !!u;
      out.mustReset = !!(u && u.mustResetMPIN);
      out.hasEmail = !!(u && validEmail(emailOf(u.email)));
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

  if (action === 'otpSend') {
    const purpose = body.purpose === 'reset' ? 'reset' : 'signup';
    if (!cfg.brevoKey || !cfg.sender) return [503, { error: 'Email service is not set up yet. Please contact the shop.' }];
    if (purpose === 'signup') {
      const email = emailOf(body.email), mobile = mobileOf(body.mobile);
      if (!validEmail(email)) return [400, { error: 'Enter a valid email address.' }];
      if (mobile.length === 10 && await db('HGET', 'phd:mob', mobile)) return [409, { error: 'An account already exists for this mobile. Please log in.' }];
      if (await findUser(db, email)) return [409, { error: 'An account already exists for this email. Please log in.' }];
      return otpSend(cfg, db, 'signup', email, ip);
    }
    const u = await findUser(db, body.ident);
    if (!u) return [404, { error: 'No account found. Please sign up.' }];
    const email = emailOf(u.email);
    if (!validEmail(email)) return [403, { error: 'No email saved on this account. Ask Admin to reset your PIN.' }];
    return otpSend(cfg, db, 'reset', email, ip);
  }

  if (action === 'signup') {
    if (await tooMany(db, 'signup:' + ip, 20)) return [429, { error: 'Too many attempts. Try again later.' }];
    const u = body.record, mobile = mobileOf(u && u.mobile), email = emailOf(u && u.email);
    if (!u || !u.id || mobile.length !== 10 || !u.mpinHash) return [400, { error: 'Incomplete details.' }];
    if (!validEmail(email)) return [400, { error: 'Enter a valid email address.' }];
    if (String(u.name || '').trim().length < 2 || String(u.address || '').trim().length < 5 || !String(u.landmark || '').trim()) return [400, { error: 'Name, address and landmark are required.' }];
    if (await hget(db, 'phd:users', u.id)) return [409, { error: 'Please try again.' }];
    if (await db('HGET', 'phd:mob', mobile)) return [409, { error: 'An account already exists for this mobile.' }];
    if (await findUser(db, email)) return [409, { error: 'An account already exists for this email.' }];
    const bad = await otpCheck(cfg, db, 'signup', email, body.otp);
    if (bad) return [400, { error: bad }];
    if (!Number(await db('HSETNX', 'phd:mob', mobile, u.id))) return [409, { error: 'An account already exists for this mobile.' }];
    if (!Number(await db('HSETNX', 'phd:em', email, u.id))) { await db('HDEL', 'phd:mob', mobile); return [409, { error: 'An account already exists for this email.' }]; }
    const clean = { ...u, email, emailVerifiedAt: new Date().toISOString(), referralRewardsAvailable: 0, referralRewardsEarned: 0, cancellationDues: 0 };
    delete clean.membership; delete clean.membershipRequest; delete clean.membershipHistory;
    await db('HSET', 'phd:users', u.id, JSON.stringify(clean));
    await db('INCR', 'phd:seq');
    return [200, { token: makeToken(cfg, 'customer', u.id, 0), id: u.id }];
  }

  if (action === 'resetPin') {
    const ident = String(body.ident || body.mobile || '').trim();
    if (await tooMany(db, 'reset:' + ident.toLowerCase(), 8)) return [429, { error: 'Too many attempts. Try again later.' }];
    const u = await findUser(db, ident);
    const p = body.pin || {};
    if (!u) return [404, { error: 'No account found.' }];
    if (!p.salt || !p.hash) return [400, { error: 'Incomplete details.' }];
    if (body.otp) {
      const email = emailOf(u.email);
      if (!validEmail(email)) return [403, { error: 'No email saved on this account. Ask Admin to reset your PIN.' }];
      const bad = await otpCheck(cfg, db, 'reset', email, body.otp);
      if (bad) return [400, { error: bad }];
    } else if (!u.mustResetMPIN) return [403, { error: 'Verify the OTP sent to your email first.' }];
    await db('DEL', 'phd:lk:c:' + mobileOf(u.mobile));
    Object.assign(u, { mpinSalt: p.salt, mpinHash: p.hash, mpinIterations: p.iterations, mpinAlgorithm: p.algorithm, mustResetMPIN: false, failedAttempts: 0, lockedUntil: null, pinResetAt: Date.now() });
    await db('HSET', 'phd:users', u.id, JSON.stringify(u));
    await db('INCR', 'phd:seq');
    await db('DEL', 'phd:rl:' + (ident.includes('@') ? emailOf(ident) : mobileOf(ident)));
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
    if (ops.length && !(await sessionOk(db, who))) return [401, { error: 'Your PIN was changed. Please log in again.' }];
    const rejected = ops.length ? await apply(db, who, ops) : [];
    const seq = Number(await db('GET', 'phd:seq')) || 0;
    if (seq === since && !ops.length && !body.full) return [200, { seq, same: true }];
    if (!ops.length && !(await sessionOk(db, who))) return [401, { error: 'Your PIN was changed. Please log in again.' }];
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
  if (req.method === 'GET') return res.status(200).json({ ready: !missing.length, missing, email: !!(cfg.brevoKey && cfg.sender) });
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
