const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { db, DATA_DIR, getSettings } = require('./db');

const VIDEOS_DIR = path.join(DATA_DIR, 'videos');
const EXPORTS_DIR = path.join(DATA_DIR, 'exports');
const SNAPSHOTS_DIR = path.join(DATA_DIR, 'snapshots');

/**
 * Find cross-platform system font file for FFmpeg drawtext proof watermark (Windows, macOS, Linux)
 */
function findSystemFontPath() {
  const candidates = [
    // macOS
    '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
    '/System/Library/Fonts/Supplemental/Arial.ttf',
    '/Library/Fonts/Arial.ttf',
    '/System/Library/Fonts/Helvetica.ttc',
    // Windows
    'C:/Windows/Fonts/arialbd.ttf',
    'C:/Windows/Fonts/arial.ttf',
    'C:/Windows/Fonts/segoeuib.ttf',
    'C:/Windows/Fonts/segoeui.ttf',
    // Linux
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function escapeFfmpegFilterPath(p) {
  return String(p)
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'");
}

/**
 * Resolve absolute path to a session's best available video file (finalized MP4/WebM or live raw file)
 */
function resolveSessionVideoPath(session) {
  if (!session) return null;
  if (session.final_filename) {
    const finalPath = path.join(VIDEOS_DIR, session.date_folder, session.final_filename);
    if (fs.existsSync(finalPath)) return finalPath;
  }
  if (session.raw_filename) {
    const rawPath = path.join(VIDEOS_DIR, session.date_folder, session.raw_filename);
    if (fs.existsSync(rawPath)) return rawPath;
  }
  return null;
}

/**
 * Run FFmpeg command asynchronously
 */
function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { windowsHide: true });
    let stderr = '';
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code === 0) resolve(stderr);
      else reject(new Error(`FFmpeg exited with code ${code}: ${stderr.slice(-400)}`));
    });
  });
}

/**
 * Finalize a recorded continuous video session:
 * - Remux raw streamed MediaRecorder file with FFmpeg (-c copy) so duration & seek keyframes work instantaneously
 * - If input is H.264 inside WebM/MP4, produces faststart .mp4; if VP8/VP9, produces indexed .webm
 */
async function finalizeVideoSession(sessionId, reportedDurationSec = 0) {
  const session = db.prepare(`SELECT * FROM video_sessions WHERE id = ?`).get(sessionId);
  if (!session) throw new Error('Không tìm thấy phiên quay video.');

  // Close any open packing log on this session
  if (reportedDurationSec > 0) {
    db.prepare(`
      UPDATE packing_logs
      SET end_offset_sec = ?, ended_at = datetime('now', 'localtime')
      WHERE session_id = ? AND end_offset_sec IS NULL
    `).run(reportedDurationSec, sessionId);
  }

  const rawPath = path.join(VIDEOS_DIR, session.date_folder, session.raw_filename);
  if (!fs.existsSync(rawPath)) {
    db.prepare(`
      UPDATE video_sessions
      SET status = 'finalized', ended_at = datetime('now', 'localtime'), duration_sec = ?
      WHERE id = ?
    `).run(reportedDurationSec, sessionId);
    return db.prepare(`SELECT * FROM video_sessions WHERE id = ?`).get(sessionId);
  }

  const rawStat = fs.statSync(rawPath);
  const isH264OrMp4 = /mp4|h264|avc1/i.test(session.mime_type || '');
  const baseName = path.parse(session.raw_filename).name.replace(/_raw$/, '');
  const targetExt = isH264OrMp4 ? '.mp4' : '.webm';
  const finalFilename = `${baseName}_indexed${targetExt}`;
  const finalPath = path.join(VIDEOS_DIR, session.date_folder, finalFilename);

  try {
    const ffmpegArgs = ['-y', '-i', rawPath, '-c', 'copy'];
    if (targetExt === '.mp4') {
      ffmpegArgs.push('-movflags', '+faststart');
    }
    ffmpegArgs.push(finalPath);
    await runFfmpeg(ffmpegArgs);

    // Verify finalized file exists and is non-empty, then remove raw duplicate to save disk space
    if (fs.existsSync(finalPath) && fs.statSync(finalPath).size > 1024) {
      const finalSize = fs.statSync(finalPath).size;
      try {
        if (finalPath !== rawPath) fs.unlinkSync(rawPath);
      } catch (_) {}

      db.prepare(`
        UPDATE video_sessions
        SET final_filename = ?,
            file_size_bytes = ?,
            duration_sec = CASE WHEN ? > 0 THEN ? ELSE duration_sec END,
            ended_at = datetime('now', 'localtime'),
            status = 'finalized'
        WHERE id = ?
      `).run(finalFilename, finalSize, reportedDurationSec, reportedDurationSec, sessionId);
    }
  } catch (err) {
    // Fallback: keep raw file usable even if FFmpeg remux fails
    console.warn('[videoService] FFmpeg remux fallback to raw file:', err.message);
    db.prepare(`
      UPDATE video_sessions
      SET final_filename = ?,
          file_size_bytes = ?,
          duration_sec = CASE WHEN ? > 0 THEN ? ELSE duration_sec END,
          ended_at = datetime('now', 'localtime'),
          status = 'finalized'
      WHERE id = ?
    `).run(session.raw_filename, rawStat.size, reportedDurationSec, reportedDurationSec, sessionId);
  }

  return db.prepare(`SELECT * FROM video_sessions WHERE id = ?`).get(sessionId);
}

