// طبقة قاعدة البيانات - PostgreSQL (Supabase)
const fs = require('fs');
const path = require('path');
const pg = require('pg');
const { Pool } = pg;

// أعمدة DATE ترجع نص "YYYY-MM-DD" زي ما هي، مش Date (عشان فرق التوقيت ميغيرش اليوم)
if (pg.types) pg.types.setTypeParser(1082, (v) => v);
const money = (v) => (v == null ? null : Number(v));
const asDay = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v));

// Supabase بيوقّع شهاداته بـ CA خاص بيه مش موجود في Node، فبنمرره عشان نتحقق من الشهادة فعلاً
// DATABASE_CA_CERT اختياري: لو Supabase غيّر الـ CA نقدر نحط الجديد في الإعدادات من غير تعديل الكود
const databaseCa =
  process.env.DATABASE_CA_CERT || fs.readFileSync(path.join(__dirname, 'certs', 'supabase-prod-ca-2021.crt'), 'utf8');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { ca: databaseCa, rejectUnauthorized: true },
});

// بينشئ الجداول أول مرة بس لو مش موجودة، من غير ما يلمس بيانات موجودة
async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      email VARCHAR(254) PRIMARY KEY,
      name VARCHAR(100) NULL,
      phone VARCHAR(30) NULL,
      created_at TIMESTAMP NOT NULL,
      verified_at TIMESTAMP NULL
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS codes (
      email VARCHAR(254) PRIMARY KEY,
      hash CHAR(64) NOT NULL,
      salt VARCHAR(32) NOT NULL,
      expires_at BIGINT NOT NULL,
      attempts INT NOT NULL DEFAULT 0,
      sent_at BIGINT NOT NULL,
      history JSONB NOT NULL
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      session_key CHAR(64) PRIMARY KEY,
      email VARCHAR(254) NOT NULL,
      expires_at BIGINT NOT NULL
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bookings (
      id CHAR(36) PRIMARY KEY,
      ref VARCHAR(10) UNIQUE NOT NULL,
      email VARCHAR(254) NOT NULL,
      name VARCHAR(100) NULL,
      phone VARCHAR(30) NULL,
      destination VARCHAR(100) NOT NULL,
      date_time VARCHAR(40) NOT NULL,
      persons INT NOT NULL,
      category VARCHAR(50) NULL,
      request TEXT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'confirmed',
      created_at TIMESTAMP NOT NULL
    )
  `);
  // بيانات المسافرين اللي اتضافت بعدين - IF NOT EXISTS عشان متلمسش الحجوزات القديمة
  await pool.query(`
    ALTER TABLE bookings
      ADD COLUMN IF NOT EXISTS nationality VARCHAR(60) NULL,
      ADD COLUMN IF NOT EXISTS age INT NULL,
      ADD COLUMN IF NOT EXISTS travel_type VARCHAR(20) NULL,
      ADD COLUMN IF NOT EXISTS adults INT NULL,
      ADD COLUMN IF NOT EXISTS children INT NULL,
      ADD COLUMN IF NOT EXISTS children_ages VARCHAR(100) NULL,
      ADD COLUMN IF NOT EXISTS hotel VARCHAR(150) NULL
  `);
  // التقييمات: اللي بيكتبها الزباين بتبدأ pending ومبتظهرش غير لما صاحب الشركة يوافق
  await pool.query(`
    CREATE TABLE IF NOT EXISTS reviews (
      id CHAR(36) PRIMARY KEY,
      name VARCHAR(60) NOT NULL,
      country VARCHAR(60) NULL,
      rating INT NOT NULL,
      trip VARCHAR(20) NOT NULL,
      text TEXT NOT NULL,
      source VARCHAR(20) NOT NULL DEFAULT 'Website',
      source_url VARCHAR(300) NULL,
      date_label VARCHAR(20) NULL,
      reply TEXT NULL,
      status VARCHAR(10) NOT NULL DEFAULT 'pending',
      created_at TIMESTAMP NOT NULL
    )
  `);

  /* ---- صفحة الأدمن: الدخول باليوزر والباسورد + الحسابات ---- */
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admins (
      email VARCHAR(254) PRIMARY KEY,
      username VARCHAR(40) UNIQUE NOT NULL,
      hash CHAR(128) NOT NULL,
      salt CHAR(32) NOT NULL,
      failed_attempts INT NOT NULL DEFAULT 0,
      locked_until BIGINT NOT NULL DEFAULT 0,
      updated_at TIMESTAMP NOT NULL
    )
  `);
  await pool.query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS amount NUMERIC(12, 2) NULL');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS trip_prices (
      destination VARCHAR(100) PRIMARY KEY,
      adult_price NUMERIC(12, 2) NOT NULL DEFAULT 0,
      child_price NUMERIC(12, 2) NOT NULL DEFAULT 0,
      updated_at TIMESTAMP NOT NULL
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS expenses (
      id CHAR(36) PRIMARY KEY,
      day DATE NOT NULL,
      category VARCHAR(40) NOT NULL,
      description VARCHAR(200) NULL,
      amount NUMERIC(12, 2) NOT NULL,
      created_at TIMESTAMP NOT NULL
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS expenses_day_idx ON expenses (day)');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS closings (
      day DATE PRIMARY KEY,
      income NUMERIC(12, 2) NOT NULL,
      expenses NUMERIC(12, 2) NOT NULL,
      net NUMERIC(12, 2) NOT NULL,
      bookings_count INT NOT NULL,
      notes TEXT NULL,
      closed_by VARCHAR(254) NOT NULL,
      closed_at TIMESTAMP NOT NULL
    )
  `);
  // سعر اليورو بالجنيه وقت تقفيل اليوم (الدخل باليورو والمصاريف والصافي بالجنيه)
  await pool.query('ALTER TABLE closings ADD COLUMN IF NOT EXISTS rate NUMERIC(12, 4) NULL');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      key VARCHAR(40) PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);
  // الموبايلات اللي صاحب الشركة فعّل عليها إشعارات الحجوزات
  await pool.query(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      p256dh VARCHAR(120) NOT NULL,
      auth VARCHAR(40) NOT NULL,
      email VARCHAR(254) NOT NULL,
      seen_at TIMESTAMPTZ NOT NULL
    )
  `);
  // محادثات تليجرام اللي بتوصلها رسايل الحجوزات
  await pool.query(`
    CREATE TABLE IF NOT EXISTS telegram_chats (
      chat_id BIGINT PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL
    )
  `);
  // مرة واحدة بس: كل أسعار الرحلات باليورو، فلو العملة المحفوظة لسه جنيه مصري حولها لـ €
  const { rowCount } = await pool.query("INSERT INTO settings (key, value) VALUES ('currency_eur_v1', '1') ON CONFLICT (key) DO NOTHING");
  if (rowCount) await pool.query("UPDATE settings SET value = '€' WHERE key = 'currency' AND value IN ('ج.م', 'جنيه', 'EGP')");
}

