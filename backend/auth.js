const express = require('express');
const crypto = require('crypto');
const store = require('./store');
const { sendMail, configured } = require('./mailer');
const push = require('./push');
const telegram = require('./telegram');

const router = express.Router();

const CODE_TTL_MS = 10 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const MAX_CODES_PER_HOUR = 5;
const MAX_VERIFY_ATTEMPTS = 5;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\+?[\d\s\-()]{6,30}$/;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && EMAIL_RE.test(email) ? email : null;
}

// بيرجّع نص بعد التقليم، أو null لو مش نص أو أطول من الحد
function cleanText(value, max) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text.length <= max ? text : null;
}

const hits = new Map();
function rateLimit(limit, windowMs) {
  return (req, res, next) => {
    const key = `${req.ip}:${req.baseUrl}${req.path}`;
    const now = Date.now();
    const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (recent.length >= limit) return res.status(429).json({ error: 'rate_limited' });
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 5000) hits.clear();
    next();
  };
}

function publicUser(user) {
  return { email: user.email, name: user.name || '', phone: user.phone || '' };
}

async function requireAuth(req, res, next) {
  try {
    const match = /^Bearer ([a-f0-9]{64})$/.exec(req.get('authorization') || '');
    if (!match) return res.status(401).json({ error: 'unauthorized' });
    const key = sha256(match[1]);
    const session = await store.getSession(key);
    if (!session || session.expiresAt < Date.now()) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    const user = await store.getUser(session.email);
    if (!user) return res.status(401).json({ error: 'unauthorized' });
    req.sessionKey = key;
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

router.post('/auth/request-code', rateLimit(10, 60 * 1000), async (req, res, next) => {
  try {
    const email = normalizeEmail(req.body.email);
    if (!email) return res.status(400).json({ error: 'invalid_email' });

    const now = Date.now();
    const previous = await store.getCode(email);
    if (previous && now - previous.sentAt < RESEND_COOLDOWN_MS) {
      return res.status(429).json({ error: 'cooldown' });
    }
    const history = ((previous && previous.history) || []).filter((t) => now - t < 3600 * 1000);
    if (history.length >= MAX_CODES_PER_HOUR) {
      return res.status(429).json({ error: 'too_many_requests' });
    }

    const code = String(crypto.randomInt(100000, 1000000));
    try {
      await sendMail({
        to: email,
        subject: 'Aqua Trip Hurghada - confirmation number',
        text:
          `Your Aqua Trip Hurghada confirmation number is: ${code}\n\n` +
          `It is valid for 10 minutes. If you did not ask for it, you can ignore this email.\n\n` +
          `رقم التأكيد الخاص بك في Aqua Trip Hurghada: ${code}\n` +
          `صالح لمدة 10 دقايق. لو مطلبتش الكود ده تجاهل الرسالة.`,
      });
    } catch (err) {
      console.error('فشل إرسال إيميل الكود:', err.message);
      return res.status(502).json({ error: 'mail_failed' });
    }

    const salt = crypto.randomBytes(8).toString('hex');
    await store.setCode(email, {
      hash: sha256(salt + code),
      salt,
      expiresAt: now + CODE_TTL_MS,
      attempts: 0,
      sentAt: now,
      history: [...history, now],
    });
    if (!configured) console.log(`[DEV] confirmation number for ${email}: ${code}`);
    await store.prune();
    res.json({ ok: true, dev: !configured });
  } catch (err) {
    next(err);
  }
});

router.post('/auth/verify', rateLimit(20, 60 * 1000), async (req, res, next) => {
  try {
    const email = normalizeEmail(req.body.email);
    const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';
    if (!email) return res.status(400).json({ error: 'invalid_email' });

    const record = await store.getCode(email);
    if (!record || record.expiresAt < Date.now() || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: 'invalid_code' });
    }
    if (record.attempts >= MAX_VERIFY_ATTEMPTS) {
      return res.status(429).json({ error: 'too_many_attempts' });
    }

    await store.incrementCodeAttempts(email);
    const expected = Buffer.from(record.hash);
    const actual = Buffer.from(sha256(record.salt + code));
    if (!crypto.timingSafeEqual(expected, actual)) {
      return res.status(400).json({ error: 'invalid_code' });
    }
    await store.deleteCode(email);

    const now = new Date().toISOString();
    const name = cleanText(req.body.name, 100);
    const phone = cleanText(req.body.phone, 30);
    const patch = { verifiedAt: now };
    if (name) patch.name = name;
    if (phone && PHONE_RE.test(phone)) patch.phone = phone;
    const user = await store.upsertUser(email, patch);

    const token = crypto.randomBytes(32).toString('hex');
    await store.setSession(sha256(token), { email, expiresAt: Date.now() + SESSION_TTL_MS });
    await store.prune();
    res.json({ token, user: publicUser(user) });
  } catch (err) {
    next(err);
  }
});

/* ---------- Social sign-in (Google / Facebook) ---------- */
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const FRONTEND_URL = (process.env.FRONTEND_URL || 'http://localhost:8082').replace(/\/$/, '');
const PUBLIC_BACKEND_URL = (process.env.PUBLIC_BACKEND_URL || `http://localhost:${process.env.PORT || 4001}`).replace(/\/$/, '');

// الـ state بتاع OAuth بقى توكن موقّع (HMAC) بدل ما يتخزن في الرام، عشان يشتغل صح
// على استضافة serverless (زي Vercel) اللي ممكن تبعت كل ريكوست لنسخة سيرفر مختلفة
function oauthStateKey() {
  return process.env.GOOGLE_CLIENT_SECRET || process.env.FACEBOOK_APP_SECRET || 'dev-oauth-state-secret';
}

function createOAuthState(returnPath) {
  const payload = { returnPath, expiresAt: Date.now() + OAUTH_STATE_TTL_MS };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', oauthStateKey()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function consumeOAuthState(token) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  const expectedSig = crypto.createHmac('sha256', oauthStateKey()).update(body).digest('base64url');
  const sigBuf = Buffer.from(sig || '');
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return payload.expiresAt >= Date.now() ? payload : null;
  } catch {
    return null;
  }
}

// بيمنع الـ open redirect: يقبل بس مسار محلي زي /index.html
function safeReturnPath(raw) {
  const value = typeof raw === 'string' ? raw : '';
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('://')) return '/index.html';
  return value;
}

function redirectWithError(res, returnPath, code) {
  res.redirect(`${FRONTEND_URL}${returnPath}?authError=${encodeURIComponent(code)}`);
}

