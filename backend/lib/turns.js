'use strict';
/**
 * One record per AI turn: where it came from, how long it waited and ran, what it cost, how it ended. The record is
 * what requests/<day>.jsonl stores and what the Hoạt động page lists.
 */
const { codeLabel, FALLBACK_CODES } = require('./errors');
const { inlineContent, maskTokens } = require('./privacy');
const { sentText } = require('./mapping');
const { t } = require('./t');
const { newId } = require('./util');

const MAX_STEPS = 100;

/** Deplao features someone is waiting on; everything else is background work. 'local' = this app's own "Thử nhanh". */
const INTERACTIVE = new Set(['suggestions', 'chat', 'test', 'employee', 'local']);
// Support-group turns ('group') are background work unless the runtime marks them interactive (/hoi, a tag).

function featureLabel(feature) {
  switch (feature) {
    case 'suggestions': return t('Gợi ý trả lời');
    case 'chat': return t('Khung AI');
    case 'workflow': return t('Workflow');
    case 'plugin': return t('Ứng dụng khác');
    case 'employee': return t('Nhân viên');
    case 'api': return t('API');
    case 'test': return t('Thử kết nối');
    case 'local': return t('Thử nhanh');
    case 'group': return t('Nhóm');
    default: return t('Khác');
  }
}

const str = (v, max = 200) => (typeof v === 'string' && v ? v.slice(0, max) : undefined);

/** The origin fields worth keeping (Deplao sends AiRequestOrigin). */
function cleanOrigin(origin) {
  const o = origin && typeof origin === 'object' ? origin : {};
  return {
    feature: str(o.feature, 40) || 'chat',
    assistantId: str(o.assistantId),
    assistantName: str(o.assistantName),
    workflowId: str(o.workflowId),
    runId: str(o.runId),
    callerPluginId: str(o.callerPluginId),
    accountId: str(o.accountId),
    threadId: str(o.threadId),
    groupId: str(o.groupId, 64),
    groupName: str(o.groupName, 120),
    senderName: str(o.senderName, 80),
  };
}

function priorityOf(origin) {
  return INTERACTIVE.has(origin.feature) ? 'interactive' : 'background';
}

/** "Workflow", "Ứng dụng khác · vn.acme.app"... (the assistant name is shown in its own column). */
function sourceLabel(origin) {
  const base = featureLabel(origin.feature);
  if (origin.feature === 'plugin' && origin.callerPluginId) return `${base} · ${origin.callerPluginId}`;
  if (origin.feature === 'group') return [`${base} "${origin.groupName || origin.groupId || ''}"`, origin.senderName].filter(Boolean).join(' · ');
  return base;
}

/**
 * @param {{ providerId: string, request: any, kind: 'deplao'|'local', now: number, contentLevel: string }} input
 */
function createTurn({ providerId, request, kind, now, contentLevel, priority }) {
  const origin = cleanOrigin(kind === 'local' ? { ...(request.origin || {}), feature: 'local' } : request.origin);
  const sent = sentText(request.messages);
  return {
    id: newId('t', now),
    kind,
    providerId,
    model: str(request.model) || '',
    answeredModel: '',
    requestId: str(request.requestId, 100) || null,
    origin,
    source: sourceLabel(origin),
    priority: priority || priorityOf(origin),
    status: 'queued',
    errorCode: null,
    errorMessage: null,
    providerError: null,
    retryAfterMs: null,
    fallbackHint: false,
    times: { received: now, started: null, firstToken: null, done: null },
    waitMs: null,
    runMs: null,
    tokens: { input: 0, output: 0 },
    charsSent: sent.length,
    contentLevel,
    content: { sent: inlineContent(contentLevel, sent), answer: null },
    steps: [],
    providerRequestId: null,
    exitCode: null,
    sessionId: null,
  };
}

function addStep(turn, at, kind, text) {
  if (turn.steps.length >= MAX_STEPS) return;
  turn.steps.push({ at, kind, text: typeof text === 'string' ? text.slice(0, 300) : '' });
}

function finishOk(turn, result, at) {
  turn.status = 'done';
  turn.times.done = at;
  turn.answeredModel = str(result && result.model) || turn.model;
  const usage = (result && result.usage) || {};
  turn.tokens = { input: Math.max(0, Number(usage.input) || 0), output: Math.max(0, Number(usage.output) || 0) };
  turn.providerRequestId = str(result && result.providerRequestId, 100) || null;
  turn.sessionId = str(result && result.sessionId, 100) || null;
  if (result && Number.isInteger(result.exitCode)) turn.exitCode = result.exitCode;
  if (result && result.extra && typeof result.extra === 'object') turn.extra = result.extra;
  turn.content.answer = inlineContent(turn.contentLevel, result && result.text);
  timings(turn);
}

function finishError(turn, err, at) {
  turn.status = 'error';
  turn.times.done = at;
  turn.errorCode = err.code;
  turn.errorMessage = String(err.message || '').slice(0, 500);
  // The provider's own error text, kept for support; token-like strings are masked in case a provider echoes one.
  turn.providerError = err.original ? maskTokens(String(err.original)).slice(0, 500) : null;
  turn.retryAfterMs = err.retryAfterMs || null;
  // Deplao answers with the assistant's fallback assistant after these codes (when one is set).
  turn.fallbackHint = turn.kind === 'deplao' && FALLBACK_CODES.has(err.code);
  if (Number.isInteger(err.exitCode)) turn.exitCode = err.exitCode;
  if (err.extra && typeof err.extra === 'object') turn.extra = err.extra;
  timings(turn);
}

function timings(turn) {
  const { received, started, done } = turn.times;
  turn.waitMs = started ? started - received : done - received;
  turn.runMs = started ? done - started : 0;
}

/** Row of the activity table (no content). */
function summary(turn) {
  return {
    id: turn.id,
    kind: turn.kind,
    providerId: turn.providerId,
    model: turn.answeredModel || turn.model,
    // Labels are made at read time, in the language the app shows now (the record keeps the one of its own time).
    source: sourceLabel(turn.origin || {}),
    feature: turn.origin.feature,
    assistantName: turn.origin.assistantName || null,
    status: turn.status,
    errorCode: turn.errorCode,
    errorLabel: turn.errorCode ? codeLabel(turn.errorCode) : null,
    errorMessage: turn.errorMessage,
    fallbackHint: turn.fallbackHint,
    received: turn.times.received,
    started: turn.times.started,
    done: turn.times.done,
    waitMs: turn.waitMs,
    runMs: turn.runMs,
    tokens: turn.tokens,
  };
}

/** What requests/<day>.jsonl keeps: the whole record. */
function toRecord(turn) {
  return JSON.parse(JSON.stringify(turn));
}

module.exports = {
  INTERACTIVE, featureLabel, cleanOrigin, priorityOf, sourceLabel, createTurn, addStep, finishOk, finishError, summary, toRecord,
};