let readyPromise = init();
readyPromise.catch(() => {}); // بيتم التعامل مع الخطأ الفعلي في waitReady()/server.js، السطر ده بس بيمنع unhandled rejection warning

function rowToUser(row) {
  if (!row) return null;
  return {
    email: row.email,
    name: row.name || '',
    phone: row.phone || '',
    createdAt: row.created_at,
    verifiedAt: row.verified_at,
  };
}

function rowToBooking(r) {
  return {
    id: r.id,
    ref: r.ref,
    email: r.email,
    name: r.name || '',
    phone: r.phone || '',
    destination: r.destination,
    dateTime: r.date_time,
    persons: r.persons,
    category: r.category || '',
    request: r.request || '',
    status: r.status,
    createdAt: r.created_at,
    nationality: r.nationality || '',
    age: r.age,
    travelType: r.travel_type || '',
    // الحجوزات القديمة مكانش فيها بالغين/أطفال، فبنعتبر كل الأفراد بالغين
    adults: r.adults != null ? r.adults : r.persons,
    children: r.children != null ? r.children : 0,
    childrenAges: r.children_ages || '',
    hotel: r.hotel || '',
    amount: money(r.amount),
  };
}

function rowToAdmin(r) {
  if (!r) return null;
  return {
    email: r.email,
    username: r.username,
    hash: r.hash,
    salt: r.salt,
    failedAttempts: r.failed_attempts,
    lockedUntil: Number(r.locked_until),
  };
}

