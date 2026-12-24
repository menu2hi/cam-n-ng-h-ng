const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(__dirname, '..', 'storage');
const DB_PATH = path.join(DATA_DIR, 'packing_station.db');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'videos'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'products'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'exports'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'snapshots'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'uploads'), { recursive: true });

const db = new DatabaseSync(DB_PATH);

// Optimize SQLite for concurrent reads + fast local writes
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS products_catalog (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sku TEXT DEFAULT '',
    product_name TEXT NOT NULL,
    variation TEXT DEFAULT '',
    match_key TEXT NOT NULL,
    image_filename TEXT NOT NULL,
    notes TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now', 'localtime')),
    updated_at TEXT DEFAULT (datetime('now', 'localtime'))
  );

  CREATE INDEX IF NOT EXISTS idx_products_sku ON products_catalog(sku);
  CREATE INDEX IF NOT EXISTS idx_products_match_key ON products_catalog(match_key);

  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_code TEXT NOT NULL,
    tracking_code TEXT DEFAULT '',
    carrier TEXT DEFAULT '',
    customer_name TEXT DEFAULT '',
    order_date TEXT DEFAULT '',
    batch_date TEXT DEFAULT (date('now', 'localtime')),
    source_file TEXT DEFAULT '',
    status TEXT DEFAULT 'pending', -- pending | packing | packed | cancelled
    total_qty INTEGER DEFAULT 0,
    buyer_note TEXT DEFAULT '',
    notes TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now', 'localtime')),
    updated_at TEXT DEFAULT (datetime('now', 'localtime')),
    UNIQUE(order_code)
  );

  CREATE INDEX IF NOT EXISTS idx_orders_tracking ON orders(tracking_code);
  CREATE INDEX IF NOT EXISTS idx_orders_code ON orders(order_code);
  CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
  CREATE INDEX IF NOT EXISTS idx_orders_batch_date ON orders(batch_date);

  CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    parent_sku TEXT DEFAULT '',
    sku TEXT DEFAULT '',
    product_name TEXT NOT NULL,
    variation TEXT DEFAULT '',
    quantity INTEGER NOT NULL DEFAULT 1,
    custom_image TEXT DEFAULT ''
  );

  CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON order_items(order_id);

  CREATE TABLE IF NOT EXISTS video_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_uid TEXT NOT NULL UNIQUE,
    date_folder TEXT NOT NULL,
    raw_filename TEXT NOT NULL,
    final_filename TEXT DEFAULT '',
    mime_type TEXT DEFAULT 'video/webm',
    started_at TEXT NOT NULL,
    ended_at TEXT DEFAULT '',
    duration_sec REAL DEFAULT 0,
    file_size_bytes INTEGER DEFAULT 0,
    status TEXT DEFAULT 'recording', -- recording | finalized | deleted_expired
    camera_label TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now', 'localtime'))
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_date ON video_sessions(date_folder);
  CREATE INDEX IF NOT EXISTS idx_sessions_status ON video_sessions(status);

  CREATE TABLE IF NOT EXISTS packing_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
    order_code TEXT NOT NULL,
    tracking_code TEXT DEFAULT '',
    session_id INTEGER NOT NULL REFERENCES video_sessions(id) ON DELETE CASCADE,
    start_offset_sec REAL NOT NULL,
    end_offset_sec REAL DEFAULT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT DEFAULT '',
    trigger_method TEXT DEFAULT 'qr_camera', -- qr_camera | barcode_scanner | manual
    log_type TEXT DEFAULT 'packing', -- packing | return_unbox
    packer_name TEXT DEFAULT '',
    snapshot_filename TEXT DEFAULT '',
    exported_clip TEXT DEFAULT '',
    notes TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now', 'localtime'))
  );

  CREATE INDEX IF NOT EXISTS idx_packing_logs_order_code ON packing_logs(order_code);
  CREATE INDEX IF NOT EXISTS idx_packing_logs_tracking_code ON packing_logs(tracking_code);
  CREATE INDEX IF NOT EXISTS idx_packing_logs_session_id ON packing_logs(session_id);
`);

// Safe auto-migrations for existing databases
function ensureColumn(table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
ensureColumn('order_items', 'parent_sku', "TEXT DEFAULT ''");
ensureColumn('orders', 'buyer_note', "TEXT DEFAULT ''");
ensureColumn('packing_logs', 'log_type', "TEXT DEFAULT 'packing'");
ensureColumn('packing_logs', 'packer_name', "TEXT DEFAULT ''");
ensureColumn('packing_logs', 'snapshot_filename', "TEXT DEFAULT ''");

// Seed default settings
const defaultSettings = {
  retention_days: '30',
  preroll_sec: '2',
  postroll_sec: '2',
  auto_split_minutes: '30',
  video_quality: '720p', // 720p | 1080p
  sound_enabled: 'true',
  voice_tts_enabled: 'true',
  watermark_enabled: 'true',
  auto_snapshot_enabled: 'true',
  shop_name: 'GENEROS',
  packer_name: 'NV Ca 1'
};

const insertSettingStmt = db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`);
for (const [k, v] of Object.entries(defaultSettings)) {
  insertSettingStmt.run(k, v);
}

