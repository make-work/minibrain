// Shared, browser-local history of accepted sends. Never part of delivery.
import { hostOfId, rawId, t3Env, t3ThreadLink, workspaceHref } from './util.js';

export const obfuscationKey = 'agents-map.obfuscate.v1';
const uuid = value => typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
// T3 Code ids are opaque and case-sensitive.
const t3Session = value => typeof value === 'string' && value.length > 7 && value.startsWith('t3code:');
const t3Workspace = value => typeof value === 'string' && value.length > 9 && value.startsWith('t3code:p:');
export const isT3Target = target => t3Session(target?.session_id);
// A Minibrain Agent id is a prefixed UUID, so it never equals RepoPrompt CE's id of the same session.
export function sameSession(a, b) {
  return a === b || (typeof a === 'string' && typeof b === 'string' && !t3Session(a) && !t3Session(b) &&
    a.toLowerCase() === b.toLowerCase());
}
// What Sent keeps of a send target: a T3 Code thread is opened by its own link.
export function sentTarget(target, agent) {
  return isT3Target(target) && t3ThreadLink(agent?.open_url) ? {...target, open_url: agent.open_url} : target;
}
const sentDateTime = new Intl.DateTimeFormat(undefined, {
  day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
});
const listeners = new Set();

function notifySentChange(sessionId = null) {
  for (const fn of listeners) {
    try { fn(sessionId); } catch { /* A listener error must not break storage. */ }
  }
}

export function onSentChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function unobfuscated() {
  if (document.documentElement?.hasAttribute('data-obfuscate')) return false;
  try { return localStorage.getItem(obfuscationKey) !== 'true'; }
  catch { return false; }
}

let database;
function openDatabase() {
  if (!database) {
    database = new Promise((resolve, reject) => {
      const request = indexedDB.open('agents-map.sent.v1', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('history');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch(error => { database = null; throw error; });
  }
  return database;
}

async function history(update) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('history', update ? 'readwrite' : 'readonly');
    const store = tx.objectStore('history');
    const read = store.get('entries');
    let entries;
    read.onsuccess = () => {
      entries = read.result || [];
      if (update) {
        const next = update(entries);
        if (next) {
          store.put(next, 'entries');
          entries = next;
        }
      }
    };
    tx.oncomplete = () => resolve(entries);
    tx.onabort = () => reject(tx.error);
  });
}

function linkTarget(target) {
  const {session_id, workspace_id, tab_id, open_url} = target || {};
  if (t3Session(session_id)) {
    if (!t3Workspace(workspace_id)) return null;
    return t3ThreadLink(open_url) ? {session_id, workspace_id, open_url} : {session_id, workspace_id};
  }
  if (!uuid(rawId(session_id)) || !uuid(rawId(workspace_id)) || hostOfId(session_id) !== hostOfId(workspace_id)) return null;
  return uuid(tab_id) ? {session_id, workspace_id, tab_id} : {session_id, workspace_id};
}

function recipientHref(target) {
  const normalized = unobfuscated() ? linkTarget(target) : null;
  if (!normalized) return null;
  if (isT3Target(normalized)) return normalized.open_url || null;
  return workspaceHref(normalized.workspace_id, normalized.tab_id, normalized.session_id);
}

// `env` is the T3 Code environment of the thread: its id alone can also name a thread of another one.
export async function loadSentForAgent(sessionId, env = '') {
  if (!unobfuscated() || !(uuid(rawId(sessionId)) || t3Session(sessionId))) return [];
  try {
    const entries = await history();
    return (entries || [])
      .filter(row => sameSession(row?.target?.session_id, sessionId) &&
        (!t3Session(sessionId) || t3Env(row.target.open_url) === env))
      .slice()
      .sort((a, b) => a.at - b.at);
  } catch {
    return [];
  }
}

export async function hasSentHistory() {
  if (!unobfuscated()) return false;
  try { return (await history()).length > 0; }
  catch { return false; }
}