/**
 * Cut & export an individual order's packing video clip (.mp4 H.264 universal format for Shopee/TikTok/Zalo)
 */
async function exportOrderClip(packingLogId, options = {}) {
  const log = db.prepare(`
    SELECT pl.*, vs.date_folder, vs.raw_filename, vs.final_filename, vs.duration_sec as session_duration, vs.mime_type
    FROM packing_logs pl
    JOIN video_sessions vs ON vs.id = pl.session_id
    WHERE pl.id = ?
  `).get(packingLogId);

  if (!log) throw new Error('Không tìm thấy lịch sử video của đơn hàng này.');

  const videoPath = resolveSessionVideoPath(log);
  if (!videoPath) {
    throw new Error('File video gốc đã bị xóa hoặc quá hạn lưu trữ 30 ngày.');
  }

  const settings = getSettings();
  const preroll = options.prerollSec !== undefined ? Number(options.prerollSec) : (Number(settings.preroll_sec) || 2);
  const postroll = options.postrollSec !== undefined ? Number(options.postrollSec) : (Number(settings.postroll_sec) || 2);
  const useWatermark = options.watermark !== undefined
    ? Boolean(options.watermark)
    : (settings.watermark_enabled !== 'false');

  const startSec = Math.max(0, (Number(log.start_offset_sec) || 0) - preroll);
  let rawEndSec = log.end_offset_sec !== null && log.end_offset_sec !== undefined
    ? Number(log.end_offset_sec)
    : (Number(log.start_offset_sec) + 90); // default 90s cap if still open

  if (rawEndSec <= log.start_offset_sec) {
    rawEndSec = Number(log.start_offset_sec) + 30;
  }
  const endSec = rawEndSec + postroll;
  const clipDuration = Math.max(3, endSec - startSec);

  const safeCode = (log.tracking_code || log.order_code || `log_${log.id}`).replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeOrder = (log.order_code && log.order_code !== log.tracking_code)
    ? `_${log.order_code.replace(/[^a-zA-Z0-9_-]/g, '_')}`
    : '';
  const typePrefix = log.log_type === 'return_unbox' ? 'HOAN_' : '';
  const wmSuffix = useWatermark ? '_PROOF' : '';
  const outFilename = `${typePrefix}${safeCode}${safeOrder}_clip${log.id}${wmSuffix}.mp4`;
  const outPath = path.join(EXPORTS_DIR, outFilename);

  const isSourceH264 = /mp4|h264|avc1/i.test(log.mime_type || '') || videoPath.endsWith('.mp4');
  let watermarkApplied = false;
  let tempTextPath = null;

  try {
    const fontPath = useWatermark ? findSystemFontPath() : null;
    if (useWatermark && fontPath) {
      // Build 2-line anti-fraud proof banner text in UTF-8 temp file (avoids FFmpeg filter escaping issues)
      const orderRow = log.order_id ? db.prepare(`SELECT total_qty FROM orders WHERE id = ?`).get(log.order_id) : null;
      const modeTag = log.log_type === 'return_unbox' ? 'BẰNG CHỨNG KHUI HÀNG HOÀN' : 'BẰNG CHỨNG ĐÓNG HÀNG';
      const shopTag = (settings.shop_name || '').trim() ? `${settings.shop_name.trim()} | ` : '';
      const line1 = `[${modeTag}] ${shopTag}MVĐ: ${log.tracking_code || 'N/A'} | Đơn: ${log.order_code}`;
      const line2 = `Thời gian: ${log.started_at}${log.packer_name ? ` | NV: ${log.packer_name}` : ''}${orderRow?.total_qty ? ` | Tổng SL: ${orderRow.total_qty} món` : ''}`;

      tempTextPath = path.join(DATA_DIR, 'uploads', `wm_${log.id}_${Date.now()}.txt`);
      fs.writeFileSync(tempTextPath, `${line1}\n${line2}`, 'utf8');

      const escFont = escapeFfmpegFilterPath(fontPath);
      const escText = escapeFfmpegFilterPath(tempTextPath);
      const vfFilter = [
        `drawbox=x=0:y=0:w=iw:h=64:color=black@0.68:t=fill`,
        `drawtext=fontfile='${escFont}':textfile='${escText}':x=14:y=10:fontsize=16:fontcolor=white:line_spacing=6`,
        `drawtext=fontfile='${escFont}':text='%{pts\\:hms}':x=w-tw-16:y=12:fontsize=18:fontcolor=yellow`
      ].join(',');

      try {
        await runFfmpeg([
          '-y',
          '-ss', startSec.toFixed(2),
          '-i', videoPath,
          '-t', clipDuration.toFixed(2),
          '-vf', vfFilter,
          '-c:v', 'libx264',
          '-preset', 'veryfast',
          '-crf', '24',
          '-pix_fmt', 'yuv420p',
          '-movflags', '+faststart',
          outPath
        ]);
        watermarkApplied = true;
      } catch (wmErr) {
        console.warn('[videoService] Watermark encode fallback to clean cut:', wmErr.message);
      }
    }

    if (!watermarkApplied) {
      if (isSourceH264) {
        try {
          await runFfmpeg([
            '-y',
            '-ss', startSec.toFixed(2),
            '-i', videoPath,
            '-t', clipDuration.toFixed(2),
            '-c:v', 'copy',
            '-c:a', 'aac',
            '-movflags', '+faststart',
            outPath
          ]);
        } catch (_) {
          await runFfmpeg([
            '-y',
            '-ss', startSec.toFixed(2),
            '-i', videoPath,
            '-t', clipDuration.toFixed(2),
            '-c:v', 'libx264',
            '-preset', 'veryfast',
            '-crf', '24',
            '-pix_fmt', 'yuv420p',
            '-movflags', '+faststart',
            outPath
          ]);
        }
      } else {
        await runFfmpeg([
          '-y',
          '-ss', startSec.toFixed(2),
          '-i', videoPath,
          '-t', clipDuration.toFixed(2),
          '-c:v', 'libx264',
          '-preset', 'veryfast',
          '-crf', '24',
          '-pix_fmt', 'yuv420p',
          '-movflags', '+faststart',
          outPath
        ]);
      }
    }
  } finally {
    if (tempTextPath && fs.existsSync(tempTextPath)) {
      try { fs.unlinkSync(tempTextPath); } catch (_) {}
    }
  }

  db.prepare(`UPDATE packing_logs SET exported_clip = ? WHERE id = ?`).run(outFilename, packingLogId);

  return {
    filename: outFilename,
    downloadUrl: `/media/exports/${outFilename}`,
    startSec,
    endSec,
    durationSec: clipDuration,
    watermarked: watermarkApplied
  };
}