/**
 * Normalize Vietnamese text for resilient fuzzy SKU/name/variation matching
 */
function normalizeText(str) {
  if (!str) return '';
  return String(str)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extract likely model/style code from product title (e.g. "MF0 20126002" or "AT102" or "QJ-205")
 */
function extractModelTokens(str) {
  const norm = normalizeText(str);
  const tokens = norm.split(' ').filter(Boolean);
  // Look for alphanumeric codes or 5+ digit model numbers
  const codes = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const hasLetter = /[a-z]/.test(t);
    const hasDigit = /[0-9]/.test(t);
    if ((hasLetter && hasDigit && t.length >= 3) || (/^\d{5,}$/.test(t))) {
      codes.push(t);
      // Also combine adjacent code pair like "mf0 20126002"
      if (i + 1 < tokens.length && /^\d{4,}$/.test(tokens[i + 1])) {
        codes.push(`${t} ${tokens[i + 1]}`);
      }
    }
  }
  return codes;
}

/**
 * Extract primary color/style part from variation (ignoring trailing size like ", S", ", XL", ", 30")
 */
function extractColorVariation(variation) {
  if (!variation) return '';
  const parts = String(variation).split(/[,/|-]/).map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return '';
  // Usually color is the first segment if it's not pure size
  const sizeRegex = /^(xs|s|m|l|xl|xxl|2xl|3xl|4xl|freesize|free size|\d{2})$/i;
  const nonSize = parts.filter((p) => !sizeRegex.test(p));
  return normalizeText(nonSize.join(' '));
}

/**
 * Match an order item against products_catalog to find the best product image
 */
function resolveItemImage(item, catalogList) {
  if (item.custom_image) {
    return `/media/products/${item.custom_image}`;
  }
  if (!catalogList || catalogList.length === 0) return null;

  const itemSku = normalizeText(item.sku);
  const itemName = normalizeText(item.product_name);
  const itemVar = normalizeText(item.variation);
  const itemColor = extractColorVariation(item.variation);
  const itemFull = `${itemName} ${itemVar}`.trim();
  const itemCodes = extractModelTokens(`${item.sku || ''} ${item.product_name || ''}`);

  let bestMatch = null;
  let bestScore = 0;

  for (const cat of catalogList) {
    let score = 0;
    const catSku = normalizeText(cat.sku);
    const catName = normalizeText(cat.product_name);
    const catVar = normalizeText(cat.variation);
    const catColor = extractColorVariation(cat.variation);

    // 1. Exact SKU + variation match
    if (itemSku && catSku && itemSku === catSku) {
      score += 100;
      if (itemColor && catColor && itemColor === catColor) score += 40;
      else if (!catVar) score += 15;
    }

    // 2. Exact product name + color/variation
    if (catName && itemName === catName) {
      score += 80;
      if (itemVar && catVar && itemVar === catVar) score += 50;
      else if (itemColor && catColor && (itemColor === catColor || itemColor.includes(catColor) || catColor.includes(itemColor))) {
        score += 35;
      } else if (itemVar && catVar && itemVar !== catVar && itemColor !== catColor) {
        score -= 25; // Different color of same product -> penalize if exact color exists
      }
    }

    // 3. Model code match (e.g., "MF0 20126002")
    if (score < 80 && itemCodes.length > 0) {
      const catFull = `${catSku} ${catName}`;
      for (const code of itemCodes) {
        if (code.length >= 4 && catFull.includes(code)) {
          score += code.includes(' ') ? 70 : 50;
          if (itemColor && catColor && (itemColor === catColor || itemColor.includes(catColor))) {
            score += 30;
          } else if (itemColor && !catColor && catName.includes(itemColor)) {
            score += 25;
          }
          break;
        }
      }
    }

    // 4. Substring / keyword match (e.g. user uploaded image named "Jean Regular Xanh nhat")
    if (score < 50 && cat.match_key) {
      const catTokens = cat.match_key.split(' ').filter((t) => t.length >= 2);
      if (catTokens.length > 0) {
        const matchedTokens = catTokens.filter((t) => itemFull.includes(t));
        const ratio = matchedTokens.length / catTokens.length;
        if (ratio === 1 && catTokens.length >= 2) {
          score = Math.max(score, 45 + Math.min(catTokens.length * 3, 20));
        } else if (ratio >= 0.75 && matchedTokens.length >= 3) {
          score = Math.max(score, 32);
        }
      }
    }

    if (score > bestScore && score >= 30) {
      bestScore = score;
      bestMatch = cat;
    }
  }

  return bestMatch ? `/media/products/${bestMatch.image_filename}` : null;
}