async function finishOAuthLogin(res, returnPath, email, name) {
  const now = new Date().toISOString();
  const patch = { verifiedAt: now };
  if (name) patch.name = name;
  await store.upsertUser(email, patch);
  const token = crypto.randomBytes(32).toString('hex');
  await store.setSession(sha256(token), { email, expiresAt: Date.now() + SESSION_TTL_MS });
  await store.prune();
  res.redirect(`${FRONTEND_URL}${returnPath}?authToken=${token}`);
}

router.get('/auth/google/start', (req, res) => {
  const returnPath = safeReturnPath(req.query.return);
  if (!process.env.GOOGLE_CLIENT_ID) return redirectWithError(res, returnPath, 'google_not_configured');
  const state = createOAuthState(returnPath);
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id', process.env.GOOGLE_CLIENT_ID);
  url.searchParams.set('redirect_uri', process.env.GOOGLE_REDIRECT_URI || `${PUBLIC_BACKEND_URL}/api/auth/google/callback`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('state', state);
  url.searchParams.set('access_type', 'online');
  url.searchParams.set('prompt', 'select_account');
  res.redirect(url.toString());
});

router.get('/auth/google/callback', async (req, res, next) => {
  const entry = consumeOAuthState(req.query.state);
  const returnPath = entry ? entry.returnPath : '/index.html';
  try {
    if (!entry) return redirectWithError(res, returnPath, 'invalid_state');
    if (req.query.error) return redirectWithError(res, returnPath, 'google_denied');
    if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
      return redirectWithError(res, returnPath, 'google_not_configured');
    }
    const redirectUri = process.env.GOOGLE_REDIRECT_URI || `${PUBLIC_BACKEND_URL}/api/auth/google/callback`;
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(req.query.code || ''),
        client_id: process.env.GOOGLE_CLIENT_ID,
        client_secret: process.env.GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }),
    });
    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || !tokenData.access_token) return redirectWithError(res, returnPath, 'google_token_failed');

    const profileRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const profile = await profileRes.json();
    const email = normalizeEmail(profile.email);
    if (!profileRes.ok || !email || !profile.email_verified) {
      return redirectWithError(res, returnPath, 'google_no_email');
    }
    await finishOAuthLogin(res, returnPath, email, cleanText(profile.name || '', 100));
  } catch (err) {
    next(err);
  }
});

router.get('/auth/facebook/start', (req, res) => {
  const returnPath = safeReturnPath(req.query.return);
  if (!process.env.FACEBOOK_APP_ID) return redirectWithError(res, returnPath, 'facebook_not_configured');
  const state = createOAuthState(returnPath);
  const url = new URL('https://www.facebook.com/v20.0/dialog/oauth');
  url.searchParams.set('client_id', process.env.FACEBOOK_APP_ID);
  url.searchParams.set('redirect_uri', process.env.FACEBOOK_REDIRECT_URI || `${PUBLIC_BACKEND_URL}/api/auth/facebook/callback`);
  url.searchParams.set('state', state);
  url.searchParams.set('scope', 'email,public_profile');
  url.searchParams.set('response_type', 'code');
  res.redirect(url.toString());
});

router.get('/auth/facebook/callback', async (req, res, next) => {
  const entry = consumeOAuthState(req.query.state);
  const returnPath = entry ? entry.returnPath : '/index.html';
  try {
    if (!entry) return redirectWithError(res, returnPath, 'invalid_state');
    if (req.query.error) return redirectWithError(res, returnPath, 'facebook_denied');
    if (!process.env.FACEBOOK_APP_ID || !process.env.FACEBOOK_APP_SECRET) {
      return redirectWithError(res, returnPath, 'facebook_not_configured');
    }
    const redirectUri = process.env.FACEBOOK_REDIRECT_URI || `${PUBLIC_BACKEND_URL}/api/auth/facebook/callback`;
    const tokenUrl = new URL('https://graph.facebook.com/v20.0/oauth/access_token');
    tokenUrl.searchParams.set('client_id', process.env.FACEBOOK_APP_ID);
    tokenUrl.searchParams.set('client_secret', process.env.FACEBOOK_APP_SECRET);
    tokenUrl.searchParams.set('redirect_uri', redirectUri);
    tokenUrl.searchParams.set('code', String(req.query.code || ''));
    const tokenRes = await fetch(tokenUrl);
    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || !tokenData.access_token) return redirectWithError(res, returnPath, 'facebook_token_failed');

    const profileRes = await fetch(
      `https://graph.facebook.com/me?fields=id,name,email&access_token=${encodeURIComponent(tokenData.access_token)}`
    );
    const profile = await profileRes.json();
    const email = normalizeEmail(profile.email);
    if (!profileRes.ok || !email) return redirectWithError(res, returnPath, 'facebook_no_email');
    await finishOAuthLogin(res, returnPath, email, cleanText(profile.name || '', 100));
  } catch (err) {
    next(err);
  }
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: publicUser(req.user) });
});

router.patch('/me', requireAuth, async (req, res, next) => {
  try {
    const name = cleanText(req.body.name, 100);
    const phone = cleanText(req.body.phone, 30);
    if (name === null || phone === null || (phone && !PHONE_RE.test(phone))) {
      return res.status(400).json({ error: 'invalid_input' });
    }
    const user = await store.upsertUser(req.user.email, { name, phone });
    res.json({ user: publicUser(user) });
  } catch (err) {
    next(err);
  }
});