// Whether it was cleared: blocked storage and obfuscation leave it as it is.
export async function clearSentHistory() {
  let cleared = false;
  try {
    await history(() => {
      if (!unobfuscated()) return null;
      cleared = true;
      return [];
    });
  } catch { return false; }
  if (cleared) notifySentChange(null);
  return cleared;
}

// Let acceptance UI wait briefly for the transaction, not indefinitely for blocked storage.
export async function recordSent(entry) {
  let timer;
  try {
    await Promise.race([writeSent(entry), new Promise(resolve => { timer = setTimeout(resolve, 300); })]);
  } finally { clearTimeout(timer); }
}

// Updates a queued send's local status after promotion (B11).
export async function updateSentStatus(id, status) {
  if (!unobfuscated() || !uuid(id) || !['sent', 'queued', 'not_started'].includes(status)) return;
  const targetId = id.toLowerCase();
  try {
    let changedSession = null;
    await history(entries => {
      if (!unobfuscated()) return null;
      const idx = entries.findIndex(row => row.id === targetId);
      if (idx < 0 || entries[idx].status === status) return null;
      const next = entries.slice();
      next[idx] = {...next[idx], status};
      changedSession = next[idx].target?.session_id || null;
      return next;
    });
    if (changedSession) notifySentChange(changedSession);
  } catch { /* Storage must not affect promotion. */ }
}

async function writeSent({id, name, target, text, status, context, subject, at, attached, attachment, attachments} = {}) {
  try {
    if (!unobfuscated() || !uuid(id) || typeof name !== 'string' || typeof text !== 'string') return;
    const recipient = linkTarget(target);
    if (!recipient) return;
    const stamp = typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : Date.now();
    const entry = {id: id.toLowerCase(), name, target: recipient, text, attached: attached === true,
      ...(attachments ? {attachments: attachments.map(name => name?.slice(0, 80) || null)} : {}),
      ...(typeof attachment === 'string' && attachment ? {attachment: attachment.slice(0, 80)} : {}),
      status: ['queued', 'not_started'].includes(status) ? status : 'sent',
      context: typeof context === 'string' ? context.slice(0, 120) : '', at: stamp};
    const normalizedSubject = typeof subject === 'string'
      ? Array.from(subject.trim().replace(/\s+/g, ' ')).slice(0, 200).join('').trimEnd()
      : '';
    if (normalizedSubject) entry.subject = normalizedSubject;
    // A read/modify/write in one transaction serializes concurrent tabs.
    let wrote = false;
    await history(entries => {
      if (!unobfuscated() || entries.some(row => row.id === entry.id)) return null;
      wrote = true;
      return [entry, ...entries].sort((a, b) => b.at - a.at).slice(0, 100);
    });
    if (wrote) notifySentChange(recipient.session_id);
  } catch { /* Storage must not affect delivery or acknowledgment. */ }
}

function node(tag, text) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  return element;
}

export function screenshotMark(label = 'Screenshot attached') {
  const mark = node('span', '📎');
  mark.className = 'screenshot-mark';
  mark.setAttribute('role', 'img');
  mark.setAttribute('aria-label', label);
  return mark;
}

