'use strict';
/**
 * Pictures, videos and files of a support-group turn, fetched through Deplao with the account that reads the group
 * (Telegram: the owner's own account, so no 20 MB bot limit) into the turn's input folder, where the AI may Read them:
 *  - images: up to 10 per turn;
 *  - videos: frames cut by deplao.media.extractFrames (1 every 2 s, at most 12);
 *  - text-like files (log, txt, json, csv, md, pdf): up to 2 MB each;
 *  - voice / audio: not heard on plan usage, noted as "có tiếng, chưa nghe";
 *  - stickers, GIFs: skipped.
 */
const fs = require('node:fs');
const path = require('node:path');

const LIMITS = { images: 10, frames: 12, fileBytes: 2 * 1024 * 1024 };
const TEXT_EXT = /\.(log|txt|json|csv|md|xml|ya?ml|ini|conf|pdf)$/i;

function kindOf(m) {
  const type = String((m && m.msg_type) || '').toLowerCase();
  const atts = Array.isArray(m && m.attachments) ? m.attachments : [];
  const attTypes = atts.map(a => String((a && a.type) || '').toLowerCase());
  if (/sticker|gif/.test(type) || attTypes.some(x => /sticker|gif/.test(x))) return 'skip';
  if (/voice|audio/.test(type) || attTypes.some(x => /voice|audio/.test(x))) return 'voice';
  if (/video/.test(type) || attTypes.some(x => /video/.test(x))) return 'video';
  if (/photo|image|picture/.test(type) || attTypes.some(x => /photo|image/.test(x))) return 'image';
  if (/file|document|share\.file/.test(type) || attTypes.some(x => /file|document/.test(x))) return 'file';
  return 'text';
}

function safeName(name, fallback) {
  const base = String(name || '').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').replace(/^\.+/, '').slice(0, 80);
  return base || fallback;
}

/**
 * Downloads what the batched messages carry into `inputDir`. Returns relative names for the prompt and notes.
 * @param {{ deplao: any, accountId: string, threadId: string, messages: any[], inputDir: string, log?: Function }} opts
 */
async function collectInputs({ deplao, accountId, threadId, messages, inputDir, log }) {
  const out = { images: [], frames: [], files: [], notes: [] };
  fs.mkdirSync(inputDir, { recursive: true });
  let n = 0;
  for (const m of messages) {
    const kind = kindOf(m);
    if (kind === 'text' || kind === 'skip') continue;
    if (kind === 'voice') { out.notes.push('Có tin thoại, chưa nghe được (đường dùng gói chưa nhận âm thanh).'); continue; }
    if (kind === 'image' && out.images.length >= LIMITS.images) continue;
    let file;
    try {
      file = await deplao.call('downloadMessageMedia', { accountId, threadId, msgId: String(m.msg_id) });
    } catch (err) {
      out.notes.push(`Không tải được ${kind === 'image' ? 'ảnh' : kind === 'video' ? 'video' : 'file'} của một tin.`);
      if (log) log('warn', 'cskh', 'media download failed', { kind, error: String(err && err.message) });
      continue;
    }
    if (!file || typeof file.base64 !== 'string') continue;
    n += 1;
    const name = safeName(file.name, `${kind}-${n}`);
    const dest = path.join(inputDir, `${String(n).padStart(2, '0')}-${name}`);
    const buf = Buffer.from(file.base64, 'base64');
    if (kind === 'file') {
      if (!TEXT_EXT.test(name)) { out.notes.push(`Bỏ qua file ${name} (không phải file chữ).`); continue; }
      // Large logs: the end matters most.
      fs.writeFileSync(dest, buf.length > LIMITS.fileBytes ? buf.subarray(buf.length - LIMITS.fileBytes) : buf);
      out.files.push(path.basename(dest));
      if (buf.length > LIMITS.fileBytes) out.notes.push(`File ${name} dài, chỉ lấy 2 MB cuối.`);
      continue;
    }
    fs.writeFileSync(dest, buf);
    if (kind === 'image') { out.images.push(path.basename(dest)); continue; }
    // Video: frames through Deplao's ffmpeg (the path is inside this app's data folder, which Deplao allows).
    try {
      const res = await deplao.media.extractFrames({ path: dest, everySec: 2, max: LIMITS.frames });
      for (const f of (res && res.frames) || []) {
        if (out.frames.length >= LIMITS.frames) break;
        const target = path.join(inputDir, `${String(n).padStart(2, '0')}-frame-${String(out.frames.length + 1).padStart(2, '0')}.jpg`);
        try { fs.copyFileSync(f.path, target); out.frames.push({ path: path.basename(target), atSec: f.atSec }); } catch { /* frame gone */ }
      }
      out.notes.push('Video có thể có tiếng, chưa nghe được.');
    } catch (err) {
      out.notes.push('Không cắt được khung hình video.');
      if (log) log('warn', 'cskh', 'extractFrames failed', { error: String(err && err.message) });
    } finally {
      try { fs.rmSync(dest, { force: true }); } catch { /* keep going */ }
    }
  }
  return out;
}

module.exports = { collectInputs, kindOf, safeName, LIMITS };
