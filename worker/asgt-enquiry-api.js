/**
 * asgt-enquiry-api — Cloudflare Worker
 *
 * Routes:
 *   POST /api/send-otp        — Turnstile verify → 6-digit OTP → email via Brevo → signed token
 *   POST /api/submit-enquiry  — verify HMAC token + OTP → send enquiry to info@asglobaltrade.in
 *
 * Required secrets (Workers → Settings → Variables → Add Secret):
 *   BREVO_API_KEY     — Brevo API key (from .env)
 *   TURNSTILE_SECRET  — Cloudflare Turnstile secret key (from .env)
 *   OTP_SECRET        — Random 32+ char string you generate (save to .env as CLOUDFLARE_OTP_SECRET)
 *
 * Required route (Cloudflare → Workers & Pages → your worker → Triggers → Routes → Add Route):
 *   asglobaltrade.in/api/*   →   asgt-enquiry-api
 */

const FROM_EMAIL  = 'info@asglobaltrade.in';
const FROM_NAME   = 'ASGT India';
const TO_EMAIL    = 'info@asglobaltrade.in';
const OTP_TTL_MS  = 10 * 60 * 1000; // 10 minutes

/* ---- helpers ---- */

function escHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function hmacSign(secret, data) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false, ['sign']
  );
  const buf = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(buf)));
}

async function hmacVerify(secret, data, sig) {
  return (await hmacSign(secret, data)) === sig;
}

function generateOTP() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(100000 + (arr[0] % 900000));
}

async function verifyTurnstile(token, ip, secret) {
  const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret, response: token, remoteip: ip || '' })
  });
  const data = await r.json();
  return data.success === true;
}

