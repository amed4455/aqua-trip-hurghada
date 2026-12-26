// إشعارات الموبايل (Web Push) لصاحب الشركة - بتوصل حتى لو الداشبورد مقفولة
const webpush = require('web-push');

const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY } = process.env;
let configured = false;

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails('https://www.aquatriphurghada.com', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    configured = true;
  } catch (err) {
    // مفتاح غلط ميوقعش السيرفر كله - الإشعارات بس اللي بتقف
    console.error('مفاتيح VAPID غلط، إشعارات الموبايل متوقفة:', err.message);
  }
}

// السيرفر بيبعت طلب للعنوان ده، فبنقبل خدمات الإشعارات المعروفة بس
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/,
  /^([a-z0-9-]+\.)*push\.apple\.com$/,
  /^([a-z0-9-]+\.)*notify\.windows\.com$/,
];

function parseSubscription(body) {
  const { endpoint, keys } = body || {};
  if (typeof endpoint !== 'string' || endpoint.length > 1000) return null;
  const { p256dh, auth } = keys || {};
  if (!/^[\w-]{80,100}=*$/.test(p256dh || '') || !/^[\w-]{20,30}=*$/.test(auth || '')) return null;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.port || !PUSH_HOSTS.some((h) => h.test(url.hostname))) return null;
  } catch {
    return null;
  }
  return { endpoint, p256dh, auth };
}

// خدمة Google بترد 410 (مش موجود) كام ثانية بعد أي اشتراك جديد مع إنه شغال.
// فالموبايل اللي ظهر قريب بنعيد معاه المحاولة ومانمسحوش
const FRESH_MS = 10 * 60 * 1000;
const RETRY_MS = [1000, 2000, 3000];

// بيرجّع false لو الاشتراك اتلغى فعلاً (نمسحه من عندنا)، وبيرمي خطأ لو الإرسال نفسه فشل
async function sendPush(sub, { title, body, tag }) {
  const fresh = Date.now() - new Date(sub.seen_at).getTime() < FRESH_MS;
  for (let i = 0; ; i++) {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify({ title, body, tag }),
        { TTL: 3 * 24 * 60 * 60, urgency: 'high', timeout: 8000 }
      );
      return true;
    } catch (err) {
      const gone = err.statusCode === 404 || err.statusCode === 410;
      if (gone && !fresh) return false;
      const temporary = gone || err.statusCode === 429 || err.statusCode >= 500;
      if (!temporary || i >= RETRY_MS.length) throw err;
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS[i]));
    }
  }
}

module.exports = { publicKey: configured ? VAPID_PUBLIC_KEY : null, parseSubscription, sendPush };
