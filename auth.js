'use strict';

// ระบบสมัครสมาชิกและล็อกอิน
//   POST /api/register  สมัครสมาชิก แล้วได้ token กลับมาทันที
//   POST /api/login     ล็อกอิน ได้ token (อายุ 7 วัน)
//   GET  /api/me        ตรวจ token (ส่ง header  Authorization: Bearer <token>)
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const USERNAME_RE = /^[A-Za-z0-9_\u0E00-\u0E7F]{3,18}$/; // ตัวอักษร (อังกฤษ/ไทย) ตัวเลข และ _
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_BYTES = 72; // bcrypt ใช้รหัสผ่านได้สูงสุด 72 ไบต์
const BCRYPT_ROUNDS = 10;
const TOKEN_TTL = '7d';
// ใช้เทียบรหัสเมื่อไม่พบ username เพื่อให้ใช้เวลาตอบใกล้เคียงกับกรณีพบ (กันการเดาว่ามี username นี้หรือไม่)
const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', BCRYPT_ROUNDS);

function getSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error('JWT_SECRET ใน .env ต้องมีอย่างน้อย 32 ตัวอักษร');
  }
  return secret;
}

function signToken(user) {
  return jwt.sign({ username: user.username }, getSecret(), {
    algorithm: 'HS256',
    subject: String(user.id),
    expiresIn: TOKEN_TTL,
  });
}

// คืน { id, username } ถ้า token ถูกต้องและยังไม่หมดอายุ ไม่งั้นคืน null; ใช้กับ API และ Socket.IO
function verifyToken(token) {
  if (typeof token !== 'string' || !token) return null;
  try {
    const payload = jwt.verify(token, getSecret(), { algorithms: ['HS256'] });
    return { id: Number(payload.sub), username: payload.username };
  } catch {
    return null;
  }
}

// จำกัดจำนวนครั้งต่อ IP ในช่วงเวลาหนึ่ง (เก็บใน RAM เหมาะกับเซิร์ฟเวอร์เครื่องเดียว)
function createRateLimiter({ windowMs, max }) {
  const hits = new Map();
  const cleaner = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) if (entry.resetAt <= now) hits.delete(key);
  }, windowMs);
  cleaner.unref();

  return (req, res, next) => {
    const now = Date.now();
    let entry = hits.get(req.ip);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(req.ip, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      res.set('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ error: 'ลองบ่อยเกินไป กรุณารอสักครู่แล้วลองใหม่' });
    }
    return next();
  };
}

function requireAuth(req, res, next) {
  const header = req.get('Authorization') || '';
  const user = header.startsWith('Bearer ') ? verifyToken(header.slice(7)) : null;
  if (!user) return res.status(401).json({ error: 'กรุณาเข้าสู่ระบบใหม่' });
  req.user = user;
  return next();
}

function createAuthRouter(pool) {
  getSecret(); // ให้ error ตั้งแต่เปิดเซิร์ฟเวอร์ ถ้าลืมตั้ง JWT_SECRET
  const router = express.Router();
  router.use(express.json({ limit: '10kb' }));

  const registerLimiter = createRateLimiter({ windowMs: 60 * 60 * 1000, max: 20 });
  const loginLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 10 });

  router.post('/register', registerLimiter, async (req, res) => {
    const { username, password } = req.body || {};
    const name = typeof username === 'string' ? username.trim() : '';
    if (!USERNAME_RE.test(name)) {
      return res.status(400).json({ error: 'ชื่อผู้ใช้ต้องยาว 3–18 ตัว ใช้ได้เฉพาะตัวอักษร ตัวเลข และ _' });
    }
    if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH || Buffer.byteLength(password, 'utf8') > PASSWORD_MAX_BYTES) {
      return res.status(400).json({ error: `รหัสผ่านต้องยาวอย่างน้อย ${PASSWORD_MIN_LENGTH} ตัว และไม่เกิน ${PASSWORD_MAX_BYTES} ไบต์` });
    }
    try {
      const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
      const [result] = await pool.execute('INSERT INTO users (username, password_hash) VALUES (?, ?)', [name, passwordHash]);
      const user = { id: result.insertId, username: name };
      return res.status(201).json({ token: signToken(user), user });
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'ชื่อผู้ใช้นี้ถูกใช้แล้ว' });
      console.error('register failed:', err.message);
      return res.status(500).json({ error: 'เซิร์ฟเวอร์ขัดข้อง กรุณาลองใหม่อีกครั้ง' });
    }
  });

  router.post('/login', loginLimiter, async (req, res) => {
    const { username, password } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
      return res.status(400).json({ error: 'กรอกชื่อผู้ใช้และรหัสผ่านให้ครบ' });
    }
    try {
      const [rows] = await pool.execute('SELECT id, username, password_hash FROM users WHERE username = ? LIMIT 1', [username.trim()]);
      const row = rows[0];
      const passwordOk = await bcrypt.compare(password, row ? row.password_hash : DUMMY_HASH);
      if (!row || !passwordOk) return res.status(401).json({ error: 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง' });
      const user = { id: row.id, username: row.username };
      return res.json({ token: signToken(user), user });
    } catch (err) {
      console.error('login failed:', err.message);
      return res.status(500).json({ error: 'เซิร์ฟเวอร์ขัดข้อง กรุณาลองใหม่อีกครั้ง' });
    }
  });

  router.get('/me', requireAuth, (req, res) => res.json({ user: req.user }));

  // จัดการ error ของ express.json (JSON พัง หรือข้อมูลใหญ่เกิน)
  router.use((err, _req, res, _next) => {
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'ข้อมูลที่ส่งมาใหญ่เกินไป' });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'รูปแบบข้อมูลไม่ถูกต้อง' });
    console.error('auth error:', err.message);
    return res.status(500).json({ error: 'เซิร์ฟเวอร์ขัดข้อง กรุณาลองใหม่อีกครั้ง' });
  });

  return router;
}

module.exports = { createAuthRouter, verifyToken, requireAuth };