async function sendBrevoEmail(apiKey, to, subject, htmlContent, replyTo) {
  const body = {
    sender: { name: FROM_NAME, email: FROM_EMAIL },
    to: [{ email: to }],
    subject,
    htmlContent
  };
  if (replyTo) body.replyTo = { email: replyTo };
  const r = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'api-key': apiKey },
    body: JSON.stringify(body)
  });
  if (!r.ok) {
    const text = await r.text();
    throw new Error('Brevo ' + r.status + ': ' + text);
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

/* ---- /api/send-otp ---- */

async function handleSendOtp(request, env) {
  let body;
  try { body = await request.json(); }
  catch { return json({ success: false, error: 'Invalid JSON' }, 400); }

  const { email, turnstileToken } = body;
  if (!email || !turnstileToken) return json({ success: false, error: 'Missing required fields' }, 400);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json({ success: false, error: 'Invalid email format' }, 400);

  const ip = request.headers.get('CF-Connecting-IP') || '';
  const tsOk = await verifyTurnstile(turnstileToken, ip, env.TURNSTILE_SECRET);
  if (!tsOk) return json({ success: false, error: 'Bot verification failed. Please try again.' }, 403);

  const otp = generateOTP();
  const exp = Date.now() + OTP_TTL_MS;
  const payload = btoa(JSON.stringify({ email, otp, exp }));
  const sig = await hmacSign(env.OTP_SECRET, payload);
  const token = payload + '.' + sig;

  const html = `<!DOCTYPE html><html lang="en"><body style="font-family:Arial,sans-serif;background:#f0f4f8;padding:20px;margin:0">
<div style="max-width:480px;margin:0 auto;background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 2px 10px rgba(0,0,0,.08)">
  <div style="background:#0F2747;padding:20px 24px">
    <span style="color:#D4A24A;font-weight:700;font-size:1rem;letter-spacing:.06em">ASGT INDIA</span>
    <p style="color:#a8bbd4;margin:4px 0 0;font-size:.82rem">Dehydrated Onion Powder Exporter</p>
  </div>
  <div style="padding:28px 24px">
    <h2 style="color:#0F2747;margin:0 0 10px;font-size:1.25rem">Email Verification</h2>
    <p style="color:#555;margin:0 0 24px;font-size:.93rem">Enter the code below to verify your email address for your export enquiry.</p>
    <div style="font-size:40px;font-weight:700;letter-spacing:14px;color:#D4A24A;text-align:center;padding:22px 10px;background:#faf6ee;border:2px solid #D4A24A;border-radius:8px;margin:0 0 24px">${otp}</div>
    <p style="color:#999;font-size:.82rem;margin:0">This code expires in <strong>10 minutes</strong>. If you did not request this, ignore this email.</p>
  </div>
  <div style="background:#f8f8f8;padding:14px 24px;text-align:center">
    <p style="color:#bbb;font-size:.75rem;margin:0">ASGT India &mdash; Ahmednagar, Maharashtra, India &mdash; asglobaltrade.in</p>
  </div>
</div>
</body></html>`;

  try {
    await sendBrevoEmail(env.BREVO_API_KEY, email, 'Your ASGT India Verification Code: ' + otp, html);
  } catch (err) {
    console.error('send-otp Brevo error:', err.message);
    return json({ success: false, error: 'Failed to send verification email. Please try again.' }, 500);
  }

  return json({ success: true, token });
}

/* ---- /api/submit-enquiry ---- */

async function handleSubmitEnquiry(request, env) {
  let body;
  try { body = await request.json(); }
  catch { return json({ success: false, error: 'Invalid JSON' }, 400); }

  const { token, otp, email } = body;
  if (!token || !otp || !email) return json({ success: false, error: 'Missing required fields' }, 400);

  const parts = token.split('.');
  if (parts.length !== 2) return json({ success: false, error: 'Invalid token' }, 400);

  const [payload, sig] = parts;
  if (!(await hmacVerify(env.OTP_SECRET, payload, sig))) return json({ success: false, error: 'Invalid token' }, 400);

  let td;
  try { td = JSON.parse(atob(payload)); }
  catch { return json({ success: false, error: 'Invalid token' }, 400); }

  if (Date.now() > td.exp) return json({ success: false, error: 'Verification code expired' }, 400);
  if (td.email.toLowerCase() !== email.toLowerCase()) return json({ success: false, error: 'Email mismatch' }, 400);
  if (td.otp !== String(otp).trim()) return json({ success: false, error: 'Incorrect verification code' }, 400);

  const fields = [
    ['Name', body.name],
    ['Company', body.company],
    ['Email', body.email],
    ['Phone / WhatsApp', body.phone],
    ['Country', body.country],
    ['Transport Mode', body.transport],
    ['Quantity Required', body.quantity],
    ['Destination Port / Airport', body.destination],
    ['Mesh Size Preference', body.mesh],
    ['Preferred Incoterm', body.incoterm],
    ['Certifications / Documents', body.certifications],
    ['Message', body.message]
  ].filter(([, v]) => v && String(v).trim());

  const rows = fields.map(([k, v]) =>
    `<tr><td style="padding:9px 14px;background:#f4f7fb;font-weight:600;white-space:nowrap;color:#0F2747;border-bottom:1px solid #e5e9f0;vertical-align:top">${escHtml(k)}</td>` +
    `<td style="padding:9px 14px;border-bottom:1px solid #e5e9f0;color:#333">${escHtml(String(v))}</td></tr>`
  ).join('');

  const html = `<!DOCTYPE html><html lang="en"><body style="font-family:Arial,sans-serif;background:#f0f4f8;padding:20px;margin:0">
<div style="max-width:600px;margin:0 auto;background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
  <div style="background:#0F2747;padding:22px 28px">
    <span style="color:#D4A24A;font-weight:700;font-size:1rem;letter-spacing:.06em">ASGT INDIA</span>
    <h2 style="color:#fff;margin:8px 0 0;font-size:1.35rem;font-weight:600">New Export Enquiry</h2>
  </div>
  <div style="padding:22px 28px">
    <p style="margin:0 0 18px;color:#1a7a4a;font-weight:600;font-size:.88rem">&#10004; Email verified by OTP &mdash; ${escHtml(email)}</p>
    <table style="width:100%;border-collapse:collapse;border:1px solid #e5e9f0;font-size:.9rem">${rows}</table>
    <p style="margin:18px 0 0;color:#bbb;font-size:.75rem">Submitted via asglobaltrade.in &middot; ${new Date().toUTCString()}</p>
  </div>
</div>
</body></html>`;

  try {
    await sendBrevoEmail(env.BREVO_API_KEY, TO_EMAIL, 'New Export Enquiry - ASGT India', html, email);
  } catch (err) {
    console.error('submit-enquiry Brevo error:', err.message);
    return json({ success: false, error: 'Failed to send enquiry. Please try again.' }, 500);
  }

  return json({ success: true });
}

/* ---- main ---- */

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': 'https://asglobaltrade.in', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' } });
    }
    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
    const path = new URL(request.url).pathname;
    if (path === '/api/send-otp') return handleSendOtp(request, env);
    if (path === '/api/submit-enquiry') return handleSubmitEnquiry(request, env);
    return new Response('Not Found', { status: 404 });
  }
};
