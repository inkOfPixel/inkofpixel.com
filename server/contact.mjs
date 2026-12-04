// Receives the contact form and forwards it by email. Nothing is stored.
//
// Configuration (environment variables):
//   CONTACT_TO      where messages go, e.g. hello@inkofpixel.com
//   CONTACT_FROM    sender shown in the inbox; must be allowed by the SMTP provider
//   SMTP_HOST, SMTP_PORT, SMTP_USERNAME, SMTP_PASSWORD
//   SITE_HOSTS      comma-separated hosts allowed to post the form
// Without SMTP_HOST, outside production, messages are printed instead of sent.
//
// Against spam bots the form needs a token: the page asks GET /api/contact/token when
// someone starts filling it in and sends the token back with the message. A token is
// signed with a secret made when the process starts, is accepted only from TOKEN.minAge
// after it was issued (people take longer than that to write) and only once. After a
// restart old tokens stop working: the page then asks for a new one and sends again.
//
// A token also comes with a puzzle, which the page solves while the visitor writes: find
// a number that, hashed together with the token, gives a hash starting with TOKEN.bits
// zero bits. A browser needs well under a second (longer on a slow phone), which nobody
// writing a message notices, but a bot has to be written for this form to get through.
import crypto from 'node:crypto';
import { BlockList } from 'node:net';
import nodemailer from 'nodemailer';

const MAX_BODY = 20_000; // bytes
const LIMITS = { name: 120, email: 200, message: 5000 };
const RATE = { max: 5, windowMs: 10 * 60 * 1000 }; // per address
const CONTACT_PAGE = { en: '/contacts', it: '/it/contatti' };
const TOKEN = { minAge: 3000, maxAge: 12 * 60 * 60 * 1000, bits: 16 }; // ages in ms

// What the spam that got through had in common: shortened links, and a pitch about our own
// site. A plain link is not a sign, since people who write to us often give their shop's
// address, and words a client could use too never mark a message on their own. Each sign
// has a weight; from SUSPECT up the message is marked with "[spam?]" in the subject. It is
// still delivered, since a person can trip a rule too, so a filter in the mailbox can set
// marked messages aside without losing any.
const SUSPECT = 2;
const SHORTENERS = 'u\\.to|spoo\\.me|bit\\.ly|tinyurl\\.com|t\\.ly|cutt\\.ly|is\\.gd|rb\\.gy|shorturl\\.at|ow\\.ly|tiny\\.cc|rebrand\\.ly|s\\.id|t\\.co|psee\\.io|telegra\\.ph';
const LINK = /https?:\/\/|www\./i;
const SPAM_SIGNS = [
  ['short link', 2, ({ message }) => new RegExp(`(?:^|\\s|>|://)(?:www\\.)?(?:${SHORTENERS})/`, 'i').test(message)],
  ['link in name', 2, ({ name }) => LINK.test(name)],
  ['about our site', 1, ({ message }) => /inkofpixel\.com|your (?:web)?site|contact form/i.test(message)],
  ['offer', 1, ({ message, email }) => /traffic|visitors|backlinks?|lead ?gen|\bleads\b|ranking/i.test(`${message} ${email}`)],
  ['yes or no', 1, ({ message }) => /reply yes|yes or no/i.test(message)],
  ['gambling', 2, ({ message }) => /casino|jackpot/i.test(message)],
  ['winnings', 1, ({ message }) => /\bbonus\b|\bslot\b|\bspin\b|\bearn\b|\$ ?\d{4,}/i.test(message)],
  ['domain sale', 2, ({ message }) => /\bown the domain\b/i.test(message)],
];

function spamSigns(fields) {
  const found = SPAM_SIGNS.filter(([, , test]) => test(fields));
  return { signs: found.map(([sign]) => sign), suspect: found.reduce((sum, [, weight]) => sum + weight, 0) >= SUSPECT };
}

// https://www.cloudflare.com/ips
const CLOUDFLARE = new BlockList();
for (const range of [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
  '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22', '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32',
  '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
]) {
  const [address, prefix] = range.split('/');
  CLOUDFLARE.addSubnet(address, Number(prefix), address.includes(':') ? 'ipv6' : 'ipv4');
}