function getSettings() {
  const rows = db.prepare(`SELECT key, value FROM settings`).all();
  const res = {};
  for (const r of rows) res[r.key] = r.value;
  return res;
}

function updateSettings(updates) {
  const stmt = db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  for (const [k, v] of Object.entries(updates)) {
    stmt.run(k, String(v));
  }
  return getSettings();
}

function enrichOrderWithItems(order, catalogCache = null) {
  if (!order) return null;
  const catalog = catalogCache || db.prepare(`SELECT * FROM products_catalog ORDER BY id DESC`).all();
  const items = db.prepare(`SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC`).all(order.id);
  const enrichedItems = items.map((it) => ({
    ...it,
    image_url: resolveItemImage(it, catalog)
  }));
  const logs = db.prepare(`
    SELECT pl.*, vs.date_folder, vs.raw_filename, vs.final_filename, vs.status as session_status, vs.duration_sec as session_duration
    FROM packing_logs pl
    JOIN video_sessions vs ON vs.id = pl.session_id
    WHERE pl.order_id = ? OR pl.order_code = ? OR (pl.tracking_code != '' AND pl.tracking_code = ?)
    ORDER BY pl.id DESC
  `).all(order.id, order.order_code, order.tracking_code || '__NONE__');

  return {
    ...order,
    items: enrichedItems,
    packing_logs: logs
  };
}

/**
 * Find order by scanned QR/Barcode payload or partial code search
 */
function findOrderByScanOrCode(rawInput) {
  if (!rawInput) return null;
  const cleaned = String(rawInput).trim();
  if (!cleaned) return null;

  // 1. Exact match on tracking_code or order_code (case-insensitive)
  let order = db.prepare(`
    SELECT * FROM orders
    WHERE UPPER(tracking_code) = UPPER(?) OR UPPER(order_code) = UPPER(?)
    LIMIT 1
  `).get(cleaned, cleaned);

  // 2. If QR payload contains URL/JSON/pipe-delimited data, check if any existing tracking_code or order_code appears inside payload
  if (!order && cleaned.length > 8) {
    // Extract alphanumeric tokens >= 8 chars from QR payload
    const tokens = cleaned.match(/[A-Za-z0-9_-]{8,32}/g) || [];
    for (const tok of tokens) {
      order = db.prepare(`
        SELECT * FROM orders
        WHERE UPPER(tracking_code) = UPPER(?) OR UPPER(order_code) = UPPER(?)
        LIMIT 1
      `).get(tok, tok);
      if (order) break;
    }
  }

  // 3. Suffix match if user typed last 4-8 characters manually
  if (!order && cleaned.length >= 4 && cleaned.length <= 12) {
    const suffixMatches = db.prepare(`
      SELECT * FROM orders
      WHERE UPPER(tracking_code) LIKE UPPER(?) OR UPPER(order_code) LIKE UPPER(?)
      ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, id DESC
      LIMIT 2
    `).all(`%${cleaned}`, `%${cleaned}`);
    if (suffixMatches.length === 1) {
      order = suffixMatches[0];
    }
  }

  return order ? enrichOrderWithItems(order) : null;
}

/**
 * Upsert imported orders in a transaction
 */
