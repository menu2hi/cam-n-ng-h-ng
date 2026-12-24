/* ============================================================================
 * PACKING VIDEO STATION — FRONTEND CONTROLLER (Mac & Windows)
 * ============================================================================ */

const state = {
  settings: {
    retention_days: '30',
    preroll_sec: '2',
    postroll_sec: '2',
    auto_split_minutes: '30',
    video_quality: '720p',
    sound_enabled: 'true'
  },
  // Camera & Recording
  mediaStream: null,
  isSimulatedCam: false,
  simCanvasTimer: null,
  mediaRecorder: null,
  isRecording: false,
  sessionId: null,
  sessionStartedMs: 0,
  sessionSavedBytes: 0,
  sessionOrdersCount: 0,
  recTimerInterval: null,
  chunkUploadChain: Promise.resolve(),

  // QR / Barcode Live Scanner
  barcodeDetector: null,
  zxingReader: null,
  scanCanvas: document.createElement('canvas'),
  cropCanvas: document.createElement('canvas'),
  scanInterval: null,
  isScanningFrame: false,
  lastScannedCode: '',
  lastScannedAtMs: 0,

  // Active Packing Order
  stationMode: 'packing', // 'packing' | 'return_unbox'
  activeOrder: null,
  activeLog: null,
  pendingRiskRetry: null,
  pendingRiskPrevLog: null,
  queueStatusFilter: 'pending',
  stationOrders: [],

  // Catalog & Pending Excel Mapping
  pendingExcelFile: null,
  modalPastedBase64: null,

  // Evidence Video Player
  currentEvidenceLog: null
};

// ============================================================================
// UTILITIES & AUDIO FEEDBACK
// ============================================================================
function formatDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `00:${pad(mins)}:${pad(secs)}`;
}

function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg, type = 'info') {
  const container = document.getElementById('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 250);
  }, 3800);
}

let audioCtx = null;
function playBeep(kind = 'scan') {
  if (state.settings.sound_enabled === 'false') return;
  try {
    if (!audioCtx) {
      const AudioContextCls = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextCls) return;
      audioCtx = new AudioContextCls();
    }
    if (audioCtx.state === 'suspended') audioCtx.resume();

    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.connect(gain);
    gain.connect(audioCtx.destination);

    const now = audioCtx.currentTime;
    if (kind === 'scan') {
      // Crisp warehouse barcode scanner double-beep
      osc.type = 'sine';
      osc.frequency.setValueAtTime(1350, now);
      osc.frequency.setValueAtTime(1760, now + 0.08);
      gain.gain.setValueAtTime(0.25, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.19);
      osc.start(now);
      osc.stop(now + 0.2);
    } else if (kind === 'finish') {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(880, now);
      gain.gain.setValueAtTime(0.18, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
      osc.start(now);
      osc.stop(now + 0.15);
    } else if (kind === 'error') {
      // Loud 3-pulse low sawtooth alarm for duplicate packed or cancelled orders!
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(250, now);
      osc.frequency.setValueAtTime(190, now + 0.15);
      osc.frequency.setValueAtTime(250, now + 0.30);
      gain.gain.setValueAtTime(0.32, now);
      gain.gain.exponentialRampToValueAtTime(0.01, now + 0.48);
      osc.start(now);
      osc.stop(now + 0.5);
    }
  } catch (_) {}
}

function speakVietnamese(text) {
  const chk = document.getElementById('chkVoiceTts');
  if (chk && !chk.checked) return;
  if (!('speechSynthesis' in window) || !text) return;
  try {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'vi-VN';
    utter.rate = 1.15;
    const voices = window.speechSynthesis.getVoices();
    const viVoice = voices.find((v) => /vi/i.test(v.lang));
    if (viVoice) utter.voice = viVoice;
    window.speechSynthesis.speak(utter);
  } catch (_) {}
}

async function api(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json();
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

// ============================================================================
// TAB NAVIGATION
// ============================================================================
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    const tabName = btn.dataset.tab;
    document.getElementById(`tab-${tabName}`).classList.add('active');

    if (tabName === 'station') refreshStationQueue();
    if (tabName === 'catalog') {
      loadImportedOrdersTable();
      loadOrderProductsSummary();
      loadCatalogGrid();
    }
    if (tabName === 'search') {
      loadPackingLogsSearch();
      loadSessionsList();
    }
    if (tabName === 'settings') {
      loadSystemStatus();
    }
  });
});

// ============================================================================
// CAMERA MANAGEMENT & SIMULATED CAMERA FALLBACK
// ============================================================================
async function initCameraDevices(autoOpen = true) {
  const select = document.getElementById('cameraSelect');
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Trình duyệt không hỗ trợ Camera API');
    }
    // Request permission briefly if labels are empty
    let devices = await navigator.mediaDevices.enumerateDevices();
    let videoDevices = devices.filter((d) => d.kind === 'videoinput');

    if (videoDevices.length > 0 && !videoDevices[0].label && autoOpen) {
      try {
        const temp = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        temp.getTracks().forEach((t) => t.stop());
        devices = await navigator.mediaDevices.enumerateDevices();
        videoDevices = devices.filter((d) => d.kind === 'videoinput');
      } catch (_) {}
    }

    select.innerHTML = '';
    for (const [idx, dev] of videoDevices.entries()) {
      const opt = document.createElement('option');
      opt.value = dev.deviceId;
      opt.textContent = dev.label || `Camera ${idx + 1}`;
      select.appendChild(opt);
    }

    // Always append Simulated Demo Camera option at bottom for testing without hardware
    const simOpt = document.createElement('option');
    simOpt.value = '__SIMULATED__';
    simOpt.textContent = '🧪 Camera Giả Lập (Test không cần gắn Cam)';
    select.appendChild(simOpt);

    const savedId = localStorage.getItem('preferredCameraId');
    // Prefer Camo / DroidCam / Continuity / iPhone if available
    const phoneCam = videoDevices.find((d) => /camo|droidcam|iphone|continuity|vivo|usb/i.test(d.label || ''));
    if (savedId && Array.from(select.options).some((o) => o.value === savedId)) {
      select.value = savedId;
    } else if (phoneCam) {
      select.value = phoneCam.deviceId;
    } else if (videoDevices.length > 0) {
      select.value = videoDevices[0].deviceId;
    } else {
      select.value = '__SIMULATED__';
    }

    if (autoOpen) {
      await openSelectedCamera(select.value);
    }
  } catch (err) {
    select.innerHTML = `<option value="__SIMULATED__">🧪 Camera Giả Lập (Chưa gắn Camera thật)</option>`;
    if (autoOpen) await openSelectedCamera('__SIMULATED__');
  }
}

function stopCurrentStream() {
  if (state.simCanvasTimer) {
    clearInterval(state.simCanvasTimer);
    state.simCanvasTimer = null;
  }
  if (state.mediaStream) {
    state.mediaStream.getTracks().forEach((t) => t.stop());
    state.mediaStream = null;
  }
}

function createSimulatedCameraStream() {
  const canvas = document.createElement('canvas');
  canvas.width = 1280;
  canvas.height = 720;
  const ctx = canvas.getContext('2d');

  const drawFrame = () => {
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Table grid pattern
    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 2;
    for (let x = 0; x < canvas.width; x += 80) {
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, canvas.height); ctx.stroke();
    }
    for (let y = 0; y < canvas.height; y += 80) {
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(canvas.width, y); ctx.stroke();
    }

    // Center Packing Box Graphic
    ctx.fillStyle = '#78350f';
    ctx.fillRect(390, 210, 500, 320);
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 4;
    ctx.strokeRect(390, 210, 500, 320);

    ctx.fillStyle = '#fef3c7';
    ctx.font = 'bold 30px sans-serif';
    ctx.fillText('📦 BÀN ĐÓNG HÀNG (CAMERA GIẢ LẬP TEST)', 325, 110);

    const nowStr = new Date().toLocaleString('vi-VN');
    ctx.fillStyle = '#38bdf8';
    ctx.font = 'bold 26px monospace';
    ctx.fillText(`Thời gian: ${nowStr}`, 435, 160);

    if (state.activeOrder) {
      ctx.fillStyle = '#10b981';
      ctx.font = 'bold 34px monospace';
      ctx.fillText(`ĐANG ĐÓNG: ${state.activeOrder.order_code}`, 420, 330);
      if (state.activeOrder.tracking_code) {
        ctx.fillStyle = '#fde68a';
        ctx.font = 'bold 26px monospace';
        ctx.fillText(`VẬN ĐƠN: ${state.activeOrder.tracking_code}`, 420, 380);
      }
      ctx.fillStyle = '#ffffff';
      ctx.font = '22px sans-serif';
      ctx.fillText(`Tổng số lượng: ${state.activeOrder.total_qty} sản phẩm`, 420, 430);
    } else {
      ctx.fillStyle = '#94a3b8';
      ctx.font = '24px sans-serif';
      ctx.fillText('Đang chờ quét hoặc chọn đơn hàng...', 445, 375);
    }
  };

  drawFrame();
  state.simCanvasTimer = setInterval(drawFrame, 200);
  state.isSimulatedCam = true;
  return canvas.captureStream(24);
}