// kamal-proxy replaces X-Forwarded-For with the address that connected to it, which is
// Cloudflare's for every visitor of the public site: only then is Cloudflare's own header
// the visitor. Anyone reaching the server directly cannot pass for someone else.
function visitorAddress(req) {
  const peer = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
  const viaCloudflare = CLOUDFLARE.check(peer, peer.includes(':') ? 'ipv6' : 'ipv4');
  return (viaCloudflare && req.headers['cf-connecting-ip']) || peer;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('too large'));
        req.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parse(raw, contentType = '') {
  if (contentType.includes('application/json')) {
    const data = JSON.parse(raw);
    return data && typeof data === 'object' ? data : {};
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

const clean = (value, max) => String(value ?? '').replace(/\r/g, '').trim().slice(0, max);
// A header value must stay on one line.
const oneLine = (value) => value.replace(/[\n\t]+/g, ' ');

function validate(fields) {
  const name = oneLine(clean(fields.name, LIMITS.name));
  const email = oneLine(clean(fields.email, LIMITS.email));
  const message = clean(fields.message, LIMITS.message);
  const valid = name.length > 0 && /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email) && message.length >= 10;
  return valid ? { name, email, message } : null;
}

// Tokens: "<issued at, base 36>.<random>.<signature>".
function createTokens() {
  const secret = crypto.randomBytes(32);
  const spent = new Map(); // random part -> when it was used, kept until the token would have expired anyway
  let pruned = Date.now();
  const sign = (payload) => crypto.createHmac('sha256', secret).update(payload).digest('base64url');

  function issue() {
    const payload = `${Date.now().toString(36)}.${crypto.randomBytes(12).toString('base64url')}`;
    return `${payload}.${sign(payload)}`;
  }

  const solved = (token, answer) =>
    /^\d{1,12}$/.test(answer) && crypto.createHash('sha256').update(`${token}.${answer}`).digest().readUInt32BE(0) >>> (32 - TOKEN.bits) === 0;

  // The random part of a token that is genuine, old enough, recent enough, not used yet
  // and comes with the answer to its puzzle.
  function verify(token, answer) {
    const [time, nonce, signature, extra] = String(token ?? '').split('.');
    if (!time || !nonce || !signature || extra !== undefined) return null;
    const expected = Buffer.from(sign(`${time}.${nonce}`));
    const given = Buffer.from(signature);
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
    const age = Date.now() - parseInt(time, 36);
    return age >= TOKEN.minAge && age <= TOKEN.maxAge && !spent.has(nonce) && solved(token, String(answer ?? '')) ? nonce : null;
  }

  function spend(nonce) {
    const now = Date.now();
    if (now - pruned > 60_000) {
      for (const [key, at] of spent) if (now - at > TOKEN.maxAge) spent.delete(key);
      pruned = now;
    }
    spent.set(nonce, now);
  }

  return { issue, verify, spend };
}

export function createContactHandler(env = process.env) {
  const production = env.NODE_ENV === 'production';
  const allowedHosts = (env.SITE_HOSTS || 'inkofpixel.com,www.inkofpixel.com,localhost').split(',').map((host) => host.trim());
  const transport = env.SMTP_HOST
    ? nodemailer.createTransport({
        host: env.SMTP_HOST,
        port: Number(env.SMTP_PORT) || 587,
        secure: Number(env.SMTP_PORT) === 465,
        auth: env.SMTP_USERNAME ? { user: env.SMTP_USERNAME, pass: env.SMTP_PASSWORD } : undefined,
      })
    : null;
  if (!transport) console.warn(production ? 'contact form: SMTP_HOST is not set, messages cannot be sent' : 'contact form: no SMTP_HOST, messages are printed here instead of sent');

  const tokens = createTokens();
  const recent = new Map(); // address -> timestamps of its recent messages
  function limited(address) {
    const now = Date.now();
    const times = (recent.get(address) || []).filter((time) => now - time < RATE.windowMs);
    if (times.length >= RATE.max) {
      recent.set(address, times);
      return true;
    }
    times.push(now);
    recent.set(address, times);
    if (recent.size > 5000) {
      for (const [key, sent] of recent) if (now - sent.at(-1) >= RATE.windowMs) recent.delete(key);
    }
    return false;
  }

  async function deliver({ name, email, message }, lang, suspect) {
    const mail = {
      from: env.CONTACT_FROM || env.CONTACT_TO,
      to: env.CONTACT_TO,
      replyTo: { name, address: email },
      subject: `${suspect ? '[spam?] ' : ''}[inkofpixel.com] Messaggio da ${name}`,
      text: `Nome: ${name}\nEmail: ${email}\nLingua del sito: ${lang}\n\n${message}\n`,
    };
    if (!transport) {
      if (production) throw new Error('SMTP is not configured');
      console.log('contact form (not sent):', mail);
      return;
    }
    await transport.sendMail(mail);
  }

  return async function handleContact(req, res) {
    const wantsJson = (req.headers.accept || '').includes('application/json');
    let lang = 'en';
    // One line per message, to see what gets through and what is stopped where. It says how
    // the message was sent, never who sent it or what it says.
    const record = (outcome, signs = []) =>
      console.log(`contact form: ${outcome}${signs.length ? ` (${signs.join(', ')})` : ''}, ${wantsJson ? 'page' : 'plain form'}, ${lang}, ${JSON.stringify(String(req.headers['user-agent'] ?? '').slice(0, 200))}`);
    // A form posted by the browser itself, not by the page, is answered with a redirect back
    // to the contacts page, where #sent or #not-sent shows the outcome.
    const reply = (status, error) => {
      if (wantsJson) {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(error ? { ok: false, error } : { ok: true }));
      } else {
        res.writeHead(303, { Location: `${CONTACT_PAGE[lang]}#${error ? 'not-sent' : 'sent'}`, 'Cache-Control': 'no-store' });
        res.end();
      }
    };

    try {
      if (new URL(req.url, 'http://localhost').pathname === '/api/contact/token') {
        if (req.method !== 'GET') return reply(405, 'method');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ token: tokens.issue(), bits: TOKEN.bits, wait: TOKEN.minAge }));
        return;
      }
      if (req.method !== 'POST') return reply(405, 'method');
      const origin = req.headers.origin;
      if (origin && !allowedHosts.includes(new URL(origin).hostname)) {
        record('sent from another site');
        return reply(403, 'origin');
      }

      const fields = parse(await readBody(req), req.headers['content-type']);
      if (fields.lang === 'it') lang = 'it';
      // The "website" field is hidden from people: only bots fill it. Answer as if it worked.
      if (clean(fields.website, 200)) {
        record('trap field filled');
        return reply(200);
      }

      const data = validate(fields);
      if (!data) {
        record('invalid fields');
        return reply(422, 'invalid');
      }
      // Missing (a bot posting straight here), forged, too quick, reused or unsolved.
      const nonce = tokens.verify(fields.token, fields.answer);
      if (!nonce) {
        record(fields.token ? 'token refused' : 'no token');
        return reply(403, 'token');
      }

      // A token counts as used only for a message within the limit, so refused messages
      // leave nothing behind.
      if (limited(visitorAddress(req))) {
        record('over the limit');
        return reply(429, 'rate');
      }
      tokens.spend(nonce);

      const { signs, suspect } = spamSigns(data);
      await deliver(data, lang, suspect);
      record(suspect ? 'delivered as suspect' : 'delivered', signs);
      return reply(200);
    } catch (error) {
      // What could not be read as JSON is quoted in the error, and is the visitor's text.
      const unreadable = error instanceof SyntaxError;
      record(unreadable ? 'unreadable' : error.message === 'too large' ? 'too large' : 'failed');
      if (!unreadable) console.error('contact form:', error.message);
      return reply(error.message === 'too large' ? 413 : unreadable ? 400 : 500, unreadable ? 'invalid' : 'unavailable');
    }
  };
}