/**
 * Calculate disk usage of videos & exports, and auto-delete videos older than retentionDays
 */
function getDirectorySize(dirPath) {
  if (!fs.existsSync(dirPath)) return { bytes: 0, files: 0 };
  let totalBytes = 0;
  let totalFiles = 0;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      const sub = getDirectorySize(full);
      totalBytes += sub.bytes;
      totalFiles += sub.files;
    } else if (entry.isFile()) {
      totalBytes += fs.statSync(full).size;
      totalFiles += 1;
    }
  }
  return { bytes: totalBytes, files: totalFiles };
}

function getStorageStats() {
  const settings = getSettings();
  const retentionDays = Number(settings.retention_days) || 30;
  const videoStats = getDirectorySize(VIDEOS_DIR);
  const exportStats = getDirectorySize(EXPORTS_DIR);

  const cutoffDate = new Date(Date.now() - retentionDays * 86400 * 1000).toISOString().slice(0, 10);
  const expiredSessions = db.prepare(`
    SELECT COUNT(*) as cnt FROM video_sessions
    WHERE date_folder < ? AND status != 'deleted_expired'
  `).get(cutoffDate);

  const activeSessions = db.prepare(`
    SELECT COUNT(*) as cnt FROM video_sessions
    WHERE status != 'deleted_expired'
  `).get();

  return {
    retentionDays,
    cutoffDate,
    videoBytes: videoStats.bytes,
    videoFiles: videoStats.files,
    exportBytes: exportStats.bytes,
    exportFiles: exportStats.files,
    totalBytes: videoStats.bytes + exportStats.bytes,
    activeSessionsCount: activeSessions.cnt,
    expiredSessionsCount: expiredSessions.cnt
  };
}

