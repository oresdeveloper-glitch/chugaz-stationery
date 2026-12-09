const express = require('express');
const bcrypt = require('bcrypt');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { db, audit, transact } = require('../db');
const { signToken, requireCustomer } = require('../auth');
const { rateLimit, registerFailure, lockState, clearFailures, clientIp, registerIpFailure, ipLockState } = require('../security');
const { hashPassword, verifyPassword, upgradeUserPassword, passwordPolicy, legacyPasswordOk, LEGACY_RULE } = require('../pwd');
const { checkEmailReal, sendVerificationCode, smtpReady, EMAIL_RE } = require('../mailer');
const sharedUsers = require('../shared-users');

// Express 4 doesn't forward async rejections to the error middleware.
function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

// Mirror a customer account's full current row to the shared overlay so it can
// be restored on another instance (or after this one's disk is recycled).
async function rememberAccount(id) {
  const row = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  if (row) await sharedUsers.remember(row, { deleted: false });
}

const AVATAR_DIR = process.env.VERCEL === '1' ? '/tmp/stationery-avatars' : path.join(__dirname, '..', '..', 'uploads', 'avatars');
try {
  if (!fs.existsSync(AVATAR_DIR)) fs.mkdirSync(AVATAR_DIR, { recursive: true });
} catch (_) { /* read-only bundle dir on serverless — new avatars go to the database */ }

// Avatars used to be written to disk, which silently broke on serverless: the
// bundle is read-only and /tmp is private to the instance that accepted the
// upload, so the returned /uploads/avatars/... URL was never served again.
// Store the bytes in the same media table as product photos and serve them
// through /api/media, which works on every instance.
db.exec(`CREATE TABLE IF NOT EXISTS product_media (
 name TEXT PRIMARY KEY,
 mime TEXT NOT NULL,
 bytes BLOB NOT NULL,
 created_at TEXT DEFAULT (datetime('now'))
)`);
const AVATAR_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
function saveAvatar(userId, file) {
  const ext = AVATAR_TYPES[file.mimetype] || '.jpg';
  const name = `avatar-${userId}-${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`;
  db.prepare('INSERT INTO product_media (name, mime, bytes) VALUES (?,?,?)')
    .run(name, file.mimetype, file.buffer);
  return `/api/media/${name}`;
}
function dropAvatar(url) {
  const m = /^\/api\/media\/([^/?#]+)$/.exec(String(url || ''));
  if (m) {
    try { db.prepare('DELETE FROM product_media WHERE name=?').run(m[1]); } catch (_) {}
    return;
  }
  // Legacy avatars were files on disk; remove the local copy when present.
  try {
    const oldPath = path.join(AVATAR_DIR, path.basename(url));
    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
  } catch (_) {}
}

const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) return cb(new Error('Only images allowed'));
    cb(null, true);
  },
});

const publicRouter = express.Router();
const protectedRouter = express.Router();

function issueVerificationCode(email) {
 const code = String(Math.floor(100000 + Math.random() * 900000));
 db.prepare(`
  INSERT INTO email_verifications (email, code_hash, attempts, expires_at)
  VALUES (?,?,0,datetime('now','+15 minutes'))
  ON CONFLICT(email) DO UPDATE SET code_hash=excluded.code_hash, attempts=0, expires_at=excluded.expires_at, created_at=datetime('now')
 `).run(email, bcrypt.hashSync(code, 10));
 return code;
}

// ---- public auth ----

