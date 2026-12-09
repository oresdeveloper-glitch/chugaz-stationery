// Cross-instance user account state (the full account, not just role/status).
//
// Every serverless instance has its own SQLite copy, so an account created on
// one instance simply did not exist on the others: only the admin row was
// re-seeded on a fresh disk, and every staff/customer account disappeared until
// a whole-database merge happened to run. This overlay mirrors each deliberate
// account create/edit to Vercel Blob and re-creates a missing row on read, so a
// created account behaves like the admin account - it is present on every
// instance until an admin explicitly deletes it.
//
// Identity is email (the same key the database merge uses for users). The full
// record (including the bcrypt password hash) is required: without it a staff
// account restored onto a fresh instance could not sign in.
//
// Delete is a tombstone entry (`deleted: true`), never a removed blob: an older
// browser snapshot must not be able to resurrect an account the admin removed.

const crypto = require('crypto');
const { db, isDbReady } = require('./db');
const hfStore = require('./hf-store');

// Legacy role/status entries live here. Reads still include them so accounts
// mirrored before this change keep their role changes.
const LEGACY_PREFIX = 'state/users/';
const PREFIX = 'state/accounts/';
const TTL_MS = 8 * 1000;
const COLD_WAIT_MS = 2500;

// Fields that make up a restorable account. `id` is deliberately excluded: a
// different instance assigns its own row id, and all local references must use
// that id.
const ACCOUNT_FIELDS = [
  'name', 'email', 'phone', 'password_hash', 'role_id', 'status', 'office_id',
  'avatar', 'credit_limit', 'balance', 'token_ver', 'created_at', 'updated_at',
];

let cache = { at: 0, map: {} };
let known = new Map();
let loading = null;

let blobSdk = null;
let blobSdkError = null;
try {
  blobSdk = require('./vendor/vercel-blob.cjs');
} catch (e) {
  blobSdk = null;
  blobSdkError = String((e && e.message) || e);
}

function enabled() {
  return hfStore.enabled() || (!!process.env.BLOB_READ_WRITE_TOKEN && !!blobSdk);
}

function client() {
  if (!blobSdk) throw new Error('@vercel/blob is not available in this deployment');
  return blobSdk;
}

function clean(v) {
  return v == null ? '' : String(v).trim().toLowerCase();
}

function identityKey(row) {
  if (!row) return null;
  const email = clean(row.email);
  return email ? `email:${email}` : null;
}

// Account blobs carry a password hash, so the pathname must not be a plain
// hash of the email (which anyone who knows the address could reproduce).
// A shared deployment secret is mixed in; the JSON payload still carries the
// real key, so moving/renaming the secret never loses an existing account.
const PATH_SALT = process.env.BLOB_ACCOUNT_SALT
  || process.env.JWT_SECRET
  || 'chugaz-stationery-account-overlay-v1';

function hashKey(key) {
  return crypto.createHash('sha1').update(`${PATH_SALT}|${key}`).digest('hex').slice(0, 32);
}

function pathnameFor(key) {
  return `${PREFIX}${hashKey(key)}.json`;
}

function isNotFound(e) {
  return !!e && (e.name === 'BlobNotFoundError'
    || /not found|does not exist|404/i.test(String(e.message || '')));
}