router.post('/logout', requireAuth, async (req, res, next) => {
  try {
    await store.deleteSession(req.sessionKey);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

async function newBookingRef() {
  for (;;) {
    let ref = 'MH-';
    for (let i = 0; i < 6; i++) ref += REF_ALPHABET[crypto.randomInt(REF_ALPHABET.length)];
    if (!(await store.refExists(ref))) return ref;
  }
}

const TRAVEL_TYPES = {
  alone: { en: 'Alone', ar: 'لوحده' },
  couple: { en: 'Couple', ar: 'زوجين' },
  family: { en: 'Family', ar: 'عيلة' },
  friends: { en: 'Friends / group', ar: 'أصحاب / مجموعة' },
};

// الإيميل اللي بيوصله إشعار كل حجز جديد - لو مش مضبوط بيتبعت لإيميل Gmail نفسه اللي بيبعت
const OWNER_EMAIL = process.env.OWNER_EMAIL || process.env.GMAIL_USER || '';

const DEFAULT_CURRENCY = "€";
const DEFAULT_EXPENSE_CURRENCY = "ج.م";
const formatMoney = (n) => Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });

function ownerBookingText(b, currency) {
  const lines = [
    `🆕 حجز جديد - ${b.ref}`,
    '',
    `👤 الاسم: ${b.name || '-'}`,
    `📱 الموبايل: ${b.phone}`,
    `✉️ الإيميل: ${b.email}`,
    `🌍 الجنسية: ${b.nationality}`,
    `🎂 السن: ${b.age}`,
    '',
    `👥 مسافر: ${TRAVEL_TYPES[b.travelType].ar}`,
    `🧑 بالغين: ${b.adults}`,
    `🧒 أطفال: ${b.children}${b.children && b.childrenAges ? ` (أعمارهم: ${b.childrenAges})` : ''}`,
    `👨‍👩‍👧 إجمالي الأفراد: ${b.persons}`,
    '',
    `📍 الرحلة: ${b.destination}`,
    `📅 الميعاد: ${b.dateTime.replace('T', ' ')}`,
    `🏨 الفندق / مكان التوصيل: ${b.hotel || '-'}`,
    `💰 السعر: ${b.amount != null ? `${formatMoney(b.amount)} ${currency}` : 'مش متحدد - حدد أسعار الرحلات من صفحة الأدمن > الإعدادات'}`,
  ];
  if (b.request) lines.push(`📝 طلبات خاصة: ${b.request}`);
  return lines.join('\n');
}

// إشعار على كل موبايل مفعّل. بيتبعت بس للي لسه أدمن
async function pushToAdmins(message) {
  if (!push.publicKey) return;
  const subs = (await store.getPushSubscriptions()).filter((s) => ADMIN_EMAILS.includes(s.email));
  await Promise.all(subs.map(async (s) => {
    try {
      if (!(await push.sendPush(s, message))) await store.deletePushSubscription(s.endpoint);
    } catch (err) {
      console.error('فشل إشعار الموبايل:', err.statusCode || '', err.message);
    }
  }));
}

async function telegramToAdmins(text, buttons) {
  const token = await store.getSetting('telegram_token');
  if (!token) return 0;
  const chats = await store.getTelegramChats();
  const results = await Promise.all(chats.map(async (c) => {
    const r = await telegram.sendMessage(token, c.id, text, buttons);
    if (r === 'blocked') await store.deleteTelegramChats(c.id);
    return r;
  }));
  return results.filter((r) => r === 'sent').length;
}

function bookingButtons(b) {
  const buttons = [{ text: '📋 افتح الداشبورد', url: 'https://admin.aquatriphurghada.com/' }];
  // واتساب محتاج كود الدولة، فالزرار بيظهر بس لو الرقم مكتوب بيه
  const phone = b.phone.trim();
  if (/^(\+|00)/.test(phone)) {
    buttons.unshift({ text: '💬 واتساب العميل', url: `https://wa.me/${phone.replace(/\D/g, '').replace(/^00/, '')}` });
  }
  return buttons;
}

function bookingPush(b, currency) {
  const lines = [
    `👤 ${b.name || '-'} · عدد الأفراد: ${b.persons}`,
    `📅 ${b.dateTime.replace('T', ' ')}`,
    `🏨 ${b.hotel || '-'}`,
  ];
  if (b.amount != null) lines.push(`💰 ${formatMoney(b.amount)} ${currency}`);
  return { title: `🆕 حجز جديد: ${b.destination}`, body: lines.join('\n'), tag: b.ref };
}

// بيبلغ صاحب الشركة بالحجز (إيميل + إشعار موبايل + تليجرام + واتساب لو البوت شغال). مابيوقعش الحجز لو الإشعار فشل
async function notifyOwner(req, booking) {
  const currency = (await store.getSetting("currency")) || DEFAULT_CURRENCY;
  const text = ownerBookingText(booking, currency);
  const whatsapp = req.app.get('notifyOwnerWhatsApp');
  const jobs = [pushToAdmins(bookingPush(booking, currency)), telegramToAdmins(text, bookingButtons(booking))];
  if (OWNER_EMAIL) {
    jobs.push(sendMail({ to: OWNER_EMAIL, subject: `🆕 حجز جديد ${booking.ref} - ${booking.destination}`, text }));
  }
  if (whatsapp) jobs.push(Promise.resolve().then(() => whatsapp(text)));
  const results = await Promise.allSettled(jobs);
  results.forEach((r) => {
    if (r.status === 'rejected') console.error('فشل إشعار صاحب الشركة بالحجز:', r.reason && r.reason.message);
  });
  if (!OWNER_EMAIL && !whatsapp) console.log(`[DEV] إشعار حجز لصاحب الشركة:\n${text}\n`);
}

// رحلات سعرها للمركب كله مهما كان عدد الأفراد (متخزن في خانة سعر البالغ)
const PER_BOAT_TRIPS = ['Speedboat Trip'];
const isPerBoat = (destination) => PER_BOAT_TRIPS.some((t) => t.toLowerCase() === destination.toLowerCase());

function tripAmount(destination, price, adults, children) {
  if (!price) return null;
  return isPerBoat(destination) ? price.adultPrice : adults * price.adultPrice + children * price.childPrice;
}

function toInt(value) {
  const n = Number(value);
  return Number.isInteger(n) ? n : NaN;
}

router.post('/bookings', requireAuth, rateLimit(20, 60 * 1000), async (req, res, next) => {
  try {
    const destination = cleanText(req.body.destination, 100);
    const dateTime = cleanText(req.body.dateTime, 40);
    const request = cleanText(req.body.request || '', 1000);
    const name = cleanText(req.body.name || '', 100);
    const phone = cleanText(req.body.phone, 30);
    const nationality = cleanText(req.body.nationality, 60);
    const age = toInt(req.body.age);
    const travelType = typeof req.body.travelType === 'string' ? req.body.travelType : '';
    const adults = toInt(req.body.adults);
    const children = toInt(req.body.children || 0);
    const childrenAges = cleanText(req.body.childrenAges || '', 100);
    const hotel = cleanText(req.body.hotel || '', 150);

    const when = dateTime ? Date.parse(dateTime) : NaN;
    if (
      !destination ||
      Number.isNaN(when) ||
      when < Date.now() ||
      !phone ||
      !PHONE_RE.test(phone) ||
      !nationality ||
      !(age >= 1 && age <= 120) ||
      !TRAVEL_TYPES[travelType] ||
      !(adults >= 1 && adults <= 30) ||
      !(children >= 0 && children <= 20) ||
      (travelType === 'alone' && (adults !== 1 || children !== 0)) ||
      childrenAges === null ||
      hotel === null ||
      request === null ||
      name === null
    ) {
      return res.status(400).json({ error: 'invalid_input' });
    }

    const profilePatch = {};
    if (name && !req.user.name) profilePatch.name = name;
    if (!req.user.phone) profilePatch.phone = phone;
    if (Object.keys(profilePatch).length) {
      req.user = await store.upsertUser(req.user.email, profilePatch);
    }

    // السعر بيتحسب من أسعار الرحلة (بالغ/طفل) اللي صاحب الشركة حاططها، ويقدر يعدّله بعدين
    const price = await store.getTripPrice(destination);
    const amount = tripAmount(destination, price, adults, children);

    const booking = {
      id: crypto.randomUUID(),
      ref: await newBookingRef(),
      email: req.user.email,
      name: name || req.user.name || '',
      phone,
      nationality,
      age,
      travelType,
      adults,
      children,
      childrenAges: children ? childrenAges : '',
      hotel,
      destination,
      dateTime,
      persons: adults + children,
      amount,
      category: TRAVEL_TYPES[travelType].en,
      request,
      status: 'pending', // صاحب الشركة بيأكده من صفحة الأدمن
      createdAt: new Date().toISOString(),
    };
    await store.addBooking(booking);

    let emailSent = false;
    try {
      emailSent = await sendMail({
        to: booking.email,
        subject: `Aqua Trip Hurghada - booking ${booking.ref}`,
        text:
          `Your booking is confirmed.\n\nBooking number: ${booking.ref}\n` +
          `Trip: ${booking.destination}\nDate: ${booking.dateTime.replace('T', ' ')}\n` +
          `Adults: ${booking.adults}\nChildren: ${booking.children}\n` +
          `Pickup: ${booking.hotel || '-'}\n\n` +
          `Our team will contact you on WhatsApp (${booking.phone}) to confirm the pickup time.\n\n` +
          `تم تأكيد حجزك. رقم الحجز: ${booking.ref}`,
      });
    } catch (err) {
      console.error('فشل إرسال إيميل تأكيد الحجز:', err.message);
    }
    await notifyOwner(req, booking);
    res.status(201).json({ booking, emailSent });
  } catch (err) {
    next(err);
  }
});

router.get('/bookings', requireAuth, async (req, res, next) => {
  try {
    const mine = await store.getBookingsByEmail(req.user.email);
    res.json({ bookings: mine });
  } catch (err) {
    next(err);
  }
});

/* ---------- Admin (صفحة إدارة الحجوزات لصاحب الشركة) ---------- */
// الأدمن بيدخل بنفس كود الإيميل العادي، والسيرفر بيتأكد إن إيميله في ADMIN_EMAILS
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || process.env.OWNER_EMAIL || '')
  .split(',')
  .map((e) => normalizeEmail(e))
  .filter(Boolean);