function cleanupExpiredVideos(customRetentionDays = null) {
  const settings = getSettings();
  const retentionDays = customRetentionDays !== null ? Number(customRetentionDays) : (Number(settings.retention_days) || 30);
  const cutoffDate = new Date(Date.now() - retentionDays * 86400 * 1000).toISOString().slice(0, 10);

  const expired = db.prepare(`
    SELECT * FROM video_sessions
    WHERE date_folder < ? AND status != 'deleted_expired'
  `).all(cutoffDate);

  let freedBytes = 0;
  let deletedCount = 0;

  for (const s of expired) {
    for (const fn of [s.raw_filename, s.final_filename]) {
      if (!fn) continue;
      const p = path.join(VIDEOS_DIR, s.date_folder, fn);
      if (fs.existsSync(p)) {
        freedBytes += fs.statSync(p).size;
        try {
          fs.unlinkSync(p);
        } catch (_) {}
      }
    }
    db.prepare(`UPDATE video_sessions SET status = 'deleted_expired' WHERE id = ?`).run(s.id);
    deletedCount++;
  }

  // Clean up empty date folders
  if (fs.existsSync(VIDEOS_DIR)) {
    for (const entry of fs.readdirSync(VIDEOS_DIR, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name < cutoffDate) {
        const dirP = path.join(VIDEOS_DIR, entry.name);
        if (fs.readdirSync(dirP).length === 0) {
          try { fs.rmdirSync(dirP); } catch (_) {}
        }
      }
    }
  }

  return { deletedCount, freedBytes, cutoffDate };
}

module.exports = {
  VIDEOS_DIR,
  EXPORTS_DIR,
  SNAPSHOTS_DIR,
  resolveSessionVideoPath,
  finalizeVideoSession,
  exportOrderClip,
  getStorageStats,
  cleanupExpiredVideos
};