async function openSelectedCamera(deviceId) {
  if (state.isRecording) {
    showToast('Đang trong ca quay! Hãy dừng ca quay trước khi đổi Camera.', 'warn');
    return;
  }
  stopCurrentStream();
  const videoEl = document.getElementById('liveVideo');

  if (deviceId === '__SIMULATED__') {
    state.mediaStream = createSimulatedCameraStream();
    videoEl.srcObject = state.mediaStream;
    document.getElementById('lastDetectedText').textContent = 'Đang chạy Camera Giả Lập — Có thể bấm Quay & chọn đơn để test ngay!';
    return;
  }

  const is1080 = state.settings.video_quality === '1080p';
  const constraints = {
    audio: false,
    video: {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      width: { ideal: is1080 ? 1920 : 1280 },
      height: { ideal: is1080 ? 1080 : 720 },
      frameRate: { ideal: 24, max: 30 }
    }
  };

  try {
    state.mediaStream = await navigator.mediaDevices.getUserMedia(constraints);
    state.isSimulatedCam = false;
    videoEl.srcObject = state.mediaStream;
    if (deviceId) localStorage.setItem('preferredCameraId', deviceId);
    document.getElementById('lastDetectedText').textContent = 'Camera đã kết nối • Sẵn sàng tự đọc QR/Barcode trên phiếu đơn';
  } catch (err) {
    showToast(`Không mở được Camera thật (${err.message}). Đã chuyển sang Camera Giả Lập.`, 'warn');
    document.getElementById('cameraSelect').value = '__SIMULATED__';
    state.mediaStream = createSimulatedCameraStream();
    videoEl.srcObject = state.mediaStream;
  }
}

document.getElementById('cameraSelect').addEventListener('change', (e) => {
  openSelectedCamera(e.target.value);
});
document.getElementById('btnRefreshCams').addEventListener('click', () => initCameraDevices(true));

// ============================================================================
// CONTINUOUS VIDEO RECORDING + 2-SECOND REAL-TIME DISK STREAMING + AUTO-SPLIT
// ============================================================================
function pickSupportedMimeType() {
  const candidates = [
    'video/webm;codecs=h264',
    'video/mp4;codecs=avc1.42E01E',
    'video/mp4',
    'video/webm;codecs=vp8',
    'video/webm'
  ];
  for (const mime of candidates) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

function getCurrentSessionOffsetSec() {
  if (!state.isRecording || !state.sessionStartedMs) return 0;
  return Math.max(0, (Date.now() - state.sessionStartedMs) / 1000);
}

async function startContinuousRecording() {
  if (state.isRecording) return true;
  if (!state.mediaStream) {
    await openSelectedCamera(document.getElementById('cameraSelect').value);
  }
  if (!state.mediaStream) {
    showToast('Chưa có nguồn hình ảnh Camera để quay.', 'error');
    return false;
  }

  const mimeType = pickSupportedMimeType();
  const camSelect = document.getElementById('cameraSelect');
  const cameraLabel = camSelect.options[camSelect.selectedIndex]?.textContent || 'Camera';

  const startRes = await api('/api/sessions/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mimeType: mimeType || 'video/webm', cameraLabel })
  });

  state.sessionId = startRes.session.id;
  state.sessionStartedMs = Date.now();
  state.sessionSavedBytes = 0;
  state.sessionOrdersCount = 0;
  state.chunkUploadChain = Promise.resolve();

  const is1080 = state.settings.video_quality === '1080p';
  const recOptions = {
    videoBitsPerSecond: is1080 ? 2_500_000 : 1_500_000
  };
  if (mimeType) recOptions.mimeType = mimeType;

  const recorder = new MediaRecorder(state.mediaStream, recOptions);
  const currentSessionId = state.sessionId;

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) {
      const blob = ev.data;
      const dur = ((Date.now() - state.sessionStartedMs) / 1000).toFixed(1);
      state.chunkUploadChain = state.chunkUploadChain
        .then(async () => {
          const buf = await blob.arrayBuffer();
          await fetch(`/api/sessions/${currentSessionId}/chunk?duration=${dur}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: buf
          });
          if (state.sessionId === currentSessionId) {
            state.sessionSavedBytes += buf.byteLength;
            document.getElementById('lblSavedSize').textContent = formatBytes(state.sessionSavedBytes);
          }
        })
        .catch((err) => console.error('Chunk write error:', err));
    }
  };

  recorder.start(2000); // Flush to disk every 2 seconds!
  state.mediaRecorder = recorder;
  state.isRecording = true;

  updateRecordingUiState(true);
  showToast('🔴 Đã bắt đầu ca quay liên tục! Mọi dữ liệu tự lưu xuống ổ cứng mỗi 2 giây.', 'success');
  return true;
}

async function stopContinuousRecording(silentRollover = false) {
  if (!state.isRecording || !state.mediaRecorder) return;

  const closingSessionId = state.sessionId;
  const finalDurationSec = getCurrentSessionOffsetSec();
  const recorder = state.mediaRecorder;

  await new Promise((resolve) => {
    recorder.addEventListener('stop', resolve, { once: true });
    if (recorder.state !== 'inactive') recorder.stop();
    else resolve();
  });

  // Wait for final 2-sec chunk to flush to disk
  await state.chunkUploadChain;

  state.isRecording = false;
  state.mediaRecorder = null;
  state.sessionId = null;
  state.activeLog = null;

  if (!silentRollover) {
    updateRecordingUiState(false);
  }

  await api(`/api/sessions/${closingSessionId}/finalize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ durationSec: finalDurationSec })
  });

  if (!silentRollover) {
    showToast('✅ Đã lưu & tối ưu xong file video của ca quay!', 'success');
    refreshStationQueue();
  }
}

/**
 * Smart 30-minute auto-split between orders so no order clip is ever cut across 2 video files
 */
async function maybeRolloverSessionBeforeNewOrder() {
  if (!state.isRecording) return;
  const splitMinutes = Math.max(10, Number(state.settings.auto_split_minutes) || 30);
  const elapsedSec = getCurrentSessionOffsetSec();
  if (elapsedSec >= splitMinutes * 60) {
    showToast(`🔄 Tự động tách file video ca mới (${splitMinutes} phút/file)...`, 'info');
    await stopContinuousRecording(true);
    await startContinuousRecording();
  }
}

function updateRecordingUiState(recording) {
  const btn = document.getElementById('btnToggleRecord');
  const pill = document.getElementById('globalRecPill');
  const pillText = document.getElementById('globalRecText');
  const camOverlay = document.getElementById('camRecOverlay');

  if (state.recTimerInterval) {
    clearInterval(state.recTimerInterval);
    state.recTimerInterval = null;
  }

  if (recording) {
    btn.textContent = '⏹ KẾT THÚC & LƯU CA QUAY';
    btn.classList.add('recording');
    pill.classList.remove('idle');
    pill.classList.add('recording');
    pillText.textContent = 'ĐANG QUAY';
    camOverlay.classList.remove('hidden');

    state.recTimerInterval = setInterval(() => {
      const t = formatDuration(getCurrentSessionOffsetSec());
      document.getElementById('globalRecTimer').textContent = t;
      document.getElementById('camRecTime').textContent = t;
    }, 500);
  } else {
    btn.textContent = '🔴 BẮT ĐẦU CA QUAY LIÊN TỤC';
    btn.classList.remove('recording');
    pill.classList.add('idle');
    pill.classList.remove('recording');
    pillText.textContent = 'CHƯA QUAY';
    document.getElementById('globalRecTimer').textContent = '00:00:00';
    camOverlay.classList.add('hidden');
  }
}

document.getElementById('btnToggleRecord').addEventListener('click', async () => {
  if (state.isRecording) {
    await stopContinuousRecording(false);
  } else {
    await startContinuousRecording();
  }
});

// ============================================================================
// REAL-TIME DUAL-ENGINE QR & 1D BARCODE SCANNER FROM PHONE CAMERA
// ============================================================================
async function initLiveCodeScanners() {
  const engineBadge = document.getElementById('scannerEngineBadge');

  // 1. Hardware-accelerated BarcodeDetector (macOS Apple Vision / Chromium)
  if ('BarcodeDetector' in window) {
    try {
      const supported = await window.BarcodeDetector.getSupportedFormats();
      const wanted = ['qr_code', 'code_128', 'code_39', 'ean_13', 'itf'].filter((f) => supported.includes(f));
      if (wanted.length > 0) {
        state.barcodeDetector = new window.BarcodeDetector({ formats: wanted });
        engineBadge.textContent = `⚡ Vision (${wanted.includes('code_128') ? 'QR + Barcode' : 'QR'})`;
      }
    } catch (_) {}
  }

  // 2. Offline ZXing fallback for 1D Code-128 & QR
  if (window.ZXing && window.ZXing.BrowserMultiFormatReader) {
    try {
      state.zxingReader = new window.ZXing.BrowserMultiFormatReader();
    } catch (_) {}
  }

  // Run continuous non-blocking frame scan loop every 300ms
  state.scanInterval = setInterval(scanVideoFrameForOrderCode, 300);
}

async function scanVideoFrameForOrderCode() {
  if (state.isScanningFrame) return;
  if (state.isSimulatedCam) return;
  if (!document.getElementById('chkAutoScanQr').checked) return;

  const video = document.getElementById('liveVideo');
  if (!video || video.readyState < 2 || !video.videoWidth) return;

  state.isScanningFrame = true;
  try {
    let detectedCode = null;

    // Pass 1: Native Hardware BarcodeDetector
    if (state.barcodeDetector) {
      try {
        const barcodes = await state.barcodeDetector.detect(video);
        if (barcodes && barcodes.length > 0) {
          const valid = barcodes.find((b) => b.rawValue && b.rawValue.trim().length >= 6);
          if (valid) detectedCode = valid.rawValue.trim();
        }
      } catch (_) {}
    }

    // Pass 2: Offline jsQR (Full frame + Center High-Res Crop for small shipping label QR codes)
    if (!detectedCode && window.jsQR) {
      const vw = video.videoWidth;
      const vh = video.videoHeight;

      // 2a. Full frame scaled to 800px wide
      const scale = Math.min(1, 800 / vw);
      const sw = Math.floor(vw * scale);
      const sh = Math.floor(vh * scale);
      state.scanCanvas.width = sw;
      state.scanCanvas.height = sh;
      const sctx = state.scanCanvas.getContext('2d', { willReadFrequently: true });
      sctx.drawImage(video, 0, 0, sw, sh);
      const imgData = sctx.getImageData(0, 0, sw, sh);
      const qr = window.jsQR(imgData.data, sw, sh, { inversionAttempts: 'dontInvert' });
      if (qr && qr.data && qr.data.trim().length >= 6) {
        detectedCode = qr.data.trim();
      }

      // 2b. High-resolution 1:1 center 60% crop (catches dense Shopee SPX QR codes held 50cm away)
      if (!detectedCode && vw >= 960) {
        const cw = Math.floor(vw * 0.6);
        const ch = Math.floor(vh * 0.6);
        const cx = Math.floor((vw - cw) / 2);
        const cy = Math.floor((vh - ch) / 2);
        state.cropCanvas.width = cw;
        state.cropCanvas.height = ch;
        const cctx = state.cropCanvas.getContext('2d', { willReadFrequently: true });
        cctx.drawImage(video, cx, cy, cw, ch, 0, 0, cw, ch);
        const cropData = cctx.getImageData(0, 0, cw, ch);
        const qrCrop = window.jsQR(cropData.data, cw, ch, { inversionAttempts: 'dontInvert' });
        if (qrCrop && qrCrop.data && qrCrop.data.trim().length >= 6) {
          detectedCode = qrCrop.data.trim();
        }
      }
    }

    if (detectedCode) {
      await handleDetectedCodeFromCamera(detectedCode);
    }
  } finally {
    state.isScanningFrame = false;
  }
}