// `placeOf` tells a target's agent from others of its name, where there are any.
export function attachSent(button, isAvailable, placeOf = () => '') {
  if (!button) return () => {};
  const dialog = node('dialog');
  dialog.id = 'sent-log';
  dialog.setAttribute('aria-labelledby', 'sent-log-title');
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-controls', dialog.id);
  button.setAttribute('aria-expanded', 'false');
  const card = node('div');
  const head = node('header');
  const title = node('h2', 'Sent');
  title.id = 'sent-log-title';
  const close = node('button', '×');
  close.type = 'button';
  close.autofocus = true;
  close.setAttribute('aria-label', 'Close Sent');
  const body = node('div');
  body.className = 'sent-log-body';
  body.tabIndex = 0;
  body.setAttribute('role', 'region');
  body.setAttribute('aria-label', 'Sent messages');
  const clear = node('button', 'Clear history');
  clear.type = 'button';
  clear.hidden = true;
  head.append(title, close);
  card.append(head, body, clear);
  dialog.append(card);
  document.body.append(dialog);

  let generation = 0;
  function reset() {
    generation++;
    body.replaceChildren();
    clear.hidden = true;
    button.setAttribute('aria-expanded', 'false');
  }
  function dismiss() {
    reset();
    if (dialog.open) dialog.close();
  }
  function refreshAvailability() {
    const available = unobfuscated() && !!isAvailable();
    const hidden = !available;
    if (button.hidden !== hidden) button.hidden = hidden;
    if (!available && dialog.open) dismiss();
    return available;
  }
  async function load(update) {
    const turn = ++generation;
    let entries;
    try { entries = await history(update); } catch { /* Render a local-only error. */ }
    if (turn !== generation || !dialog.open || !refreshAvailability()) return;
    clear.hidden = !entries?.length;
    if (!entries?.length) {
      body.replaceChildren(node('p', entries ? 'Nothing sent yet.' : 'Sent history is unavailable.'));
      return;
    }
    const list = node('ol');
    for (const entry of entries) {
      const row = node('li');
      const href = recipientHref(entry.target);
      const recipient = node(href ? 'a' : 'strong', [entry.name, placeOf(entry.target)].filter(Boolean).join(' · '));
      if (href) recipient.href = href;
      const at = typeof entry.at === 'number' && Number.isFinite(entry.at) && entry.at > 0 ? new Date(entry.at) : null;
      const when = at && Number.isFinite(at.getTime()) ? sentDateTime.format(at) : '';
      const meta = node('div', [when, {queued: 'Queued', not_started: 'Saved, did not start'}[entry.status], entry.context].filter(Boolean).join(' · '));
      meta.className = 'sent-log-meta';
      row.append(recipient);
      if (entry.attachments) {
        for (const name of entry.attachments) {
          if (name) row.append(' ', screenshotMark('File attached'), ' ', node('span', name));
          else row.append(' ', screenshotMark());
        }
      } else if (entry.attachment) row.append(' ', screenshotMark('File attached'), ' ', node('span', entry.attachment));
      else if (entry.attached === true) row.append(' ', screenshotMark());
      row.append(meta);
      const subject = typeof entry.subject === 'string' ? entry.subject.trim() : '';
      if (subject) {
        const quote = node('div', `Re: ${subject}`);
        quote.className = 'sent-log-subject';
        row.append(quote);
      }
      if (entry.text) row.append(node('p', entry.text));
      list.append(row);
    }
    body.replaceChildren(list);
  }
  button.addEventListener('click', () => {
    if (!refreshAvailability() || dialog.open) return;
    dialog.showModal();
    button.setAttribute('aria-expanded', 'true');
    load();
  });
  close.addEventListener('click', dismiss);
  dialog.addEventListener('click', event => { if (event.target === dialog) dismiss(); });
  dialog.addEventListener('cancel', event => { event.preventDefault(); dismiss(); });
  dialog.addEventListener('keydown', event => {
    const viewShortcut = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey &&
      !event.isComposing && /^[1-9]$/.test(event.key);
    if (!viewShortcut) event.stopPropagation();
  });
  clear.addEventListener('click', () => {
    if (!refreshAvailability() || !window.confirm('Clear Sent history for this browser?')) return;
    if (!refreshAvailability()) return;
    close.focus();
    reset();
    button.setAttribute('aria-expanded', 'true');
    let cleared = false;
    load(() => {
      if (!unobfuscated() || !isAvailable()) return null;
      cleared = true;
      return [];
    }).then(() => { if (cleared) notifySentChange(null); });
  });
  window.addEventListener('storage', event => {
    if (event.key === obfuscationKey && event.newValue === 'true' && dialog.open) dismiss();
    if (event.key === obfuscationKey || event.key === null) refreshAvailability();
  });
  window.addEventListener('pageshow', refreshAvailability);
  refreshAvailability();
  return refreshAvailability;
}
