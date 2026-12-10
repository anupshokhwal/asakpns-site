// ASAKPNS website Worker.
// Serves the static site from ./public and handles the contact form at
// POST /api/contact: checks Cloudflare Turnstile, then emails the enquiry
// to hello@ through Migadu. Nothing is stored.
import { buildMessage, sendMail } from './smtp.js';

const LIMITS = { name: 100, email: 254, company: 120, timeline: 100, country: 100, message: 5000 };
const EXPECTED_ACTION = 'contact';

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

// One line, no control characters (prevents header injection), trimmed and capped.
function cleanLine(value, max) {
  return String(value ?? '').replace(/[\u0000-\u001F\u007F]+/g, ' ').trim().slice(0, max);
}

function cleanText(value, max) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    .trim()
    .slice(0, max);
}

// Returns { ok, reason }. The reason is a short, non-secret code shown to the
// visitor and logged, so a failed check can be diagnosed.
async function verifyTurnstile(env, token, ip) {
  const allowed = new Set(String(env.TURNSTILE_HOSTNAMES ?? '').split(',').map((h) => h.trim()).filter(Boolean));
  if (!env.TURNSTILE_SECRET) return { ok: false, reason: 'server-secret-missing' };
  if (allowed.size === 0) return { ok: false, reason: 'server-hostnames-missing' };
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) return { ok: false, reason: 'no-token' };
  let result;
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({ secret: String(env.TURNSTILE_SECRET).trim(), response: token, remoteip: ip ?? '' }),
    });
    if (!r.ok) return { ok: false, reason: `siteverify-http-${r.status}` };
    result = await r.json();
  } catch {
    return { ok: false, reason: 'siteverify-unreachable' }; // fail closed
  }
  if (result.success !== true) {
    const codes = Array.isArray(result['error-codes']) ? result['error-codes'].join(',') : 'unknown';
    return { ok: false, reason: codes || 'not-success' };
  }
  if (result.action !== EXPECTED_ACTION) return { ok: false, reason: `action-${result.action || 'none'}` };
  if (!allowed.has(result.hostname)) return { ok: false, reason: `hostname-${result.hostname || 'none'}` };
  return { ok: true, reason: '' };
}