async function handleDetectedCodeFromCamera(rawCode) {
  const now = Date.now();
  // Cooldown 2.5s for identical raw code
  if (rawCode === state.lastScannedCode && now - state.lastScannedAtMs < 2500) {
    return;
  }
  state.lastScannedCode = rawCode;
  state.lastScannedAtMs = now;

  // Hands-free Action QR Cards (Pack Cam style: wave card under camera to finish or snap photo!)
  const upperRaw = rawCode.trim().toUpperCase();
  if (upperRaw === 'PACKSTATION:FINISH') {
    document.getElementById('lastDetectedText').textContent = '✅ Thẻ lệnh QR: KẾT THÚC ĐƠN HIỆN TẠI';
    await finishCurrentActiveOrder();
    return;
  }
  if (upperRaw === 'PACKSTATION:SNAPSHOT') {
    document.getElementById('lastDetectedText').textContent = '📸 Thẻ lệnh QR: CHỤP ẢNH KIỆN HÀNG';
    await captureOrderSnapshot(false);
    return;
  }

  // Ignore if already packing this exact order
  if (state.activeOrder && state.activeLog) {
    const up = rawCode.toUpperCase();
    if (
      (state.activeOrder.tracking_code && up.includes(state.activeOrder.tracking_code.toUpperCase())) ||
      (state.activeOrder.order_code && up.includes(state.activeOrder.order_code.toUpperCase()))
    ) {
      document.getElementById('lastDetectedText').textContent = `✓ Đang đóng đơn: ${state.activeOrder.tracking_code || state.activeOrder.order_code}`;
      return;
    }
  }

  document.getElementById('lastDetectedText').textContent = `🎯 Đã bắt mã: ${rawCode}`;
  const wrap = document.getElementById('videoPreviewWrap');
  wrap.classList.add('scan-flash');
  setTimeout(() => wrap.classList.remove('scan-flash'), 700);

  await activateOrderForPacking({ raw_code: rawCode, trigger_method: 'qr_camera' });
}

document.getElementById('chkAutoScanQr').addEventListener('change', (e) => {
  const pill = document.getElementById('camScanStatus');
  const aim = document.getElementById('qrAimOverlay');
  if (e.target.checked) {
    pill.textContent = '🔍 Tự đọc QR: BẬT';
    pill.classList.add('scan-on');
    aim.classList.remove('hidden');
  } else {
    pill.textContent = '⏸ Tự đọc QR: TẮT';
    pill.classList.remove('scan-on');
    aim.classList.add('hidden');
  }
});

// ============================================================================
// STATION MODE (PACKING vs RETURN UNBOX), SNAPSHOT & RISK MODAL
// ============================================================================
document.querySelectorAll('.mode-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.mode-pill').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.stationMode = btn.dataset.mode;
    showToast(
      state.stationMode === 'return_unbox'
        ? '↩️ Đã chuyển sang chế độ KHUI HÀNG HOÀN (Quay bóc kiện hoàn đối soát)'
        : '📦 Đã chuyển sang chế độ ĐÓNG HÀNG ĐI',
      'info'
    );
  });
});

document.getElementById('inpActivePacker').addEventListener('change', async (e) => {
  const name = e.target.value.trim() || 'NV Ca 1';
  state.settings.packer_name = name;
  try {
    await api('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ packer_name: name })
    });
  } catch (_) {}
});

