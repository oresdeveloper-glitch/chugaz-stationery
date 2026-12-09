const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { db, DB_PATH, audit, reopenDb, writeRedactedCopy, fixBahashaSpelling } = require('../db');
const { identityKeys, isDeleted, importHints, applyAll } = require('../tombstones');
const { requireRole } = require('../auth');
const sharedUsers = require('../shared-users');
const { importTombstones, applyTombstones } = require('../product-cleanup');

const uploadMem = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });

const router = express.Router();

// Express 4 doesn't forward async rejections to the error middleware.
function asyncRoute(fn) {
 return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

router.get('/settings', (req, res) => {
 const rows = db.prepare('SELECT key, value FROM settings').all();
 const settings = {};
 rows.forEach((r) => (settings[r.key] = r.value));
 res.json(settings);
});

router.put('/settings', requireRole('admin'), (req, res) => {
 const allowed = ['shop_name', 'shop_address', 'shop_phone', 'shop_email', 'currency', 'receipt_footer', 'allow_negative_stock', 'delivery_fee', 'free_delivery_threshold', 'pickup_available', 'payment_instructions', 'app_theme', 'smtp_host', 'smtp_port', 'smtp_user', 'smtp_pass', 'smtp_from', 'two_factor'];
 const upd = db.prepare('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
 for (const k of allowed) {
  if (req.body[k] !== undefined) upd.run(k, String(req.body[k]));
 }
 audit(req.user.id, 'UPDATE', 'settings', null, { fields: allowed.filter((k) => req.body[k] !== undefined) });
 res.json({ ok: true });
});

router.post('/test-email', requireRole('admin'), asyncRoute(async (req, res) => {
 const { sendTestEmail } = require('../mailer');
 const to = req.body.to || db.prepare("SELECT value FROM settings WHERE key='shop_email'").get()?.value;
 if (!to) return res.status(400).json({ error: 'No recipient — enter an email or set the stationery email in settings' });
 const result = await sendTestEmail(String(to).trim());
 if (result.sent) {
  audit(req.user.id, 'TEST_EMAIL', 'settings', null, { to });
  return res.json({ ok: true, message: `Test email sent to ${to}` });
 }
 res.status(400).json({ error: result.reason === 'smtp_not_configured'
  ? 'SMTP is not configured — fill the host, user and password first'
  : `Send failed: ${result.reason}` });
}));

function sendBackup(res, data) {
 res.setHeader('Content-Type', 'application/octet-stream');
 res.setHeader('Content-Disposition', `attachment; filename="stationery-backup-${Date.now()}.db"`);
 res.send(data);
}

// The redacted copy is a full-file copy plus a VACUUM, and every staff browser
// asks for one periodically (and after writes). VACUUM takes the database's
// only write lock, so doing it per request stalled every other query on the
// instance. Keep one redacted file and rebuild it only when the checkpointed
// main file actually changed.
let redactedBackup = { key: null, file: null };

function redactedBackupFile() {
 const stat = fs.statSync(DB_PATH);
 const key = `${stat.size}:${stat.mtimeMs}`;
 if (redactedBackup.file && redactedBackup.key === key && fs.existsSync(redactedBackup.file)) return redactedBackup.file;
 const file = path.join(path.dirname(DB_PATH), 'backup-redacted.db');
 writeRedactedCopy(DB_PATH, file);
 redactedBackup = { key, file };
 return file;
}

// Admins get the raw file; every other staff role gets password hashes
// stripped. Cashiers and clerks may hold snapshots too: each extra browser
// that can merge data back after a disk reset is one more replica of the shop.
router.get('/backup', requireRole('admin', 'manager', 'cashier', 'clerk'), (req, res) => {
 try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (_) {}
 if (req.user.role === 'admin') {
  sendBackup(res, fs.readFileSync(DB_PATH));
  return;
 }
 try {
  sendBackup(res, fs.readFileSync(redactedBackupFile()));
 } catch (e) {
  res.status(500).json({ error: 'Backup failed: ' + e.message });
 }
});

router.post('/restore', requireRole('admin'), uploadMem.single('file'), (req, res) => {
  const file = req.file || (Array.isArray(req.files) ? req.files[0] : null);
  if (!file) return res.status(400).json({ error: 'No backup file uploaded' });
  try {
   const data = Buffer.from(file.buffer || file.data || '');
   // Validate it's a SQLite database
   if (data.slice(0, 16).toString() !== 'SQLite format 3\x00') {
    return res.status(400).json({ error: 'Not a valid SQLite backup file' });
   }
   try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (_) {}
   const backup = path.join(path.dirname(DB_PATH), 'stationery-pre-restore.db');
   fs.copyFileSync(DB_PATH, backup);
   fs.writeFileSync(DB_PATH, data);
   try { fs.unlinkSync(DB_PATH + '-wal'); } catch (_) {}
   try { fs.unlinkSync(DB_PATH + '-shm'); } catch (_) {}
   reopenDb();
   // A restored file may predate the product-line spelling fix — repair it
   // immediately so the retired name never renders, not on the next boot.
   fixBahashaSpelling(db);
   audit(req.user.id, 'RESTORE', 'database', null, { restored_from: file.originalname || file.name || 'upload' });
  res.json({ ok: true, message: 'Database restored. Previous database saved as stationery-pre-restore.db' });
 } catch (e) {
  res.status(500).json({ error: 'Restore failed: ' + e.message });
 }
});

// Any staff session may merge DATA back after a disk reset; accounts and
// settings stay admin-only (non-admin merges never write password hashes).
router.post('/restore-merge', requireRole('admin', 'manager', 'cashier', 'clerk'), uploadMem.single('file'), asyncRoute(async (req, res) => {
  const mergeAll = req.user.role === 'admin';
  const file = req.file || (Array.isArray(req.files) ? req.files[0] : null);
  if (!file) return res.status(400).json({ error: 'No backup file uploaded' });
  const data = Buffer.from(file.buffer || file.data || '');
  if (data.slice(0, 16).toString() !== 'SQLite format 3\x00') {
   return res.status(400).json({ error: 'Not a valid SQLite backup file' });
  }
  const srcPath = path.join(path.dirname(DB_PATH), `merge-src-${Date.now()}.db`);
  try { fs.writeFileSync(srcPath, data); } catch (e) {
   return res.status(500).json({ error: 'Merge failed: ' + e.message });
  }
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (_) {}

  try {
   db.prepare('ATTACH DATABASE ? AS bak').run(srcPath);
  } catch (e) {
   try { fs.unlinkSync(srcPath); } catch (_) {}
   return res.status(400).json({ error: 'Could not read backup: ' + e.message });
  }

  const M = {};
  const bump = (k, n = 1) => { M[k] = (M[k] || 0) + n; };
  // Account roles/status live in the shared overlay and are authoritative over
  // any snapshot: a stale backup (or a customer row self-healed before this
  // fix) must never revert a manager back to customer during a merge.
  const sharedAccounts = await sharedUsers.overrides();
  const tableExists = (t) => {
   try { return !!db.prepare("SELECT 1 FROM bak.sqlite_master WHERE type='table' AND name=?").get(t); } catch (_) { return false; }
  };
  const mainColsOf = (t) => { try { return db.prepare(`PRAGMA table_info(${t})`).all().map((r) => r.name); } catch (_) { return []; } };
  const bakColsOf = (t) => { try { return db.prepare(`PRAGMA bak.table_info(${t})`).all().map((r) => r.name); } catch (_) { return []; } };
  const commonCols = (t) => {
   const m = new Set(mainColsOf(t));
   return bakColsOf(t).filter((c) => c !== 'id' && m.has(c));
  };
  const bakRows = (t, cl) => db.prepare(`SELECT id AS __id, ${cl.join(', ')} FROM bak.${t} ORDER BY id`).all();
  const ins = (t, cl, vals) => Number(db.prepare(`INSERT INTO ${t} (${cl.join(', ')}) VALUES (${cl.map(() => '?').join(', ')})`).run(...vals).lastInsertRowid);
  const has = (t, where, params) => !!db.prepare(`SELECT 1 FROM ${t} WHERE ${where}`).get(...params);

  // Conflict clock: a snapshot may only overwrite a row when it carries a
  // strictly newer updated_at. Legacy snapshots have no updated_at at all, so
  // they may only fill rows that are still seed data (old epoch) - never a row
  // the shop has edited since.
  const isSeedTs = (ts) => !ts || String(ts) <= '1970-01-01 00:00:01';
  const shouldOverwrite = (serverTs, bakTs, bakHasTs) => {
    if (!bakHasTs) return isSeedTs(serverTs);
    if (!bakTs) return false;
    if (!serverTs) return true;
    return String(bakTs) > String(serverTs);
  };

  const officeMap = new Map(), catMap = new Map(), brandMap = new Map(), userMap = new Map(),
   custMap = new Map(), suppMap = new Map(), prodMap = new Map(), saleMap = new Map(),
   saleItemMap = new Map(), saleRetMap = new Map(), purchMap = new Map(), purchRetMap = new Map(),
   orderMap = new Map(), orderRetMap = new Map(), addrMap = new Map(), bakStock = new Map();
  const saleBakNew = new Set(), purchBakNew = new Set(), orderBakNew = new Set();
  // Products whose row was actually inserted or updated from the snapshot. Only
  // these may have their stock recomputed; an older snapshot must not overwrite
  // a stock edit the live database already accepted.
  const prodFromBackup = new Set();

  const remapV = (col, v, remap) => {
   if (v === null || v === undefined) return v;
   const m = remap[col];
   if (!m) return v;
   const mapped = m.get(Number(v));
   return mapped === undefined ? v : mapped;
  };

  const mergeByKey = (t, keyCols, map, remap = {}, { update = true, onRow = null, skip = null, entity = null } = {}) => {
   if (!tableExists(t)) return;
   const cl = commonCols(t);
   if (!keyCols.every((c) => cl.includes(c))) return;
   const hasTs = cl.includes('updated_at');
   for (const r of bakRows(t, cl)) {
    if (entity && isDeleted(entity, identityKeys(entity, r))) continue;
    const where = keyCols.map((c) => `${c} = ?`).join(' AND ');
    const ex = db.prepare(`SELECT id${hasTs ? ', updated_at' : ''} FROM ${t} WHERE ${where}`).get(...keyCols.map((c) => r[c]));
    if (ex) {
     map.set(Number(r.__id), Number(ex.id));
     if (update && shouldOverwrite(hasTs ? ex.updated_at : null, r.updated_at, hasTs)) {
      const upd = cl.filter((c) => !keyCols.includes(c) && !(skip && skip(c, r[c])));
      if (upd.length) db.prepare(`UPDATE ${t} SET ${upd.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...upd.map((c) => remapV(c, r[c], remap)), Number(ex.id));
     }
     continue;
    }
    const id = ins(t, cl, cl.map((c) => remapV(c, r[c], remap)));
    map.set(Number(r.__id), id);
    bump(t);
    if (onRow) onRow(r, id, true);
   }
  };

  // Delete markers for non-product entities: from the snapshot itself and from
  // the browser that performed the delete. A fresh instance has no marker yet,
  // so the browser hint is what stops a snapshot from resurrecting the row.
  let recRows = [];
  if (tableExists('deleted_records')) {
   try { recRows = db.prepare('SELECT entity, key, deleted_at FROM bak.deleted_records').all(); } catch (_) { recRows = []; }
  }
  const recHint = req.body && req.body.deleted_records;
  if (recHint) {
   try {
    const parsed = typeof recHint === 'string' ? JSON.parse(recHint) : recHint;
    if (Array.isArray(parsed)) recRows = recRows.concat(parsed);
   } catch (_) { /* ignore a malformed hint */ }
  }

  db.exec('BEGIN');
  try {
   db.exec('PRAGMA defer_foreign_keys = ON');
   const recAdded = importHints(recRows);
   if (recAdded) bump('deleted_records', recAdded);

   mergeByKey('offices', ['name'], officeMap, {});
   mergeByKey('categories', ['name'], catMap, { parent_id: catMap }, { update: false, entity: 'categories' });
   mergeByKey('brands', ['name'], brandMap, {}, { entity: 'brands' });
   if (tableExists('users')) {
    if (mergeAll) {
     // Empty password_hash marks a redacted (manager-downloaded) backup - never
     // let it overwrite a real password.
     mergeByKey('users', ['email'], userMap, { office_id: officeMap }, { skip: (c, v) => c === 'password_hash' && !v, entity: 'users' });
     } else {
      // Manager merges map accounts by email without writing them; unknown emails
      // land as passwordless customers so created_by remapping still resolves.
      const ul = commonCols('users');
      if (ul.includes('email')) {
       for (const r of bakRows('users', ul)) {
        if (isDeleted('users', identityKeys('users', r))) continue;
        const ex = db.prepare('SELECT id FROM users WHERE email = ?').get(r.email);
        if (ex) {
         userMap.set(Number(r.__id), Number(ex.id));
         continue;
        }
        const id = ins('users', ul, ul.map((c) => (c === 'role_id' ? 5 : c === 'password_hash' ? '' : c === 'updated_at' ? (r[c] || '1970-01-01 00:00:00') : remapV(c, r[c], { office_id: officeMap }))));
        userMap.set(Number(r.__id), id);
        bump('users');
       }
      }
     }
   }

   if (tableExists('customers')) {
    const cl = commonCols('customers');
    for (const r of bakRows('customers', cl)) {
     if (isDeleted('customers', identityKeys('customers', r))) continue;
     const ex = (r.phone && has('customers', 'phone = ?', [r.phone])) ? db.prepare('SELECT id, updated_at FROM customers WHERE phone = ?').get(r.phone)
      : (r.email && has('customers', 'email = ?', [r.email])) ? db.prepare('SELECT id, updated_at FROM customers WHERE email = ?').get(r.email)
      : has('customers', 'name = ?', [r.name]) ? db.prepare('SELECT id, updated_at FROM customers WHERE name = ?').get(r.name) : null;
     if (ex) {
      custMap.set(Number(r.__id), Number(ex.id));
      if (shouldOverwrite(ex.updated_at, r.updated_at, cl.includes('updated_at'))) {
       const upd = cl.filter((c) => c !== 'name');
       if (upd.length) db.prepare(`UPDATE customers SET ${upd.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...upd.map((c) => r[c]), Number(ex.id));
      }
      continue;
     }
     const id = ins('customers', cl, cl.map((c) => r[c]));
     custMap.set(Number(r.__id), id);
     bump('customers');
    }
   }
   mergeByKey('suppliers', ['name'], suppMap, {}, { entity: 'suppliers' });

   if (tableExists('products')) {
    const cl = commonCols('products');
    for (const r of bakRows('products', cl)) {
     const ex = (r.sku && has('products', 'sku = ?', [r.sku])) ? db.prepare('SELECT id, updated_at FROM products WHERE sku = ?').get(r.sku)
      : has('products', 'name = ?', [r.name]) ? db.prepare('SELECT id, updated_at FROM products WHERE name = ?').get(r.name) : null;
     const remapCols = { category_id: catMap, brand_id: brandMap };
     if (ex) {
      prodMap.set(Number(r.__id), Number(ex.id));
      if (shouldOverwrite(ex.updated_at, r.updated_at, cl.includes('updated_at'))) {
       bakStock.set(Number(r.__id), Number(r.current_stock) || 0);
       prodFromBackup.add(Number(r.__id));
       const upd = cl.filter((c) => c !== 'sku');
       if (upd.length) db.prepare(`UPDATE products SET ${upd.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...upd.map((c) => remapV(c, r[c], remapCols)), Number(ex.id));
      }
     } else {
      const id = ins('products', cl, cl.map((c) => remapV(c, r[c], remapCols)));
      prodMap.set(Number(r.__id), id);
      bakStock.set(Number(r.__id), Number(r.current_stock) || 0);
      prodFromBackup.add(Number(r.__id));
      bump('products');
     }
    }
   }

   // Product photos: gallery rows, and the bytes they point at. Both were
   // previously left out of the merge, so a recycled instance came back with
   // products that named images nobody could serve.
   if (tableExists('product_images')) {
    const imgRows = db.prepare('SELECT product_id, path, sort FROM bak.product_images').all();
    const addImg = db.prepare('INSERT INTO product_images (product_id, path, sort) VALUES (?,?,?)');
    for (const r of imgRows) {
     const pid = prodMap.get(Number(r.product_id));
     if (!pid || !r.path) continue;
     if (has('product_images', 'product_id = ? AND path = ?', [pid, r.path])) continue;
     addImg.run(pid, r.path, Number(r.sort) || 0);
     bump('product_images');
    }
   }
   if (tableExists('product_media')) {
    const mediaRows = db.prepare('SELECT name, mime, bytes FROM bak.product_media').all();
    const addMedia = db.prepare('INSERT OR IGNORE INTO product_media (name, mime, bytes) VALUES (?,?,?)');
    for (const r of mediaRows) {
     if (!r.name || !r.bytes) continue;
     const info = addMedia.run(r.name, r.mime || 'application/octet-stream', r.bytes);
     if (info.changes) bump('product_images');
    }
   }

   if (tableExists('product_categories')) {
    const linkRows = db.prepare('SELECT product_id, category_id FROM bak.product_categories').all();
    const addLink = db.prepare('INSERT OR IGNORE INTO product_categories (product_id, category_id) VALUES (?,?)');
    for (const r of linkRows) {
     const pid = prodMap.get(Number(r.product_id));
     const cid = catMap.get(Number(r.category_id));
     if (!pid || !cid) continue;
     if (has('product_categories', 'product_id = ? AND category_id = ?', [pid, cid])) continue;
     addLink.run(pid, cid);
     bump('product_categories');
    }
   }
   // Every primary category is a membership too — covers products imported
   // from a backup made before the join table existed, right away.
   const backfilled = db.prepare('INSERT OR IGNORE INTO product_categories (product_id, category_id) SELECT id, category_id FROM products WHERE category_id IS NOT NULL').run();
   if (backfilled.changes) bump('product_categories');

   if (tableExists('sales')) {
    const cl = commonCols('sales');
    for (const r of bakRows('sales', cl)) {
     const ex = r.invoice_number && has('sales', 'invoice_number = ?', [r.invoice_number])
      ? db.prepare('SELECT id FROM sales WHERE invoice_number = ?').get(r.invoice_number) : null;
     if (ex) { saleMap.set(Number(r.__id), Number(ex.id)); continue; }
     const remapCols = { customer_id: custMap, created_by: userMap };
     const id = ins('sales', cl, cl.map((c) => remapV(c, r[c], remapCols)));
     saleMap.set(Number(r.__id), id);
     saleBakNew.add(Number(r.__id));
     bump('sales');
    }
   }

   if (tableExists('sale_items')) {
    const cl = commonCols('sale_items');
    for (const r of bakRows('sale_items', cl)) {
     if (!saleBakNew.has(Number(r.sale_id))) continue;
     const id = ins('sale_items', cl, cl.map((c) => (c === 'sale_id' ? saleMap.get(Number(r.sale_id)) : remapV(c, r[c], { product_id: prodMap }))));
     saleItemMap.set(Number(r.__id), id);
     bump('sale_items');
    }
   }

   if (tableExists('sale_returns')) {
    const cl = commonCols('sale_returns');
    for (const r of bakRows('sale_returns', cl)) {
     if (!saleBakNew.has(Number(r.sale_id))) continue;
     const id = ins('sale_returns', cl, cl.map((c) => remapV(c, r[c], { sale_id: saleMap, created_by: userMap })));
     saleRetMap.set(Number(r.__id), id);
     bump('sale_returns');
    }
   }
   if (tableExists('sale_return_items')) {
    const cl = commonCols('sale_return_items');
    for (const r of bakRows('sale_return_items', cl)) {
     if (!saleRetMap.has(Number(r.return_id))) continue;
     ins('sale_return_items', cl, cl.map((c) => {
      if (c === 'return_id') return saleRetMap.get(Number(r.return_id));
      if (c === 'sale_item_id') return r.sale_item_id == null ? null : (saleItemMap.get(Number(r.sale_item_id)) ?? null);
      return remapV(c, r[c], { product_id: prodMap });
     }));
     bump('sale_return_items');
    }
   }

   if (tableExists('purchases')) {
    const cl = commonCols('purchases');
    for (const r of bakRows('purchases', cl)) {
     const ex = r.invoice_number && has('purchases', 'invoice_number = ?', [r.invoice_number])
      ? db.prepare('SELECT id FROM purchases WHERE invoice_number = ?').get(r.invoice_number)
      : has('purchases', "purchase_date = ? AND total = ? AND COALESCE(notes, '') = ?", [r.purchase_date, r.total, r.notes ?? ''])
       ? db.prepare("SELECT id FROM purchases WHERE purchase_date = ? AND total = ? AND COALESCE(notes, '') = ?").get(r.purchase_date, r.total, r.notes ?? '') : null;
     if (ex) { purchMap.set(Number(r.__id), Number(ex.id)); continue; }
     const id = ins('purchases', cl, cl.map((c) => remapV(c, r[c], { supplier_id: suppMap, created_by: userMap })));
     purchMap.set(Number(r.__id), id);
     purchBakNew.add(Number(r.__id));
     bump('purchases');
    }
   }
   if (tableExists('purchase_items')) {
    const cl = commonCols('purchase_items');
    for (const r of bakRows('purchase_items', cl)) {
     if (!purchBakNew.has(Number(r.purchase_id))) continue;
     ins('purchase_items', cl, cl.map((c) => remapV(c, r[c], { purchase_id: purchMap, product_id: prodMap })));
     bump('purchase_items');
    }
   }
   if (tableExists('purchase_returns')) {
    const cl = commonCols('purchase_returns');
    for (const r of bakRows('purchase_returns', cl)) {
     if (!purchBakNew.has(Number(r.purchase_id))) continue;
     const id = ins('purchase_returns', cl, cl.map((c) => remapV(c, r[c], { purchase_id: purchMap, created_by: userMap })));
     purchRetMap.set(Number(r.__id), id);
     bump('purchase_returns');
    }
    if (tableExists('purchase_return_items')) {
     const icl = commonCols('purchase_return_items');
     for (const r of bakRows('purchase_return_items', icl)) {
      if (!purchRetMap.has(Number(r.return_id))) continue;
      ins('purchase_return_items', icl, icl.map((c) => remapV(c, r[c], { return_id: purchRetMap, purchase_item_id: new Map(), product_id: prodMap })));
      bump('purchase_return_items');
     }
    }
   }

   if (tableExists('payments')) {
    const cl = commonCols('payments');
    for (const r of bakRows('payments', cl)) {
     const rem = cl.map((c) => remapV(c, r[c], { sale_id: saleMap, purchase_id: purchMap, customer_id: custMap, supplier_id: suppMap, created_by: userMap }));
     const idx = (c) => cl.indexOf(c);
     const where = "COALESCE(sale_id, 0) = ? AND COALESCE(purchase_id, 0) = ? AND COALESCE(customer_id, 0) = ? AND amount = ? AND payment_date = ? AND COALESCE(created_by, 0) = ?";
     const params = [
      Number(rem[idx('sale_id')] || 0), Number(rem[idx('purchase_id')] || 0), Number(rem[idx('customer_id')] || 0),
      rem[idx('amount')], rem[idx('payment_date')], Number(rem[idx('created_by')] || 0),
     ];
     if (has('payments', where, params)) continue;
     ins('payments', cl, rem);
     bump('payments');
    }
   }

   if (tableExists('expenses')) {
    const cl = commonCols('expenses');
    for (const r of bakRows('expenses', cl)) {
     if (isDeleted('expenses', identityKeys('expenses', r))) continue;
     const rem = cl.map((c) => remapV(c, r[c], { created_by: userMap }));
     const idx = (c) => cl.indexOf(c);
     if (has('expenses', 'title = ? AND amount = ? AND expense_date = ? AND COALESCE(notes, \'\') = ? AND COALESCE(created_by, 0) = ?',
      [rem[idx('title')], rem[idx('amount')], rem[idx('expense_date')], rem[idx('notes')] ?? null, Number(rem[idx('created_by')] || 0)])) continue;
     ins('expenses', cl, rem);
     bump('expenses');
    }
   }

   if (tableExists('customer_addresses')) {
    const cl = commonCols('customer_addresses');
    for (const r of bakRows('customer_addresses', cl)) {
     const uw = r.user_id != null ? userMap.get(Number(r.user_id)) : null;
     const un = uw ?? (r.user_id != null && has('users', 'id = ?', [r.user_id]) ? Number(r.user_id) : null);
     if (un == null) continue;
     const where = 'user_id = ? AND COALESCE(address, \'\') = ? AND COALESCE(phone, \'\') = ? AND COALESCE(address_name, \'\') = ?';
     const params = [un, r.address || '', r.phone || '', r.address_name || ''];
     const ex = db.prepare(`SELECT id FROM customer_addresses WHERE ${where}`).get(...params);
     if (ex) { addrMap.set(Number(r.__id), Number(ex.id)); continue; }
     const id = ins('customer_addresses', cl, cl.map((c) => (c === 'user_id' ? un : r[c])));
     addrMap.set(Number(r.__id), id);
     bump('customer_addresses');
    }
   }

   if (tableExists('orders')) {
    const cl = commonCols('orders');
    for (const r of bakRows('orders', cl)) {
     const ex = has('orders', 'order_number = ?', [r.order_number]) ? db.prepare('SELECT id FROM orders WHERE order_number = ?').get(r.order_number) : null;
     if (ex) { orderMap.set(Number(r.__id), Number(ex.id)); continue; }
     const id = ins('orders', cl, cl.map((c) => remapV(c, r[c], { user_id: userMap, created_by: userMap })));
     if (cl.includes('delivery_address_id') && r.delivery_address_id != null) {
      const addr = addrMap.get(Number(r.delivery_address_id)) ?? null;
      db.prepare('UPDATE orders SET delivery_address_id = ? WHERE id = ?').run(addr, id);
     }
     orderMap.set(Number(r.__id), id);
     orderBakNew.add(Number(r.__id));
     bump('orders');
    }
   }
   if (tableExists('order_items')) {
    const cl = commonCols('order_items');
    for (const r of bakRows('order_items', cl)) {
     if (!orderBakNew.has(Number(r.order_id))) continue;
     ins('order_items', cl, cl.map((c) => remapV(c, r[c], { order_id: orderMap, product_id: prodMap })));
     bump('order_items');
    }
   }
   if (tableExists('order_payments')) {
    const cl = commonCols('order_payments');
    for (const r of bakRows('order_payments', cl)) {
     if (!orderBakNew.has(Number(r.order_id))) continue;
     ins('order_payments', cl, cl.map((c) => remapV(c, r[c], { order_id: orderMap, created_by: userMap })));
     bump('order_payments');
    }
   }
   if (tableExists('order_status_history')) {
    const cl = commonCols('order_status_history');
    for (const r of bakRows('order_status_history', cl)) {
     if (!orderBakNew.has(Number(r.order_id))) continue;
     ins('order_status_history', cl, cl.map((c) => remapV(c, r[c], { order_id: orderMap, changed_by: userMap, office_id: officeMap })));
     bump('order_status_history');
    }
   }
   if (tableExists('order_returns')) {
    const cl = commonCols('order_returns');
    for (const r of bakRows('order_returns', cl)) {
     if (!orderBakNew.has(Number(r.order_id))) continue;
     const id = ins('order_returns', cl, cl.map((c) => remapV(c, r[c], { order_id: orderMap, processed_by: userMap })));
     orderRetMap.set(Number(r.__id), id);
     bump('order_returns');
    }
   }

   const remapRef = (type, v) => {
    if (v === null || v === undefined) return v;
    const s = String(v);
    if (/^\d+$/.test(s)) {
     const n = Number(s);
     if (type === 'out' && saleMap.has(n)) return saleMap.get(n);
     if (type === 'in' && purchMap.has(n)) return purchMap.get(n);
     return v;
    }
    const m = /^(SR|PR|ORD|RET)(\d+)$/.exec(s);
    if (m) {
     const map = m[1] === 'SR' ? saleRetMap : m[1] === 'PR' ? purchRetMap : m[1] === 'ORD' ? orderMap : orderRetMap;
     const t = map.get(Number(m[2]));
     return t ? m[1] + t : v;
    }
    return v;
   };

   if (tableExists('stock_movements')) {
    const cl = commonCols('stock_movements');
    for (const r of bakRows('stock_movements', cl)) {
     const vals = cl.map((c) => {
      if (c === 'reference_id') return remapRef(r.movement_type, r[c]);
      return remapV(c, r[c], { product_id: prodMap, created_by: userMap });
     });
     const idx = (c) => cl.indexOf(c);
     if (has('stock_movements', 'product_id = ? AND movement_type = ? AND quantity = ? AND COALESCE(reference_id, \'\') = ? AND COALESCE(notes, \'\') = ? AND created_at = ? AND COALESCE(created_by, 0) = ?',
      [vals[idx('product_id')], vals[idx('movement_type')], vals[idx('quantity')], vals[idx('reference_id')] ?? '', vals[idx('notes')] ?? '', vals[idx('created_at')], Number(vals[idx('created_by')] || 0)])) continue;
     ins('stock_movements', cl, vals);
     bump('stock_movements');
    }
   }

   if (tableExists('notifications')) {
    const cl = commonCols('notifications');
    for (const r of bakRows('notifications', cl)) {
     const vals = cl.map((c) => remapV(c, r[c], { user_id: userMap }));
     const idx = (c) => cl.indexOf(c);
     if (has('notifications', 'user_id = ? AND kind = ? AND title = ? AND COALESCE(body, \'\') = ? AND created_at = ?',
      [vals[idx('user_id')], vals[idx('kind')], vals[idx('title')], vals[idx('body')] ?? '', vals[idx('created_at')]])) continue;
     ins('notifications', cl, vals);
     bump('notifications');
    }
   }

   if (tableExists('contact_messages')) {
    const cl = commonCols('contact_messages');
    for (const r of bakRows('contact_messages', cl)) {
     if (has('contact_messages', 'name = ? AND message = ? AND created_at = ?', [r.name, r.message, r.created_at])) continue;
     ins('contact_messages', cl, cl.map((c) => r[c]));
     bump('contact_messages');
    }
   }

   if (tableExists('settings') && mergeAll) {
    // Restore shop settings on a genuinely fresh instance (different marker).
    // When the marker matches, the snapshot is the same database at an older
    // moment: overwriting settings here would revert a just-saved change.
    let bakMarker = null, curMarker = null;
    try { bakMarker = db.prepare("SELECT value FROM bak.settings WHERE key='db_marker'").get()?.value || null; } catch (_) {}
    try { curMarker = db.prepare("SELECT value FROM settings WHERE key='db_marker'").get()?.value || null; } catch (_) {}
    const freshInstance = !!bakMarker && bakMarker !== curMarker;
    if (freshInstance) {
     db.prepare("INSERT INTO settings (key, value) SELECT key, value FROM bak.settings WHERE key NOT IN ('db_marker','reset_at') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    } else {
     db.prepare("INSERT OR IGNORE INTO settings (key, value) SELECT key, value FROM bak.settings WHERE key NOT IN ('db_marker','reset_at')").run();
    }
   }

   // A browser snapshot taken before a product was deleted is merged back in
   // additively, which used to re-create the product seconds after the delete.
   // Fold in every delete marker - from the backup file itself and from the
   // browser doing the merge - then remove the matching products that have no
   // accounting history (invoice/purchase lines keep their products). This runs
   // BEFORE stock recalculation: that UPDATE would bump updated_at and make a
   // merge-recreated row look like a deliberate re-add.
   let tombRows = [];
   if (tableExists('deleted_products')) {
    try {
     const dpCols = commonCols('deleted_products');
     tombRows = bakRows('deleted_products', ['sku', 'name', 'deleted_at'].filter((c) => dpCols.includes(c)));
    } catch (_) { tombRows = []; }
   }
   // Only roles that may delete products anyway can add client hints; a
   // cashier/clerk merge still imports the backup's own tombstones.
   const hint = (req.user.role === 'admin' || req.user.role === 'manager') && req.body && req.body.deleted;
   if (hint) {
    try {
     const parsed = typeof hint === 'string' ? JSON.parse(hint) : hint;
     if (Array.isArray(parsed)) tombRows = tombRows.concat(parsed);
    } catch (_) { /* ignore a malformed hint */ }
   }
   const tombAdded = importTombstones(tombRows);
   if (tombAdded) bump('deleted_products', tombAdded);
   const purged = applyTombstones();
   if (purged) bump('removed_deleted_products', purged);
   const purgedRecords = applyAll();
   if (purgedRecords) bump('removed_deleted_records', purgedRecords);

   // Re-apply the shared account overlay on top of everything the snapshot just
   // wrote. This repairs any row whose role was reverted by a stale merge.
   try {
    // The snapshot may be older than an account created on another instance:
    // restore any missing account from the authoritative overlay first.
    const liveAccounts = await sharedUsers.overrides(true).catch(() => sharedAccounts);
    sharedUsers.materialize(liveAccounts);
    const findUser = db.prepare('SELECT id, role_id, status, name, office_id FROM users WHERE email = ?');
    const setRole = db.prepare('UPDATE users SET role_id = ? WHERE id = ?');
    const setStatus = db.prepare('UPDATE users SET status = ? WHERE id = ?');
    const setName = db.prepare('UPDATE users SET name = ? WHERE id = ?');
    const setOffice = db.prepare('UPDATE users SET office_id = ? WHERE id = ?');
    let fixed = 0;
    for (const o of Object.values(liveAccounts || {})) {
     if (!o || !o.email || o.deleted) continue;
     const u = findUser.get(String(o.email).toLowerCase().trim());
     if (!u) continue;
     let changed = false;
     if (o.role_id != null && Number(o.role_id) !== Number(u.role_id)) { setRole.run(Number(o.role_id), u.id); changed = true; }
     if (o.status && o.status !== u.status) { setStatus.run(o.status, u.id); changed = true; }
     if (o.name && o.name !== u.name) { setName.run(o.name, u.id); changed = true; }
     if (o.office_id !== undefined) {
      const nextOffice = o.office_id == null ? null : Number(o.office_id);
      if ((u.office_id ?? null) !== nextOffice) { setOffice.run(nextOffice, u.id); changed = true; }
     }
     if (changed) fixed += 1;
    }
    if (fixed) bump('shared_accounts_repair', fixed);
   } catch (e) {
    console.warn('[restore-merge] account overlay reconcile skipped:', e && e.message ? e.message : e);
   }

   if (prodMap.size && tableExists('sale_items')) {
    const serverSales = "SELECT s.id FROM sales s WHERE COALESCE(s.invoice_number, '') NOT IN (SELECT COALESCE(invoice_number, '') FROM bak.sales)";
    const sold = new Map();
    for (const row of db.prepare(`SELECT si.product_id pid, SUM(si.quantity) q FROM sale_items si WHERE si.sale_id IN (${serverSales}) GROUP BY si.product_id`).all()) sold.set(Number(row.pid), Number(row.q) || 0);
    for (const row of db.prepare(`SELECT sri.product_id pid, SUM(sri.quantity) q FROM sale_return_items sri JOIN sale_returns sr ON sr.id = sri.return_id WHERE sr.sale_id IN (${serverSales}) GROUP BY sri.product_id`).all()) sold.set(Number(row.pid), (sold.get(Number(row.pid)) || 0) - (Number(row.q) || 0));
    const serverPurch = `SELECT p.id FROM purchases p WHERE NOT ((p.invoice_number IS NOT NULL AND p.invoice_number IN (SELECT invoice_number FROM bak.purchases WHERE invoice_number IS NOT NULL)) OR (p.invoice_number IS NULL AND EXISTS (SELECT 1 FROM bak.purchases b2 WHERE b2.invoice_number IS NULL AND b2.purchase_date = p.purchase_date AND b2.total = p.total AND COALESCE(b2.notes, '') = COALESCE(p.notes, ''))))`;
    for (const row of db.prepare(`SELECT pi.product_id pid, SUM(pi.quantity) q FROM purchase_items pi WHERE pi.purchase_id IN (${serverPurch}) GROUP BY pi.product_id`).all()) sold.set(Number(row.pid), (sold.get(Number(row.pid)) || 0) - (Number(row.q) || 0));
    for (const row of db.prepare(`SELECT pri.product_id pid, SUM(pri.quantity) q FROM purchase_return_items pri JOIN purchase_returns pr ON pr.id = pri.return_id WHERE pr.purchase_id IN (${serverPurch}) GROUP BY pri.product_id`).all()) sold.set(Number(row.pid), (sold.get(Number(row.pid)) || 0) + (Number(row.q) || 0));
    const updStock = db.prepare('UPDATE products SET current_stock = ? WHERE id = ?');
    for (const [bakId, targetId] of prodMap) {
     // Only products the snapshot actually won: never recompute stock over a
     // newer stock edit that is already in the live database.
     if (!prodFromBackup.has(bakId)) continue;
     const base = bakStock.get(bakId);
     if (base === undefined) continue;
     updStock.run(base - (sold.get(targetId) || 0), targetId);
    }
   }

   db.exec('COMMIT');
  } catch (e) {
   try { db.exec('ROLLBACK'); } catch (_) {}
   try { db.prepare('DETACH DATABASE bak').run(); } catch (_) {}
   try { fs.unlinkSync(srcPath); } catch (_) {}
   return res.status(500).json({ error: 'Merge failed: ' + e.message });
  }
   try { db.prepare('DETACH DATABASE bak').run(); } catch (_) {}
   try { fs.unlinkSync(srcPath); } catch (_) {}
    // Repair retired product-line spelling right after the merge (boot would only catch it on cold start).
    fixBahashaSpelling(db);
   audit(req.user.id, 'RESTORE_MERGE', 'database', null, { merged: M, source: file.originalname || file.name || 'upload' });
  res.json({ ok: true, merged: M });
}));

// Admin escape hatch: wipe every transaction (sales, orders, purchases,
// expenses, payments, returns, stock movements) while keeping accounts,
// products, categories, customers, suppliers and on-hand stock. The client
// recovery mesh would otherwise merge the deleted rows straight back from
// browser snapshots, so the wipe also stamps a `reset_at` epoch in settings:
// /health and /sync advertise it, every browser that sees a newer epoch
// forgets its snapshot instead of restoring it, and instance ranking puts
// the epoch above raw row counts so an un-reset twin can never resurrect
// the deleted history. The orchestrating admin client calls this once per
// live instance with the SAME epoch so the fleet agrees.
const RESET_TABLES = [
  'sale_return_items', 'sale_returns', 'payments', 'sale_items', 'sales',
  'purchase_return_items', 'purchase_returns', 'purchase_items', 'purchases',
  'order_status_history', 'order_returns', 'order_payments', 'order_items',
  'orders', 'stock_movements', 'expenses', 'notifications',
];

router.post('/reset-transactions', requireRole('admin'), (req, res) => {
  if (!req.body || req.body.confirm !== 'RESET') {
    return res.status(400).json({ error: "Type RESET to confirm — this deletes every sale, order, purchase, expense, payment, return and stock movement. Accounts, products, categories, customers and suppliers are kept." });
  }
  const epoch = Number(req.body.reset_at);
  const resetAt = Number.isFinite(epoch) && epoch > 0 ? Math.floor(epoch) : Date.now();
  const tableExists = (t) => {
    try { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t); } catch (_) { return false; }
  };
  const deleted = {};
  db.exec('BEGIN');
  try {
    db.exec('PRAGMA defer_foreign_keys = ON');
    for (const t of RESET_TABLES) {
      if (!tableExists(t)) continue;
      deleted[t] = db.prepare(`DELETE FROM ${t}`).run().changes;
    }
    db.prepare("INSERT INTO settings (key, value) VALUES ('reset_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(resetAt));
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    return res.status(500).json({ error: 'Reset failed: ' + e.message });
  }
  audit(req.user.id, 'RESET_TRANSACTIONS', 'database', null, { reset_at: resetAt, deleted });
  res.json({ ok: true, reset_at: resetAt, deleted });
});

module.exports = router;