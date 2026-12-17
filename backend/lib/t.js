'use strict';
/**
 * t(): every user-visible backend string goes through here. Vietnamese is the source language and the dictionary key,
 * like Deplao's own tr(). setLanguage() picks a dictionary from locales/<code>.json (added when the app is translated);
 * a missing dictionary or key falls back to the Vietnamese text. {{name}} placeholders are filled from `vars`.
 *
 * tIn(lang, ...) is the same for one given language: messages posted in a support group follow the group's language,
 * which may differ from the language of the app ('' = the app's language).
 */
const fs = require('node:fs');
const path = require('node:path');

const LOCALES_DIR = path.join(__dirname, '..', '..', 'locales');
const dictionaries = new Map();
let dictionary = null;

function load(code) {
  const lang = String(code || '').trim();
  if (!lang || lang === 'vi' || !/^[a-zA-Z-]{2,10}$/.test(lang)) return null;
  if (dictionaries.has(lang)) return dictionaries.get(lang);
  let parsed = null;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, `${lang}.json`), 'utf8'));
    if (raw && typeof raw === 'object') parsed = raw;
  } catch { /* no dictionary for this language yet: Vietnamese */ }
  dictionaries.set(lang, parsed);
  return parsed;
}

function setLanguage(code) {
  dictionary = load(code);
}

function translate(dict, text, vars) {
  const source = String(text);
  const translated = dict && typeof dict[source] === 'string' && dict[source] ? dict[source] : source;
  if (!vars) return translated;
  return translated.replace(/\{\{(\w+)\}\}/g, (match, key) => (vars[key] === undefined || vars[key] === null ? match : String(vars[key])));
}

function t(text, vars) {
  return translate(dictionary, text, vars);
}

/** t() in language `lang` ('' = the app's language, 'vi' = the Vietnamese source). */
function tIn(lang, text, vars) {
  return translate(lang ? load(lang) : dictionary, text, vars);
}

let checkedAt = 0;

/**
 * Follows the app's language: Deplao has no event for a language change, so it is read again from system.info at most
 * every 30 s when something is about to show text (page commands, group turns). `force` reads it now.
 */
async function refreshLanguage(deplao, { force = false, now = Date.now() } = {}) {
  if (!force && now - checkedAt < 30_000) return;
  checkedAt = now;
  try {
    const info = deplao && deplao.system ? await deplao.system.info() : null;
    if (info) setLanguage(info.language);
  } catch { /* older Deplao without a language: keep the current one */ }
}

module.exports = { t, tIn, setLanguage, refreshLanguage };