async function captureOrderSnapshot(silent = false) {
  if (!state.activeLog || !state.activeOrder) {
    if (!silent) showToast('Chưa có đơn hàng nào đang mở để chụp ảnh kiện!', 'warn');
    return null;
  }
  const video = document.getElementById('liveVideo');
  if (!video || !video.videoWidth) return null;

  try {
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

    // Burn anti-fraud proof caption strip onto bottom of snapshot JPEG
    ctx.fillStyle = 'rgba(0, 0, 0, 0.72)';
    ctx.fillRect(0, canvas.height - 48, canvas.width, 48);
    ctx.fillStyle = '#fde68a';
    ctx.font = 'bold 18px sans-serif';
    const modeLabel = state.stationMode === 'return_unbox' ? 'KHUI HOAN' : 'DONG HANG';
    const packer = document.getElementById('inpActivePacker').value.trim() || 'NV';
    const stamp = `[${modeLabel}] MVD: ${state.activeOrder.tracking_code || 'N/A'} | Don: ${state.activeOrder.order_code} | ${new Date().toLocaleString('vi-VN')} | NV: ${packer}`;
    ctx.fillText(stamp, 16, canvas.height - 17);

    const imageBase64 = canvas.toDataURL('image/jpeg', 0.85);
    const res = await api(`/api/packing/${state.activeLog.id}/snapshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageBase64 })
    });
    if (!silent) {
      playBeep('finish');
      showToast('📸 Đã chụp & đóng dấu ảnh kiện hàng đối soát!', 'success');
    }
    return res;
  } catch (err) {
    if (!silent) showToast(`Lỗi chụp ảnh: ${err.message}`, 'error');
    return null;
  }
}

document.getElementById('btnSnapOrderPhoto').addEventListener('click', () => captureOrderSnapshot(false));

function showRiskInterceptionModal(res, retryPayload) {
  playBeep('error');
  const modal = document.getElementById('riskAlertModal');
  const icon = document.getElementById('riskModalIcon');
  const title = document.getElementById('riskModalTitle');
  const desc = document.getElementById('riskModalDesc');
  const watchBtn = document.getElementById('btnRiskWatchPrev');

  state.pendingRiskRetry = { ...retryPayload, force_repack: true };
  state.pendingRiskPrevLog = res.previousLogs?.[0] || null;

  if (res.blockReason === 'cancelled') {
    icon.textContent = '⛔';
    title.textContent = 'ĐƠN ĐÃ HỦY TRÊN SÀN — DỪNG ĐÓNG!';
    desc.textContent = res.message;
    watchBtn.classList.add('hidden');
    speakVietnamese('Dừng lại! Đơn hàng này đã bị hủy trên sàn!');
  } else {
    icon.textContent = '⚠️';
    title.textContent = 'CẢNH BÁO ĐƠN ĐÃ ĐÓNG RỒI!';
    desc.textContent = res.message;
    if (state.pendingRiskPrevLog) watchBtn.classList.remove('hidden');
    else watchBtn.classList.add('hidden');
    speakVietnamese('Cảnh báo! Đơn hàng này đã được đóng trước đó!');
  }

  modal.classList.remove('hidden');
}

function closeRiskModal() {
  document.getElementById('riskAlertModal').classList.add('hidden');
  state.pendingRiskRetry = null;
}

document.getElementById('btnRiskDismiss').addEventListener('click', closeRiskModal);
document.getElementById('btnRiskForceRepack').addEventListener('click', async () => {
  const payload = state.pendingRiskRetry;
  closeRiskModal();
  if (payload) await activateOrderForPacking(payload);
});
document.getElementById('btnRiskWatchPrev').addEventListener('click', async () => {
  const prevLog = state.pendingRiskPrevLog;
  closeRiskModal();
  if (prevLog) {
    document.querySelector('.tab-btn[data-tab="search"]').click();
    const res = await api(`/api/packing-logs?q=${encodeURIComponent(prevLog.order_code)}`);
    const found = res.logs.find((l) => l.id === prevLog.id) || res.logs[0];
    if (found) openLogInEvidencePlayer(found);
  }
});

// Printable Hands-free Action QR Cards Modal
document.getElementById('btnOpenActionQrModal').addEventListener('click', () => {
  const modal = document.getElementById('actionQrModal');
  const finishEl = document.getElementById('qrSvgFinish');
  const snapEl = document.getElementById('qrSvgSnapshot');
  finishEl.innerHTML = '';
  snapEl.innerHTML = '';
  if (window.ZXing && window.ZXing.BrowserQRCodeSvgWriter) {
    const writer = new window.ZXing.BrowserQRCodeSvgWriter();
    writer.writeToDom(finishEl, 'PACKSTATION:FINISH', 190, 190);
    writer.writeToDom(snapEl, 'PACKSTATION:SNAPSHOT', 190, 190);
  }
  modal.classList.remove('hidden');
});
document.getElementById('btnCloseActionQrModal').addEventListener('click', () => {
  document.getElementById('actionQrModal').classList.add('hidden');
});
document.getElementById('btnPrintActionQr').addEventListener('click', () => {
  const content = document.getElementById('actionQrCardsArea').innerHTML;
  const w = window.open('', '_blank', 'width=700,height=480');
  w.document.write(`<html><head><title>Thẻ QR Bàn Đóng Hàng</title><style>body{font-family:sans-serif;display:flex;gap:24px;justify-content:center;padding:24px}.action-qr-box{border:3px solid #000;border-radius:12px;padding:18px;text-align:center}.action-qr-title{font-weight:900;font-size:16px;margin:8px 0}</style></head><body>${content}<script>setTimeout(()=>{window.print();},300);<\/script></body></html>`);
  w.document.close();
});

// ============================================================================
// ACTIVATE ORDER, RECORD TIMESTAMP & RENDER LARGE PACKING CARDS
// ============================================================================
async function activateOrderForPacking({ order_id = null, raw_code = null, trigger_method = 'manual', force_repack = false }) {
  try {
    // Auto-start continuous recording if enabled and not yet recording
    if (!state.isRecording && document.getElementById('chkAutoStartRec').checked) {
      const started = await startContinuousRecording();
      if (!started) return;
    }

    if (!state.isRecording) {
      // Allow previewing the order if auto-start is off, while warning user it isn't recording
      if (raw_code) {
        const look = await api(`/api/orders/lookup?code=${encodeURIComponent(raw_code)}`);
        if (look.found) {
          renderActiveOrderWorkspace(look.order, null, false);
          showToast('⚠️ Đang xem trước đơn (CHƯA QUAY VIDEO). Bấm "Bắt đầu ca quay" để lưu video!', 'warn');
          return;
        }
      }
      showToast('Hãy bấm "🔴 BẮT ĐẦU CA QUAY LIÊN TỤC" trước khi đóng đơn!', 'warn');
      return;
    }

    // Auto-capture parcel completion snapshot of the PREVIOUS active order right before switching!
    if (state.activeLog && state.settings.auto_snapshot_enabled !== 'false') {
      await captureOrderSnapshot(true);
    }

    // Check 30-min auto-split rollover before marking new order start
    await maybeRolloverSessionBeforeNewOrder();

    const offsetSec = getCurrentSessionOffsetSec();
    const packerName = document.getElementById('inpActivePacker').value.trim() || state.settings.packer_name || 'NV Ca 1';
    const res = await api('/api/packing/start-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: state.sessionId,
        offset_sec: offsetSec,
        order_id,
        raw_code,
        trigger_method,
        log_type: state.stationMode,
        packer_name: packerName,
        force_repack
      })
    });

    if (res.alreadyActive) {
      return;
    }

    if (res.blocked) {
      showRiskInterceptionModal(res, { order_id, raw_code, trigger_method });
      return;
    }

    playBeep('scan');
    state.activeOrder = res.order;
    state.activeLog = res.activeLog;
    state.sessionOrdersCount += 1;
    document.getElementById('lblSessionOrders').textContent = String(state.sessionOrdersCount);

    // Voice TTS Announcement (PackingProof style)
    const totalQty = (res.order.items || []).reduce((s, i) => s + (Number(i.quantity) || 1), 0);
    const modePrefix = state.stationMode === 'return_unbox' ? 'Khui hàng hoàn. ' : '';
    const noteAlert = res.order.buyer_note ? '. Chú ý có ghi chú đơn hàng!' : '';
    if (totalQty > 0) {
      speakVietnamese(`${modePrefix}Tổng ${totalQty} món${noteAlert}`);
    } else if (res.isAdhoc) {
      speakVietnamese(`${modePrefix}Đơn ngoài danh sách Excel`);
    }

    renderActiveOrderWorkspace(res.order, res.activeLog, res.isAdhoc);
    refreshStationQueue();
    refreshShiftKpis();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function renderActiveOrderWorkspace(order, activeLog, isAdhoc = false) {
  document.getElementById('activeOrderEmpty').classList.add('hidden');
  document.getElementById('activeOrderContent').classList.remove('hidden');

  const banner = document.getElementById('orderHeroBanner');
  banner.classList.toggle('return-theme', state.stationMode === 'return_unbox');
  banner.classList.add('flash-new');
  setTimeout(() => banner.classList.remove('flash-new'), 900);

  document.getElementById('activeTrackingCode').textContent = order.tracking_code || '(Chưa có MVĐ)';
  document.getElementById('activeOrderCode').textContent = order.order_code;
  document.getElementById('activeCarrier').textContent = order.carrier || 'Đơn hàng';

  const custBlock = document.getElementById('customerBlock');
  const custDiv = document.getElementById('customerDivider');
  if (order.customer_name) {
    custBlock.classList.remove('hidden');
    custDiv.classList.remove('hidden');
    document.getElementById('activeCustomerName').textContent = order.customer_name;
  } else {
    custBlock.classList.add('hidden');
    custDiv.classList.add('hidden');
  }

  const logBadge = document.getElementById('activeLogBadge');
  const offsetPill = document.getElementById('activeVideoOffset');
  if (activeLog) {
    if (state.stationMode === 'return_unbox') {
      logBadge.textContent = '↩️ ĐANG GHI KHUI HÀNG HOÀN';
      logBadge.style.background = '#c084fc';
    } else {
      logBadge.textContent = '● ĐANG GHI VIDEO ĐƠN NÀY';
      logBadge.style.background = '#10b981';
    }
    offsetPill.textContent = `Mốc bắt đầu: ${formatDuration(activeLog.start_offset_sec)}`;
  } else {
    logBadge.textContent = '👁 XEM TRƯỚC (CHƯA GHI)';
    logBadge.style.background = '#f59e0b';
    offsetPill.textContent = 'Chưa bật quay';
  }

  const noteBanner = document.getElementById('buyerNoteBanner');
  if (order.buyer_note) {
    noteBanner.textContent = `📝 GHI CHÚ ĐƠN HÀNG: ${order.buyer_note}`;
    noteBanner.classList.remove('hidden');
  } else {
    noteBanner.classList.add('hidden');
  }

  const totalQty = (order.items || []).reduce((s, i) => s + (Number(i.quantity) || 1), 0);
  const qtyBox = document.getElementById('activeTotalQtyBox');
  document.getElementById('activeTotalQty').textContent = String(totalQty);
  if (totalQty > 1) qtyBox.classList.add('multi');
  else qtyBox.classList.remove('multi');

  const adhocBanner = document.getElementById('adhocOrderNotice');
  if (isAdhoc || !order.items || order.items.length === 0) {
    adhocBanner.classList.remove('hidden');
  } else {
    adhocBanner.classList.add('hidden');
  }

  const grid = document.getElementById('activeItemsGrid');
  grid.innerHTML = '';

  for (const item of order.items || []) {
    const isMulti = Number(item.quantity) > 1;
    const card = document.createElement('div');
    card.className = `pack-item-card ${isMulti ? 'multi-qty' : ''}`;

    const imgHtml = item.image_url
      ? `<img src="${escapeHtml(item.image_url)}" alt="${escapeHtml(item.product_name)}" data-zoom="${escapeHtml(item.image_url)}" data-caption="${escapeHtml(item.product_name)} (${escapeHtml(item.variation)})" />`
      : `<button type="button" class="missing-img-btn" data-quickimg-name="${escapeHtml(item.product_name)}" data-quickimg-var="${escapeHtml(item.variation)}" data-quickimg-sku="${escapeHtml(item.sku)}">📷 Chưa có ảnh<br/><strong>Bấm để dán/chọn</strong></button>`;

    card.innerHTML = `
      <div class="pack-img-box">${imgHtml}</div>
      <div class="pack-item-info">
        <div class="pack-item-title">${escapeHtml(item.product_name)}</div>
        <div class="pack-var-row">
          ${item.variation ? `<span class="var-pill">🎨 ${escapeHtml(item.variation)}</span>` : ''}
          ${item.parent_sku ? `<span class="var-pill sku">SKU hàng: ${escapeHtml(item.parent_sku)}</span>` : ''}
          ${item.sku && item.sku !== item.parent_sku ? `<span class="var-pill sku">SKU phân loại: ${escapeHtml(item.sku)}</span>` : (!item.parent_sku && item.sku ? `<span class="var-pill sku">SKU: ${escapeHtml(item.sku)}</span>` : '')}
        </div>
      </div>
      <div class="pack-item-right">
        <div class="qty-giant-badge ${isMulti ? 'multi' : ''}">
          ${isMulti ? `⚠️ x${item.quantity}` : `x${item.quantity}`}
        </div>
        <button type="button" class="btn-check-item">✓ Đã nhặt đủ</button>
      </div>
    `;

    card.querySelector('.btn-check-item').addEventListener('click', () => {
      card.classList.toggle('checked');
    });

    const zoomImg = card.querySelector('img[data-zoom]');
    if (zoomImg) {
      zoomImg.addEventListener('click', () => openLightbox(zoomImg.dataset.zoom, zoomImg.dataset.caption));
    }

    const quickImgBtn = card.querySelector('.missing-img-btn');
    if (quickImgBtn) {
      quickImgBtn.addEventListener('click', () => {
        openProductImageModal({
          product_name: quickImgBtn.dataset.quickimgName,
          variation: quickImgBtn.dataset.quickimgVar,
          sku: quickImgBtn.dataset.quickimgSku
        });
      });
    }

    grid.appendChild(card);
  }
}

async function finishCurrentActiveOrder() {
  if (!state.isRecording || !state.sessionId || !state.activeLog) {
    state.activeOrder = null;
    state.activeLog = null;
    document.getElementById('activeOrderContent').classList.add('hidden');
    document.getElementById('activeOrderEmpty').classList.remove('hidden');
    return;
  }

  if (state.settings.auto_snapshot_enabled !== 'false') {
    await captureOrderSnapshot(true);
  }

  await api('/api/packing/finish-current', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      session_id: state.sessionId,
      offset_sec: getCurrentSessionOffsetSec()
    })
  });

  playBeep('finish');
  showToast(`✅ Đã chốt mốc video & lưu ảnh kiện đơn ${state.activeOrder?.order_code || ''}!`, 'success');
  state.activeOrder = null;
  state.activeLog = null;
  document.getElementById('activeOrderContent').classList.add('hidden');
  document.getElementById('activeOrderEmpty').classList.remove('hidden');
  refreshStationQueue();
  refreshShiftKpis();
}