publicRouter.post('/register', asyncRoute(async (req, res) => {
 const ip = clientIp(req);
 const rl = rateLimit(`register:${ip}`, 5, 60 * 60 * 1000);
 if (!rl.ok) return res.status(429).json({ error: 'Too many registration attempts — try again later' });
 const { name, email, phone, password } = req.body;
 if (!name || !email || !password) return res.status(400).json({ error: 'Name, email and password are required' });
 const pol = passwordPolicy(password, { email, name });
 if (!pol.ok) return res.status(400).json({ error: pol.error });

 // Real, active email required: format + disposable blocklist + live DNS check.
 const emailCheck = await checkEmailReal(email);
 if (!emailCheck.ok) return res.status(400).json({ error: emailCheck.error });
 const clean = emailCheck.clean;

 const existing = db.prepare('SELECT id, status FROM users WHERE email = ?').get(clean);
 if (existing && existing.status !== 'unverified') {
  return res.status(409).json({ error: 'An account with this email already exists' });
 }
 const roleId = db.prepare("SELECT id FROM roles WHERE name='customer'").get();
 if (!roleId) return res.status(500).json({ error: 'Customer role not configured' });

 const hash = hashPassword(password);
 const displayName = String(name).trim().slice(0, 80);
 const cleanPhone = phone ? String(phone).trim().slice(0, 30) : null;
 let userId;
 if (existing) {
  db.prepare("UPDATE users SET name=?, phone=?, password_hash=?, status='unverified' WHERE id=?").run(displayName, cleanPhone, hash, existing.id);
  userId = existing.id;
 } else {
  const info = db.prepare("INSERT INTO users (name, email, phone, password_hash, role_id, status) VALUES (?,?,?,?,?,'unverified')")
   .run(displayName, clean, cleanPhone, hash, roleId.id);
  userId = Number(info.lastInsertRowid);
 }
 // Persist the new (or reinstated) account before any email is sent: even if
 // the customer never verifies, the record must not vanish with this disk.
 await rememberAccount(userId);

 const code = issueVerificationCode(clean);
 const sent = await sendVerificationCode(clean, code);

 if (sent.sent) {
  audit(userId, 'REGISTER', 'user', userId, { email: clean, verification: 'code_sent', ip });
  return res.status(201).json({ needs_verification: true, email: clean, message: 'Check your email for the 6-digit verification code' });
 }
 if (sent.reason === 'smtp_not_configured') {
  // Email delivery not set up yet: activate now so the shop stays usable.
  db.prepare("UPDATE users SET status='active' WHERE id=?").run(userId);
  await rememberAccount(userId);
  audit(userId, 'REGISTER', 'user', userId, { email: clean, verification: 'auto_active_no_smtp', ip });
  const user = db.prepare(`
   SELECT u.id, u.name, u.email, u.phone, u.status, r.name AS role
   FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?
  `).get(userId);
  return res.status(201).json({ token: signToken(user), user, notice: 'Email verification is not configured yet — account activated directly' });
 }
 // SMTP configured but delivery failed — keep unverified, allow resend.
 audit(userId, 'REGISTER', 'user', userId, { email: clean, verification: 'send_failed', ip });
 return res.status(201).json({ needs_verification: true, email: clean, message: 'We could not deliver the email — use "Resend code"' });
}));

