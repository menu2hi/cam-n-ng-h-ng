const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const express = require('express');
const multer = require('multer');

const {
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
} = require('./db');

const { parseExcelOrders, parseThermalPdfOrders } = require('./parsers');
const XLSX = require('xlsx');
const {
  VIDEOS_DIR,
  EXPORTS_DIR,
  SNAPSHOTS_DIR,
  resolveSessionVideoPath,
  finalizeVideoSession,
  exportOrderClip,
  getStorageStats,
  cleanupExpiredVideos
} = require('./videoService');

const app = express();
const PORT = Number(process.env.PORT) || 3456;

app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// Static assets
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use('/media/products', express.static(path.join(DATA_DIR, 'products')));
app.use('/media/exports', (req, res, next) => {
  if (req.query.download === '1') {
    const filename = path.basename(req.path);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  }
  next();
}, express.static(EXPORTS_DIR));

app.use('/media/snapshots', (req, res, next) => {
  if (req.query.download === '1') {
    const filename = path.basename(req.path);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  }
  next();
}, express.static(SNAPSHOTS_DIR));

// Serve offline QR & 1D Barcode scanner libraries from node_modules
app.get('/vendor/jsqr.js', (req, res) => {
  const p = path.join(__dirname, '..', 'node_modules', 'jsqr', 'dist', 'jsQR.js');
  if (fs.existsSync(p)) return res.sendFile(p);
  res.status(404).send('// jsQR not found');
});

app.get('/vendor/zxing.min.js', (req, res) => {
  const p = path.join(__dirname, '..', 'node_modules', '@zxing', 'library', 'umd', 'index.min.js');
  if (fs.existsSync(p)) return res.sendFile(p);
  res.status(404).send('// zxing not found');
});

// Multer configs
const memoryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }
});

const productStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, path.join(DATA_DIR, 'products')),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '.jpg').toLowerCase() || '.jpg';
    const uid = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`;
    cb(null, uid);
  }
});
const productUpload = multer({
  storage: productStorage,
  limits: { fileSize: 20 * 1024 * 1024 }
});

function getLocalLanIps() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const list of Object.values(nets)) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) {
        ips.push(net.address);
      }
    }
  }
  return ips;
}

// ============================================================================
// 1. SYSTEM STATUS, SETTINGS & 30-DAY RETENTION
// ============================================================================
app.get('/api/system/status', (req, res) => {
  try {
    const settings = getSettings();
    const storage = getStorageStats();
    const counts = db.prepare(`
      SELECT
        COUNT(*) as total_orders,
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending_orders,
        SUM(CASE WHEN status = 'packed' THEN 1 ELSE 0 END) as packed_orders
      FROM orders
    `).get();
    const totalLogs = db.prepare(`SELECT COUNT(*) as cnt FROM packing_logs`).get().cnt;
    const totalCatalog = db.prepare(`SELECT COUNT(*) as cnt FROM products_catalog`).get().cnt;

    res.json({
      ok: true,
      settings,
      storage,
      counts: {
        totalOrders: counts.total_orders || 0,
        pendingOrders: counts.pending_orders || 0,
        packedOrders: counts.packed_orders || 0,
        recordedClips: totalLogs || 0,
        catalogItems: totalCatalog || 0
      },
      lanIps: getLocalLanIps(),
      productivity: getShiftProductivityStats(),
      port: PORT
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/stats/productivity', (req, res) => {
  try {
    const date = req.query.date ? String(req.query.date).trim() : null;
    res.json({ ok: true, productivity: getShiftProductivityStats(date) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.put('/api/settings', (req, res) => {
  try {
    const updated = updateSettings(req.body || {});
    res.json({ ok: true, settings: updated });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/system/cleanup', (req, res) => {
  try {
    const days = req.body?.retentionDays !== undefined ? Number(req.body.retentionDays) : null;
    const result = cleanupExpiredVideos(days);
    res.json({ ok: true, ...result, storage: getStorageStats() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ============================================================================
// 2. IMPORT ORDERS (EXCEL .XLSX/.CSV & SHOPEE THERMAL PDF) & ORDERS CRUD
// ============================================================================
app.get('/api/sample-excel', (req, res) => {
  const rows = [
    {
      'Mã đơn hàng': '261220DUQJXPYH',
      'Mã vận đơn': 'SPXVN06764124278C',
      'Đơn vị vận chuyển': 'SPX Express',
      'Tên Người nhận': 'Tâmmm Tâm',
      'SKU sản phẩm': 'MF0-20126002',
      'Tên sản phẩm': 'Generos Quần Jean nam Form Regular Ống Đứng MF0 20126002 Basic Trẻ trung Năng động',
      'Tên phân loại hàng': 'Xanh nhạt, S',
      'Số lượng': 1
    },
    {
      'Mã đơn hàng': 'c23njknmc24',
      'Mã vận đơn': 'SPXVN06889911223B',
      'Đơn vị vận chuyển': 'SPX Express',
      'Tên Người nhận': 'Nguyễn Minh Hoàng',
      'SKU sản phẩm': 'MF0-20126002',
      'Tên sản phẩm': 'Generos Quần Jean nam Form Regular Ống Đứng MF0 20126002 Basic Trẻ trung Năng động',
      'Tên phân loại hàng': 'Xanh đậm, L',
      'Số lượng': 2
    },
    {
      'Mã đơn hàng': 'c23njknmc24',
      'Mã vận đơn': 'SPXVN06889911223B',
      'Đơn vị vận chuyển': 'SPX Express',
      'Tên Người nhận': 'Nguyễn Minh Hoàng',
      'SKU sản phẩm': 'AP-POLO-09',
      'Tên sản phẩm': 'Áo Polo Nam Generos Cotton Cá Sấu Co Giãn AP-POLO-09',
      'Tên phân loại hàng': 'Trắng kem, L',
      'Số lượng': 1
    },
    {
      'Mã đơn hàng': 'c23njknmc24',
      'Mã vận đơn': 'SPXVN06889911223B',
      'Đơn vị vận chuyển': 'SPX Express',
      'Tên Người nhận': 'Nguyễn Minh Hoàng',
      'SKU sản phẩm': 'TL-DA-01',
      'Tên sản phẩm': 'Thắt Lưng Da Nam Generos Khóa Tự Động TL-DA-01',
      'Tên phân loại hàng': 'Đen bản 3.5cm',
      'Số lượng': 1
    }
  ];
  const ws = XLSX.utils.json_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'DonHang');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', 'attachment; filename="mau_don_hang_dong_goi.xlsx"');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
});

app.post('/api/orders/import', memoryUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ ok: false, error: 'Vui lòng chọn file Excel (.xlsx/.csv) hoặc PDF phiếu in đơn.' });
    }
    const origName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    const ext = path.extname(origName).toLowerCase();
    const batchDate = req.body?.batchDate || new Date().toISOString().slice(0, 10);

    let parsedOrders = [];
    if (ext === '.pdf') {
      parsedOrders = await parseThermalPdfOrders(req.file.buffer);
      if (parsedOrders.length === 0) {
        return res.status(400).json({
          ok: false,
          error: 'Không đọc được mã đơn từ file PDF này (có thể PDF dạng ảnh scan không có lớp chữ). Hãy ưu tiên dùng file Excel xuất từ sàn.'
        });
      }
    } else if (['.xlsx', '.xls', '.csv'].includes(ext)) {
      let customMapping = null;
      if (req.body?.customMapping) {
        try {
          customMapping = JSON.parse(req.body.customMapping);
        } catch (_) {}
      }
      const result = parseExcelOrders(req.file.buffer, customMapping);
      if (result.needsMapping) {
        return res.json({
          ok: true,
          needsMapping: true,
          headers: result.headers,
          detectedMapping: result.detectedMapping,
          sampleRows: result.sampleRows
        });
      }
      parsedOrders = result.orders;
    } else {
      return res.status(400).json({ ok: false, error: `Định dạng file ${ext} chưa hỗ trợ. Hãy dùng .xlsx, .xls, .csv hoặc .pdf` });
    }

    if (parsedOrders.length === 0) {
      return res.status(400).json({ ok: false, error: 'Không tìm thấy đơn hàng hợp lệ nào trong file.' });
    }

    const summary = upsertOrdersBatch(parsedOrders, origName, batchDate);
    res.json({
      ok: true,
      needsMapping: false,
      filename: origName,
      ...summary
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/orders', (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const status = String(req.query.status || 'all').trim();
    const batchDate = String(req.query.batchDate || '').trim();
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));

    const where = [];
    const params = [];

    if (status && status !== 'all') {
      where.push(`o.status = ?`);
      params.push(status);
    }
    if (batchDate) {
      where.push(`o.batch_date = ?`);
      params.push(batchDate);
    }
    if (q) {
      where.push(`(
        UPPER(o.order_code) LIKE UPPER(?) OR
        UPPER(o.tracking_code) LIKE UPPER(?) OR
        UPPER(o.customer_name) LIKE UPPER(?) OR
        EXISTS (
          SELECT 1 FROM order_items oi
          WHERE oi.order_id = o.id AND (UPPER(oi.product_name) LIKE UPPER(?) OR UPPER(oi.sku) LIKE UPPER(?))
        )
      )`);
      const like = `%${q}%`;
      params.push(like, like, like, like, like);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = db.prepare(`
      SELECT o.*
      FROM orders o
      ${whereSql}
      ORDER BY
        CASE o.status WHEN 'packing' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
        o.id DESC
      LIMIT ?
    `).all(...params, limit);

    const catalog = db.prepare(`SELECT * FROM products_catalog ORDER BY id DESC`).all();
    const orders = rows.map((r) => enrichOrderWithItems(r, catalog));

    res.json({ ok: true, orders });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/orders/lookup', (req, res) => {
  try {
    const code = String(req.query.code || '').trim();
    if (!code) return res.status(400).json({ ok: false, error: 'Thiếu mã tra cứu.' });

    const exactOrSmart = findOrderByScanOrCode(code);
    if (exactOrSmart) {
      return res.json({ ok: true, found: true, order: exactOrSmart, candidates: [] });
    }

    // Return partial candidates if user typed 3+ characters manually
    let candidates = [];
    if (code.length >= 3) {
      const rows = db.prepare(`
        SELECT * FROM orders
        WHERE UPPER(tracking_code) LIKE UPPER(?) OR UPPER(order_code) LIKE UPPER(?)
        ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, id DESC
        LIMIT 8
      `).all(`%${code}%`, `%${code}%`);
      const catalog = db.prepare(`SELECT * FROM products_catalog ORDER BY id DESC`).all();
      candidates = rows.map((r) => enrichOrderWithItems(r, catalog));
    }

    res.json({ ok: true, found: false, order: null, candidates });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/orders/manual', (req, res) => {
  try {
    const { order_code, tracking_code, carrier, customer_name, items } = req.body || {};
    if (!order_code && !tracking_code) {
      return res.status(400).json({ ok: false, error: 'Cần nhập Mã đơn hàng hoặc Mã vận đơn.' });
    }
    const summary = upsertOrdersBatch([{
      order_code: order_code || tracking_code,
      tracking_code: tracking_code || '',
      carrier: carrier || '',
      customer_name: customer_name || '',
      items: Array.isArray(items) && items.length > 0 ? items : []
    }], 'Tạo thủ công');

    const created = findOrderByScanOrCode(order_code || tracking_code);
    res.json({ ok: true, summary, order: created });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/api/orders/:id', (req, res) => {
  try {
    db.prepare(`DELETE FROM orders WHERE id = ?`).run(Number(req.params.id));
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/orders/clear-pending', (req, res) => {
  try {
    const info = db.prepare(`DELETE FROM orders WHERE status = 'pending'`).run();
    res.json({ ok: true, deleted: info.changes });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ============================================================================
// 3. PRODUCT IMAGE CATALOG & MISSING IMAGE ASSISTANT
// ============================================================================
app.get('/api/products', (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    let rows;
    if (q) {
      const like = `%${q}%`;
      rows = db.prepare(`
        SELECT * FROM products_catalog
        WHERE UPPER(product_name) LIKE UPPER(?) OR UPPER(sku) LIKE UPPER(?) OR UPPER(variation) LIKE UPPER(?)
        ORDER BY id DESC
      `).all(like, like, like);
    } else {
      rows = db.prepare(`SELECT * FROM products_catalog ORDER BY id DESC`).all();
    }
    const products = rows.map((p) => ({
      ...p,
      image_url: `/media/products/${p.image_filename}`
    }));
    res.json({ ok: true, products });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * List unique products/colors across active orders and indicate which ones still need an image
 */
app.get('/api/products/order-summary', (req, res) => {
  try {
    const items = db.prepare(`
      SELECT oi.sku, oi.product_name, oi.variation, SUM(oi.quantity) as total_qty, COUNT(DISTINCT oi.order_id) as order_count
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      GROUP BY oi.sku, oi.product_name, oi.variation
      ORDER BY order_count DESC, total_qty DESC
      LIMIT 300
    `).all();

    const catalog = db.prepare(`SELECT * FROM products_catalog ORDER BY id DESC`).all();

    // Deduplicate by (product_name + colorVariation) so sizes S, M, L, XL of the same color share 1 image card!
    const groupedMap = new Map();
    for (const it of items) {
      const colorNorm = extractColorVariation(it.variation);
      const groupKey = `${normalizeText(it.sku)}||${normalizeText(it.product_name)}||${colorNorm}`;
      if (!groupedMap.has(groupKey)) {
        // Extract human-readable color label (strip trailing size like ", S", ", M", ", XL")
        const rawParts = String(it.variation || '').split(',').map((s) => s.trim()).filter(Boolean);
        const sizeRegex = /^(xs|s|m|l|xl|xxl|2xl|3xl|4xl|freesize|free size|\d{2})$/i;
        const displayColor = rawParts.filter((p) => !sizeRegex.test(p)).join(', ') || it.variation || '';

        groupedMap.set(groupKey, {
          sku: it.sku || '',
          product_name: it.product_name,
          variation: displayColor,
          sample_full_variation: it.variation || '',
          total_qty: Number(it.total_qty) || 0,
          order_count: Number(it.order_count) || 0,
          image_url: resolveItemImage(it, catalog)
        });
      } else {
        const g = groupedMap.get(groupKey);
        g.total_qty += Number(it.total_qty) || 0;
        g.order_count += Number(it.order_count) || 0;
        if (!g.image_url) {
          g.image_url = resolveItemImage(it, catalog);
        }
      }
    }

    const list = Array.from(groupedMap.values());
    res.json({
      ok: true,
      items: list,
      missingCount: list.filter((x) => !x.image_url).length
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Upload single or multiple product images (multipart OR base64 clipboard paste)
app.post('/api/products', productUpload.array('images', 50), (req, res) => {
  try {
    const created = [];
    const insertStmt = db.prepare(`
      INSERT INTO products_catalog (sku, product_name, variation, match_key, image_filename, notes)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    // Case A: Base64 clipboard image paste
    if (req.body?.imageBase64) {
      const matches = String(req.body.imageBase64).match(/^data:image\/([a-zA-Z0-9+]+);base64,(.+)$/);
      if (!matches) {
        return res.status(400).json({ ok: false, error: 'Dữ liệu ảnh dán từ Clipboard không hợp lệ.' });
      }
      const ext = matches[1] === 'jpeg' ? '.jpg' : `.${matches[1].replace('+xml', '')}`;
      const filename = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`;
      fs.writeFileSync(path.join(DATA_DIR, 'products', filename), Buffer.from(matches[2], 'base64'));

      const sku = String(req.body.sku || '').trim();
      const productName = String(req.body.product_name || 'Sản phẩm mới').trim();
      const variation = String(req.body.variation || '').trim();
      const matchKey = normalizeText(`${sku} ${productName} ${variation}`);

      const info = insertStmt.run(sku, productName, variation, matchKey, filename, String(req.body.notes || ''));
      created.push({
        id: Number(info.lastInsertRowid),
        sku,
        product_name: productName,
        variation,
        image_filename: filename,
        image_url: `/media/products/${filename}`
      });
    }

    // Case B: Multipart uploaded file(s)
    const files = req.files || [];
    for (const file of files) {
      const origBase = path.parse(Buffer.from(file.originalname, 'latin1').toString('utf8')).name;
      // If multiple files dropped at once without explicit product_name, derive product_name & variation from filename (e.g. "MF0 20126002 - Xanh nhat")
      let sku = String(req.body?.sku || '').trim();
      let productName = files.length === 1 && req.body?.product_name
        ? String(req.body.product_name).trim()
        : origBase;
      let variation = files.length === 1 && req.body?.variation !== undefined
        ? String(req.body.variation).trim()
        : '';

      if (files.length > 1 && origBase.includes('-')) {
        const parts = origBase.split('-').map((s) => s.trim()).filter(Boolean);
        if (parts.length >= 2) {
          productName = parts.slice(0, -1).join(' - ');
          variation = parts[parts.length - 1];
        }
      }

      const matchKey = normalizeText(`${sku} ${productName} ${variation}`);
      const info = insertStmt.run(sku, productName, variation, matchKey, file.filename, '');
      created.push({
        id: Number(info.lastInsertRowid),
        sku,
        product_name: productName,
        variation,
        image_filename: file.filename,
        image_url: `/media/products/${file.filename}`
      });
    }

    if (created.length === 0) {
      return res.status(400).json({ ok: false, error: 'Chưa nhận được file ảnh nào.' });
    }

    res.json({ ok: true, created });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.put('/api/products/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = db.prepare(`SELECT * FROM products_catalog WHERE id = ?`).get(id);
    if (!existing) return res.status(404).json({ ok: false, error: 'Không tìm thấy sản phẩm.' });

    const sku = req.body.sku !== undefined ? String(req.body.sku).trim() : existing.sku;
    const productName = req.body.product_name !== undefined ? String(req.body.product_name).trim() : existing.product_name;
    const variation = req.body.variation !== undefined ? String(req.body.variation).trim() : existing.variation;
    const matchKey = normalizeText(`${sku} ${productName} ${variation}`);

    db.prepare(`
      UPDATE products_catalog
      SET sku = ?, product_name = ?, variation = ?, match_key = ?, updated_at = datetime('now', 'localtime')
      WHERE id = ?
    `).run(sku, productName, variation, matchKey, id);

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/api/products/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = db.prepare(`SELECT * FROM products_catalog WHERE id = ?`).get(id);
    if (existing) {
      const imgPath = path.join(DATA_DIR, 'products', existing.image_filename);
      if (fs.existsSync(imgPath)) {
        try { fs.unlinkSync(imgPath); } catch (_) {}
      }
      db.prepare(`DELETE FROM products_catalog WHERE id = ?`).run(id);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ============================================================================
// 4. CONTINUOUS VIDEO RECORDING SESSIONS & TIMESTAMP INDEXING
// ============================================================================
app.post('/api/sessions/start', (req, res) => {
  try {
    const mimeType = String(req.body?.mimeType || 'video/webm');
    const cameraLabel = String(req.body?.cameraLabel || 'Camera đóng hàng');
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const dateFolder = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const timeTag = `${pad(now.getHours())}h${pad(now.getMinutes())}m${pad(now.getSeconds())}s`;
    const uid = `${dateFolder}_${timeTag}_${crypto.randomBytes(3).toString('hex')}`;

    const ext = /mp4/i.test(mimeType) ? '.mp4' : '.webm';
    const rawFilename = `session_${uid}_raw${ext}`;
    const folderPath = path.join(VIDEOS_DIR, dateFolder);
    fs.mkdirSync(folderPath, { recursive: true });
    fs.writeFileSync(path.join(folderPath, rawFilename), Buffer.alloc(0));

    const startedAt = `${dateFolder} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    const info = db.prepare(`
      INSERT INTO video_sessions (session_uid, date_folder, raw_filename, mime_type, started_at, status, camera_label)
      VALUES (?, ?, ?, ?, ?, 'recording', ?)
    `).run(uid, dateFolder, rawFilename, mimeType, startedAt, cameraLabel);

    const session = db.prepare(`SELECT * FROM video_sessions WHERE id = ?`).get(Number(info.lastInsertRowid));
    res.json({ ok: true, session });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Stream 2-second MediaRecorder binary chunks directly to disk
app.post(
  '/api/sessions/:id/chunk',
  express.raw({ type: '*/*', limit: '50mb' }),
  (req, res) => {
    try {
      const sessionId = Number(req.params.id);
      const durationSec = Number(req.query.duration || 0);
      const session = db.prepare(`SELECT * FROM video_sessions WHERE id = ?`).get(sessionId);
      if (!session) return res.status(404).json({ ok: false, error: 'Session không tồn tại.' });

      if (Buffer.isBuffer(req.body) && req.body.length > 0) {
        const rawPath = path.join(VIDEOS_DIR, session.date_folder, session.raw_filename);
        fs.appendFileSync(rawPath, req.body);
        const newSize = fs.statSync(rawPath).size;
        db.prepare(`
          UPDATE video_sessions
          SET file_size_bytes = ?,
              duration_sec = CASE WHEN ? > duration_sec THEN ? ELSE duration_sec END
          WHERE id = ?
        `).run(newSize, durationSec, durationSec, sessionId);
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  }
);

app.post('/api/sessions/:id/finalize', async (req, res) => {
  try {
    const sessionId = Number(req.params.id);
    const durationSec = Number(req.body?.durationSec || 0);

    // Mark any currently-packing orders in this session as packed
    const openLogs = db.prepare(`SELECT * FROM packing_logs WHERE session_id = ? AND end_offset_sec IS NULL`).all(sessionId);
    for (const lg of openLogs) {
      if (lg.order_id) {
        db.prepare(`UPDATE orders SET status = 'packed', updated_at = datetime('now', 'localtime') WHERE id = ?`).run(lg.order_id);
      }
    }

    const session = await finalizeVideoSession(sessionId, durationSec);
    res.json({ ok: true, session });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * Mark start of an order inside the continuous video session (automatically closes previous order's timestamp!)
 */
app.post('/api/packing/start-order', (req, res) => {
  try {
    const {
      session_id,
      offset_sec,
      raw_code,
      order_id,
      trigger_method = 'qr_camera',
      log_type = 'packing',
      packer_name = '',
      force_repack = false
    } = req.body || {};

    if (!session_id) {
      return res.status(400).json({ ok: false, error: 'Chưa bật quay video! Hãy bấm "Bắt đầu ca quay" trước.' });
    }

    const offsetSec = Math.max(0, Number(offset_sec) || 0);
    const effectiveLogType = log_type === 'return_unbox' ? 'return_unbox' : 'packing';
    const settings = getSettings();
    const effectivePacker = String(packer_name || settings.packer_name || '').trim();

    // 1. Find target order (by explicit order_id or scanned raw_code)
    let order = null;
    if (order_id) {
      const row = db.prepare(`SELECT * FROM orders WHERE id = ?`).get(Number(order_id));
      order = row ? enrichOrderWithItems(row) : null;
    } else if (raw_code) {
      order = findOrderByScanOrCode(raw_code);
    }

    // If scanned QR/barcode isn't in Excel yet, create an ad-hoc order record so its video is STILL indexed & searchable!
    let isAdhoc = false;
    if (!order && raw_code) {
      const cleanCode = String(raw_code).trim().slice(0, 64);
      const isTrackingLike = /^(SPX|GA|VN|84|JT|GHN|GHTK)/i.test(cleanCode);
      const info = db.prepare(`
        INSERT INTO orders (order_code, tracking_code, carrier, source_file, status, total_qty, notes)
        VALUES (?, ?, ?, 'Quét trực tiếp (ngoài Excel)', 'packing', 0, 'Đơn phát sinh chưa có trong file Excel')
      `).run(
        cleanCode,
        isTrackingLike ? cleanCode : '',
        /^SPX/i.test(cleanCode) ? 'SPX Express' : ''
      );
      const row = db.prepare(`SELECT * FROM orders WHERE id = ?`).get(Number(info.lastInsertRowid));
      order = enrichOrderWithItems(row);
      isAdhoc = true;
    }

    if (!order) {
      return res.status(404).json({ ok: false, error: 'Không tìm thấy đơn hàng khớp với mã vừa nhập.' });
    }

    // 2. Check if this exact order is ALREADY the active open log on this session (debounce duplicate scans!)
    const currentOpen = db.prepare(`
      SELECT * FROM packing_logs
      WHERE session_id = ? AND end_offset_sec IS NULL
      ORDER BY id DESC LIMIT 1
    `).get(Number(session_id));

    if (
      currentOpen &&
      (currentOpen.order_id === order.id || currentOpen.order_code === order.order_code) &&
      (currentOpen.log_type || 'packing') === effectiveLogType
    ) {
      return res.json({
        ok: true,
        alreadyActive: true,
        activeLog: currentOpen,
        order,
        isAdhoc
      });
    }

    // 2b. PRO RISK GUARDS: Post-Print Cancelled Order Interception & Duplicate Packing Guard!
    if (!force_repack && !isAdhoc) {
      if (effectiveLogType === 'packing' && order.status === 'cancelled') {
        return res.json({
          ok: true,
          blocked: true,
          blockReason: 'cancelled',
          message: `⛔ ĐƠN ĐÃ HỦY TRÊN SÀN (${order.order_code})! Tuyệt đối KHÔNG đóng gói đơn này!`,
          order
        });
      }

      const prevSameTypeLogs = (order.packing_logs || []).filter(
        (l) => (l.log_type || 'packing') === effectiveLogType && l.end_offset_sec !== null
      );

      if (effectiveLogType === 'packing' && (order.status === 'packed' || prevSameTypeLogs.length > 0)) {
        const lastPackedAt = prevSameTypeLogs[0]?.started_at || order.updated_at || 'trước đó';
        return res.json({
          ok: true,
          blocked: true,
          blockReason: 'duplicate_packed',
          message: `⚠️ CẢNH BÁO ĐÓNG TRÙNG: Đơn ${order.tracking_code || order.order_code} ĐÃ ĐÓNG RỒI (lúc ${lastPackedAt})!`,
          previousLogs: prevSameTypeLogs,
          order
        });
      }

      if (effectiveLogType === 'return_unbox' && prevSameTypeLogs.length > 0) {
        return res.json({
          ok: true,
          blocked: true,
          blockReason: 'duplicate_return',
          message: `⚠️ Đơn hoàn ${order.tracking_code || order.order_code} đã được quay khui hoàn trước đó (lúc ${prevSameTypeLogs[0].started_at})!`,
          previousLogs: prevSameTypeLogs,
          order
        });
      }
    }

    // 3. Close previous open order log on this session
    let closedPrevious = null;
    if (currentOpen) {
      const endSec = Math.max(currentOpen.start_offset_sec + 0.5, offsetSec);
      db.prepare(`
        UPDATE packing_logs
        SET end_offset_sec = ?, ended_at = datetime('now', 'localtime')
        WHERE id = ?
      `).run(endSec, currentOpen.id);

      if (currentOpen.order_id && (currentOpen.log_type || 'packing') === 'packing') {
        db.prepare(`
          UPDATE orders SET status = 'packed', updated_at = datetime('now', 'localtime') WHERE id = ? AND status != 'cancelled'
        `).run(currentOpen.order_id);
      }
      closedPrevious = { ...currentOpen, end_offset_sec: endSec };
    }

    // 4. Open new packing log for the scanned order
    if (effectiveLogType === 'packing' && order.status !== 'cancelled') {
      db.prepare(`UPDATE orders SET status = 'packing', updated_at = datetime('now', 'localtime') WHERE id = ?`).run(order.id);
    }

    const insertInfo = db.prepare(`
      INSERT INTO packing_logs (order_id, order_code, tracking_code, session_id, start_offset_sec, started_at, trigger_method, log_type, packer_name)
      VALUES (?, ?, ?, ?, ?, datetime('now', 'localtime'), ?, ?, ?)
    `).run(
      order.id,
      order.order_code,
      order.tracking_code || '',
      Number(session_id),
      offsetSec,
      trigger_method,
      effectiveLogType,
      effectivePacker
    );

    const activeLog = db.prepare(`SELECT * FROM packing_logs WHERE id = ?`).get(Number(insertInfo.lastInsertRowid));
    const refreshedOrder = enrichOrderWithItems(db.prepare(`SELECT * FROM orders WHERE id = ?`).get(order.id));

    res.json({
      ok: true,
      blocked: false,
      alreadyActive: false,
      activeLog,
      closedPrevious,
      order: refreshedOrder,
      isAdhoc
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * Finish currently active order without starting a new one (e.g. finished last parcel in batch)
 */
app.post('/api/packing/finish-current', (req, res) => {
  try {
    const { session_id, offset_sec } = req.body || {};
    const currentOpen = db.prepare(`
      SELECT * FROM packing_logs
      WHERE session_id = ? AND end_offset_sec IS NULL
      ORDER BY id DESC LIMIT 1
    `).get(Number(session_id));

    if (!currentOpen) {
      return res.json({ ok: true, closed: null });
    }

    const endSec = Math.max(currentOpen.start_offset_sec + 1, Number(offset_sec) || (currentOpen.start_offset_sec + 10));
    db.prepare(`
      UPDATE packing_logs
      SET end_offset_sec = ?, ended_at = datetime('now', 'localtime')
      WHERE id = ?
    `).run(endSec, currentOpen.id);

    if (currentOpen.order_id && (currentOpen.log_type || 'packing') === 'packing') {
      db.prepare(`
        UPDATE orders SET status = 'packed', updated_at = datetime('now', 'localtime') WHERE id = ? AND status != 'cancelled'
      `).run(currentOpen.order_id);
    }

    res.json({ ok: true, closed: { ...currentOpen, end_offset_sec: endSec } });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * Save high-res proof JPEG snapshot of the parcel captured from live camera
 */
app.post('/api/packing/:logId/snapshot', (req, res) => {
  try {
    const logId = Number(req.params.logId);
    const log = db.prepare(`SELECT * FROM packing_logs WHERE id = ?`).get(logId);
    if (!log) return res.status(404).json({ ok: false, error: 'Không tìm thấy bản ghi đóng hàng.' });

    const matches = String(req.body?.imageBase64 || '').match(/^data:image\/([a-zA-Z0-9+]+);base64,(.+)$/);
    if (!matches) return res.status(400).json({ ok: false, error: 'Dữ liệu ảnh chụp không hợp lệ.' });

    const safeCode = (log.tracking_code || log.order_code || `log${logId}`).replace(/[^a-zA-Z0-9_-]/g, '_');
    const filename = `snap_${safeCode}_${logId}.jpg`;
    fs.writeFileSync(path.join(SNAPSHOTS_DIR, filename), Buffer.from(matches[2], 'base64'));

    db.prepare(`UPDATE packing_logs SET snapshot_filename = ? WHERE id = ?`).run(filename, logId);
    res.json({
      ok: true,
      filename,
      snapshot_url: `/media/snapshots/${filename}`
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ============================================================================
// 5. SEARCH PACKING VIDEOS, HTTP RANGE STREAMING & FFMPEG CLIP EXPORT
// ============================================================================
app.get('/api/packing-logs', (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const date = String(req.query.date || '').trim();
    const limit = Math.min(300, Math.max(1, Number(req.query.limit) || 100));

    const where = [];
    const params = [];

    if (date) {
      where.push(`vs.date_folder = ?`);
      params.push(date);
    }
    if (q) {
      const like = `%${q}%`;
      where.push(`(
        UPPER(pl.order_code) LIKE UPPER(?) OR
        UPPER(pl.tracking_code) LIKE UPPER(?) OR
        EXISTS (
          SELECT 1 FROM orders o
          LEFT JOIN order_items oi ON oi.order_id = o.id
          WHERE o.id = pl.order_id AND (
            UPPER(o.customer_name) LIKE UPPER(?) OR
            UPPER(oi.product_name) LIKE UPPER(?) OR
            UPPER(oi.sku) LIKE UPPER(?)
          )
        )
      )`);
      params.push(like, like, like, like, like);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = db.prepare(`
      SELECT
        pl.*,
        vs.session_uid,
        vs.date_folder,
        vs.raw_filename,
        vs.final_filename,
        vs.status as session_status,
        vs.duration_sec as session_duration,
        vs.file_size_bytes,
        vs.camera_label
      FROM packing_logs pl
      JOIN video_sessions vs ON vs.id = pl.session_id
      ${whereSql}
      ORDER BY pl.id DESC
      LIMIT ?
    `).all(...params, limit);

    const catalog = db.prepare(`SELECT * FROM products_catalog ORDER BY id DESC`).all();
    const logs = rows.map((r) => {
      let order = null;
      if (r.order_id) {
        const orderRow = db.prepare(`SELECT * FROM orders WHERE id = ?`).get(r.order_id);
        if (orderRow) order = enrichOrderWithItems(orderRow, catalog);
      }
      const videoAvailable = !!resolveSessionVideoPath(r);
      return {
        ...r,
        video_available: videoAvailable,
        stream_url: `/api/sessions/${r.session_id}/stream`,
        exported_clip_url: r.exported_clip ? `/media/exports/${r.exported_clip}` : null,
        snapshot_url: r.snapshot_filename ? `/media/snapshots/${r.snapshot_filename}` : null,
        order
      };
    });

    res.json({ ok: true, logs });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/sessions', (req, res) => {
  try {
    const sessions = db.prepare(`
      SELECT vs.*,
        (SELECT COUNT(*) FROM packing_logs pl WHERE pl.session_id = vs.id) as orders_count
      FROM video_sessions vs
      ORDER BY vs.id DESC
      LIMIT 100
    `).all();

    const result = sessions.map((s) => ({
      ...s,
      video_available: !!resolveSessionVideoPath(s),
      stream_url: `/api/sessions/${s.id}/stream`,
      logs: db.prepare(`SELECT * FROM packing_logs WHERE session_id = ? ORDER BY start_offset_sec ASC`).all(s.id)
    }));
    res.json({ ok: true, sessions: result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// HTTP 206 Partial Content Range Video Streamer (instant seek into multi-GB session files)
app.get('/api/sessions/:id/stream', (req, res) => {
  try {
    const session = db.prepare(`SELECT * FROM video_sessions WHERE id = ?`).get(Number(req.params.id));
    const videoPath = resolveSessionVideoPath(session);
    if (!videoPath) {
      return res.status(404).send('Video không tồn tại hoặc đã quá hạn lưu trữ 30 ngày.');
    }

    const stat = fs.statSync(videoPath);
    const fileSize = stat.size;
    const contentType = videoPath.endsWith('.mp4') ? 'video/mp4' : 'video/webm';
    const range = req.headers.range;

    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? Math.min(fileSize - 1, parseInt(parts[1], 10)) : fileSize - 1;
      if (start >= fileSize) {
        res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
        return;
      }
      const chunksize = end - start + 1;
      const file = fs.createReadStream(videoPath, { start, end });
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunksize,
        'Content-Type': contentType
      });
      file.pipe(res);
    } else {
      res.writeHead(200, {
        'Content-Length': fileSize,
        'Accept-Ranges': 'bytes',
        'Content-Type': contentType
      });
      fs.createReadStream(videoPath).pipe(res);
    }
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.post('/api/packing-logs/:id/export-clip', async (req, res) => {
  try {
    const logId = Number(req.params.id);
    const prerollSec = req.body?.prerollSec;
    const postrollSec = req.body?.postrollSec;
    const watermark = req.body?.watermark;
    const clip = await exportOrderClip(logId, { prerollSec, postrollSec, watermark });
    res.json({ ok: true, ...clip });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ============================================================================
// STARTUP & AUTO-RETENTION CRON
// ============================================================================
if (require.main === module) {
  // Run 30-day retention cleanup automatically on startup and every 12 hours
  try {
    const cleaned = cleanupExpiredVideos();
    if (cleaned.deletedCount > 0) {
      console.log(`[Auto-Cleanup] Đã dọn ${cleaned.deletedCount} video quá hạn (giải phóng ${(cleaned.freedBytes / 1048576).toFixed(1)} MB).`);
    }
  } catch (e) {
    console.warn('[Auto-Cleanup] Lỗi kiểm tra video quá hạn:', e.message);
  }

  setInterval(() => {
    try { cleanupExpiredVideos(); } catch (_) {}
  }, 12 * 3600 * 1000).unref();

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n============================================================`);
    console.log(`  📦 PACKING VIDEO STATION ĐÃ KHỞI ĐỘNG!`);
    console.log(`  👉 Mở trên máy này: http://localhost:${PORT}`);
    for (const ip of getLocalLanIps()) {
      console.log(`  🌐 Mạng nội bộ:     http://${ip}:${PORT}`);
    }
    console.log(`============================================================\n`);
  });
}

module.exports = { app };