document.getElementById('btnFinishCurrentOrder').addEventListener('click', finishCurrentActiveOrder);

// ============================================================================
// MANUAL CODE INPUT, LIVE SUGGESTIONS & KEYBOARD / USB SCANNER SHORTCUTS
// ============================================================================
const manualInput = document.getElementById('manualCodeInput');
const suggestionsBox = document.getElementById('lookupSuggestions');
let lookupDebounce = null;

manualInput.addEventListener('input', () => {
  clearTimeout(lookupDebounce);
  const val = manualInput.value.trim();
  if (val.length < 3) {
    suggestionsBox.classList.add('hidden');
    return;
  }
  lookupDebounce = setTimeout(async () => {
    try {
      const data = await api(`/api/orders/lookup?code=${encodeURIComponent(val)}`);
      const list = data.found ? [data.order] : (data.candidates || []);
      if (list.length === 0) {
        suggestionsBox.classList.add('hidden');
        return;
      }
      suggestionsBox.innerHTML = '';
      for (const ord of list) {
        const div = document.createElement('div');
        div.className = 'lookup-option';
        div.innerHTML = `
          <div>
            <strong>${escapeHtml(ord.tracking_code || ord.order_code)}</strong>
            ${ord.tracking_code ? `<span class="text-muted text-sm">(${escapeHtml(ord.order_code)})</span>` : ''}
            <div class="text-muted text-sm">${escapeHtml(ord.items?.map((i) => `${i.product_name.slice(0, 32)}.. x${i.quantity}`).join(' | ') || '')}</div>
          </div>
          <span class="badge ${ord.status === 'packed' ? 'emerald' : 'amber'}">${ord.status === 'packed' ? 'Đã đóng' : 'Chờ đóng'}</span>
        `;
        div.addEventListener('click', () => {
          suggestionsBox.classList.add('hidden');
          manualInput.value = '';
          activateOrderForPacking({ order_id: ord.id, trigger_method: 'manual' });
        });
        suggestionsBox.appendChild(div);
      }
      suggestionsBox.classList.remove('hidden');
    } catch (_) {}
  }, 150);
});

async function submitManualCode() {
  const val = manualInput.value.trim();
  if (!val) return;
  suggestionsBox.classList.add('hidden');
  manualInput.value = '';
  await activateOrderForPacking({ raw_code: val, trigger_method: 'manual' });
}

manualInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    submitManualCode();
  } else if (e.key === 'Escape') {
    suggestionsBox.classList.add('hidden');
  }
});

document.getElementById('btnTriggerCode').addEventListener('click', submitManualCode);

// Global hotkeys (F2 finish current, F4 next pending, plus USB barcode gun rapid typing catcher)
let scannerBuffer = '';
let lastKeyTime = 0;

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeRiskModal();
    document.getElementById('actionQrModal').classList.add('hidden');
  }
  if (e.key === 'F2') {
    e.preventDefault();
    finishCurrentActiveOrder();
    return;
  }
  if (e.key === 'F3') {
    e.preventDefault();
    captureOrderSnapshot(false);
    return;
  }
  if (e.key === 'F4') {
    e.preventDefault();
    triggerNextPendingOrder();
    return;
  }

  // Catch USB Barcode Scanner when focus is not in an input field
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

  const now = Date.now();
  if (now - lastKeyTime > 80) scannerBuffer = '';
  lastKeyTime = now;

  if (e.key === 'Enter' && scannerBuffer.length >= 6) {
    const code = scannerBuffer;
    scannerBuffer = '';
    activateOrderForPacking({ raw_code: code, trigger_method: 'barcode_scanner' });
  } else if (e.key.length === 1) {
    scannerBuffer += e.key;
  }
});

// ============================================================================
// STATION MINI QUEUE
// ============================================================================
document.querySelectorAll('.q-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.q-tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    state.queueStatusFilter = tab.dataset.qstatus;
    refreshStationQueue();
  });
});

async function refreshStationQueue() {
  try {
    const [pendingRes, packedRes] = await Promise.all([
      api('/api/orders?status=pending&limit=200'),
      api('/api/orders?status=packed&limit=100')
    ]);

    document.getElementById('cntQueuePending').textContent = pendingRes.orders.length;
    document.getElementById('cntQueuePacked').textContent = packedRes.orders.length;
    document.getElementById('navPendingBadge').textContent = pendingRes.orders.length;

    const list = state.queueStatusFilter === 'pending' ? pendingRes.orders : packedRes.orders;
    state.stationOrders = pendingRes.orders;

    const container = document.getElementById('stationQueueList');
    if (list.length === 0) {
      container.innerHTML = `<div class="empty-hint">${state.queueStatusFilter === 'pending' ? 'Không còn đơn chờ đóng nào!' : 'Chưa có đơn đã đóng.'}</div>`;
      return;
    }

    container.innerHTML = '';
    for (const ord of list) {
      const div = document.createElement('div');
      const isActive = state.activeOrder && state.activeOrder.id === ord.id;
      div.className = `queue-item ${isActive ? 'active' : ''}`;
      const firstItem = ord.items?.[0];
      const summary = firstItem
        ? `${firstItem.product_name.slice(0, 36)}${ord.items.length > 1 ? ` (+${ord.items.length - 1} món)` : ''}`
        : 'Chưa có chi tiết SP';

      div.innerHTML = `
        <div>
          <div class="queue-code">${escapeHtml(ord.tracking_code || ord.order_code)}</div>
          <div class="queue-sub">${ord.tracking_code ? `${escapeHtml(ord.order_code)} • ` : ''}${escapeHtml(summary)}</div>
        </div>
        <span class="badge ${ord.total_qty > 1 ? 'amber' : 'subtle'}">${ord.total_qty} món</span>
      `;
      div.addEventListener('click', () => {
        activateOrderForPacking({ order_id: ord.id, trigger_method: 'manual' });
      });
      container.appendChild(div);
    }
  } catch (_) {}
}

function triggerNextPendingOrder() {
  if (state.stationOrders.length === 0) {
    showToast('Không còn đơn chờ đóng nào trong danh sách!', 'info');
    return;
  }
  const next = state.stationOrders.find((o) => !state.activeOrder || o.id !== state.activeOrder.id) || state.stationOrders[0];
  activateOrderForPacking({ order_id: next.id, trigger_method: 'manual' });
}

document.getElementById('btnNextPending').addEventListener('click', triggerNextPendingOrder);

// ============================================================================
// TAB 2: IMPORT EXCEL/PDF & SMART PRODUCT IMAGE CATALOG
// ============================================================================
const orderDropzone = document.getElementById('orderImportDropzone');
const orderFileInput = document.getElementById('orderFileInput');

orderDropzone.addEventListener('click', () => orderFileInput.click());
orderDropzone.addEventListener('dragover', (e) => { e.preventDefault(); orderDropzone.classList.add('dragover'); });
orderDropzone.addEventListener('dragleave', () => orderDropzone.classList.remove('dragover'));
orderDropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  orderDropzone.classList.remove('dragover');
  if (e.dataTransfer.files?.length) uploadOrdersFile(e.dataTransfer.files[0]);
});
orderFileInput.addEventListener('change', (e) => {
  if (e.target.files?.length) uploadOrdersFile(e.target.files[0]);
  orderFileInput.value = '';
});

async function uploadOrdersFile(file, customMapping = null) {
  try {
    const fd = new FormData();
    fd.append('file', file);
    if (customMapping) fd.append('customMapping', JSON.stringify(customMapping));

    showToast(`⏳ Đang đọc dữ liệu từ ${file.name}...`, 'info');
    const res = await api('/api/orders/import', { method: 'POST', body: fd });

    if (res.needsMapping) {
      state.pendingExcelFile = file;
      renderCustomMappingPrompt(res.headers);
      return;
    }

    document.getElementById('customMappingBox').classList.add('hidden');
    showToast(`✅ Đã nạp ${res.totalOrders} đơn hàng (${res.totalItemsCount} dòng sản phẩm)!`, 'success');
    loadImportedOrdersTable();
    loadOrderProductsSummary();
    refreshStationQueue();
    loadSystemStatusBadgeOnly();
  } catch (err) {
    showToast(`Lỗi nạp file: ${err.message}`, 'error');
  }
}

function renderCustomMappingPrompt(headers) {
  const box = document.getElementById('customMappingBox');
  const grid = document.getElementById('mappingSelectsGrid');
  const fields = [
    { key: 'order_code', label: 'Cột Mã đơn hàng (*)' },
    { key: 'tracking_code', label: 'Cột Mã vận đơn' },
    { key: 'product_name', label: 'Cột Tên sản phẩm (*)' },
    { key: 'variation', label: 'Cột Phân loại (Màu/Size)' },
    { key: 'quantity', label: 'Cột Số lượng' },
    { key: 'sku', label: 'Cột Mã SKU' }
  ];
  grid.innerHTML = '';
  for (const f of fields) {
    const opts = [`<option value="">-- Bỏ qua --</option>`]
      .concat(headers.map((h) => `<option value="${escapeHtml(h)}">${escapeHtml(h)}</option>`))
      .join('');
    const wrap = document.createElement('div');
    wrap.innerHTML = `<label class="text-sm">${f.label}</label><select class="input-sm full-width mt-4" data-mapkey="${f.key}">${opts}</select>`;
    grid.appendChild(wrap);
  }
  box.classList.remove('hidden');
}

document.getElementById('btnConfirmMapping').addEventListener('click', () => {
  if (!state.pendingExcelFile) return;
  const mapping = {};
  document.querySelectorAll('#mappingSelectsGrid select').forEach((sel) => {
    if (sel.value) mapping[sel.dataset.mapkey] = sel.value;
  });
  uploadOrdersFile(state.pendingExcelFile, mapping);
});

