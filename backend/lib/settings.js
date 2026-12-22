'use strict';
/**
 * Plugin settings, kept in plugin storage under "settings". normalize() turns anything (old versions, partial patches,
 * hand edits) into a complete, valid object; validatePatch() refuses bad values from the UI with a readable message.
 */
const { t } = require('./t');
const { clampInt } = require('./util');

const PROVIDER_IDS = ['chatgpt', 'claude', 'antigravity', 'gia-lap'];
const CONTENT_LEVELS = ['none', 'short', 'full'];
const GIA_LAP_ERRORS = ['none', 'limit', 'auth', 'unavailable', 'timeout'];
// Where the user's own CLIs are, when the app does not find them by itself.
const PATH_KEYS = ['claudePath', 'agyPath'];

const DEFAULTS = Object.freeze({
  connections: {
    chatgpt: { enabled: true, model: '' },
    claude: { enabled: true, model: '' },
    antigravity: { enabled: true, model: '' },
    'gia-lap': { enabled: false, model: 'gia-lap-nhanh' },
  },
  contentLevel: 'short',
  retentionDays: 14,
  shareWithOthers: false,
  caps: {
    chatgpt: { perHour: 0, perDay: 200 },
    claude: { perHour: 0, perDay: 200 },
    antigravity: { perHour: 0, perDay: 200 },
    'gia-lap': { perHour: 0, perDay: 0 },
  },
  advanced: {
    concurrency: { chatgpt: 3, claude: 1, antigravity: 1, 'gia-lap': 3 },
    runTimeoutSec: 180,
    claudePath: '',
    agyPath: '',
    giaLapError: 'none',
  },
});

class SettingsError extends Error {
  constructor(message) {
    super(message);
    this.code = 'VALIDATION';
  }
}

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A complete settings object from whatever was stored; unknown keys are dropped, bad values fall back to defaults. */
function normalize(raw) {
  const src = isObj(raw) ? raw : {};
  const out = JSON.parse(JSON.stringify(DEFAULTS));
  for (const id of PROVIDER_IDS) {
    const c = isObj(src.connections) && isObj(src.connections[id]) ? src.connections[id] : {};
    if (typeof c.enabled === 'boolean') out.connections[id].enabled = c.enabled;
    if (typeof c.model === 'string') out.connections[id].model = c.model.trim().slice(0, 200);
    const cap = isObj(src.caps) && isObj(src.caps[id]) ? src.caps[id] : {};
    out.caps[id].perHour = clampInt(cap.perHour, 0, 100000, out.caps[id].perHour);
    out.caps[id].perDay = clampInt(cap.perDay, 0, 100000, out.caps[id].perDay);
    const conc = isObj(src.advanced) && isObj(src.advanced.concurrency) ? src.advanced.concurrency[id] : undefined;
    out.advanced.concurrency[id] = clampInt(conc, 1, 8, out.advanced.concurrency[id]);
  }
  if (CONTENT_LEVELS.includes(src.contentLevel)) out.contentLevel = src.contentLevel;
  out.retentionDays = clampInt(src.retentionDays, 1, 90, out.retentionDays);
  if (typeof src.shareWithOthers === 'boolean') out.shareWithOthers = src.shareWithOthers;
  const adv = isObj(src.advanced) ? src.advanced : {};
  out.advanced.runTimeoutSec = clampInt(adv.runTimeoutSec, 30, 180, out.advanced.runTimeoutSec);
  for (const key of PATH_KEYS) if (typeof adv[key] === 'string') out.advanced[key] = adv[key].trim().slice(0, 1000);
  if (GIA_LAP_ERRORS.includes(adv.giaLapError)) out.advanced.giaLapError = adv.giaLapError;
  return out;
}

function checkInt(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new SettingsError(t('{{label}} phải là số nguyên từ {{min}} đến {{max}}', { label, min, max }));
  }
}

/**
 * Checks a partial update from the UI and returns the merged, normalized settings. Same shape as the settings object;
 * only the keys present are changed.
 */