// Sales-pitch spam that gets past Turnstile (typed in by people paid to fill
// in contact forms): lead lists, SEO/backlink offers, "rank on page 1" etc.
// A message that matches is still delivered, but its subject is tagged
// [Likely spam] and no thank-you email is sent, so a real enquiry that
// happens to match is never lost. Each pattern adds 1; a score of 2 or more,
// or one strong match (2 points), flags the message.
const SPAM_PATTERNS = [
  [/\b\d+(\.\d+)?\s*(million|m|k)\+?\s*(b2b\s*)?(leads|emails|email\s+addresses)\b/i, 2],
  [/\bb2b\s+(leads|data(base)?|contacts|email\s+list)/i, 2],
  [/\b(apollo|zoominfo|lusha|cognism|seamless\.ai)\b/i, 1],
  [/\b(leads?|email|mailing)\s+(database|lists?\s+for\s+sale)\b|\bbuy\s+(an?\s+)?(email|leads?)\s+list/i, 1],
  [/\bverified\s+(emails?|contacts|leads|phone)/i, 1],
  [/\b(backlinks?|guest\s+posts?|link\s+building|da\s*\/?\s*pa|domain\s+authority)\b/i, 1],
  [/\b(first|1st)\s+page\s+(of|on)\s+google\b|\brank(ing)?\s+(on|in)\s+(the\s+)?(first|top|1st)\b/i, 1],
  [/\b(seo|link|web\s*design)\s+(agency|expert|services?)\b/i, 1],
  [/\b(limited[-\s]time|don['’]t miss out|act now|special offer)\b/i, 1],
  [/docs\.google\.com\/spreadsheets|bit\.ly\/|tinyurl\.com\//i, 1],
  [/\bunsubscribe\b|\breply\s+(with\s+)?["“]?(stop|no|remove)\b/i, 1],
];

function spamScore(data) {
  const text = [data.name, data.company, data.message].join('\n');
  let score = 0;
  for (const [re, points] of SPAM_PATTERNS) if (re.test(text)) score += points;
  return score;
}

async function handleContact(request, env, ctx) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return json(400, { ok: false, error: 'Please fill in the form and try again.' });
  }

  // Honeypot field: real visitors never see or fill it.
  if (cleanLine(form.get('website'), 200)) return json(200, { ok: true });

  const ip = request.headers.get('CF-Connecting-IP');
  const check = await verifyTurnstile(env, form.get('cf-turnstile-response'), ip);
  if (!check.ok) {
    console.warn('turnstile check failed:', check.reason);
    return json(403, { ok: false, error: `We could not confirm you are human. Please try again. (code: ${check.reason})` });
  }

  const data = {
    name: cleanLine(form.get('name'), LIMITS.name),
    email: cleanLine(form.get('email'), LIMITS.email),
    company: cleanLine(form.get('company'), LIMITS.company),
    timeline: cleanLine(form.get('timeline'), LIMITS.timeline),
    country: cleanLine(form.get('country'), LIMITS.country),
    message: cleanText(form.get('message'), LIMITS.message),
  };

  if (!data.name || !data.message) {
    return json(400, { ok: false, error: 'Please add your name and a short message.' });
  }
  if (!/^[^\s@<>()",;:\\]+@[^\s@<>()",;:\\]+\.[^\s@<>()",;:\\]+$/.test(data.email)) {
    return json(400, { ok: false, error: 'Please check your email address.' });
  }

  const score = spamScore(data);
  const likelySpam = score >= 2;
  if (likelySpam) console.warn('contact form: likely spam, score', score);

  const text = [
    likelySpam
      ? 'New enquiry from the asakpns.com contact form (looks like a sales pitch; no thank-you email was sent)'
      : 'New enquiry from the asakpns.com contact form',
    '',
    `Name:      ${data.name}`,
    `Email:     ${data.email}`,
    `Company:   ${data.company || '-'}`,
    `Timeline:  ${data.timeline || '-'}`,
    `Country:   ${data.country || '-'}`,
    '',
    'Message:',
    data.message,
    '',
    '--',
    'Press Reply to answer this person directly.',
  ].join('\n');

  const to = env.CONTACT_TO || 'hello@asakpns.com';
  const from = env.SMTP_USER;
  try {
    const message = buildMessage({
      from,
      fromName: 'ASAKPNS website',
      to,
      replyTo: data.email,
      subject: `${likelySpam ? '[Likely spam] ' : ''}Website enquiry from ${data.name}`,
      text,
      domain: 'asakpns.com',
    });
    await sendMail({
      host: env.SMTP_HOST || 'smtp.migadu.com',
      port: Number(env.SMTP_PORT || 465),
      secure: env.SMTP_TLS !== 'off',
      user: env.SMTP_USER,
      pass: env.SMTP_PASSWORD,
      from,
      to,
      message,
      heloName: 'asakpns.com',
    });
  } catch (err) {
    console.error('contact form delivery failed:', err && err.message);
    return json(502, { ok: false, error: 'Sorry, your message could not be sent. Please email hello@asakpns.com instead.' });
  }

  // Thank-you email to the visitor. Fixed wording only (nothing they typed is
  // echoed back), so the form cannot be used to send spam to other people.
  // Sent after the response; a failure here does not affect the enquiry.
  // Skipped for likely spam, so spammers get no proof the address is read.
  if (!likelySpam) ctx.waitUntil(sendConfirmation(env, data.email).catch((err) => {
    console.error('confirmation email failed:', err && err.message);
  }));

  return json(200, { ok: true });
}

const CONFIRM_TEXT = [
  'Hi,',
  '',
  'Thanks for getting in touch through our website. Just a quick note to say your message arrived safely.',
  '',
  "We'll read it properly and get back to you within two working days. If you'd like to add anything in the meantime, such as what you have in mind, your timeline or where you're based, simply reply to this email.",
  '',
  'Speak soon,',
  'The ASAKPNS team',
  'asakpns.com',
].join('\n');

const CONFIRM_HTML = `<html><body style="margin:0;padding:24px 12px;background:#F4F6FB;font-family:Arial,Helvetica,sans-serif;color:#0E1633">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#FFFFFF;border-radius:12px;border:1px solid #DDE3F0">
<tr><td style="padding:28px 32px 8px"><img src="https://asakpns.com/email-logo.png" width="184" height="40" alt="ASAKPNS" style="display:block;border:0"></td></tr>
<tr><td style="padding:12px 32px 24px;font-size:15px;line-height:1.6;color:#0E1633">
<p style="margin:0 0 14px">Hi,</p>
<p style="margin:0 0 14px">Thanks for getting in touch through our website. Just a quick note to say your message arrived safely.</p>
<p style="margin:0 0 14px">We'll read it properly and get back to you within two working days. If you'd like to add anything in the meantime, such as what you have in mind, your timeline or where you're based, simply reply to this email.</p>
<p style="margin:0">Speak soon,<br>The ASAKPNS team</p>
</td></tr>
<tr><td style="padding:16px 32px 20px;border-top:1px solid #DDE3F0;font-size:13px;color:#47506B">Trust &middot; Transparency &middot; Security &nbsp;|&nbsp; <a href="https://asakpns.com" style="color:#0A4BF7;text-decoration:none">asakpns.com</a></td></tr>
</table>
</body></html>`;

async function sendConfirmation(env, visitorEmail) {
  const from = env.SMTP_USER;
  const message = buildMessage({
    from,
    fromName: 'ASAKPNS',
    to: visitorEmail,
    subject: 'Thanks for contacting ASAKPNS',
    text: CONFIRM_TEXT,
    html: CONFIRM_HTML,
    domain: 'asakpns.com',
    extraHeaders: ['Auto-Submitted: auto-replied'],
  });
  await sendMail({
    host: env.SMTP_HOST || 'smtp.migadu.com',
    port: Number(env.SMTP_PORT || 465),
    secure: env.SMTP_TLS !== 'off',
    user: env.SMTP_USER,
    pass: env.SMTP_PASSWORD,
    from,
    to: visitorEmail,
    message,
    heloName: 'asakpns.com',
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // One address for search engines: send www.asakpns.com to asakpns.com
    // (permanent redirect, same path and query). Form posts are left alone.
    if (url.hostname === 'www.asakpns.com' && (request.method === 'GET' || request.method === 'HEAD')) {
      url.hostname = 'asakpns.com';
      return Response.redirect(url.toString(), 301);
    }
    if (url.pathname === '/api/contact') {
      if (request.method !== 'POST') return json(405, { ok: false, error: 'Method not allowed' });
      return handleContact(request, env, ctx);
    }
    if (isIndiaOnly(url.pathname)) {
      // Cloudflare sets request.cf.country from the visitor's IP address.
      // VPNs can get around this, so it is a filter, not security.
      if (request.cf?.country !== 'IN') return indiaOnlyNotice();
      const res = await env.ASSETS.fetch(request);
      const out = new Response(res.body, res);
      out.headers.set('Cache-Control', 'private, no-store');
      out.headers.set('X-Robots-Tag', 'noindex');
      return out;
    }
    return env.ASSETS.fetch(request);
  },
};

// Pages under /india/ are shown only to visitors in India.
function isIndiaOnly(pathname) {
  return pathname === '/india' || pathname.startsWith('/india/');
}

function indiaOnlyNotice() {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Available in India only | ASAKPNS</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
    font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#F6F7FB;color:#16201C}
  main{max-width:440px;padding:32px 28px;text-align:center}
  h1{font-size:22px;margin:0 0 12px}
  p{line-height:1.6;color:#4A5568;margin:0 0 20px}
  a{display:inline-block;padding:10px 18px;border-radius:10px;background:#0A4BF7;color:#fff;text-decoration:none;font-weight:600}
</style></head>
<body><main>
  <h1>This page is available in India only</h1>
  <p>It looks like you're visiting from outside India. Everything else on our website is open to everyone.</p>
  <a href="/">Go to asakpns.com</a>
</main></body></html>`;
  return new Response(html, {
    status: 403,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Robots-Tag': 'noindex',
    },
  });
}