document.getElementById('btnCancelMapping').addEventListener('click', () => {
  document.getElementById('customMappingBox').classList.add('hidden');
});

async function loadImportedOrdersTable() {
  const q = document.getElementById('ordersFilterInput').value.trim();
  const status = document.getElementById('ordersStatusFilter').value;
  const res = await api(`/api/orders?q=${encodeURIComponent(q)}&status=${encodeURIComponent(status)}&limit=200`);
  const tbody = document.getElementById('importedOrdersTableBody');

  if (res.orders.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty-hint">Chưa có đơn hàng nào khớp bộ lọc.</td></tr>`;
    return;
  }

  tbody.innerHTML = '';
  for (const ord of res.orders) {
    const tr = document.createElement('tr');
    const itemsHtml = (ord.items || []).map((it) => `
      <div class="flex-row gap-6 mt-4">
        ${it.image_url ? `<img src="${escapeHtml(it.image_url)}" style="width:28px;height:28px;border-radius:4px;object-fit:cover" />` : `<span title="Chưa có ảnh">🖼️</span>`}
        <span>${escapeHtml(it.product_name)} ${it.variation ? `<em>(${escapeHtml(it.variation)})</em>` : ''} <strong>x${it.quantity}</strong></span>
      </div>
    `).join('');

    tr.innerHTML = `
      <td>
        <strong>${escapeHtml(ord.order_code)}</strong>
        ${ord.tracking_code ? `<div class="text-muted text-sm">${escapeHtml(ord.tracking_code)}</div>` : ''}
      </td>
      <td>${itemsHtml || '<span class="text-muted">Không có chi tiết</span>'}</td>
      <td><strong>${ord.total_qty}</strong></td>
      <td><span class="badge ${ord.status === 'packed' ? 'emerald' : 'amber'}">${ord.status === 'packed' ? 'Đã đóng' : 'Chờ đóng'}</span></td>
      <td>
        <button class="btn btn-ghost btn-sm" data-packnow="${ord.id}">Đóng ngay</button>
      </td>
    `;
    tr.querySelector('[data-packnow]').addEventListener('click', () => {
      document.querySelector('.tab-btn[data-tab="station"]').click();
      activateOrderForPacking({ order_id: ord.id, trigger_method: 'manual' });
    });
    tbody.appendChild(tr);
  }
}

document.getElementById('ordersFilterInput').addEventListener('input', loadImportedOrdersTable);
document.getElementById('ordersStatusFilter').addEventListener('change', loadImportedOrdersTable);
document.getElementById('btnClearPendingOrders').addEventListener('click', async () => {
  if (!confirm('Xóa toàn bộ các đơn đang ở trạng thái "Chờ đóng"? (Các đơn Đã đóng & có video vẫn được giữ nguyên)')) return;
  const res = await api('/api/orders/clear-pending', { method: 'POST' });
  showToast(`Đã xóa ${res.deleted} đơn chờ đóng cũ.`, 'info');
  loadImportedOrdersTable();
  refreshStationQueue();
});

// CATALOG SUBTABS
document.querySelectorAll('[data-catview]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-catview]').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    const view = btn.dataset.catview;
    document.getElementById('catViewFromOrders').classList.toggle('hidden', view !== 'from-orders');
    document.getElementById('catViewAllCatalog').classList.toggle('hidden', view !== 'all-catalog');
  });
});

async function loadOrderProductsSummary() {
  const res = await api('/api/products/order-summary');
  document.getElementById('cntOrderProducts').textContent = res.items.length;

  const missingBadge = document.getElementById('navMissingImgBadge');
  if (res.missingCount > 0) {
    missingBadge.textContent = `${res.missingCount} thiếu ảnh`;
    missingBadge.classList.remove('hidden');
  } else {
    missingBadge.classList.add('hidden');
  }

  const listEl = document.getElementById('orderProductsSummaryList');
  if (res.items.length === 0) {
    listEl.innerHTML = `<div class="empty-hint">Hãy nạp file Excel đơn hàng ở cột bên trái — danh sách mẫu sản phẩm cần gắn ảnh sẽ tự động hiện tại đây!</div>`;
    return;
  }

  listEl.innerHTML = '';
  for (const item of res.items) {
    const row = document.createElement('div');
    row.className = 'order-prod-row';
    const thumb = item.image_url
      ? `<img src="${escapeHtml(item.image_url)}" class="order-prod-thumb" />`
      : `<div class="order-prod-thumb">Thiếu ảnh</div>`;

    row.innerHTML = `
      ${thumb}
      <div>
        <div style="font-weight:700;font-size:13.5px">${escapeHtml(item.product_name)}</div>
        <div class="text-muted text-sm">
          ${item.variation ? `Màu/Loại: <strong>${escapeHtml(item.variation)}</strong> • ` : ''}
          ${item.sku ? `SKU: ${escapeHtml(item.sku)} • ` : ''}
          Xuất hiện trong ${item.order_count} đơn (Tổng SL: ${item.total_qty})
        </div>
      </div>
      <button class="btn ${item.image_url ? 'btn-ghost' : 'btn-primary'} btn-sm">
        ${item.image_url ? 'Đổi ảnh' : '📋 Dán / Thêm ảnh'}
      </button>
    `;
    row.querySelector('button').addEventListener('click', () => {
      openProductImageModal({
        product_name: item.product_name,
        variation: item.variation,
        sku: item.sku
      });
    });
    listEl.appendChild(row);
  }
}

async function loadCatalogGrid() {
  const q = document.getElementById('catalogSearchInput').value.trim();
  const res = await api(`/api/products?q=${encodeURIComponent(q)}`);
  document.getElementById('cntAllCatalog').textContent = res.products.length;

  const grid = document.getElementById('catalogGrid');
  if (res.products.length === 0) {
    grid.innerHTML = `<div class="empty-hint" style="grid-column:1/-1">Kho ảnh đang trống.</div>`;
    return;
  }

  grid.innerHTML = '';
  for (const p of res.products) {
    const card = document.createElement('div');
    card.className = 'cat-card';
    card.innerHTML = `
      <img src="${escapeHtml(p.image_url)}" alt="${escapeHtml(p.product_name)}" />
      <div class="cat-card-body">
        <div>
          <div style="font-weight:700">${escapeHtml(p.product_name.slice(0, 48))}</div>
          ${p.variation ? `<div class="text-muted">${escapeHtml(p.variation)}</div>` : ''}
          ${p.sku ? `<code>${escapeHtml(p.sku)}</code>` : ''}
        </div>
        <button class="btn btn-ghost btn-sm text-danger" data-delprod="${p.id}">Xóa</button>
      </div>
    `;
    card.querySelector('[data-delprod]').addEventListener('click', async () => {
      await api(`/api/products/${p.id}`, { method: 'DELETE' });
      loadCatalogGrid();
      loadOrderProductsSummary();
    });
    grid.appendChild(card);
  }
}

document.getElementById('catalogSearchInput').addEventListener('input', loadCatalogGrid);

// Bulk drag-drop images
const bulkDropzone = document.getElementById('bulkImagesDropzone');
const bulkInput = document.getElementById('bulkImagesInput');
bulkDropzone.addEventListener('click', () => bulkInput.click());
bulkDropzone.addEventListener('dragover', (e) => { e.preventDefault(); bulkDropzone.classList.add('dragover'); });
bulkDropzone.addEventListener('dragleave', () => bulkDropzone.classList.remove('dragover'));
bulkDropzone.addEventListener('drop', async (e) => {
  e.preventDefault();
  bulkDropzone.classList.remove('dragover');
  if (e.dataTransfer.files?.length) await uploadBulkProductImages(e.dataTransfer.files);
});
bulkInput.addEventListener('change', async (e) => {
  if (e.target.files?.length) await uploadBulkProductImages(e.target.files);
  bulkInput.value = '';
});

async function uploadBulkProductImages(fileList) {
  const fd = new FormData();
  for (const f of fileList) fd.append('images', f);
  const res = await api('/api/products', { method: 'POST', body: fd });
  showToast(`✅ Đã nạp ${res.created.length} ảnh vào kho sản phẩm!`, 'success');
  loadCatalogGrid();
  loadOrderProductsSummary();
  loadImportedOrdersTable();
}

// PRODUCT IMAGE MODAL (SUPPORTS CLIPBOARD CMD+V / CTRL+V PASTE!)
const productModal = document.getElementById('productImageModal');
const modFileInput = document.getElementById('modProdFile');
const modPreviewImg = document.getElementById('modPreviewImg');
const modPastePrompt = document.getElementById('modPastePrompt');

function openProductImageModal(prefill = {}) {
  document.getElementById('modProdName').value = prefill.product_name || '';
  document.getElementById('modProdVariation').value = prefill.variation || '';
  document.getElementById('modProdSku').value = prefill.sku || '';
  state.modalPastedBase64 = null;
  modFileInput.value = '';
  modPreviewImg.classList.add('hidden');
  modPastePrompt.classList.remove('hidden');
  productModal.classList.remove('hidden');
  document.getElementById('modalPasteZone').focus();
}

function closeProductImageModal() {
  productModal.classList.add('hidden');
}

document.getElementById('btnOpenAddProductModal').addEventListener('click', () => openProductImageModal());
document.getElementById('btnCloseProductModal').addEventListener('click', closeProductImageModal);
document.getElementById('btnCancelProductModal').addEventListener('click', closeProductImageModal);
document.getElementById('modalPasteZone').addEventListener('click', () => modFileInput.click());

modFileInput.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    state.modalPastedBase64 = reader.result;
    modPreviewImg.src = reader.result;
    modPreviewImg.classList.remove('hidden');
    modPastePrompt.classList.add('hidden');
  };
  reader.readAsDataURL(file);
});