const BOOKING_STATUSES = ['pending', 'confirmed', 'completed', 'cancelled'];

function requireAdmin(req, res, next) {
  if (!ADMIN_EMAILS.includes(req.user.email)) return res.status(403).json({ error: 'not_admin' });
  next();
}

router.get('/admin/bookings', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    res.json({ bookings: await store.getAllBookings(2000) });
  } catch (err) {
    next(err);
  }
});

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;
const bookingDay = (b) => String(b.dateTime).slice(0, 10);

// مبلغ صحيح: رقم من 0 لـ 10 مليون بحد أقصى قرشين بعد العلامة
function parseAmount(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 1e7) return null;
  return Math.round(n * 100) / 100;
}

// الحالة "status" أو السعر "amount" (أو الاتنين). السعر مايتعدلش في يوم متقفل
router.patch('/admin/bookings/:id', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const { status } = req.body;
    const hasAmount = Object.prototype.hasOwnProperty.call(req.body, 'amount');
    const amount = hasAmount && req.body.amount !== null ? parseAmount(req.body.amount) : null;
    if (
      !/^[0-9a-f-]{36}$/i.test(req.params.id) ||
      (status === undefined && !hasAmount) ||
      (status !== undefined && !BOOKING_STATUSES.includes(status)) ||
      (hasAmount && req.body.amount !== null && amount === null)
    ) {
      return res.status(400).json({ error: 'invalid_input' });
    }
    let booking = await store.getBooking(req.params.id);
    if (!booking) return res.status(404).json({ error: 'not_found' });
    if (hasAmount && (await store.getClosing(bookingDay(booking)))) return res.status(409).json({ error: 'day_closed' });
    if (status !== undefined) booking = await store.updateBookingStatus(req.params.id, status);
    if (hasAmount) booking = await store.updateBookingAmount(req.params.id, amount);
    res.json({ booking });
  } catch (err) {
    next(err);
  }
});

// مسح نهائي لحجز ملغي. أي حالة تانية بترجع 409 (الحجوزات الملغية مش داخلة في الحسابات، فالتقفيل مش بيتأثر)
router.delete('/admin/bookings/:id', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'invalid_input' });
    if (await store.deleteCancelledBooking(req.params.id)) return res.json({ ok: true });
    const exists = await store.getBooking(req.params.id);
    res.status(exists ? 409 : 404).json({ error: exists ? 'not_cancelled' : 'not_found' });
  } catch (err) {
    next(err);
  }
});

/* ---------- دخول الأدمن باليوزر والباسورد ---------- */
// الباسورد متخزن scrypt + salt بس (عمره ما بيتخزن زي ما هو). بعد 5 محاولات غلط الحساب بيتقفل 15 دقيقة
const scrypt = require('util').promisify(crypto.scrypt);
const USERNAME_RE = /^[a-z0-9._-]{2,40}$/;
const MAX_LOGIN_FAILURES = 5;
const LOCK_MS = 15 * 60 * 1000;
const hashPassword = async (password, salt) => (await scrypt(password, salt, 64)).toString('hex');

async function startSession(res, email) {
  const token = crypto.randomBytes(32).toString('hex');
  await store.setSession(sha256(token), { email, expiresAt: Date.now() + SESSION_TTL_MS });
  await store.prune();
  return token;
}

router.post('/admin/login', rateLimit(20, 15 * 60 * 1000), async (req, res, next) => {
  try {
    const username = typeof req.body.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (!username || !password || password.length > 200) return res.status(400).json({ error: 'bad_credentials' });

    const admin = await store.getAdminByUsername(username);
    if (!admin) {
      await hashPassword(password, '0'.repeat(32)); // نفس الوقت تقريباً، عشان محدش يعرف اليوزر موجود ولا لأ
      return res.status(401).json({ error: 'bad_credentials' });
    }
    if (admin.lockedUntil > Date.now()) {
      return res.status(429).json({ error: 'locked', minutes: Math.ceil((admin.lockedUntil - Date.now()) / 60000) });
    }
    const expected = Buffer.from(admin.hash, 'hex');
    const actual = Buffer.from(await hashPassword(password, admin.salt), 'hex');
    if (!crypto.timingSafeEqual(expected, actual)) {
      const failures = admin.failedAttempts + 1;
      const locked = failures >= MAX_LOGIN_FAILURES;
      await store.setAdminFailures(admin.email, locked ? 0 : failures, locked ? Date.now() + LOCK_MS : 0);
      return res.status(locked ? 429 : 401).json(locked ? { error: 'locked', minutes: LOCK_MS / 60000 } : { error: 'bad_credentials' });
    }
    if (!ADMIN_EMAILS.includes(admin.email)) return res.status(403).json({ error: 'not_admin' });
    if (admin.failedAttempts) await store.setAdminFailures(admin.email, 0, 0);
    if (!(await store.getUser(admin.email))) await store.upsertUser(admin.email, { verifiedAt: new Date().toISOString() });
    res.json({ token: await startSession(res, admin.email) });
  } catch (err) {
    next(err);
  }
});

