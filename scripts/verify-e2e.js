const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { app } = require('../src/server');

async function runTests() {
  const server = app.listen(0);
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log(`🧪 Running E2E Verification against ${baseUrl}...`);

  try {
    // 1. Verify system status
    const sysRes = await fetch(`${baseUrl}/api/system/status`).then((r) => r.json());
    assert.strictEqual(sysRes.ok, true, 'System status should succeed');
    console.log('  ✓ 1. System status & SQLite DB initialized');

    // 2. Verify importing sample Shopee Excel file
    const sampleExcelPath = path.join(__dirname, '..', 'samples', 'don_hang_shopee_mau.xlsx');
    assert.ok(fs.existsSync(sampleExcelPath), 'Sample Excel file must exist');
    const excelBuffer = fs.readFileSync(sampleExcelPath);
    const fd = new FormData();
    fd.append('file', new Blob([excelBuffer]), 'don_hang_shopee_mau.xlsx');

    const impRes = await fetch(`${baseUrl}/api/orders/import`, { method: 'POST', body: fd }).then((r) => r.json());
    assert.strictEqual(impRes.ok, true, 'Excel import should succeed');
    assert.strictEqual(impRes.totalOrders, 3, 'Should parse 3 unique orders from 5 Excel rows');
    console.log(`  ✓ 2. Imported ${impRes.totalOrders} orders (${impRes.totalItemsCount} items) from Excel`);

    // 3. Verify smart lookup by Shopee SPX tracking code & order code & partial 4-char suffix
    const lookTracking = await fetch(`${baseUrl}/api/orders/lookup?code=SPXVN06764124278C`).then((r) => r.json());
    assert.strictEqual(lookTracking.found, true, 'Should find order by SPX tracking code');
    assert.strictEqual(lookTracking.order.order_code, '261220DUQJXPYH');
    assert.ok(lookTracking.order.items[0].image_url, 'Should auto-match Generos Jean Xanh nhạt image');

    const lookMulti = await fetch(`${baseUrl}/api/orders/lookup?code=c23njknmc24`).then((r) => r.json());
    assert.strictEqual(lookMulti.found, true, 'Should find multi-item order c23njknmc24');
    assert.strictEqual(lookMulti.order.items.length, 3, 'Order c23njknmc24 must have 3 items (A, B, C)');
    assert.strictEqual(lookMulti.order.total_qty, 4, 'Total quantity should be 2 + 1 + 1 = 4');

    const lookSuffix = await fetch(`${baseUrl}/api/orders/lookup?code=4278C`).then((r) => r.json());
    assert.strictEqual(lookSuffix.found, true, 'Should find order by 5 trailing characters 4278C');
    console.log('  ✓ 3. Lookup by QR tracking code, order code, partial suffix & smart image matching passed');

    // 4. Generate an 8-second real H.264 test video via FFmpeg to simulate continuous phone camera recording
    const tmpVid = path.join(__dirname, '..', 'storage', 'uploads', 'e2e_synth.mp4');
    const ff = spawnSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'testsrc=duration=8:size=640x360:rate=15',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', tmpVid
    ]);
    assert.strictEqual(ff.status, 0, 'FFmpeg synthetic video generation should succeed');
    const synthBytes = fs.readFileSync(tmpVid);

    // 5. Start continuous recording session & stream chunks
    const startSess = await fetch(`${baseUrl}/api/sessions/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mimeType: 'video/mp4;codecs=avc1', cameraLabel: 'Vivo X200 Pro USB (Test)' })
    }).then((r) => r.json());
    assert.strictEqual(startSess.ok, true);
    const sessionId = startSess.session.id;

    // Stream binary video in 2 chunks to simulate real-time 2s streaming
    const mid = Math.floor(synthBytes.length / 2);
    await fetch(`${baseUrl}/api/sessions/${sessionId}/chunk?duration=4.0`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: synthBytes.subarray(0, mid)
    });
    await fetch(`${baseUrl}/api/sessions/${sessionId}/chunk?duration=8.0`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: synthBytes.subarray(mid)
    });

    // 6. Scan Order 1 at t=0.8s, then scan Order 2 (c23njknmc24) at t=3.2s (auto-closing Order 1!), then finish Order 2 at t=7.4s
    const pack1 = await fetch(`${baseUrl}/api/packing/start-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: sessionId,
        offset_sec: 0.8,
        raw_code: 'SPXVN06764124278C',
        trigger_method: 'qr_camera'
      })
    }).then((r) => r.json());
    assert.strictEqual(pack1.ok, true);

    const pack2 = await fetch(`${baseUrl}/api/packing/start-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: sessionId,
        offset_sec: 3.2,
        raw_code: 'c23njknmc24',
        trigger_method: 'qr_camera'
      })
    }).then((r) => r.json());
    assert.strictEqual(pack2.ok, true);
    assert.strictEqual(pack2.closedPrevious.order_code, '261220DUQJXPYH', 'Scanning Order 2 must auto-close Order 1 timestamp');
    assert.strictEqual(pack2.closedPrevious.end_offset_sec, 3.2);

    const finish2 = await fetch(`${baseUrl}/api/packing/finish-current`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId, offset_sec: 7.4 })
    }).then((r) => r.json());
    assert.strictEqual(finish2.ok, true);

    // Finalize continuous session
    const finSess = await fetch(`${baseUrl}/api/sessions/${sessionId}/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ durationSec: 8.0 })
    }).then((r) => r.json());
    assert.strictEqual(finSess.ok, true);
    assert.strictEqual(finSess.session.status, 'finalized');
    console.log('  ✓ 4. Continuous session recording, real-time chunk streaming & timestamp indexing verified');

    // 7. Search video for order "c23njknmc24", verify HTTP 206 Range seeking & FFmpeg standalone clip export
    const searchRes = await fetch(`${baseUrl}/api/packing-logs?q=c23njknmc24`).then((r) => r.json());
    assert.strictEqual(searchRes.ok, true);
    assert.ok(searchRes.logs.length >= 1, 'Search must find video log for c23njknmc24');
    const targetLog = searchRes.logs[0];
    assert.strictEqual(targetLog.start_offset_sec, 3.2);
    assert.strictEqual(targetLog.end_offset_sec, 7.4);

    // Test HTTP 206 Range request on stream endpoint
    const rangeRes = await fetch(`${baseUrl}${targetLog.stream_url}`, {
      headers: { Range: 'bytes=0-1023' }
    });
    assert.strictEqual(rangeRes.status, 206, 'Video stream endpoint must support HTTP 206 Partial Content seeking');

    // Test FFmpeg clip export for order c23njknmc24
    const clipRes = await fetch(`${baseUrl}/api/packing-logs/${targetLog.id}/export-clip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prerollSec: 0.5, postrollSec: 0.5 })
    }).then((r) => r.json());
    assert.strictEqual(clipRes.ok, true, 'FFmpeg clip export must succeed');

    const exportedPath = path.join(__dirname, '..', 'storage', 'exports', clipRes.filename);
    assert.ok(fs.existsSync(exportedPath) && fs.statSync(exportedPath).size > 1000, 'Exported MP4 clip must exist and be non-empty');
    console.log(`  ✓ 5. Video search, HTTP 206 instant seeking & FFmpeg MP4 clip cut (${clipRes.filename}) verified!`);

    try { fs.unlinkSync(tmpVid); } catch (_) {}
    console.log('\n🎉 ALL E2E TESTS PASSED SUCCESSFULLY!');
  } finally {
    server.close();
  }
}

runTests().catch((err) => {
  console.error('❌ E2E Test Failed:', err);
  process.exit(1);
});