window.addEventListener('paste', (e) => {
  if (productModal.classList.contains('hidden')) return;
  const items = e.clipboardData?.items || [];
  for (const it of items) {
    if (it.type.startsWith('image/')) {
      const blob = it.getAsFile();
      const reader = new FileReader();
      reader.onload = () => {
        state.modalPastedBase64 = reader.result;
        modPreviewImg.src = reader.result;
        modPreviewImg.classList.remove('hidden');
        modPastePrompt.classList.add('hidden');
        showToast('📋 Đã nhận ảnh từ Clipboard! Bấm Lưu để hoàn tất.', 'info');
      };
      reader.readAsDataURL(blob);
      break;
    }
  }
});

document.getElementById('productModalForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.modalPastedBase64) {
    showToast('Hãy dán ảnh (Cmd+V / Ctrl+V) hoặc chọn 1 file ảnh!', 'warn');
    return;
  }
  try {
    await api('/api/products', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        product_name: document.getElementById('modProdName').value.trim(),
        variation: document.getElementById('modProdVariation').value.trim(),
        sku: document.getElementById('modProdSku').value.trim(),
        imageBase64: state.modalPastedBase64
      })
    });
    showToast('✅ Đã lưu ảnh sản phẩm!', 'success');
    closeProductImageModal();
    loadOrderProductsSummary();
    loadCatalogGrid();
    loadImportedOrdersTable();

    // Refresh currently displayed order on Packing Station immediately if active!
    if (state.activeOrder) {
      const look = await api(`/api/orders/lookup?code=${encodeURIComponent(state.activeOrder.order_code)}`);
      if (look.found) {
        state.activeOrder = look.order;
        renderActiveOrderWorkspace(look.order, state.activeLog, false);
      }
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// LIGHTBOX
function openLightbox(src, caption = '') {
  document.getElementById('lightboxImg').src = src;
  document.getElementById('lightboxCaption').textContent = caption;
  document.getElementById('imageLightbox').classList.remove('hidden');
}
document.getElementById('imageLightbox').addEventListener('click', () => {
  document.getElementById('imageLightbox').classList.add('hidden');
});

// ============================================================================
// TAB 3: SEARCH PACKED VIDEOS, AUTO-SEEK PLAYER & FFMPEG MP4 EXPORTER
// ============================================================================
document.querySelectorAll('[data-searchview]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-searchview]').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    const v = btn.dataset.searchview;
    document.getElementById('searchByOrderPane').classList.toggle('hidden', v !== 'by-order');
    document.getElementById('searchBySessionPane').classList.toggle('hidden', v !== 'by-session');
  });
});

let searchTimer = null;
document.getElementById('videoSearchInput').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(loadPackingLogsSearch, 200);
});
document.getElementById('videoDateFilter').addEventListener('change', loadPackingLogsSearch);

async function loadPackingLogsSearch() {
  const q = document.getElementById('videoSearchInput').value.trim();
  const date = document.getElementById('videoDateFilter').value;
  const res = await api(`/api/packing-logs?q=${encodeURIComponent(q)}&date=${encodeURIComponent(date)}`);
  const container = document.getElementById('videoSearchResultsList');

  if (res.logs.length === 0) {
    container.innerHTML = `<div class="empty-hint">Không tìm thấy video đóng hàng nào khớp từ khóa.</div>`;
    return;
  }

  container.innerHTML = '';
  for (const log of res.logs) {
    const div = document.createElement('div');
    const isActive = state.currentEvidenceLog && state.currentEvidenceLog.id === log.id;
    div.className = `log-result-item ${isActive ? 'active' : ''}`;

    const endStr = log.end_offset_sec !== null ? formatDuration(log.end_offset_sec) : 'Đang quay';
    const durSec = log.end_offset_sec !== null ? Math.round(log.end_offset_sec - log.start_offset_sec) : null;

    const isReturn = log.log_type === 'return_unbox';
    div.innerHTML = `
      <div class="flex-row" style="justify-content:space-between">
        <div class="flex-row gap-6">
          <span class="badge ${isReturn ? 'purple' : 'emerald'}">${isReturn ? '↩️ Khui hoàn' : '📦 Đóng đi'}</span>
          <strong>${escapeHtml(log.tracking_code || log.order_code)}</strong>
        </div>
        <span class="badge ${log.video_available ? 'subtle' : 'amber'}">
          ${log.video_available ? `${formatDuration(log.start_offset_sec)} → ${endStr}` : 'Đã xóa quá hạn'}
        </span>
      </div>
      <div class="text-muted text-sm mt-4">
        Mã đơn: <strong>${escapeHtml(log.order_code)}</strong>
        ${durSec !== null ? `• ${durSec}s` : ''}
        ${log.packer_name ? `• 👤 ${escapeHtml(log.packer_name)}` : ''}
        ${log.snapshot_url ? '• 📸 Có ảnh' : ''}
      </div>
      <div class="text-muted text-sm">
        🕒 ${escapeHtml(log.started_at)}
      </div>
    `;
    div.addEventListener('click', () => openLogInEvidencePlayer(log));
    container.appendChild(div);
  }
}

async function loadSessionsList() {
  const res = await api('/api/sessions');
  const container = document.getElementById('sessionsList');
  if (res.sessions.length === 0) {
    container.innerHTML = `<div class="empty-hint">Chưa có ca quay nào.</div>`;
    return;
  }
  container.innerHTML = '';
  for (const s of res.sessions) {
    const div = document.createElement('div');
    div.className = 'log-result-item';
    div.innerHTML = `
      <div class="flex-row" style="justify-content:space-between">
        <strong>Ca quay ${escapeHtml(s.started_at)}</strong>
        <span class="badge subtle">${formatBytes(s.file_size_bytes)}</span>
      </div>
      <div class="text-muted text-sm mt-4">
        Thời lượng: ${formatDuration(s.duration_sec)} • Đã đóng: <strong>${s.orders_count} đơn</strong>
      </div>
    `;
    div.addEventListener('click', () => openFullSessionInPlayer(s));
    container.appendChild(div);
  }
}

function openLogInEvidencePlayer(log) {
  state.currentEvidenceLog = log;
  document.getElementById('playerEmptyState').classList.add('hidden');
  document.getElementById('playerActiveState').classList.remove('hidden');
  document.getElementById('exportResultBanner').classList.add('hidden');
  document.getElementById('btnExportOrderClip').classList.remove('hidden');
  document.getElementById('btnReplaySegment').classList.remove('hidden');

  document.getElementById('playerOrderTitle').textContent =
    `Đơn: ${log.tracking_code ? `${log.tracking_code} (${log.order_code})` : log.order_code}`;

  const endLabel = log.end_offset_sec !== null ? formatDuration(log.end_offset_sec) : 'Cuối video';
  document.getElementById('playerClipRangeBadge').textContent =
    `Mốc video: ${formatDuration(log.start_offset_sec)} → ${endLabel}`;
  document.getElementById('playerMetaSub').textContent =
    `Quay lúc: ${log.started_at} • NV: ${log.packer_name || 'Mặc định'} • Nguồn: ${log.camera_label || 'Camera'} • Ca #${log.session_id}`;

  const snapBar = document.getElementById('playerSnapshotBar');
  if (log.snapshot_url) {
    snapBar.innerHTML = `
      <img src="${escapeHtml(log.snapshot_url)}?t=${log.id}" alt="Snapshot" id="playerSnapThumb" />
      <div>
        <div style="font-weight:700;font-size:13.5px">📸 Ảnh chụp đối soát kiện hàng</div>
        <div class="text-muted text-sm">Bấm vào ảnh để phóng to hoặc tải kèm clip MP4 khi gửi khiếu nại sàn.</div>
      </div>
      <a href="${escapeHtml(log.snapshot_url)}?download=1" class="btn btn-secondary btn-sm ml-auto">⬇ Tải ảnh (.jpg)</a>
    `;
    snapBar.classList.remove('hidden');
    snapBar.querySelector('#playerSnapThumb').addEventListener('click', () => {
      openLightbox(log.snapshot_url, `Ảnh đối soát đơn ${log.tracking_code || log.order_code}`);
    });
  } else {
    snapBar.classList.add('hidden');
  }

  const preroll = Number(document.getElementById('inpExportPreroll').value) || 2;
  const seekTarget = Math.max(0, Number(log.start_offset_sec) - preroll);

  const video = document.getElementById('evidenceVideo');
  const targetSrc = `${log.stream_url}?v=${log.session_id}_${log.session_status}`;
  if (!video.src.endsWith(targetSrc)) {
    video.src = targetSrc;
    video.addEventListener('loadedmetadata', () => {
      video.currentTime = seekTarget;
      video.play().catch(() => {});
    }, { once: true });
  } else {
    video.currentTime = seekTarget;
    video.play().catch(() => {});
  }

  // Render packed order items below player
  document.getElementById('playerBottomTitle').textContent = 'Sản phẩm trong đơn hàng này';
  const itemsWrap = document.getElementById('playerOrderItemsList');
  const items = log.order?.items || [];
  if (items.length === 0) {
    itemsWrap.innerHTML = `<span class="text-muted text-sm">Đơn quét trực tiếp (không có danh sách SP chi tiết).</span>`;
  } else {
    itemsWrap.innerHTML = items.map((it) => `
      <div class="mini-item-chip">
        ${it.image_url ? `<img src="${escapeHtml(it.image_url)}" />` : ''}
        <div>
          <div style="font-weight:700;font-size:13px">${escapeHtml(it.product_name)}</div>
          <div class="text-muted text-sm">${escapeHtml(it.variation)} • <strong>SL: x${it.quantity}</strong></div>
        </div>
      </div>
    `).join('');
  }

  loadPackingLogsSearch();
}