// لينك إعداد لمرة واحدة: لو كود الإيميل مش بيوصل، صاحب الشركة يدخل بمفتاح ADMIN_SETUP_KEY (متحط على Vercel)
// ويعمل اليوزر والباسورد. بيبطل يشتغل لوحده أول ما الأدمن يبقى ليه يوزر وباسورد
router.post('/admin/setup-login', rateLimit(10, 15 * 60 * 1000), async (req, res, next) => {
  try {
    const expected = process.env.ADMIN_SETUP_KEY || '';
    const key = typeof req.body.key === 'string' ? req.body.key : '';
    const email = ADMIN_EMAILS[0];
    const a = Buffer.from(sha256(key)), b = Buffer.from(sha256(expected));
    if (expected.length < 32 || !email || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'bad_setup_key' });
    if (await store.getAdminByEmail(email)) return res.status(410).json({ error: 'setup_used' });
    if (!(await store.getUser(email))) await store.upsertUser(email, { verifiedAt: new Date().toISOString() });
    res.json({ token: await startSession(res, email) });
  } catch (err) {
    next(err);
  }
});

router.get('/admin/account', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const admin = await store.getAdminByEmail(req.user.email);
    res.json({ email: req.user.email, username: admin ? admin.username : null });
  } catch (err) {
    next(err);
  }
});

// أول مرة (بعد الدخول بكود الإيميل) أو لتغيير اليوزر/الباسورد
router.put('/admin/account', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const username = typeof req.body.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (!USERNAME_RE.test(username)) return res.status(400).json({ error: 'bad_username' });
    if (password.length < 8 || password.length > 200) return res.status(400).json({ error: 'weak_password' });
    const salt = crypto.randomBytes(16).toString('hex');
    const ok = await store.setAdminCredentials(req.user.email, username, await hashPassword(password, salt), salt);
    if (!ok) return res.status(409).json({ error: 'username_taken' });
    res.json({ username });
  } catch (err) {
    next(err);
  }
});

/* ---------- الأسعار والإعدادات ---------- */
// سعر اليورو بالجنيه بيتجاب لوحده من أسعار السوق وبيتحفظ، وبيتحدّث لو عدّى عليه أكتر من RATE_MAX_AGE
const RATE_MAX_AGE = 3 * 60 * 60 * 1000;
const RATE_SOURCES = [
  ['open.er-api.com', 'https://open.er-api.com/v6/latest/EUR', (j) => j && j.result === 'success' && j.rates && j.rates.EGP],
  ['currency-api', 'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/eur.json', (j) => j && j.eur && j.eur.egp],
];
let rateRefresh = null; // طلب تحديث واحد بس في نفس الوقت

async function fetchEurEgp() {
  for (const [source, url, pick] of RATE_SOURCES) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(4000) });
      if (!r.ok) continue;
      const v = Number(pick(await r.json()));
      if (Number.isFinite(v) && v > 1 && v < 10000) return { rate: round2(v), source };
    } catch (err) {
      // جرّب المصدر اللي بعده
    }
  }
  return null;
}

// force: تحديث دلوقتي حتى لو السعر المحفوظ لسه جديد (زرار "حدّث السعر" في الإعدادات)
async function currentRate(force = false) {
  const [saved, savedAt, savedSource, manual] = await Promise.all([
    store.getSetting('eur_rate_auto'), store.getSetting('eur_rate_auto_at'), store.getSetting('eur_rate_auto_source'), store.getSetting('eur_rate'),
  ]);
  if (!force && saved && Date.now() - Number(savedAt) < RATE_MAX_AGE) {
    return { rate: Number(saved), rateUpdatedAt: Number(savedAt), rateSource: savedSource || '', rateAuto: true };
  }
  if (!rateRefresh) {
    rateRefresh = (async () => {
      const fresh = await fetchEurEgp();
      if (fresh) {
        const at = Date.now();
        await store.setSetting('eur_rate_auto', String(fresh.rate));
        await store.setSetting('eur_rate_auto_at', String(at));
        await store.setSetting('eur_rate_auto_source', fresh.source);
        return { ...fresh, at };
      }
      return null;
    })().finally(() => { rateRefresh = null; });
  }
  const fresh = await rateRefresh;
  if (fresh) return { rate: fresh.rate, rateUpdatedAt: fresh.at, rateSource: fresh.source, rateAuto: true };
  // مصادر الأسعار مش شغالة: آخر سعر اتجاب، ولو مفيش خالص السعر اللي اتكتب بالإيد
  if (saved) return { rate: Number(saved), rateUpdatedAt: Number(savedAt), rateSource: savedSource || '', rateAuto: true, rateStale: true };
  return { rate: manual ? Number(manual) : null, rateUpdatedAt: null, rateSource: '', rateAuto: false };
}

// الأسعار والدخل باليورو، والمصاريف بالجنيه. سعر التحويل (1 يورو = كام جنيه) بيحوّل الدخل لجنيه عشان نحسب الصافي
async function moneySettings(forceRate = false) {
  const [currency, expenseCurrency, rateInfo] = await Promise.all([
    store.getSetting('currency'), store.getSetting('expense_currency'), currentRate(forceRate),
  ]);
  return {
    currency: currency || DEFAULT_CURRENCY,
    expenseCurrency: expenseCurrency || DEFAULT_EXPENSE_CURRENCY,
    ...rateInfo,
  };
}

router.get('/admin/prices', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    res.json({ prices: await store.getTripPrices(), perBoat: PER_BOAT_TRIPS, ...(await moneySettings()) });
  } catch (err) {
    next(err);
  }
});

router.post('/admin/rate/refresh', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const settings = await moneySettings(true);
    if (!settings.rate || settings.rateStale || !settings.rateAuto) return res.status(503).json({ error: 'rate_unavailable', ...settings });
    res.json(settings);
  } catch (err) {
    next(err);
  }
});

router.put('/admin/prices', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const destination = cleanText(req.body.destination, 100);
    const adultPrice = parseAmount(req.body.adultPrice);
    const childPrice = parseAmount(req.body.childPrice);
    if (!destination || adultPrice === null || childPrice === null) return res.status(400).json({ error: 'invalid_input' });
    await store.setTripPrice(destination, adultPrice, childPrice);
    res.json({ destination, adultPrice, childPrice });
  } catch (err) {
    next(err);
  }
});