function rowToExpense(r) {
  return { id: r.id, day: asDay(r.day), category: r.category, description: r.description || '', amount: money(r.amount), createdAt: r.created_at };
}

function rowToClosing(r) {
  if (!r) return null;
  return {
    day: asDay(r.day),
    income: money(r.income),
    expenses: money(r.expenses),
    net: money(r.net),
    rate: r.rate != null ? Number(r.rate) : null,
    bookingsCount: r.bookings_count,
    notes: r.notes || '',
    closedBy: r.closed_by,
    closedAt: r.closed_at,
  };
}

function rowToReview(r) {
  return {
    id: r.id,
    name: r.name,
    country: r.country || '',
    rating: r.rating,
    trip: r.trip,
    text: r.text,
    source: r.source,
    sourceUrl: r.source_url || '',
    dateLabel: r.date_label || '',
    reply: r.reply || '',
    status: r.status,
    createdAt: r.created_at,
  };
}

function rowToCode(row) {
  if (!row) return null;
  return {
    hash: row.hash,
    salt: row.salt,
    expiresAt: Number(row.expires_at),
    attempts: row.attempts,
    sentAt: Number(row.sent_at),
    history: row.history, // jsonb - node-postgres بيرجّعه كـ array/object جاهز من غير JSON.parse
  };
}