function openFullSessionInPlayer(session) {
  state.currentEvidenceLog = null;
  document.getElementById('playerEmptyState').classList.add('hidden');
  document.getElementById('playerActiveState').classList.remove('hidden');
  document.getElementById('exportResultBanner').classList.add('hidden');
  document.getElementById('btnExportOrderClip').classList.add('hidden');
  document.getElementById('btnReplaySegment').classList.add('hidden');

  document.getElementById('playerOrderTitle').textContent = `Ca quay đầy đủ: ${session.started_at}`;
  document.getElementById('playerClipRangeBadge').textContent = `Tổng: ${formatDuration(session.duration_sec)}`;
  document.getElementById('playerMetaSub').textContent = `${session.orders_count} đơn hàng được đóng trong file này`;

  const video = document.getElementById('evidenceVideo');
  video.src = `${session.stream_url}?t=${Date.now()}`;
  video.play().catch(() => {});

  document.getElementById('playerBottomTitle').textContent = 'Mục lục các đơn trong ca quay này (Bấm để nhảy tới đúng giây)';
  const itemsWrap = document.getElementById('playerOrderItemsList');
  if (!session.logs || session.logs.length === 0) {
    itemsWrap.innerHTML = `<span class="text-muted text-sm">Ca quay này chưa đánh dấu mã đơn nào.</span>`;
  } else {
    itemsWrap.innerHTML = '';
    for (const lg of session.logs) {
      const btn = document.createElement('button');
      btn.className = 'btn btn-secondary btn-sm';
      btn.textContent = `▶ ${formatDuration(lg.start_offset_sec)} — ${lg.tracking_code || lg.order_code}`;
      btn.addEventListener('click', () => {
        video.currentTime = Math.max(0, lg.start_offset_sec - 1);
        video.play().catch(() => {});
      });
      itemsWrap.appendChild(btn);
    }
  }
}

// Auto-pause at end of order clip when reviewing a specific order
document.getElementById('evidenceVideo').addEventListener('timeupdate', (e) => {
  if (!state.currentEvidenceLog) return;
  if (!document.getElementById('chkAutoPauseEnd').checked) return;
  const log = state.currentEvidenceLog;
  if (log.end_offset_sec === null || log.end_offset_sec === undefined) return;
  const postroll = Number(document.getElementById('inpExportPostroll').value) || 2;
  if (e.target.currentTime >= Number(log.end_offset_sec) + postroll) {
    e.target.pause();
  }
});

document.getElementById('btnReplaySegment').addEventListener('click', () => {
  if (!state.currentEvidenceLog) return;
  const preroll = Number(document.getElementById('inpExportPreroll').value) || 2;
  const video = document.getElementById('evidenceVideo');
  video.currentTime = Math.max(0, Number(state.currentEvidenceLog.start_offset_sec) - preroll);
  video.play().catch(() => {});
});

document.getElementById('btnExportOrderClip').addEventListener('click', async () => {
  if (!state.currentEvidenceLog) return;
  const btn = document.getElementById('btnExportOrderClip');
  const origText = btn.textContent;
  btn.disabled = true;
  btn.textContent = '⏳ Đang cắt clip MP4...';
  try {
    const prerollSec = Number(document.getElementById('inpExportPreroll').value) || 2;
    const postrollSec = Number(document.getElementById('inpExportPostroll').value) || 2;
    const watermark = document.getElementById('chkExportWatermark').checked;
    const res = await api(`/api/packing-logs/${state.currentEvidenceLog.id}/export-clip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prerollSec, postrollSec, watermark })
    });

    const banner = document.getElementById('exportResultBanner');
    banner.innerHTML = `✅ Đã cắt xong clip ${res.watermarked ? '<strong>CÓ ĐÓNG DẤU WATERMARK</strong>' : ''} (<strong>${Math.round(res.durationSec)} giây</strong>): <a href="${res.downloadUrl}?download=1" style="color:#34d399;font-weight:800;text-decoration:underline">⬇ Tải xuống ${escapeHtml(res.filename)}</a>`;
    banner.classList.remove('hidden');

    // Trigger instant browser download
    const a = document.createElement('a');
    a.href = `${res.downloadUrl}?download=1`;
    a.download = res.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();

    showToast('✂️ Đã xuất clip .mp4 thành công!', 'success');
  } catch (err) {
    showToast(`Lỗi cắt clip: ${err.message}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = origText;
  }
});

// ============================================================================
// TAB 4: SYSTEM SETTINGS & 30-DAY STORAGE MANAGEMENT
// ============================================================================
async function refreshShiftKpis() {
  try {
    const res = await api('/api/stats/productivity');
    const p = res.productivity;
    document.getElementById('kpiPackedToday').textContent = `${p.packedToday} đơn`;
    document.getElementById('kpiReturnToday').textContent = `${p.returnUnboxToday} đơn`;
    document.getElementById('kpiAvgSpeed').textContent =
      p.avgPackingSec > 0 ? `${p.avgPackingSec}s/đơn (~${p.estimatedOrdersPerHour} đơn/h)` : 'Chưa đủ dữ liệu';
    document.getElementById('navPendingBadge').textContent = p.pendingRemaining;
  } catch (_) {}
}

async function loadSystemStatusBadgeOnly() {
  return refreshShiftKpis();
}

async function loadSystemStatus() {
  try {
    const res = await api('/api/system/status');
    state.settings = res.settings;

    document.getElementById('setRetentionDays').value = res.settings.retention_days || '30';
    document.getElementById('setVideoQuality').value = res.settings.video_quality || '720p';
    document.getElementById('setAutoSplitMinutes').value = res.settings.auto_split_minutes || '30';
    document.getElementById('setPrerollSec').value = res.settings.preroll_sec || '2';
    document.getElementById('setPostrollSec').value = res.settings.postroll_sec || '2';
    document.getElementById('setShopName').value = res.settings.shop_name || 'GENEROS';
    document.getElementById('setPackerName').value = res.settings.packer_name || 'NV Ca 1';
    document.getElementById('inpActivePacker').value = res.settings.packer_name || 'NV Ca 1';
    document.getElementById('setSoundEnabled').checked = res.settings.sound_enabled !== 'false';
    document.getElementById('setWatermarkEnabled').checked = res.settings.watermark_enabled !== 'false';
    document.getElementById('chkExportWatermark').checked = res.settings.watermark_enabled !== 'false';
    document.getElementById('setAutoSnapshotEnabled').checked = res.settings.auto_snapshot_enabled !== 'false';
    document.getElementById('chkVoiceTts').checked = res.settings.voice_tts_enabled !== 'false';

    document.getElementById('inpExportPreroll').value = res.settings.preroll_sec || '2';
    document.getElementById('inpExportPostroll').value = res.settings.postroll_sec || '2';
    document.getElementById('lblQuality').textContent =
      res.settings.video_quality === '1080p' ? '1080p Full HD' : '720p Tiết kiệm';

    document.getElementById('statVideoSize').textContent = formatBytes(res.storage.videoBytes);
    document.getElementById('statVideoFiles').textContent = `${res.storage.activeSessionsCount} ca quay đang lưu`;
    document.getElementById('statExportSize').textContent = formatBytes(res.storage.exportBytes);
    document.getElementById('statExportFiles').textContent = `${res.storage.exportFiles} file .mp4`;
    document.getElementById('statRecordedOrders').textContent = String(res.counts.recordedClips);
    document.getElementById('navPendingBadge').textContent = res.counts.pendingOrders;

    if (res.productivity) {
      const p = res.productivity;
      document.getElementById('kpiPackedToday').textContent = `${p.packedToday} đơn`;
      document.getElementById('kpiReturnToday').textContent = `${p.returnUnboxToday} đơn`;
      document.getElementById('kpiAvgSpeed').textContent =
        p.avgPackingSec > 0 ? `${p.avgPackingSec}s/đơn (~${p.estimatedOrdersPerHour} đơn/h)` : 'Chưa đủ dữ liệu';

      const bdEl = document.getElementById('packerBreakdownList');
      if (p.byPacker && p.byPacker.length > 0) {
        bdEl.innerHTML = p.byPacker
          .map((row) => `<div class="mt-4">👤 <strong>${escapeHtml(row.packer)}</strong>: ${row.clips_count} lượt quay ${row.avg_sec ? `(TB ${row.avg_sec}s/đơn)` : ''}</div>`)
          .join('');
      }
    }
  } catch (err) {
    console.error(err);
  }
}

document.getElementById('settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const payload = {
    retention_days: document.getElementById('setRetentionDays').value,
    video_quality: document.getElementById('setVideoQuality').value,
    auto_split_minutes: document.getElementById('setAutoSplitMinutes').value,
    preroll_sec: document.getElementById('setPrerollSec').value,
    postroll_sec: document.getElementById('setPostrollSec').value,
    shop_name: document.getElementById('setShopName').value.trim(),
    packer_name: document.getElementById('setPackerName').value.trim(),
    sound_enabled: document.getElementById('setSoundEnabled').checked ? 'true' : 'false',
    watermark_enabled: document.getElementById('setWatermarkEnabled').checked ? 'true' : 'false',
    auto_snapshot_enabled: document.getElementById('setAutoSnapshotEnabled').checked ? 'true' : 'false'
  };
  await api('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  await loadSystemStatus();
  showToast('💾 Đã lưu cấu hình hệ thống!', 'success');
});

document.getElementById('btnRunCleanupNow').addEventListener('click', async () => {
  const days = Number(document.getElementById('setRetentionDays').value) || 30;
  const res = await api('/api/system/cleanup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ retentionDays: days })
  });
  showToast(`🧹 Đã dọn ${res.deletedCount} ca quay cũ quá ${days} ngày (Giải phóng ${formatBytes(res.freedBytes)}).`, 'success');
  loadSystemStatus();
});

// Warn user before closing tab while recording is active
window.addEventListener('beforeunload', (e) => {
  if (state.isRecording) {
    e.preventDefault();
    e.returnValue = 'Đang trong ca quay video đóng hàng!';
  }
});

// ============================================================================
// BOOTSTRAP
// ============================================================================
(async function bootstrap() {
  await loadSystemStatus();
  await initCameraDevices(true);
  await initLiveCodeScanners();
  await refreshStationQueue();
  await loadOrderProductsSummary();
})();
