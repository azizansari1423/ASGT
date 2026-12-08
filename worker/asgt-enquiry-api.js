/**
 * asgt-enquiry-api — Cloudflare Worker
 *
 * Route: POST /api/submit-enquiry
 *   1. Verifies Cloudflare Turnstile token (invisible CAPTCHA)
 *   2. Validates email syntax and blocks disposable/fake domains
 *   3. Sends formatted RFQ to info@asglobaltrade.in via Brevo REST API
 *      (replyTo set to buyer's email so Rahil can reply directly)
 *   4. Sends branded auto-acknowledgement to buyer's email
 *
 * Required secrets (Workers → Settings → Variables → Add Secret):
 *   BREVO_API_KEY     — Brevo API key (xkeysib-... from your dashboard)
 *   TURNSTILE_SECRET  — Cloudflare Turnstile secret key
 *
 * Required route (Cloudflare → your worker → Triggers → Routes → Add Route):
 *   asglobaltrade.in/api/*  →  asgt-enquiry-api
 */

const FROM_EMAIL = 'info@asglobaltrade.in';
const FROM_NAME  = 'ASGT India';
const TO_EMAIL   = 'info@asglobaltrade.in';

const BLOCKED_DOMAINS = new Set([
  'mailinator.com','tempmail.com','yopmail.com','10minutemail.com',
  'guerrillamail.com','trashmail.com','throwam.com','sharklasers.com',
  'grr.la','spam4.me','dispostable.com','maildrop.cc','spamgourmet.com',
  'trashmail.me','wegwerfmail.de','mailnull.com','fakemail.fr',
  'abc.com','test.com','example.com','fake.com'
]);

