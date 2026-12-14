// Razorpay server code (file name: api/razorpay.js). Keys come ONLY from Vercel environment variables, never from the website code.
const crypto = require('crypto');
const API = 'https://api.razorpay.com/v1';

function keys() {
  const id = process.env.RAZORPAY_KEY_ID, secret = process.env.RAZORPAY_KEY_SECRET;
  return id && secret ? { id: id.trim(), secret: secret.trim() } : null;
}

async function call(k, path, body) {
  const r = await fetch(API + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: 'Basic ' + Buffer.from(k.id + ':' + k.secret).toString('base64'),
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data?.error?.description || 'Razorpay request failed (' + r.status + ')');
  return data;
}

async function createOrder(k, body, res) {
  const paise = Math.round(Number(body.amount) * 100);
  if (!Number.isFinite(paise) || paise < 100 || paise > 1000000)
    return res.status(400).json({ error: 'Amount must be between ₹1 and ₹10,000.' });
  const order = await call(k, '/orders', {
    amount: paise,
    currency: 'INR',
    receipt: 'phd_' + Date.now(),
    notes: { for: String(body.note || '').slice(0, 100) }
  });
  res.status(200).json({ orderId: order.id, amount: order.amount, keyId: k.id });
}

// without paymentId it looks the order up (used when the page reloaded after a UPI app)
async function verify(k, body, res) {
  const orderId = String(body.orderId || ''), paymentId = String(body.paymentId || '');
  if (!/^order_[A-Za-z0-9]+$/.test(orderId)) return res.status(400).json({ error: 'Bad order id' });

  let payments;
  if (paymentId) {
    if (!/^pay_[A-Za-z0-9]+$/.test(paymentId)) return res.status(400).json({ error: 'Bad payment id' });
    const want = crypto.createHmac('sha256', k.secret).update(orderId + '|' + paymentId).digest('hex');
    const got = String(body.signature || '');
    if (got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want)))
      return res.status(400).json({ error: 'Payment signature does not match.' });
    payments = [await call(k, '/payments/' + paymentId)];
  } else {
    payments = (await call(k, '/orders/' + orderId + '/payments')).items || [];
  }

  let p = payments.find(x => x.order_id === orderId && x.status === 'captured')
       || payments.find(x => x.order_id === orderId && x.status === 'authorized');
  if (!p) return res.status(200).json({ paid: false });
  // an authorised payment that is never captured is refunded automatically, so capture it now
  if (p.status === 'authorized') p = await call(k, '/payments/' + p.id + '/capture', { amount: p.amount, currency: p.currency });
  res.status(200).json({ paid: p.status === 'captured', paymentId: p.id, amount: p.amount, method: p.method });
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const k = keys();
  if (!k) return res.status(503).json({ error: 'Payment is not set up yet (Razorpay keys missing on the server).' });
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    await (body.action === 'order' ? createOrder : verify)(k, body, res);
  } catch (e) {
    res.status(502).json({ error: e.message || 'Payment service error' });
  }
};