function applyPatch(current, patch) {
  if (!isObj(patch)) throw new SettingsError(t('Dữ liệu cài đặt không hợp lệ'));
  const next = JSON.parse(JSON.stringify(normalize(current)));
  if (patch.connections !== undefined) {
    if (!isObj(patch.connections)) throw new SettingsError(t('Dữ liệu cài đặt không hợp lệ'));
    for (const [id, c] of Object.entries(patch.connections)) {
      if (!PROVIDER_IDS.includes(id) || !isObj(c)) throw new SettingsError(t('Không có kết nối {{id}}', { id }));
      if (c.enabled !== undefined) {
        if (typeof c.enabled !== 'boolean') throw new SettingsError(t('Dữ liệu cài đặt không hợp lệ'));
        next.connections[id].enabled = c.enabled;
      }
      if (c.model !== undefined) {
        if (typeof c.model !== 'string' || c.model.length > 200) throw new SettingsError(t('Tên model không hợp lệ'));
        next.connections[id].model = c.model.trim();
      }
    }
  }
  if (patch.contentLevel !== undefined) {
    if (!CONTENT_LEVELS.includes(patch.contentLevel)) throw new SettingsError(t('Mức lưu nội dung không hợp lệ'));
    next.contentLevel = patch.contentLevel;
  }
  if (patch.retentionDays !== undefined) {
    checkInt(patch.retentionDays, 1, 90, t('Số ngày giữ log'));
    next.retentionDays = patch.retentionDays;
  }
  if (patch.shareWithOthers !== undefined) {
    if (typeof patch.shareWithOthers !== 'boolean') throw new SettingsError(t('Dữ liệu cài đặt không hợp lệ'));
    next.shareWithOthers = patch.shareWithOthers;
  }
  if (patch.caps !== undefined) {
    if (!isObj(patch.caps)) throw new SettingsError(t('Dữ liệu cài đặt không hợp lệ'));
    for (const [id, cap] of Object.entries(patch.caps)) {
      if (!PROVIDER_IDS.includes(id) || !isObj(cap)) throw new SettingsError(t('Không có kết nối {{id}}', { id }));
      if (cap.perHour !== undefined) { checkInt(cap.perHour, 0, 100000, t('Trần mỗi giờ')); next.caps[id].perHour = cap.perHour; }
      if (cap.perDay !== undefined) { checkInt(cap.perDay, 0, 100000, t('Trần mỗi ngày')); next.caps[id].perDay = cap.perDay; }
    }
  }
  if (patch.advanced !== undefined) {
    const adv = patch.advanced;
    if (!isObj(adv)) throw new SettingsError(t('Dữ liệu cài đặt không hợp lệ'));
    if (adv.concurrency !== undefined) {
      if (!isObj(adv.concurrency)) throw new SettingsError(t('Dữ liệu cài đặt không hợp lệ'));
      for (const [id, n] of Object.entries(adv.concurrency)) {
        if (!PROVIDER_IDS.includes(id)) throw new SettingsError(t('Không có kết nối {{id}}', { id }));
        checkInt(n, 1, 8, t('Số lượt song song'));
        next.advanced.concurrency[id] = n;
      }
    }
    if (adv.runTimeoutSec !== undefined) {
      checkInt(adv.runTimeoutSec, 30, 180, t('Thời hạn một lượt (giây)'));
      next.advanced.runTimeoutSec = adv.runTimeoutSec;
    }
    for (const key of PATH_KEYS) {
      if (adv[key] === undefined) continue;
      if (typeof adv[key] !== 'string' || adv[key].length > 1000) throw new SettingsError(t('Đường dẫn không hợp lệ'));
      next.advanced[key] = adv[key].trim();
    }
    if (adv.giaLapError !== undefined) {
      if (!GIA_LAP_ERRORS.includes(adv.giaLapError)) throw new SettingsError(t('Dữ liệu cài đặt không hợp lệ'));
      next.advanced.giaLapError = adv.giaLapError;
    }
  }
  return normalize(next);
}

module.exports = { PROVIDER_IDS, CONTENT_LEVELS, GIA_LAP_ERRORS, DEFAULTS, SettingsError, normalize, applyPatch };