router.put('/admin/settings', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    // كل خانة اختيارية، واللي مش مبعوت بيفضل زي ما هو
    const given = (k) => req.body[k] != null && req.body[k] !== '';
    const currency = given('currency') ? cleanText(req.body.currency, 10) : undefined;
    const expenseCurrency = given('expenseCurrency') ? cleanText(req.body.expenseCurrency, 10) : undefined;
    const rate = given('rate') ? parseAmount(req.body.rate) : undefined;
    if (currency === null || currency === '' || expenseCurrency === null || expenseCurrency === '' || rate === null || rate === 0) {
      return res.status(400).json({ error: 'invalid_input' });
    }
    if (currency) await store.setSetting('currency', currency);
    if (expenseCurrency) await store.setSetting('expense_currency', expenseCurrency);
    if (rate) await store.setSetting('eur_rate', String(rate));
    res.json(await moneySettings());
  } catch (err) {
    next(err);
  }
});

/* ---------- حسابات اليوم / الشهر ---------- */
// الدخل = سعر الحجوزات المؤكدة واللي اتنفذت في يوم الرحلة. اللي مستنية تأكيد بتظهر "متوقع" ومش محسوبة
const COUNTED = ['confirmed', 'completed'];
const round2 = (n) => Math.round(n * 100) / 100;

// income باليورو، expenses و net بالجنيه (net = income × rate - expenses). من غير سعر تحويل net بيبقى null
function dayTotals(bookings, expenses, rate) {
  const counted = bookings.filter((b) => COUNTED.includes(b.status));
  const income = round2(counted.reduce((s, b) => s + (b.amount || 0), 0));
  const spent = round2(expenses.reduce((s, e) => s + e.amount, 0));
  return {
    income,
    expenses: spent,
    rate: rate || null,
    net: rate ? round2(income * rate - spent) : null,
    bookingsCount: counted.length,
    missingPrices: counted.filter((b) => b.amount == null).length,
    expected: round2(bookings.filter((b) => b.status === 'pending').reduce((s, b) => s + (b.amount || 0), 0)),
    people: counted.reduce((s, b) => s + (Number(b.persons) || 0), 0),
  };
}

router.get('/admin/finance/day', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const day = String(req.query.date || '');
    if (!DAY_RE.test(day)) return res.status(400).json({ error: 'invalid_input' });
    const [bookings, expenses, closing, settings] = await Promise.all([
      store.getBookingsByDayPrefix(day), store.getExpenses(day, day), store.getClosing(day), moneySettings(),
    ]);
    const active = bookings.filter((b) => b.status !== 'cancelled');
    res.json({ date: day, bookings: active, expenses, closing, totals: dayTotals(active, expenses, settings.rate), ...settings });
  } catch (err) {
    next(err);
  }
});

router.get('/admin/finance/month', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const month = String(req.query.month || '');
    if (!MONTH_RE.test(month)) return res.status(400).json({ error: 'invalid_input' });
    const [y, m] = month.split('-').map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const from = `${month}-01`;
    const to = `${month}-${String(last).padStart(2, '0')}`;
    const [bookings, expenses, closings, settings] = await Promise.all([
      store.getBookingsByDayPrefix(month), store.getExpenses(from, to), store.getClosings(from, to), moneySettings(),
    ]);
    const days = [];
    for (let d = 1; d <= last; d++) {
      const day = `${month}-${String(d).padStart(2, '0')}`;
      const dayBookings = bookings.filter((b) => bookingDay(b) === day && b.status !== 'cancelled');
      const dayExpenses = expenses.filter((e) => e.day === day);
      const closing = closings.find((c) => c.day === day);
      if (!dayBookings.length && !dayExpenses.length && !closing) continue;
      // اليوم المتقفل بيتحسب بسعر التحويل اللي اتقفل بيه
      const rate = (closing && closing.rate) || settings.rate;
      days.push({ date: day, ...dayTotals(dayBookings, dayExpenses, rate), closed: !!closing });
    }
    const sum = (k) => round2(days.reduce((s, d) => s + d[k], 0));
    const net = days.some((d) => d.net == null) ? null : sum('net');
    res.json({ month, days, totals: { income: sum('income'), expenses: sum('expenses'), net, bookingsCount: sum('bookingsCount') }, ...settings });
  } catch (err) {
    next(err);
  }
});

const EXPENSE_CATEGORIES = ['fuel', 'boat', 'food', 'salaries', 'commission', 'equipment', 'rent', 'other'];

router.post('/admin/expenses', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const day = String(req.body.date || '');
    const category = EXPENSE_CATEGORIES.includes(req.body.category) ? req.body.category : null;
    const description = cleanText(req.body.description || '', 200);
    const amount = parseAmount(req.body.amount);
    if (!DAY_RE.test(day) || !category || description === null || !amount) return res.status(400).json({ error: 'invalid_input' });
    if (await store.getClosing(day)) return res.status(409).json({ error: 'day_closed' });
    const expense = await store.addExpense({ id: crypto.randomUUID(), day, category, description, amount });
    res.status(201).json({ expense });
  } catch (err) {
    next(err);
  }
});

router.delete('/admin/expenses/:id', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'invalid_input' });
    const expense = await store.getExpense(req.params.id);
    if (!expense) return res.status(404).json({ error: 'not_found' });
    if (await store.getClosing(expense.day)) return res.status(409).json({ error: 'day_closed' });
    await store.deleteExpense(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// تقفيل اليوم: بيحفظ أرقام اليوم زي ما هي، وبعدها مفيش تعديل على مصاريفه أو أسعار حجوزاته غير لما يتفتح تاني
router.post('/admin/finance/close', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const day = String(req.body.date || '');
    const notes = cleanText(req.body.notes || '', 1000);
    if (!DAY_RE.test(day) || notes === null) return res.status(400).json({ error: 'invalid_input' });
    if (await store.getClosing(day)) return res.status(409).json({ error: 'day_closed' });
    const [bookings, expenses, { rate }] = await Promise.all([store.getBookingsByDayPrefix(day), store.getExpenses(day, day), moneySettings()]);
    if (!rate) return res.status(409).json({ error: 'rate_missing' });
    const totals = dayTotals(bookings.filter((b) => b.status !== 'cancelled'), expenses, rate);
    const ok = await store.addClosing({ day, ...totals, notes, closedBy: req.user.email });
    if (!ok) return res.status(409).json({ error: 'day_closed' });
    res.status(201).json({ closing: await store.getClosing(day) });
  } catch (err) {
    next(err);
  }
});