module.exports = {
  ready: readyPromise,

  // زي ready بس بيعيد المحاولة تلقائي في الطلب الجاي لو المحاولة اللي قبله فشلت
  // (مهم في serverless: instance دافئ ممكن يفضل عالق على وعد مرفوض للأبد من غير ده)
  async waitReady() {
    try {
      await readyPromise;
    } catch (err) {
      readyPromise = init();
      readyPromise.catch(() => {});
      throw err;
    }
  },

  async getUser(email) {
    const { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    return rowToUser(rows[0]);
  },

  // بيعمل insert لو المستخدم مش موجود، أو update لو موجود
  async upsertUser(email, patch) {
    const existing = await this.getUser(email);
    const merged = {
      name: patch.name !== undefined ? patch.name : existing ? existing.name : '',
      phone: patch.phone !== undefined ? patch.phone : existing ? existing.phone : '',
      verifiedAt: patch.verifiedAt !== undefined ? patch.verifiedAt : existing ? existing.verifiedAt : null,
    };
    if (existing) {
      await pool.query('UPDATE users SET name = $1, phone = $2, verified_at = $3 WHERE email = $4', [
        merged.name || null,
        merged.phone || null,
        merged.verifiedAt,
        email,
      ]);
    } else {
      await pool.query(
        'INSERT INTO users (email, name, phone, created_at, verified_at) VALUES ($1, $2, $3, $4, $5)',
        [email, merged.name || null, merged.phone || null, new Date(), merged.verifiedAt]
      );
    }
    return this.getUser(email);
  },

  async getCode(email) {
    const { rows } = await pool.query('SELECT * FROM codes WHERE email = $1', [email]);
    return rowToCode(rows[0]);
  },

  async setCode(email, code) {
    await pool.query(
      `INSERT INTO codes (email, hash, salt, expires_at, attempts, sent_at, history)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (email) DO UPDATE SET hash = EXCLUDED.hash, salt = EXCLUDED.salt, expires_at = EXCLUDED.expires_at,
         attempts = EXCLUDED.attempts, sent_at = EXCLUDED.sent_at, history = EXCLUDED.history`,
      [email, code.hash, code.salt, code.expiresAt, code.attempts, code.sentAt, JSON.stringify(code.history)]
    );
  },

  async incrementCodeAttempts(email) {
    await pool.query('UPDATE codes SET attempts = attempts + 1 WHERE email = $1', [email]);
  },

  async deleteCode(email) {
    await pool.query('DELETE FROM codes WHERE email = $1', [email]);
  },

  async getSession(key) {
    const { rows } = await pool.query('SELECT * FROM sessions WHERE session_key = $1', [key]);
    if (!rows[0]) return null;
    return { email: rows[0].email, expiresAt: Number(rows[0].expires_at) };
  },

  async setSession(key, session) {
    await pool.query('INSERT INTO sessions (session_key, email, expires_at) VALUES ($1, $2, $3)', [
      key,
      session.email,
      session.expiresAt,
    ]);
  },

  async deleteSession(key) {
    await pool.query('DELETE FROM sessions WHERE session_key = $1', [key]);
  },

  async prune() {
    const now = Date.now();
    await pool.query('DELETE FROM sessions WHERE expires_at < $1', [now]);
    await pool.query('DELETE FROM codes WHERE expires_at < $1 AND $2 - sent_at > 3600000', [now, now]);
  },

  async refExists(ref) {
    const { rows } = await pool.query('SELECT 1 FROM bookings WHERE ref = $1 LIMIT 1', [ref]);
    return rows.length > 0;
  },

  async addBooking(booking) {
    await pool.query(
      `INSERT INTO bookings (id, ref, email, name, phone, destination, date_time, persons, category, request, status, created_at,
         nationality, age, travel_type, adults, children, children_ages, hotel, amount)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)`,
      [
        booking.id,
        booking.ref,
        booking.email,
        booking.name || null,
        booking.phone || null,
        booking.destination,
        booking.dateTime,
        booking.persons,
        booking.category || null,
        booking.request || null,
        booking.status,
        new Date(booking.createdAt),
        booking.nationality || null,
        booking.age || null,
        booking.travelType || null,
        booking.adults,
        booking.children,
        booking.childrenAges || null,
        booking.hotel || null,
        booking.amount == null ? null : booking.amount,
      ]
    );
  },

  async getBookingsByEmail(email) {
    const { rows } = await pool.query('SELECT * FROM bookings WHERE email = $1 ORDER BY created_at DESC', [email]);
    return rows.map(rowToBooking);
  },

  // لصفحة الأدمن: كل الحجوزات، الأحدث في الميعاد الأول
  async getAllBookings(limit) {
    const { rows } = await pool.query('SELECT * FROM bookings ORDER BY date_time DESC, created_at DESC LIMIT $1', [limit]);
    return rows.map(rowToBooking);
  },

  // بيرجّع الحجز بعد التعديل، أو null لو مش موجود
  async updateBookingStatus(id, status) {
    const { rows } = await pool.query('UPDATE bookings SET status = $1 WHERE id = $2 RETURNING *', [status, id]);
    return rows[0] ? rowToBooking(rows[0]) : null;
  },

  // مسح نهائي للملغي بس. الشرط جوه الـ DELETE نفسه عشان حجز اترجّع مؤكد في نفس اللحظة مايتمسحش
  async deleteCancelledBooking(id) {
    const { rowCount } = await pool.query("DELETE FROM bookings WHERE id = $1 AND status = 'cancelled'", [id]);
    return rowCount > 0;
  },

  async addReview(r) {
    const { rows } = await pool.query(
      `INSERT INTO reviews (id, name, country, rating, trip, text, source, source_url, date_label, reply, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
      [r.id, r.name, r.country || null, r.rating, r.trip, r.text, r.source, r.sourceUrl || null,
        r.dateLabel || null, r.reply || null, r.status, new Date()]
    );
    return rowToReview(rows[0]);
  },

  async getApprovedReviews(limit) {
    const { rows } = await pool.query(
      "SELECT * FROM reviews WHERE status = 'approved' ORDER BY created_at DESC LIMIT $1", [limit]
    );
    return rows.map(rowToReview);
  },

  async getAllReviews(limit) {
    const { rows } = await pool.query('SELECT * FROM reviews ORDER BY created_at DESC LIMIT $1', [limit]);
    return rows.map(rowToReview);
  },

  // patch فيه status و/أو reply بس
  async updateReview(id, patch) {
    const { rows } = await pool.query(
      `UPDATE reviews SET status = COALESCE($1, status), reply = CASE WHEN $2::boolean THEN $3 ELSE reply END
       WHERE id = $4 RETURNING *`,
      [patch.status || null, patch.reply !== undefined, patch.reply || null, id]
    );
    return rows[0] ? rowToReview(rows[0]) : null;
  },

  async deleteReview(id) {
    const { rowCount } = await pool.query('DELETE FROM reviews WHERE id = $1', [id]);
    return rowCount > 0;
  },

  /* ---- إشعارات الموبايل ---- */
  async savePushSubscription({ endpoint, p256dh, auth, email }) {
    await pool.query(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, email, seen_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, email = EXCLUDED.email, seen_at = EXCLUDED.seen_at`,
      [endpoint, p256dh, auth, email, new Date()]
    );
  },

  async getPushSubscriptions() {
    const { rows } = await pool.query('SELECT endpoint, p256dh, auth, email, seen_at FROM push_subscriptions ORDER BY seen_at DESC LIMIT 20');
    return rows;
  },

  async deletePushSubscription(endpoint) {
    await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
  },

  /* ---- تليجرام ---- */
  async getTelegramChats() {
    const { rows } = await pool.query('SELECT chat_id, name FROM telegram_chats ORDER BY created_at LIMIT 10');
    return rows.map((r) => ({ id: String(r.chat_id), name: r.name }));
  },

  async addTelegramChat(id, name) {
    await pool.query(
      'INSERT INTO telegram_chats (chat_id, name, created_at) VALUES ($1, $2, $3) ON CONFLICT (chat_id) DO UPDATE SET name = EXCLUDED.name',
      [id, name, new Date()]
    );
  },

  // من غير id بيمسح كل المحادثات
  async deleteTelegramChats(id) {
    if (id) await pool.query('DELETE FROM telegram_chats WHERE chat_id = $1', [id]);
    else await pool.query('DELETE FROM telegram_chats');
  },

  /* ---- admins ---- */
  async getAdminByUsername(username) {
    const { rows } = await pool.query('SELECT * FROM admins WHERE username = $1', [username]);
    return rowToAdmin(rows[0]);
  },

  async getAdminByEmail(email) {
    const { rows } = await pool.query('SELECT * FROM admins WHERE email = $1', [email]);
    return rowToAdmin(rows[0]);
  },

  // بيرجّع false لو اسم المستخدم مستخدم لأدمن تاني
  async setAdminCredentials(email, username, hash, salt) {
    const taken = await this.getAdminByUsername(username);
    if (taken && taken.email !== email) return false;
    await pool.query(
      `INSERT INTO admins (email, username, hash, salt, failed_attempts, locked_until, updated_at)
       VALUES ($1, $2, $3, $4, 0, 0, $5)
       ON CONFLICT (email) DO UPDATE SET username = EXCLUDED.username, hash = EXCLUDED.hash, salt = EXCLUDED.salt,
         failed_attempts = 0, locked_until = 0, updated_at = EXCLUDED.updated_at`,
      [email, username, hash, salt, new Date()]
    );
    return true;
  },

  async setAdminFailures(email, failedAttempts, lockedUntil) {
    await pool.query('UPDATE admins SET failed_attempts = $1, locked_until = $2 WHERE email = $3', [failedAttempts, lockedUntil, email]);
  },

  /* ---- الأسعار والإعدادات ---- */
  async getTripPrices() {
    const { rows } = await pool.query('SELECT * FROM trip_prices ORDER BY destination');
    return rows.map((r) => ({ destination: r.destination, adultPrice: money(r.adult_price), childPrice: money(r.child_price) }));
  },

  async getTripPrice(destination) {
    const { rows } = await pool.query('SELECT * FROM trip_prices WHERE destination = $1', [destination]);
    return rows[0] ? { adultPrice: money(rows[0].adult_price), childPrice: money(rows[0].child_price) } : null;
  },

  async setTripPrice(destination, adultPrice, childPrice) {
    await pool.query(
      `INSERT INTO trip_prices (destination, adult_price, child_price, updated_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (destination) DO UPDATE SET adult_price = EXCLUDED.adult_price, child_price = EXCLUDED.child_price,
         updated_at = EXCLUDED.updated_at`,
      [destination, adultPrice, childPrice, new Date()]
    );
  },

  async getSetting(key) {
    const { rows } = await pool.query('SELECT value FROM settings WHERE key = $1', [key]);
    return rows[0] ? rows[0].value : null;
  },

  // بيرجّع true للي مسحها فعلاً بس (عشان كود الربط يتستخدم مرة واحدة)
  async deleteSetting(key) {
    const { rowCount } = await pool.query('DELETE FROM settings WHERE key = $1', [key]);
    return rowCount > 0;
  },

  async setSetting(key, value) {
    await pool.query(
      'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [key, value]
    );
  },

  /* ---- الحسابات ---- */
  async getBooking(id) {
    const { rows } = await pool.query('SELECT * FROM bookings WHERE id = $1', [id]);
    return rows[0] ? rowToBooking(rows[0]) : null;
  },

  async updateBookingAmount(id, amount) {
    const { rows } = await pool.query('UPDATE bookings SET amount = $1 WHERE id = $2 RETURNING *', [amount, id]);
    return rows[0] ? rowToBooking(rows[0]) : null;
  },

  // prefix = "YYYY-MM-DD" ليوم، أو "YYYY-MM" لشهر (date_time متخزن "YYYY-MM-DDTHH:mm")
  async getBookingsByDayPrefix(prefix) {
    const { rows } = await pool.query(
      "SELECT * FROM bookings WHERE date_time LIKE $1 ORDER BY date_time", [prefix + '%']
    );
    return rows.map(rowToBooking);
  },

  async getExpenses(from, to) {
    const { rows } = await pool.query(
      'SELECT * FROM expenses WHERE day >= $1 AND day <= $2 ORDER BY day, created_at', [from, to]
    );
    return rows.map(rowToExpense);
  },

  async getExpense(id) {
    const { rows } = await pool.query('SELECT * FROM expenses WHERE id = $1', [id]);
    return rows[0] ? rowToExpense(rows[0]) : null;
  },

  async addExpense(e) {
    const { rows } = await pool.query(
      `INSERT INTO expenses (id, day, category, description, amount, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [e.id, e.day, e.category, e.description || null, e.amount, new Date()]
    );
    return rowToExpense(rows[0]);
  },

  async deleteExpense(id) {
    const { rowCount } = await pool.query('DELETE FROM expenses WHERE id = $1', [id]);
    return rowCount > 0;
  },

  async getClosing(day) {
    const { rows } = await pool.query('SELECT * FROM closings WHERE day = $1', [day]);
    return rowToClosing(rows[0]);
  },

  async getClosings(from, to) {
    const { rows } = await pool.query('SELECT * FROM closings WHERE day >= $1 AND day <= $2 ORDER BY day', [from, to]);
    return rows.map(rowToClosing);
  },

  // بيرجّع false لو اليوم متقفل قبل كده
  async addClosing(c) {
    const { rowCount } = await pool.query(
      `INSERT INTO closings (day, income, expenses, net, rate, bookings_count, notes, closed_by, closed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (day) DO NOTHING`,
      [c.day, c.income, c.expenses, c.net, c.rate, c.bookingsCount, c.notes || null, c.closedBy, new Date()]
    );
    return rowCount > 0;
  },

  async deleteClosing(day) {
    const { rowCount } = await pool.query('DELETE FROM closings WHERE day = $1', [day]);
    return rowCount > 0;
  },
};