function escHtml(s) {
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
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

async function hasMxRecords(domain) {
  try {
    const r = await fetch(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=MX`,
      { headers: { 'Accept': 'application/dns-json' } }
    );
    const data = await r.json();
    if (data.Status !== 0 || !Array.isArray(data.Answer)) return false;
    // Exclude null MX records (RFC 7505): exchange is "." or "~." — means domain rejects all mail
    return data.Answer.some(rec => rec.type === 15 && !/^\d+\s+(~?\.)$/.test(rec.data || ''));
  } catch {
    return true; // fail open if DNS lookup errors
  }
}

async function handleSubmitEnquiry(request, env, ctx) {
  let body;
  try { body = await request.json(); }
  catch { return json({ success: false, error: 'Invalid request' }, 400); }

  const { turnstileToken, email, name } = body;

  if (!turnstileToken || !email || !name)
    return json({ success: false, error: 'Missing required fields' }, 400);

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email))
    return json({ success: false, error: 'Invalid email address' }, 400);

  const domain = email.split('@')[1].toLowerCase();
  if (BLOCKED_DOMAINS.has(domain))
    return json({ success: false, error: 'Please use a real work email address' }, 400);

  const ip = request.headers.get('CF-Connecting-IP') || '';
  const [mxOk, tsOk] = await Promise.all([
    hasMxRecords(domain),
    verifyTurnstile(turnstileToken, ip, env.TURNSTILE_SECRET)
  ]);
  if (!tsOk) return json({ success: false, error: 'Bot verification failed. Please try again.' }, 403);
  if (!mxOk) return json({ success: false, error: 'This email domain does not accept mail. Please use your real work email.' }, 400);

  /* ---- build enquiry table ---- */
  const fields = [
    ['Name',                    body.name],
    ['Company',                 body.company],
    ['Email',                   body.email],
    ['Phone / WhatsApp',        body.phone],
    ['Country',                 body.country],
    ['Transport Mode',          body.transport_mode],
    ['Quantity Required',       body.quantity],
    ['Destination Port/Airport',body.destination_port],
    ['Mesh Size Preference',    body.mesh_size],
    ['Preferred Incoterm',      body.incoterm],
    ['Certifications/Documents',body.certifications],
    ['Message',                 body.message],
  ].filter(([, v]) => v && String(v).trim());

  const rows = fields.map(([k, v]) =>
    `<tr>` +
    `<td style="padding:9px 14px;background:#f4f7fb;font-weight:600;white-space:nowrap;color:#0F2747;border-bottom:1px solid #e5e9f0;vertical-align:top">${escHtml(k)}</td>` +
    `<td style="padding:9px 14px;border-bottom:1px solid #e5e9f0;color:#333">${escHtml(String(v))}</td>` +
    `</tr>`
  ).join('');

  /* ---- RFQ email to Rahil ---- */
  const rfqHtml = `<!DOCTYPE html><html lang="en"><body style="font-family:Arial,sans-serif;background:#f0f4f8;padding:20px;margin:0">
<div style="max-width:600px;margin:0 auto;background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
  <div style="background:#0F2747;padding:22px 28px">
    <span style="color:#D4A24A;font-weight:700;font-size:1rem;letter-spacing:.06em">ASGT INDIA</span>
    <h2 style="color:#fff;margin:8px 0 0;font-size:1.35rem;font-weight:600">New Export Enquiry</h2>
  </div>
  <div style="padding:22px 28px">
    <table style="width:100%;border-collapse:collapse;border:1px solid #e5e9f0;font-size:.9rem">${rows}</table>
    <p style="margin:18px 0 0;color:#bbb;font-size:.75rem">Submitted via asglobaltrade.in &middot; ${new Date().toUTCString()}</p>
  </div>
</div>
</body></html>`;

  /* ---- auto-acknowledgement to buyer ---- */
  const firstName = escHtml(String(name).split(' ')[0]);
  const ackHtml = `<!DOCTYPE html><html lang="en"><body style="font-family:Arial,sans-serif;background:#f0f4f8;padding:20px;margin:0">
<div style="max-width:520px;margin:0 auto;background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 2px 10px rgba(0,0,0,.08)">
  <div style="background:#0F2747;padding:20px 24px">
    <span style="color:#D4A24A;font-weight:700;font-size:1rem;letter-spacing:.06em">ASGT INDIA</span>
    <p style="color:#a8bbd4;margin:4px 0 0;font-size:.82rem">Dehydrated Onion Powder Exporter &mdash; Maharashtra, India</p>
  </div>
  <div style="padding:28px 24px">
    <h2 style="color:#0F2747;margin:0 0 12px;font-size:1.2rem">We received your enquiry, ${firstName}.</h2>
    <p style="color:#444;margin:0 0 16px;line-height:1.6">Thank you for reaching out to <strong>ASGT India</strong>. Our export team has received your enquiry and will respond within <strong>1 business day</strong>.</p>
    <p style="color:#444;margin:0 0 20px;line-height:1.6">For urgent requirements, contact us directly:</p>
    <div style="background:#faf6ee;border:1px solid #f0e6cc;border-radius:6px;padding:14px 18px;margin:0 0 20px">
      <p style="margin:0 0 6px;color:#0F2747"><strong>WhatsApp:</strong> <a href="https://wa.me/919142515515" style="color:#D4A24A;text-decoration:none">+91 91425 15515</a></p>
      <p style="margin:0;color:#0F2747"><strong>Email:</strong> <a href="mailto:info@asglobaltrade.in" style="color:#D4A24A;text-decoration:none">info@asglobaltrade.in</a></p>
    </div>
    <p style="color:#aaa;font-size:.8rem;margin:0;line-height:1.5">This is an automated confirmation. Please do not reply — use the contact details above for direct communication.</p>
  </div>
  <div style="background:#f8f8f8;padding:14px 24px;text-align:center;border-top:1px solid #eee">
    <p style="color:#bbb;font-size:.75rem;margin:0">ASGT India &mdash; Ahmednagar, Maharashtra &mdash; <a href="https://asglobaltrade.in" style="color:#bbb">asglobaltrade.in</a></p>
  </div>
</div>
</body></html>`;

  ctx.waitUntil(
    Promise.all([
      sendBrevoEmail(env.BREVO_API_KEY, TO_EMAIL, 'New Export Enquiry - ASGT India', rfqHtml, email),
      sendBrevoEmail(env.BREVO_API_KEY, email, 'We received your enquiry — ASGT India', ackHtml)
    ]).catch(err => console.error('Brevo error:', err.message))
  );

  return json({ success: true });
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': 'https://asglobaltrade.in',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type'
        }
      });
    }
    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
    const path = new URL(request.url).pathname;
    if (path === '/api/submit-enquiry') return handleSubmitEnquiry(request, env, ctx);
    return new Response('Not Found', { status: 404 });
  }
};
/**
 * asgt-enquiry-api — Cloudflare Worker
 *
 * Route: POST /api/submit-enquiry
 *   1. Verifies Cloudflare Turnstile token (invisible CAPTCHA)
 *   2. Validates email syntax and blocks disposable/fake domains
 *   3. Sends formatted RFQ to info@asglobaltrade.in via Brevo REST API
 *      (replyTo set to buyer's email so Rahil can reply directly)
 *   4. Sends branded auto-acknowledgement to buyer's email
 *
 * Required secrets (Workers → Settings → Variables → Add Secret):
 *   BREVO_API_KEY     — Brevo API key (xkeysib-... from your dashboard)
 *   TURNSTILE_SECRET  — Cloudflare Turnstile secret key
 *
 * Required route (Cloudflare → your worker → Triggers → Routes → Add Route):
 *   asglobaltrade.in/api/*  →  asgt-enquiry-api
 */

const FROM_EMAIL = 'info@asglobaltrade.in';
const FROM_NAME  = 'ASGT India';
const TO_EMAIL   = 'info@asglobaltrade.in';

const BLOCKED_DOMAINS = new Set([
  'mailinator.com','tempmail.com','yopmail.com','10minutemail.com',
  'guerrillamail.com','trashmail.com','throwam.com','sharklasers.com',
  'grr.la','spam4.me','dispostable.com','maildrop.cc','spamgourmet.com',
  'trashmail.me','wegwerfmail.de','mailnull.com','fakemail.fr',
  'abc.com','test.com','example.com','fake.com'
]);

function escHtml(s) {
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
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

async function hasMxRecords(domain) {
  try {
    const r = await fetch(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=MX`,
      { headers: { 'Accept': 'application/dns-json' } }
    );
    const data = await r.json();
    if (data.Status !== 0 || !Array.isArray(data.Answer)) return false;
    // Exclude null MX records (RFC 7505): exchange is "." or "~." — means domain rejects all mail
    return data.Answer.some(rec => rec.type === 15 && !/^\d+\s+(~?\.)$/.test(rec.data || ''));
  } catch {
    return true; // fail open if DNS lookup errors
  }
}

async function handleSubmitEnquiry(request, env, ctx) {
  let body;
  try { body = await request.json(); }
  catch { return json({ success: false, error: 'Invalid request' }, 400); }

  const { turnstileToken, email, name } = body;

  if (!turnstileToken || !email || !name)
    return json({ success: false, error: 'Missing required fields' }, 400);

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email))
    return json({ success: false, error: 'Invalid email address' }, 400);

  const domain = email.split('@')[1].toLowerCase();
  if (BLOCKED_DOMAINS.has(domain))
    return json({ success: false, error: 'Please use a real work email address' }, 400);

  const ip = request.headers.get('CF-Connecting-IP') || '';
  const [mxOk, tsOk] = await Promise.all([
    hasMxRecords(domain),
    verifyTurnstile(turnstileToken, ip, env.TURNSTILE_SECRET)
  ]);
  if (!tsOk) return json({ success: false, error: 'Bot verification failed. Please try again.' }, 403);
  if (!mxOk) return json({ success: false, error: 'This email domain does not accept mail. Please use your real work email.' }, 400);

  /* ---- build enquiry table ---- */
  const fields = [
    ['Name',                    body.name],
    ['Company',                 body.company],
    ['Email',                   body.email],
    ['Phone / WhatsApp',        body.phone],
    ['Country',                 body.country],
    ['Transport Mode',          body.transport_mode],
    ['Quantity Required',       body.quantity],
    ['Destination Port/Airport',body.destination_port],
    ['Mesh Size Preference',    body.mesh_size],
    ['Preferred Incoterm',      body.incoterm],
    ['Certifications/Documents',body.certifications],
    ['Message',                 body.message],
  ].filter(([, v]) => v && String(v).trim());

  const rows = fields.map(([k, v]) =>
    `<tr>` +
    `<td style="padding:9px 14px;background:#f4f7fb;font-weight:600;white-space:nowrap;color:#0F2747;border-bottom:1px solid #e5e9f0;vertical-align:top">${escHtml(k)}</td>` +
    `<td style="padding:9px 14px;border-bottom:1px solid #e5e9f0;color:#333">${escHtml(String(v))}</td>` +
    `</tr>`
  ).join('');

  /* ---- RFQ email to Rahil ---- */
  const rfqHtml = `<!DOCTYPE html><html lang="en"><body style="font-family:Arial,sans-serif;background:#f0f4f8;padding:20px;margin:0">
<div style="max-width:600px;margin:0 auto;background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)">
  <div style="background:#0F2747;padding:22px 28px">
    <span style="color:#D4A24A;font-weight:700;font-size:1rem;letter-spacing:.06em">ASGT INDIA</span>
    <h2 style="color:#fff;margin:8px 0 0;font-size:1.35rem;font-weight:600">New Export Enquiry</h2>
  </div>
  <div style="padding:22px 28px">
    <table style="width:100%;border-collapse:collapse;border:1px solid #e5e9f0;font-size:.9rem">${rows}</table>
    <p style="margin:18px 0 0;color:#bbb;font-size:.75rem">Submitted via asglobaltrade.in &middot; ${new Date().toUTCString()}</p>
  </div>
</div>
</body></html>`;

  /* ---- auto-acknowledgement to buyer ---- */
  const firstName = escHtml(String(name).split(' ')[0]);
  const ackHtml = `<!DOCTYPE html><html lang="en"><body style="font-family:Arial,sans-serif;background:#f0f4f8;padding:20px;margin:0">
<div style="max-width:520px;margin:0 auto;background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 2px 10px rgba(0,0,0,.08)">
  <div style="background:#0F2747;padding:20px 24px">
    <span style="color:#D4A24A;font-weight:700;font-size:1rem;letter-spacing:.06em">ASGT INDIA</span>
    <p style="color:#a8bbd4;margin:4px 0 0;font-size:.82rem">Dehydrated Onion Powder Exporter &mdash; Maharashtra, India</p>
  </div>
  <div style="padding:28px 24px">
    <h2 style="color:#0F2747;margin:0 0 12px;font-size:1.2rem">We received your enquiry, ${firstName}.</h2>
    <p style="color:#444;margin:0 0 16px;line-height:1.6">Thank you for reaching out to <strong>ASGT India</strong>. Our export team has received your enquiry and will respond within <strong>1 business day</strong>.</p>
    <p style="color:#444;margin:0 0 20px;line-height:1.6">For urgent requirements, contact us directly:</p>
    <div style="background:#faf6ee;border:1px solid #f0e6cc;border-radius:6px;padding:14px 18px;margin:0 0 20px">
      <p style="margin:0 0 6px;color:#0F2747"><strong>WhatsApp:</strong> <a href="https://wa.me/919142515515" style="color:#D4A24A;text-decoration:none">+91 91425 15515</a></p>
      <p style="margin:0;color:#0F2747"><strong>Email:</strong> <a href="mailto:info@asglobaltrade.in" style="color:#D4A24A;text-decoration:none">info@asglobaltrade.in</a></p>
    </div>
    <p style="color:#aaa;font-size:.8rem;margin:0;line-height:1.5">This is an automated confirmation. Please do not reply — use the contact details above for direct communication.</p>
  </div>
  <div style="background:#f8f8f8;padding:14px 24px;text-align:center;border-top:1px solid #eee">
    <p style="color:#bbb;font-size:.75rem;margin:0">ASGT India &mdash; Ahmednagar, Maharashtra &mdash; <a href="https://asglobaltrade.in" style="color:#bbb">asglobaltrade.in</a></p>
  </div>
</div>
</body></html>`;

  ctx.waitUntil(
    Promise.all([
      sendBrevoEmail(env.BREVO_API_KEY, TO_EMAIL, 'New Export Enquiry - ASGT India', rfqHtml, email),
      sendBrevoEmail(env.BREVO_API_KEY, email, 'We received your enquiry — ASGT India', ackHtml)
    ]).catch(err => console.error('Brevo error:', err.message))
  );

  return json({ success: true });
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': 'https://asglobaltrade.in',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type'
        }
      });
    }
    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
    const path = new URL(request.url).pathname;
    if (path === '/api/submit-enquiry') return handleSubmitEnquiry(request, env, ctx);
    return new Response('Not Found', { status: 404 });
  }
};