router.delete('/admin/finance/close/:date', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    if (!DAY_RE.test(req.params.date)) return res.status(400).json({ error: 'invalid_input' });
    if (!(await store.deleteClosing(req.params.date))) return res.status(404).json({ error: 'not_found' });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/* ---------- Reviews (تقييمات الزباين) ---------- */
// islands/diving/desert: رحلات قديمة، لسه مقبولة عشان التقييمات القديمة
const REVIEW_TRIPS = ['orangebay', 'hulahula', 'speedboat', 'transfer', 'islands', 'diving', 'desert'];
const REVIEW_SOURCES = ['Website', 'Tripadvisor', 'Google', 'Facebook', 'Booking.com'];
const REVIEW_STATUSES = ['pending', 'approved', 'hidden'];
const UUID_RE = /^[0-9a-f-]{36}$/i;

// اللي بيظهر للزوار - من غير أي بيانات داخلية
function publicReview(r) {
  return {
    id: r.id, name: r.name, country: r.country, rating: r.rating, trip: r.trip, text: r.text,
    source: r.source, sourceUrl: r.sourceUrl, dateLabel: r.dateLabel, reply: r.reply, createdAt: r.createdAt,
  };
}

// بيرجّع { review } أو { error } - مشترك بين فورم الزباين وإضافة الأدمن
function parseReview(body, { admin }) {
  const name = cleanText(body.name, 60);
  const country = cleanText(body.country || '', 60);
  const text = cleanText(body.text, 600);
  const rating = Number(body.rating);
  const trip = typeof body.trip === 'string' ? body.trip : '';
  if (!name || country === null || !text || text.length < 20 || !Number.isInteger(rating) || rating < 1 || rating > 5 || !REVIEW_TRIPS.includes(trip)) {
    return { error: 'invalid_input' };
  }
  const review = { id: crypto.randomUUID(), name, country, rating, trip, text, source: 'Website', status: 'pending' };
  if (admin) {
    const source = REVIEW_SOURCES.includes(body.source) ? body.source : 'Website';
    const sourceUrl = cleanText(body.sourceUrl || '', 300);
    const dateLabel = cleanText(body.dateLabel || '', 20);
    const reply = cleanText(body.reply || '', 600);
    if (sourceUrl === null || (sourceUrl && !/^https:\/\/\S+$/.test(sourceUrl)) || dateLabel === null || reply === null) {
      return { error: 'invalid_input' };
    }
    Object.assign(review, { source, sourceUrl, dateLabel, reply, status: 'approved' });
  }
  return { review };
}

router.get('/reviews', async (req, res, next) => {
  try {
    const reviews = await store.getApprovedReviews(200);
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ reviews: reviews.map(publicReview) });
  } catch (err) {
    next(err);
  }
});

router.post('/reviews', rateLimit(10, 10 * 60 * 1000), async (req, res, next) => {
  try {
    // خانة مخفية في الفورم - البوتات بس اللي بتملاها
    if (req.body.website) return res.status(201).json({ ok: true });
    const { review, error } = parseReview(req.body, { admin: false });
    if (error) return res.status(400).json({ error });
    await store.addReview(review);
    if (OWNER_EMAIL) {
      try {
        await sendMail({
          to: OWNER_EMAIL,
          subject: `⭐ تقييم جديد (${review.rating}/5) مستني موافقتك`,
          text: `${review.name}${review.country ? ` - ${review.country}` : ''}\n${'★'.repeat(review.rating)}${'☆'.repeat(5 - review.rating)}\n\n${review.text}\n\nوافق عليه أو اخفيه من صفحة الأدمن > التقييمات.`,
        });
      } catch (err) {
        console.error('فشل إشعار التقييم الجديد:', err.message);
      }
    }
    res.status(201).json({ ok: true });
  } catch (err) {
    next(err);
  }
});

router.get('/admin/reviews', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    res.json({ reviews: await store.getAllReviews(1000) });
  } catch (err) {
    next(err);
  }
});

router.post('/admin/reviews', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const { review, error } = parseReview(req.body, { admin: true });
    if (error) return res.status(400).json({ error });
    res.status(201).json({ review: await store.addReview(review) });
  } catch (err) {
    next(err);
  }
});

router.patch('/admin/reviews/:id', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const patch = {};
    if (req.body.status !== undefined) {
      if (!REVIEW_STATUSES.includes(req.body.status)) return res.status(400).json({ error: 'invalid_input' });
      patch.status = req.body.status;
    }
    if (req.body.reply !== undefined) {
      const reply = cleanText(req.body.reply, 600);
      if (reply === null) return res.status(400).json({ error: 'invalid_input' });
      patch.reply = reply;
    }
    if (!UUID_RE.test(req.params.id) || !Object.keys(patch).length) return res.status(400).json({ error: 'invalid_input' });
    const review = await store.updateReview(req.params.id, patch);
    if (!review) return res.status(404).json({ error: 'not_found' });
    res.json({ review });
  } catch (err) {
    next(err);
  }
});

router.delete('/admin/reviews/:id', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'invalid_input' });
    if (!(await store.deleteReview(req.params.id))) return res.status(404).json({ error: 'not_found' });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/* ---------- إشعارات الموبايل للأدمن ---------- */
router.get('/admin/push', requireAuth, requireAdmin, (req, res) => {
  res.json({ publicKey: push.publicKey });
});

router.post('/admin/push', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    if (!push.publicKey) return res.status(503).json({ error: 'push_off' });
    const sub = push.parseSubscription(req.body);
    if (!sub) return res.status(400).json({ error: 'invalid_input' });
    await store.savePushSubscription({ ...sub, email: req.user.email });
    if (req.body.test === true) {
      const sent = await push.sendPush({ ...sub, seen_at: new Date() }, { title: '✅ الإشعارات اشتغلت', body: 'أي حجز جديد هيوصلك هنا على طول.', tag: 'test' })
        .catch((err) => { console.error('فشل إشعار التجربة:', err.statusCode || '', err.message); return false; });
      if (!sent) return res.status(502).json({ error: 'push_failed' });
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

router.delete('/admin/push', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    if (typeof req.body.endpoint !== 'string') return res.status(400).json({ error: 'invalid_input' });
    await store.deletePushSubscription(req.body.endpoint);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/* ---------- ربط بوت تليجرام ---------- */
const TG_LINK_MS = 30 * 60 * 1000;

async function telegramState() {
  const [bot, chats] = await Promise.all([store.getSetting('telegram_bot'), store.getTelegramChats()]);
  return { bot, chats };
}

router.get('/admin/telegram', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    res.json(await telegramState());
  } catch (err) {
    next(err);
  }
});

router.post('/admin/telegram', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const token = cleanText(req.body.token, 100);
    if (!token || !telegram.TOKEN_RE.test(token)) return res.status(400).json({ error: 'tg_bad_token' });
    const [me, hook] = await Promise.all([telegram.call(token, 'getMe'), telegram.call(token, 'getWebhookInfo')]);
    if (!me.ok) return res.status(me.status === 401 || me.status === 404 ? 400 : 502).json({ error: me.status === 401 || me.status === 404 ? 'tg_bad_token' : 'tg_down' });
    // بوت مربوط ببرنامج تاني: مش هنقدر نستقبل منه Start من غير ما نوقف البرنامج ده
    if (hook.ok && hook.result.url) return res.status(409).json({ error: 'tg_in_use' });
    if ((await store.getSetting('telegram_bot')) !== me.result.username) await store.deleteTelegramChats();
    await store.setSetting('telegram_token', token);
    await store.setSetting('telegram_bot', me.result.username);
    res.json(await telegramState());
  } catch (err) {
    next(err);
  }
});