function upsertOrdersBatch(parsedOrders, sourceFilename = '', batchDate = null) {
  const effectiveBatchDate = batchDate || new Date().toISOString().slice(0, 10);

  const findExisting = db.prepare(`SELECT id, status FROM orders WHERE UPPER(order_code) = UPPER(?)`);
  const insertOrder = db.prepare(`
    INSERT INTO orders (order_code, tracking_code, carrier, customer_name, order_date, batch_date, source_file, status, total_qty, buyer_note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const updateOrder = db.prepare(`
    UPDATE orders
    SET tracking_code = CASE WHEN ? != '' THEN ? ELSE tracking_code END,
        carrier = CASE WHEN ? != '' THEN ? ELSE carrier END,
        customer_name = CASE WHEN ? != '' THEN ? ELSE customer_name END,
        order_date = CASE WHEN ? != '' THEN ? ELSE order_date END,
        buyer_note = CASE WHEN ? != '' THEN ? ELSE buyer_note END,
        status = CASE WHEN ? = 1 THEN 'cancelled' ELSE status END,
        source_file = ?,
        total_qty = ?,
        updated_at = datetime('now', 'localtime')
    WHERE id = ?
  `);
  const deleteItems = db.prepare(`DELETE FROM order_items WHERE order_id = ?`);
  const insertItem = db.prepare(`
    INSERT INTO order_items (order_id, parent_sku, sku, product_name, variation, quantity)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  let insertedCount = 0;
  let updatedCount = 0;
  let totalItemsCount = 0;

  db.exec('BEGIN');
  try {
    for (const o of parsedOrders) {
      if (!o.order_code && !o.tracking_code) continue;
      const orderCode = (o.order_code || o.tracking_code).trim();
      const trackingCode = (o.tracking_code || '').trim();
      const items = Array.isArray(o.items) ? o.items : [];
      const totalQty = items.reduce((sum, it) => sum + (Number(it.quantity) || 1), 0);

      const existing = findExisting.get(orderCode);
      const isCancelled = o.is_cancelled ? 1 : 0;
      const buyerNote = (o.buyer_note || '').trim();
      let orderId;
      if (existing) {
        orderId = existing.id;
        updateOrder.run(
          trackingCode, trackingCode,
          o.carrier || '', o.carrier || '',
          o.customer_name || '', o.customer_name || '',
          o.order_date || '', o.order_date || '',
          buyerNote, buyerNote,
          isCancelled,
          sourceFilename,
          totalQty,
          orderId
        );
        deleteItems.run(orderId);
        updatedCount++;
      } else {
        const info = insertOrder.run(
          orderCode,
          trackingCode,
          o.carrier || '',
          o.customer_name || '',
          o.order_date || '',
          effectiveBatchDate,
          sourceFilename,
          isCancelled ? 'cancelled' : 'pending',
          totalQty,
          buyerNote
        );
        orderId = Number(info.lastInsertRowid);
        insertedCount++;
      }

      for (const it of items) {
        insertItem.run(
          orderId,
          (it.parent_sku || '').trim(),
          (it.sku || '').trim(),
          (it.product_name || 'Sản phẩm không tên').trim(),
          (it.variation || '').trim(),
          Math.max(1, Number(it.quantity) || 1)
        );
        totalItemsCount++;
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return { insertedCount, updatedCount, totalOrders: insertedCount + updatedCount, totalItemsCount };
}

/**
 * Compute daily & shift packing productivity analytics
 */
function getShiftProductivityStats(targetDate = null) {
  const pad = (n) => String(n).padStart(2, '0');
  const now = new Date();
  const today = targetDate || `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

  const logsToday = db.prepare(`
    SELECT
      COUNT(DISTINCT CASE WHEN COALESCE(log_type, 'packing') = 'packing' THEN order_code END) as packed_orders_today,
      COUNT(CASE WHEN log_type = 'return_unbox' THEN 1 END) as return_unbox_today,
      AVG(
        CASE
          WHEN end_offset_sec IS NOT NULL
               AND (end_offset_sec - start_offset_sec) BETWEEN 2 AND 600
          THEN (end_offset_sec - start_offset_sec)
        END
      ) as avg_duration_sec
    FROM packing_logs
    WHERE substr(started_at, 1, 10) = ?
  `).get(today);

  const orderTotals = db.prepare(`
    SELECT
      SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending_count,
      SUM(CASE WHEN status = 'packed' THEN 1 ELSE 0 END) as packed_total,
      SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) as cancelled_count
    FROM orders
  `).get();

  const byPacker = db.prepare(`
    SELECT
      CASE WHEN TRIM(COALESCE(packer_name, '')) = '' THEN 'Mặc định' ELSE packer_name END as packer,
      COUNT(*) as clips_count,
      ROUND(AVG(
        CASE
          WHEN end_offset_sec IS NOT NULL AND (end_offset_sec - start_offset_sec) BETWEEN 2 AND 600
          THEN (end_offset_sec - start_offset_sec)
        END
      ), 1) as avg_sec
    FROM packing_logs
    WHERE substr(started_at, 1, 10) = ?
    GROUP BY packer
    ORDER BY clips_count DESC
  `).all(today);

  const avgSec = logsToday.avg_duration_sec ? Math.round(logsToday.avg_duration_sec) : 0;
  const estPerHour = avgSec > 0 ? Math.round(3600 / avgSec) : 0;

  return {
    date: today,
    packedToday: logsToday.packed_orders_today || 0,
    returnUnboxToday: logsToday.return_unbox_today || 0,
    avgPackingSec: avgSec,
    estimatedOrdersPerHour: estPerHour,
    pendingRemaining: orderTotals.pending_count || 0,
    packedAllTime: orderTotals.packed_total || 0,
    cancelledBlockedCount: orderTotals.cancelled_count || 0,
    byPacker
  };
}

module.exports = {
  db,
  DATA_DIR,
  normalizeText,
  extractColorVariation,
  resolveItemImage,
  getSettings,
  updateSettings,
  enrichOrderWithItems,
  findOrderByScanOrCode,
  upsertOrdersBatch,
  getShiftProductivityStats
};
