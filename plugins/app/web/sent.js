// Shared, browser-local history of accepted sends. Never part of delivery.
export const obfuscationKey = 'agents-map.obfuscate.v1';
const uuid = value => typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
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
  const {session_id, workspace_id, tab_id} = target || {};
  if (!uuid(session_id) || !uuid(workspace_id)) return null;
  return uuid(tab_id) ? {session_id, workspace_id, tab_id} : {session_id, workspace_id};
}

function recipientHref(target) {
  const normalized = linkTarget(target);
  if (!normalized) return null;
  const params = new URLSearchParams({workspace_id: normalized.workspace_id});
  if (normalized.tab_id) {
    params.set('tab_id', normalized.tab_id);
    params.set('session_id', normalized.session_id);
  }
  return 'repoprompt-ce://workspace/open?' + params;
}

export async function loadSentForAgent(sessionId) {
  if (!unobfuscated() || !uuid(sessionId)) return [];
  const want = sessionId.toLowerCase();
  try {
    const entries = await history();
    return (entries || [])
      .filter(row => typeof row?.target?.session_id === 'string' && row.target.session_id.toLowerCase() === want)
      .slice()
      .sort((a, b) => a.at - b.at);
  } catch {
    return [];
  }
}

// Let acceptance UI wait briefly for the transaction, not indefinitely for blocked storage.
export async function recordSent(entry) {
  let timer;
  try {
    await Promise.race([writeSent(entry), new Promise(resolve => { timer = setTimeout(resolve, 300); })]);
  } finally { clearTimeout(timer); }
}

async function writeSent({id, name, target, text, status, context, subject, at, attached} = {}) {
  try {
    if (!unobfuscated() || !uuid(id) || typeof name !== 'string' || typeof text !== 'string') return;
    const recipient = linkTarget(target);
    if (!recipient) return;
    const stamp = typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : Date.now();
    const entry = {id: id.toLowerCase(), name, target: recipient, text, attached: attached === true,
      status: status === 'queued' ? 'queued' : 'sent',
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

export function screenshotMark() {
  const mark = node('span', '📎');
  mark.className = 'screenshot-mark';
  mark.setAttribute('role', 'img');
  mark.setAttribute('aria-label', 'Screenshot attached');
  return mark;
}

export function attachSent(button, isAvailable) {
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
      const recipient = node(href ? 'a' : 'strong', entry.name);
      if (href) recipient.href = href;
      const at = typeof entry.at === 'number' && Number.isFinite(entry.at) && entry.at > 0 ? new Date(entry.at) : null;
      const when = at && Number.isFinite(at.getTime()) ? sentDateTime.format(at) : '';
      const meta = node('div', [when, entry.status === 'queued' ? 'Queued' : '', entry.context].filter(Boolean).join(' · '));
      meta.className = 'sent-log-meta';
      row.append(recipient);
      if (entry.attached === true) row.append(' ', screenshotMark());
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
