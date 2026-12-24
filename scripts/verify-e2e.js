const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const XLSX = require('xlsx');
const { app } = require('../src/server');
const { db } = require('../src/db');

async function runTests() {
  const server = app.listen(0);
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log(`🧪 Running Pro E2E Verification (Isolated Test Data) against ${baseUrl}...`);

  let createdSessionId = null;
  let exportedFile = null;
  let snapFile = null;

  const cleanupTestRows = () => {
    db.exec(`
      DELETE FROM packing_logs WHERE order_code LIKE 'E2E_TEST_%';
      DELETE FROM orders WHERE order_code LIKE 'E2E_TEST_%';
    `);
    if (createdSessionId) {
      const s = db.prepare(`SELECT * FROM video_sessions WHERE id = ?`).get(createdSessionId);
      if (s) {
        for (const fn of [s.raw_filename, s.final_filename]) {
          if (!fn) continue;
          const p = path.join(__dirname, '..', 'storage', 'videos', s.date_folder, fn);
          if (fs.existsSync(p)) try { fs.unlinkSync(p); } catch (_) {}
        }
        db.prepare(`DELETE FROM video_sessions WHERE id = ?`).run(createdSessionId);
      }
    }
    if (exportedFile && fs.existsSync(exportedFile)) try { fs.unlinkSync(exportedFile); } catch (_) {}
    if (snapFile && fs.existsSync(snapFile)) try { fs.unlinkSync(snapFile); } catch (_) {}
  };

  try {
    cleanupTestRows();

    // 1. Verify system status & productivity endpoint
    const sysRes = await fetch(`${baseUrl}/api/system/status`).then((r) => r.json());
    assert.strictEqual(sysRes.ok, true, 'System status should succeed');
    console.log('  ✓ 1. System status & SQLite DB migrations verified');

    // 2. Verify importing Excel with parent_sku, sku, buyer_note AND a cancelled order!
    const rows = [
      {
        'Mã đơn hàng': 'E2E_TEST_ORD_01',
        'Mã vận đơn': 'SPXVNE2ETEST0001',
        'Đơn vị vận chuyển': 'SPX Express',
        'Tên Người nhận': 'Khách Test 1',
        'Trạng thái Đơn Hàng': 'Chờ giao hàng',
        'Nhận xét từ Người mua': 'Giao giờ hành chính giúp shop',
        'SKU sản phẩm': 'MF0-20126002',
        'SKU phân loại hàng': '5036402744407',
        'Tên sản phẩm': 'Generos Quần Jean nam Form Regular Ống Đứng MF0 20126002',
        'Tên phân loại hàng': 'Xanh nhạt, S',
        'Số lượng': 1
      },
      {
        'Mã đơn hàng': 'E2E_TEST_ORD_02',
        'Mã vận đơn': 'SPXVNE2ETEST0002',
        'Đơn vị vận chuyển': 'SPX Express',
        'Tên Người nhận': 'Khách Test 2',
        'SKU sản phẩm': 'MF0-20126002',
        'SKU phân loại hàng': '5036402744499',
        'Tên sản phẩm': 'Generos Quần Jean nam Form Regular Ống Đứng MF0 20126002',
        'Tên phân loại hàng': 'Xanh đậm, L',
        'Số lượng': 2
      },
      {
        'Mã đơn hàng': 'E2E_TEST_CANCEL_03',
        'Mã vận đơn': 'SPXVNE2ECANCEL03',
        'Trạng thái Đơn Hàng': 'Đã hủy',
        'Tên sản phẩm': 'Áo Polo Nam Generos',
        'Số lượng': 1
      }
    ];
    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Test');
    const excelBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    const fd = new FormData();
    fd.append('file', new Blob([excelBuf]), 'test_pro_orders.xlsx');
    const impRes = await fetch(`${baseUrl}/api/orders/import`, { method: 'POST', body: fd }).then((r) => r.json());
    assert.strictEqual(impRes.ok, true);

    const look1 = await fetch(`${baseUrl}/api/orders/lookup?code=SPXVNE2ETEST0001`).then((r) => r.json());
    assert.strictEqual(look1.order.buyer_note, 'Giao giờ hành chính giúp shop', 'Buyer note must be parsed');
    assert.strictEqual(look1.order.items[0].parent_sku, 'MF0-20126002', 'Parent SKU must be stored');
    assert.strictEqual(look1.order.items[0].sku, '5036402744407', 'Variation SKU must be stored');
    console.log('  ✓ 2. Dual SKU (SKU hàng + SKU phân loại), Buyer Note & Cancelled status parsed');

    // 3. Generate synthetic 8s video & start recording session
    const tmpVid = path.join(__dirname, '..', 'storage', 'uploads', 'e2e_synth.mp4');
    const ff = spawnSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'testsrc=duration=8:size=854x480:rate=15',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', tmpVid
    ]);
    assert.strictEqual(ff.status, 0);
    const synthBytes = fs.readFileSync(tmpVid);

    const startSess = await fetch(`${baseUrl}/api/sessions/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mimeType: 'video/mp4;codecs=avc1', cameraLabel: 'Vivo X200 Pro USB' })
    }).then((r) => r.json());
    createdSessionId = startSess.session.id;

    await fetch(`${baseUrl}/api/sessions/${createdSessionId}/chunk?duration=8.0`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: synthBytes
    });

    // 4. Verify Post-Print Cancelled Order Interception!
    const cancelAttempt = await fetch(`${baseUrl}/api/packing/start-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: createdSessionId, offset_sec: 0.5, raw_code: 'SPXVNE2ECANCEL03' })
    }).then((r) => r.json());
    assert.strictEqual(cancelAttempt.blocked, true, 'Cancelled order must be intercepted');
    assert.strictEqual(cancelAttempt.blockReason, 'cancelled');
    console.log('  ✓ 3. Post-Print Cancelled Order Interception blocked cancelled label!');

    // 5. Pack Order 1 -> Save Snapshot -> Switch to Order 2 -> Try re-scanning Order 1 (Duplicate Guard!)
    const pack1 = await fetch(`${baseUrl}/api/packing/start-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: createdSessionId,
        offset_sec: 1.0,
        raw_code: 'SPXVNE2ETEST0001',
        packer_name: 'Minh Ca Sáng'
      })
    }).then((r) => r.json());
    assert.strictEqual(pack1.blocked, false);

    // Upload tiny 1x1 JPEG base64 snapshot for Order 1
    const tinyJpg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';
    const snapRes = await fetch(`${baseUrl}/api/packing/${pack1.activeLog.id}/snapshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageBase64: tinyJpg })
    }).then((r) => r.json());
    assert.strictEqual(snapRes.ok, true, 'Snapshot save must succeed');
    snapFile = path.join(__dirname, '..', 'storage', 'snapshots', snapRes.filename);

    // Scan Order 2 (closes Order 1)
    const pack2 = await fetch(`${baseUrl}/api/packing/start-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: createdSessionId,
        offset_sec: 4.0,
        raw_code: 'E2E_TEST_ORD_02',
        packer_name: 'Minh Ca Sáng'
      })
    }).then((r) => r.json());
    assert.strictEqual(pack2.blocked, false);

    // Re-scan Order 1 -> Must trigger Duplicate Packing Guard!
    const dupAttempt = await fetch(`${baseUrl}/api/packing/start-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: createdSessionId,
        offset_sec: 5.5,
        raw_code: 'SPXVNE2ETEST0001'
      })
    }).then((r) => r.json());
    assert.strictEqual(dupAttempt.blocked, true, 'Re-scanning an already packed order must trigger Duplicate Guard');
    assert.strictEqual(dupAttempt.blockReason, 'duplicate_packed');

    // Scan Order 1 in Return Unboxing mode ('return_unbox') -> Must succeed!
    const returnUnbox = await fetch(`${baseUrl}/api/packing/start-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: createdSessionId,
        offset_sec: 6.0,
        raw_code: 'SPXVNE2ETEST0001',
        log_type: 'return_unbox',
        packer_name: 'Minh Ca Sáng'
      })
    }).then((r) => r.json());
    assert.strictEqual(returnUnbox.blocked, false, 'Return unboxing mode on shipped order must be allowed');
    console.log('  ✓ 4. Duplicate Packing Guard, Proof Snapshot & Return Unboxing mode verified!');

    await fetch(`${baseUrl}/api/sessions/${createdSessionId}/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ durationSec: 8.0 })
    });

    // 6. Test FFmpeg Anti-Fraud Proof Watermark burn-in on exported MP4 clip!
    const clipRes = await fetch(`${baseUrl}/api/packing-logs/${pack1.activeLog.id}/export-clip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prerollSec: 0.5, postrollSec: 0.5, watermark: true })
    }).then((r) => r.json());
    assert.strictEqual(clipRes.ok, true);
    assert.strictEqual(clipRes.watermarked, true, 'FFmpeg drawtext watermark burn-in must succeed');
    exportedFile = path.join(__dirname, '..', 'storage', 'exports', clipRes.filename);
    assert.ok(fs.existsSync(exportedFile) && fs.statSync(exportedFile).size > 2000);
    console.log(`  ✓ 5. FFmpeg Anti-Fraud Proof Watermark MP4 exported (${clipRes.filename})!`);

    // 7. Verify Shift Productivity Analytics
    const prodRes = await fetch(`${baseUrl}/api/stats/productivity`).then((r) => r.json());
    assert.strictEqual(prodRes.ok, true);
    assert.ok(prodRes.productivity.packedToday >= 2);
    assert.ok(prodRes.productivity.returnUnboxToday >= 1);
    console.log(`  ✓ 6. Shift Productivity Analytics verified (${prodRes.productivity.packedToday} packed, ${prodRes.productivity.returnUnboxToday} return unbox)`);

    try { fs.unlinkSync(tmpVid); } catch (_) {}
    console.log('\n🎉 ALL PRO E2E TESTS PASSED 100% (USER DATA UNTOUCHED)!');
  } finally {
    cleanupTestRows();
    server.close();
  }
}

runTests().catch((err) => {
  console.error('❌ Pro E2E Test Failed:', err);
  process.exit(1);
});