// لينك فيه كود مؤقت، عشان مش أي حد يفتح البوت توصله بيانات العملاء
router.post('/admin/telegram/link', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const bot = await store.getSetting('telegram_bot');
    if (!bot) return res.status(409).json({ error: 'tg_no_bot' });
    const code = crypto.randomBytes(16).toString('hex');
    await store.setSetting('telegram_link', `${code}:${Date.now() + TG_LINK_MS}`);
    res.json({ url: `https://t.me/${bot}?start=${code}` });
  } catch (err) {
    next(err);
  }
});

router.post('/admin/telegram/check', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const [token, link] = await Promise.all([store.getSetting('telegram_token'), store.getSetting('telegram_link')]);
    const [code, expires] = (link || '').split(':');
    let linked = false;
    if (token && code && Number(expires) > Date.now()) {
      const r = await telegram.call(token, 'getUpdates', { timeout: 0, limit: 100, allowed_updates: ['message'] });
      const updates = r.ok ? r.result : [];
      const hit = updates.map((u) => u.message).find((m) => m && m.chat.type === 'private' && m.text === `/start ${code}`);
      if (hit && (await store.deleteSetting('telegram_link'))) {
        const name = [hit.chat.first_name, hit.chat.last_name].filter(Boolean).join(' ') || hit.chat.username || 'تليجرام';
        await store.addTelegramChat(hit.chat.id, name.slice(0, 100));
        await telegram.sendMessage(token, hit.chat.id, '✅ تم الربط. أي حجز جديد في Aqua Trip هيوصلك هنا على طول.');
        linked = true;
      }
      if (updates.length) await telegram.call(token, 'getUpdates', { offset: updates[updates.length - 1].update_id + 1, limit: 1, timeout: 0 });
    }
    res.json({ linked, ...(await telegramState()) });
  } catch (err) {
    next(err);
  }
});

router.post('/admin/telegram/test', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const sent = await telegramToAdmins('🔔 رسالة تجربة من داشبورد Aqua Trip. الرسايل شغالة.');
    if (!sent) return res.status(502).json({ error: 'tg_failed', ...(await telegramState()) });
    res.json({ sent });
  } catch (err) {
    next(err);
  }
});

router.delete('/admin/telegram/chats/:id', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    if (!/^-?\d{1,18}$/.test(req.params.id)) return res.status(400).json({ error: 'invalid_input' });
    await store.deleteTelegramChats(req.params.id);
    res.json(await telegramState());
  } catch (err) {
    next(err);
  }
});

router.delete('/admin/telegram', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    await Promise.all([store.deleteTelegramChats(), ...['telegram_token', 'telegram_bot', 'telegram_link'].map((k) => store.deleteSetting(k))]);
    res.json(await telegramState());
  } catch (err) {
    next(err);
  }
});

// فورم "تواصل معنا": الرسالة بتوصل لصاحب الشركة، والرد عليها بيروح للعميل على طول (Reply-To)
const CONTACT_WINDOW_MS = 10 * 60 * 1000;
const CONTACT_PER_EMAIL = 3;
const contactHits = new Map();

// الحد العام واسع لأن req.ip ورا Vercel ممكن يبقى واحد لكل الزوار - الحد الفعلي للشخص الواحد بالإيميل
router.post('/contact', rateLimit(40, CONTACT_WINDOW_MS), async (req, res, next) => {
  try {
    const body = req.body || {};
    const name = cleanText(body.name, 100);
    const email = normalizeEmail(body.email);
    const subject = cleanText(body.subject || '', 150);
    const message = cleanText(body.message, 3000);
    // website خانة مخفية - البوتات بس اللي بتملاها. بنرفض بدل ما نقول "اتبعتت" عشان رسالة عميل حقيقي ماتضيعش
    if (!name || !email || subject === null || !message || body.website) {
      return res.status(400).json({ error: 'invalid_input' });
    }

    const now = Date.now();
    const recent = (contactHits.get(email) || []).filter((t) => now - t < CONTACT_WINDOW_MS);
    if (recent.length >= CONTACT_PER_EMAIL) return res.status(429).json({ error: 'rate_limited' });

    const oneLine = (s) => s.replace(/\s+/g, ' ');
    const text = [
      '✉️ رسالة جديدة من صفحة التواصل في الموقع',
      '',
      `👤 الاسم: ${oneLine(name)}`,
      `📧 الإيميل: ${email}`,
      `📌 الموضوع: ${oneLine(subject) || '-'}`,
      '',
      message,
      '',
      '— اعمل Reply على الإيميل ده والرد هيوصل للعميل على طول.',
    ].join('\n');

    const whatsapp = req.app.get('notifyOwnerWhatsApp');
    const jobs = [];
    if (OWNER_EMAIL) {
      jobs.push(sendMail({
        to: OWNER_EMAIL,
        subject: `✉️ رسالة من ${oneLine(name)}${subject ? `: ${oneLine(subject)}` : ''}`,
        text,
        replyTo: { name: oneLine(name), address: email },
      }));
    }
    // null معناها إن البوت مش متصل، يعني الرسالة ماوصلتش
    if (whatsapp) jobs.push(Promise.resolve().then(() => whatsapp(text)).then((r) => r !== null));
    const results = await Promise.allSettled(jobs);
    results.forEach((r) => {
      if (r.status === 'rejected') console.error('فشل توصيل رسالة من فورم التواصل:', r.reason && r.reason.message);
    });
    // العميل يشوف "وصلت" بس لو اتبعتت فعلاً - غير كده الفورم بيعرض عليه يبعتها واتساب
    if (!results.some((r) => r.status === 'fulfilled' && r.value)) {
      return res.status(502).json({ error: 'send_failed' });
    }

    if (contactHits.size > 5000) contactHits.clear();
    contactHits.set(email, [...recent, now]);
    res.status(201).json({ ok: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