publicRouter.post('/verify-email', asyncRoute(async (req, res) => {
 const { email, code, password, name } = req.body;
 const clean = String(email || '').toLowerCase().trim();
 const ip = clientIp(req);
 const rl = rateLimit(`verify:${ip}:${clean}`, 12, 15 * 60 * 1000);
 if (!rl.ok) return res.status(429).json({ error: 'Too many verification attempts — try again later' });
 if (!clean || !/^\d{6}$/.test(String(code || '').trim())) {
  return res.status(400).json({ error: 'Enter the 6-digit code from your email' });
 }
 const row = db.prepare('SELECT * FROM email_verifications WHERE email=?').get(clean);
 if (!row) return res.status(400).json({ error: 'No verification pending — register or resend the code' });
 if (new Date(row.expires_at + 'Z') < new Date()) {
  db.prepare('DELETE FROM email_verifications WHERE email=?').run(clean);
  return res.status(400).json({ error: 'Code expired — request a new one' });
 }
 if (row.attempts >= 5) {
  db.prepare('DELETE FROM email_verifications WHERE email=?').run(clean);
  return res.status(429).json({ error: 'Too many wrong codes — request a new one' });
 }
 if (!bcrypt.compareSync(String(code).trim(), row.code_hash)) {
  db.prepare('UPDATE email_verifications SET attempts = attempts + 1 WHERE email=?').run(clean);
  return res.status(400).json({ error: 'Incorrect code — check your email and try again' });
 }
 db.prepare('DELETE FROM email_verifications WHERE email=?').run(clean);
 // If the account lives only in the shared overlay, restore it instead of
 // treating this as a lost-account recovery (which would reset its password).
 const sharedNow = await sharedUsers.overrides();
 sharedUsers.materialize(sharedNow, clean);
 const user = db.prepare(`
  SELECT u.id, u.name, u.email, u.phone, u.status, u.token_ver, r.name AS role
  FROM users u JOIN roles r ON r.id = u.role_id WHERE u.email = ?
 `).get(clean);
 if (!user) {
  // Recovery sign-in: the emailed code proves mailbox ownership, so the
  // customer sets their password again on this instance. Used when the row
   // was lost to a recycled serverless disk (or lives on another instance)
   // while SMTP is configured — previously an unrecoverable 401 lockout.
   // The typed password is the customer's EXISTING one (replayed from the
   // sign-in form), so the legacy minimum applies here, not the new-choice rule.
   if (!legacyPasswordOk(password)) {
    return res.status(400).json({ error: `Choose a password to recover your account — ${LEGACY_RULE}` });
   }
   const roleId = db.prepare("SELECT id FROM roles WHERE name='customer'").get();
   if (!roleId) return res.status(500).json({ error: 'Customer role not configured' });
   const derived = clean.split('@')[0].replace(/[._-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).slice(0, 80);
   const displayName = String(name || derived).trim().slice(0, 80) || derived;
   let created;
   try {
    created = db.prepare("INSERT INTO users (name, email, password_hash, role_id, status) VALUES (?,?,?,?, 'active')")
     .run(displayName, clean, hashPassword(String(password)), roleId.id);
  } catch (_) {
   // A parallel request recreated it — fall through and use that row.
   created = null;
  }
  const fresh = db.prepare(`
   SELECT u.id, u.name, u.email, u.phone, u.status, u.token_ver, r.name AS role
   FROM users u JOIN roles r ON r.id = u.role_id WHERE u.email = ?
  `).get(clean);
  if (!fresh) return res.status(500).json({ error: 'Could not recover the account - try again' });
  await rememberAccount(fresh.id);
  audit(fresh.id, 'LOGIN_RECOVER', 'user', fresh.id, { email: clean, ip, created: !!created });
  audit(fresh.id, 'VERIFY_EMAIL', 'user', fresh.id, { email: clean, ip, recovered: true });
  res.json({ token: signToken(fresh), user: fresh });
  return;
 }
 if (user.status === 'unverified') db.prepare("UPDATE users SET status='active' WHERE id=?").run(user.id);
 user.status = 'active';
 await rememberAccount(user.id);
 audit(user.id, 'VERIFY_EMAIL', 'user', user.id, { email: clean, ip });
 res.json({ token: signToken(user), user });
}));

publicRouter.post('/resend-verification', asyncRoute(async (req, res) => {
 const clean = String(req.body.email || '').toLowerCase().trim();
 const ip = clientIp(req);
 const rl = rateLimit(`resend:${ip}:${clean}`, 3, 10 * 60 * 1000);
 if (!rl.ok) return res.status(429).json({ error: `Please wait ${Math.ceil(rl.retryAfterSec / 60)} minute(s) before requesting another code` });
 const user = db.prepare(`
  SELECT u.id, u.email, u.status, r.name AS role FROM users u JOIN roles r ON r.id = u.role_id WHERE u.email = ?
 `).get(clean);
 if (!user || user.role !== 'customer') return res.json({ ok: true }); // don't reveal existence
 if (user.status !== 'unverified') return res.json({ ok: true });
 const code = issueVerificationCode(clean);
 const sent = await sendVerificationCode(clean, code);
 audit(user.id, 'RESEND_VERIFICATION', 'user', user.id, { email: clean, ok: sent.sent, ip });
 if (!sent.sent) return res.status(500).json({ error: 'Could not send the email right now — try again shortly' });
 res.json({ ok: true, message: 'A new code is on its way' });
}));

async function handleCustomerLogin(req, res) {
 const { email, password } = req.body;
 const ip = clientIp(req);
 const clean = String(email || '').toLowerCase().trim();
 if (!email || !password) return res.status(400).json({ error: 'Email and password are required' });

  const ipLimit = rateLimit(`ip:${ip}`, 30, 10 * 60 * 1000);
  if (!ipLimit.ok) return res.status(429).json({ error: `Too many attempts from this network — try again in ${Math.ceil(ipLimit.retryAfterSec / 60)} minute(s)` });
  const ipLock = ipLockState(ip);
  if (ipLock.locked) return res.status(429).json({ error: `Too many failed sign-ins from this network — try again in ${ipLock.minutesLeft} minute(s)` });
  const key = `clogin:${clean}`;
 const emailLimit = rateLimit(key, 8, 10 * 60 * 1000);
 if (!emailLimit.ok) return res.status(429).json({ error: `Too many sign-in attempts — try again in ${Math.ceil(emailLimit.retryAfterSec / 60)} minute(s)` });
 const lock = lockState(key);
 if (lock.locked) return res.status(423).json({ error: `Account temporarily locked after repeated failures — try again in ${lock.minutesLeft} minute(s)` });

 // Cross-instance account state. A role change made elsewhere is mirrored in
 // the shared overlay; if this instance has not caught up yet we must not fall
 // back to "customer" — that is exactly what made a manager revert after a few
 // minutes. Never mint a staff role from the overlay without a verified
 // password, so report a short-lived sync state instead.
 const shared = await sharedUsers.overrides();
 // Bring back an account that was created on another instance (or lost with a
 // recycled disk) before deciding the credentials are unknown here.
 sharedUsers.materialize(shared, clean);
 const overlay = sharedUsers.forRow(shared, { email: clean });
 if (overlay && overlay.deleted) return res.status(401).json({ error: 'Invalid email or password' });
 if (overlay && overlay.role_id != null) {
  const custRole = db.prepare("SELECT id FROM roles WHERE name='customer'").get();
  if (!custRole || Number(overlay.role_id) !== Number(custRole.id)) {
   return res.status(409).json({
    error: 'This account was changed on another device and is still syncing — please try again in a few seconds',
    code: 'ACCOUNT_SYNCING',
   });
  }
 }

 let user = db.prepare(`
   SELECT u.id, u.name, u.email, u.phone, u.password_hash, u.status, u.token_ver, r.name AS role
   FROM users u JOIN roles r ON r.id = u.role_id WHERE u.email = ?
  `).get(clean);
  // Self-heal after a DB reset: with no SMTP configured, sign-in for a wiped
  // account recreates it with the presented password. Never bypasses existing accounts.
  if (!user && EMAIL_RE.test(clean) && legacyPasswordOk(password) && !smtpReady()) {
   try {
    const roleId = db.prepare("SELECT id FROM roles WHERE name='customer'").get();
    if (roleId) {
     const displayName = clean.split('@')[0].replace(/[._-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).slice(0, 80);
     const info = db.prepare("INSERT INTO users (name, email, password_hash, role_id, status) VALUES (?,?,?,?, 'active')")
      .run(displayName, clean, hashPassword(String(password)), roleId.id);
     user = db.prepare(`
      SELECT u.id, u.name, u.email, u.phone, u.password_hash, u.status, u.token_ver, r.name AS role
      FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?
     `).get(Number(info.lastInsertRowid));
     await rememberAccount(user.id);
     audit(user.id, 'LOGIN_RESTORE', 'user', user.id, { email: clean, ip });
    }
   } catch (e) { user = null; }
  }
  // Account missing on this instance while SMTP is configured: prove mailbox
  // ownership with an emailed 6-digit code instead of a dead-end 401. The
  // ephemeral serverless disk can drop the row (or the pin can land on a
  // twin instance) after a perfectly good registration — without this the
  // customer was permanently locked out with "Invalid email or password".
  if (!user && EMAIL_RE.test(clean) && legacyPasswordOk(password) && smtpReady()) {
   const rl = rateLimit(`recover:${clean}`, 3, 15 * 60 * 1000);
   if (!rl.ok) {
    return res.status(429).json({ error: `Too many recovery requests — try again in ${Math.ceil(rl.retryAfterSec / 60)} minute(s)` });
   }
   const code = issueVerificationCode(clean);
   const sent = await sendVerificationCode(clean, code);
   if (sent.sent) {
    audit(null, 'LOGIN_RECOVER_SEND', 'user', null, { email: clean, ip });
    return res.status(403).json({
     error: 'We could not find this account here — enter the 6-digit code we just emailed you to recover it',
     code: 'EMAIL_RECOVER',
     needs_verification: true,
     email: clean,
    });
   }
   // SMTP configured but delivery failed — fall through to the normal
   // invalid-credentials answer rather than pretending recovery worked.
  }
  const pwOk = user && user.role === 'customer' ? verifyPassword(password, user.password_hash) : { ok: false };
  if (pwOk.ok && pwOk.needsRehash) upgradeUserPassword(user.id, password);
  if (!pwOk.ok) {
   registerFailure(key);
   const ipf = registerIpFailure(ip);
   audit(user ? user.id : null, 'LOGIN_FAIL', 'user', user ? user.id : null, { email: clean.slice(0, 80), ip, shop: true, ip_locked: ipf.lockedUntil > Date.now() ? 1 : undefined });
   return res.status(401).json({ error: 'Invalid email or password' });
  }
 if (user.status === 'unverified') {
  return res.status(403).json({ error: 'Verify your email address to activate your account', code: 'EMAIL_UNVERIFIED' });
 }
 if (user.status !== 'active') return res.status(403).json({ error: 'Account is disabled — contact support' });
 const gid = req.get('x-guest-id');
 if (gid && /^[A-Za-z0-9-]{8,64}$/.test(gid)) {
  try {
   transact(() => {
    const guestCart = db.prepare('SELECT * FROM carts WHERE guest_id = ?').get(gid);
    if (guestCart) {
     let cart = db.prepare('SELECT * FROM carts WHERE user_id = ?').get(user.id);
     if (!cart) {
      const info = db.prepare('INSERT INTO carts (user_id) VALUES (?)').run(user.id);
      cart = { id: Number(info.lastInsertRowid) };
     }
     const guestItems = db.prepare('SELECT * FROM cart_items WHERE cart_id = ?').all(guestCart.id);
     const addItem = db.prepare(
      'INSERT INTO cart_items (cart_id, product_id, quantity, unit_price, unit) VALUES (?,?,?,?,?) ' +
      'ON CONFLICT(cart_id, product_id) DO UPDATE SET quantity = cart_items.quantity + excluded.quantity'
     );
     for (const item of guestItems) addItem.run(cart.id, item.product_id, item.quantity, item.unit_price, item.unit || 'piece');
     db.prepare('DELETE FROM cart_items WHERE cart_id = ?').run(guestCart.id);
     db.prepare('DELETE FROM carts WHERE id = ?').run(guestCart.id);
    }
   });
  } catch (e) { /* merge must never break login */ }
 }
 audit(user.id, 'LOGIN', 'user', user.id, { email: clean, ip });
 await rememberAccount(user.id);
 clearFailures(key);
 const { password_hash, token_ver, failed_attempts, locked_until, ...safeUser } = user;
 res.json({ token: signToken(user), user: safeUser });
}

publicRouter.post('/login', asyncRoute(handleCustomerLogin));

// ---- protected (customer) ----

protectedRouter.get('/me', requireCustomer, (req, res) => {
  const user = db.prepare(`
   SELECT u.id, u.name, u.email, u.phone, u.status, u.credit_limit, u.balance, u.avatar, r.name AS role, u.created_at
   FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?
  `).get(req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (user.avatar) {
    user.avatar_url = /^\/api\/media\//.test(user.avatar)
      ? user.avatar
      : `/uploads/avatars/${path.basename(user.avatar)}`;
  }
  res.json({ user });
});

protectedRouter.post('/me/avatar', requireCustomer, avatarUpload.single('avatar'), asyncRoute(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No image uploaded' });
  const rel = saveAvatar(req.user.id, req.file);
  const old = db.prepare('SELECT avatar FROM users WHERE id=?').get(req.user.id);
  db.prepare('UPDATE users SET avatar=? WHERE id=?').run(rel, req.user.id);
  if (old && old.avatar) dropAvatar(old.avatar);
  await rememberAccount(req.user.id);
  audit(req.user.id, 'UPDATE', 'user', req.user.id, { field: 'avatar' });
  res.json({ ok: true, avatar: rel, avatar_url: rel });
}));

protectedRouter.put('/me', requireCustomer, asyncRoute(async (req, res) => {
  const { name, phone, password, current_password } = req.body;
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  if (!u) return res.status(404).json({ error: 'User not found' });
  if (password && !current_password) {
    return res.status(400).json({ error: 'Enter your current password to change it' });
  }
  if (password && !verifyPassword(String(current_password), u.password_hash).ok) {
    audit(req.user.id, 'CHANGE_PASSWORD_FAIL', 'user', req.user.id, { ip: clientIp(req), shop: true });
    return res.status(400).json({ error: 'Current password is incorrect' });
  }
  const fields = [];
  const params = [];
  let token;
  if (name !== undefined) { fields.push('name=?'); params.push(String(name).slice(0, 80)); }
  if (phone !== undefined) { fields.push('phone=?'); params.push(String(phone).slice(0, 30)); }
  if (password) {
    const pol = passwordPolicy(password, { email: u.email, name: u.name });
    if (!pol.ok) return res.status(400).json({ error: pol.error });
    const ver = (u.token_ver ?? 0) + 1;
    fields.push('password_hash=?'); params.push(hashPassword(String(password)));
    fields.push('token_ver=?'); params.push(ver);
    token = signToken({ ...req.user, token_ver: ver });
  }
  if (fields.length) db.prepare(`UPDATE users SET ${fields.join(',')} WHERE id=?`).run(...params, req.user.id);
  await rememberAccount(req.user.id);
  audit(req.user.id, 'UPDATE', 'user', Number(req.user.id), { fields: fields.map((f) => f.split('=')[0]), ip: clientIp(req) });
  res.json({ ok: true, ...(token ? { token } : {}) });
}));

// Kill every other session for this account by bumping token_ver; the caller
// receives a replacement token that survives the bump.
protectedRouter.post('/me/logout-all', requireCustomer, asyncRoute(async (req, res) => {
  const u = db.prepare('SELECT token_ver FROM users WHERE id=?').get(req.user.id);
  const ver = ((u && u.token_ver) || 0) + 1;
  db.prepare('UPDATE users SET token_ver=? WHERE id=?').run(ver, req.user.id);
  await rememberAccount(req.user.id);
  audit(req.user.id, 'UPDATE', 'user', req.user.id, { sessions_revoked: true, shop: true, ip: clientIp(req) });
  res.json({ ok: true, token: signToken({ ...req.user, token_ver: ver }) });
}));

// ---- addresses ----

protectedRouter.get('/addresses', requireCustomer, (req, res) => {
 res.json(db.prepare('SELECT * FROM customer_addresses WHERE user_id = ? ORDER BY is_default DESC, id').all(req.user.id));
});

protectedRouter.post('/addresses', requireCustomer, (req, res) => {
 const a = req.body;
 if (!a.address || !a.city) return res.status(400).json({ error: 'Address and city are required' });
 const id = transact(() => {
  if (a.is_default) db.prepare('UPDATE customer_addresses SET is_default=0 WHERE user_id=?').run(req.user.id);
  const info = db.prepare(`
   INSERT INTO customer_addresses (user_id, address_name, recipient_name, phone, address, city, postal_code, is_default)
   VALUES (?,?,?,?,?,?,?,?)
  `).run(req.user.id, a.address_name || null, a.recipient_name || req.user.name, a.phone || null, a.address, a.city, a.postal_code || null, a.is_default ? 1 : 0);
  audit(req.user.id, 'CREATE', 'address', Number(info.lastInsertRowid));
  return Number(info.lastInsertRowid);
 });
 res.status(201).json({ id });
});

protectedRouter.put('/addresses/:id', requireCustomer, (req, res) => {
 const a = req.body;
 const exists = db.prepare('SELECT id FROM customer_addresses WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
 if (!exists) return res.status(404).json({ error: 'Address not found' });
 transact(() => {
  if (a.is_default) db.prepare('UPDATE customer_addresses SET is_default=0 WHERE user_id=?').run(req.user.id);
  db.prepare(`
   UPDATE customer_addresses SET address_name=?, recipient_name=?, phone=?, address=?, city=?, postal_code=?, is_default=?
   WHERE id=?
  `).run(a.address_name || null, a.recipient_name || null, a.phone || null, a.address, a.city, a.postal_code || null, a.is_default ? 1 : 0, req.params.id);
  audit(req.user.id, 'UPDATE', 'address', Number(req.params.id));
 });
 res.json({ ok: true });
});

protectedRouter.delete('/addresses/:id', requireCustomer, (req, res) => {
 db.prepare('DELETE FROM customer_addresses WHERE id=? AND user_id=?').run(req.params.id, req.user.id);
 res.json({ ok: true });
});

module.exports = { publicRouter, protectedRouter, handleCustomerLogin };