async function readBlob(blob) {
  const name = blob && blob.pathname ? blob.pathname : blob;
  if (hfStore.enabled()) {
    try { return await hfStore.read(name); } catch (e) {
      console.warn('[shared-users] HF read failed:', e && e.message ? e.message : e);
      return null;
    }
  }
  const { get } = client();
  let res;
  try {
    res = await get(name, { access: 'public', useCache: false });
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
  if (!res || res.statusCode !== 200 || !res.stream) return null;
  try {
    return JSON.parse(await new Response(res.stream).text());
  } catch (_) {
    return null;
  }
}

async function listPrefix(prefix) {
  if (hfStore.enabled()) {
    try { return await hfStore.list(prefix); } catch (e) {
      console.warn('[shared-users] HF list failed:', e && e.message ? e.message : e);
      return [];
    }
  }
  const { list } = client();
  const items = [];
  let cursor;
  do {
    const page = await list({ prefix, limit: 1000, cursor });
    for (const b of page.blobs) items.push(b);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return items;
}

async function readAll() {
  if (!enabled()) return cache.map;
  const items = (await Promise.all([listPrefix(PREFIX), listPrefix(LEGACY_PREFIX)])).flat();

  const nextKnown = new Map();
  const nextMap = {};
  const refreshes = [];
  for (const b of items) {
    // Key the per-instance cache by the full pathname: the same account can
    // have both a legacy and a new blob while the old file is still present.
    const cacheKey = String(b.pathname || '');
    if (!cacheKey) continue;
    const at = new Date(b.uploadedAt || 0).getTime();
    const prev = known.get(cacheKey);
    if (prev && prev.at === at) {
      nextKnown.set(cacheKey, prev);
      mergeEntry(nextMap, prev.entry);
      continue;
    }
    refreshes.push(readBlob(b).then((entry) => {
      if (!entry || !entry.key) return;
      nextKnown.set(cacheKey, { at, entry });
      mergeEntry(nextMap, entry);
    }).catch(() => { /* one unreadable file must not hide the rest */ }));
  }
  await Promise.all(refreshes);
  known = nextKnown;
  return nextMap;
}

// Two blobs for one email (legacy `state/users/` plus the new full record, or
// an old file left behind): the most recently written entry always wins.
function mergeEntry(map, entry) {
  const prev = map[entry.key];
  if (!prev || Number(entry.at || 0) >= Number(prev.at || 0)) map[entry.key] = entry;
}

function refresh() {
  if (loading) return loading;
  loading = readAll()
    .then((map) => { cache = { at: Date.now(), map }; return map; })
    .catch((e) => {
      console.warn('[shared-users] read failed:', e && e.message ? e.message : e);
      cache = { at: Date.now(), map: cache.map };
      return cache.map;
    })
    .finally(() => { loading = null; });
  return loading;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function overrides(force) {
  if (!enabled()) return cache.map;
  const stale = force || !cache.at || Date.now() - cache.at >= TTL_MS;
  if (stale) {
    const p = refresh();
    if (!cache.at) await Promise.race([p, sleep(COLD_WAIT_MS)]);
  }
  return cache.map;
}

function accountFields(row) {
  const out = {};
  if (!row) return out;
  for (const f of ACCOUNT_FIELDS) {
    if (row[f] !== undefined && row[f] !== null) out[f] = row[f];
  }
  return out;
}

async function remember(row, patch = {}) {
  if (!enabled()) return;
  const key = identityKey(row);
  if (!key) return;
  const pathname = pathnameFor(key);
  const email = clean(row.email);
  const payload = { key, email, at: Date.now(), ...accountFields(row), ...patch };
  try {
    if (hfStore.enabled()) {
      await hfStore.write(pathname, payload);
    } else {
      const { put } = client();
      await put(pathname, JSON.stringify(payload), {
        access: 'public',
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType: 'application/json',
        cacheControlMaxAge: 0,
      });
    }
    cache = { at: cache.at, map: { ...cache.map, [key]: payload } };
    known.set(pathname, { at: Date.now(), entry: payload });
  } catch (e) {
    console.warn('[shared-users] write failed:', e && e.message ? e.message : e);
  }
}

function forRow(map, row) {
  if (!map || !row) return null;
  const email = clean(row.email);
  return email && map[`email:${email}`] ? map[`email:${email}`] : null;
}

// Mutates the row in place. Returns true when the account must be treated as
// deleted (another instance removed it).
function apply(map, row) {
  const o = forRow(map, row);
  if (!o) return false;
  if (o.role_id !== undefined) row.role_id = o.role_id;
  if (o.status) row.status = o.status;
  if (o.name) row.name = o.name;
  if (o.office_id !== undefined) row.office_id = o.office_id;
  return !!o.deleted;
}

function sqlTimestamp(ms) {
  const n = Number(ms);
  if (!n) return null;
  const d = new Date(n);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().replace('T', ' ').replace('Z', '');
}

// Re-create an account that exists in the shared overlay but not in this
// instance's database. Pass an email to restore just that account (login /
// token verification), or omit it to restore every account (admin user list).
// Deleted accounts are never restored.
function materialize(map, onlyEmail) {
  if (!map) return 0;
  try {
    if (typeof isDbReady === 'function' ? !isDbReady() : !db || db.__stub) return 0;
  } catch (_) {
    return 0;
  }
  const target = onlyEmail ? clean(onlyEmail) : null;
  let restored = 0;
  try {
    const find = db.prepare('SELECT id FROM users WHERE email = ?');
    const roleIds = new Set(db.prepare('SELECT id FROM roles').all().map((r) => Number(r.id)));
    const fallbackRole = db.prepare("SELECT id FROM roles WHERE name='customer'").get();
    const officeIds = new Set(db.prepare('SELECT id FROM offices').all().map((o) => Number(o.id)));
    const insert = db.prepare(`INSERT INTO users
      (name, email, phone, password_hash, role_id, office_id, status, avatar,
       credit_limit, balance, token_ver, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,COALESCE(?, strftime('%Y-%m-%d %H:%M:%f','now')),?)`);

    for (const entry of Object.values(map)) {
      if (!entry || entry.deleted) continue;
      const email = clean(entry.email);
      if (!email || !entry.password_hash) continue;
      if (target && email !== target) continue;
      if (find.get(email)) continue;

      const roleId = roleIds.has(Number(entry.role_id))
        ? Number(entry.role_id)
        : (fallbackRole ? Number(fallbackRole.id) : 5);
      const officeId = officeIds.has(Number(entry.office_id)) ? Number(entry.office_id) : null;
      const created = entry.created_at || null;
      const updated = entry.updated_at || sqlTimestamp(entry.at) || null;
      insert.run(
        entry.name || email.split('@')[0],
        email,
        entry.phone ?? null,
        entry.password_hash,
        roleId,
        officeId,
        entry.status || 'active',
        entry.avatar ?? null,
        Number(entry.credit_limit) || 0,
        Number(entry.balance) || 0,
        Number(entry.token_ver) || 0,
        created,
        updated,
      );
      restored += 1;
    }
  } catch (e) {
    console.warn('[shared-users] restore failed:', e && e.message ? e.message : e);
  }
  return restored;
}

async function diagnose() {
  if (hfStore.enabled()) {
    const d = await hfStore.diagnose();
    return { ...d, backend: 'huggingface', entries: Object.keys(cache.map).length };
  }
  const hasToken = !!process.env.BLOB_READ_WRITE_TOKEN;
  const hasSdk = !!blobSdk;
  if (!hasSdk) return { ok: false, backend: 'blob', sdk: false, token: hasToken, error: blobSdkError || '@vercel/blob not bundled' };
  if (!hasToken) return { ok: false, backend: 'blob', sdk: true, token: false, error: 'BLOB_READ_WRITE_TOKEN not configured' };
  try {
    const map = await readAll();
    cache = { at: Date.now(), map };
    return { ok: true, backend: 'blob', sdk: true, token: true, entries: Object.keys(map).length };
  } catch (e) {
    return { ok: false, backend: 'blob', sdk: true, token: true, error: String((e && e.message) || e) };
  }
}

// Synchronous view of the cached overlay (may be up to TTL_MS stale). Used on
// hot paths such as verifyLive that cannot await an async refresh.
function cached() { return cache.map; }
module.exports = {
  identityKey, overrides, remember, materialize, forRow, apply, cached, enabled, diagnose,
};
