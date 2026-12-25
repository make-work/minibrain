// Small helpers shared by every module. No state.

const SVGNS = 'http://www.w3.org/2000/svg';

export function $(id) { return document.getElementById(id); }

// Every name on the map is untrusted text: nodes are built here and text goes in as textContent only.
export function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// Minibrain Agent can hold copies of RepoPrompt CE's workspaces and sessions under the same UUIDs: the map's
// ids for its windows and agents carry this prefix, and only its links and its CLI get the bare UUID.
const MINIBRAIN_AGENT = 'minibrain-agent:';
export const isMinibrainAgentId = id => typeof id === 'string' && id.startsWith(MINIBRAIN_AGENT);
export const rawId = id => isMinibrainAgentId(id) ? id.slice(MINIBRAIN_AGENT.length) : id;
// The app an id belongs to, as `host` names it, and that app's name.
export const hostOfId = id => isMinibrainAgentId(id) ? 'minibrain-agent' : String(id).startsWith('t3code:') ? 't3code' : 'repoprompt';
const HOST_TITLES = { t3code: 'T3 Code', 'minibrain-agent': 'Minibrain Agent' };
export const hostTitle = host => HOST_TITLES[host] || 'RepoPrompt';

// The link that opens a workspace, or one chat in it, in the app the workspace belongs to.
export function workspaceHref(ws, tab, session) {
  const params = new URLSearchParams({workspace_id: rawId(ws)});
  if (tab) {
    params.set('tab_id', tab);
    if (session) params.set('session_id', rawId(session));
  }
  return (isMinibrainAgentId(ws) ? 'minibrain-agent' : 'repoprompt-ce') + '://workspace/open?' + params;
}

// The address if it opens one T3 Code thread (an environment id and a thread id, nothing else), or null.
const T3_THREAD = /^t3code:\/\/threads\/[^/?#\s]+\/[^/?#\s]+$/;
export function t3ThreadLink(value) { return typeof value === 'string' && T3_THREAD.test(value) ? value : null; }
// The T3 Code environment of an agent, a send target or a thread's address; '' for anything else.
// Two environments can use the same project and thread ids.
export function t3Env(value) {
  if (typeof value?.env === 'string') return value.env;
  const link = t3ThreadLink(typeof value === 'string' ? value : value?.open_url);
  if (!link) return String(value?.session_id).startsWith('t3code:') && value.persistent_binding_generation || '';
  const env = link.split('/')[3];
  try { return decodeURIComponent(env); } catch { return env; }
}

export function validHttpsUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('https://') ||
      rawUrl.length > 2048 || /[\s\x00-\x1f\x7f-\x9f\\]/.test(rawUrl) ||
      rawUrl.slice(8).split(/[/?#]/, 1)[0].includes('@')) return '';
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'https:' && url.hostname && !url.username && !url.password ? url.href : '';
  } catch {
    return '';
  }
}

// Keep prose punctuation outside links without removing balanced URL delimiters.
function trimUrlEnd(url) {
  const balance = { ')': 0, ']': 0, '}': 0 };
  for (const ch of url) {
    if (ch === '(') balance[')']++;
    else if (ch === '[') balance[']']++;
    else if (ch === '{') balance['}']++;
    else if (Object.hasOwn(balance, ch)) balance[ch]--;
  }
  let end = url.length;
  while (end > 0) {
    const ch = url[end - 1];
    if (/[.,;:!?]/.test(ch)) end--;
    else if (Object.hasOwn(balance, ch) && balance[ch] < 0) { balance[ch]++; end--; }
    else break;
  }
  return url.slice(0, end);
}

function validLoopbackUrl(label, raw) {
  if (raw.length > 2048 || /[\x00-\x1f\x7f-\x9f\\]/.test(raw) ||
      /^http:\/\/(?:localhost|127\.0\.0\.1):[.,;:!?)\]}]*$/.test(raw) ||
      !/^http:\/\/(?:localhost|127\.0\.0\.1)(?::[0-9]+)?(?:[/?#]|$)/.test(label)) return '';
  try {
    return new URL(label).href;
  } catch {
    return '';
  }
}

// Append untrusted prose as text and validated links, never markup.
export function appendLinkedText(parent, text, linkClass = 'inline-link') {
  text = String(text ?? '');
  let offset = 0;
  // Probe HTTP only at the start of a token, leaving rejected text intact.
  for (const match of text.matchAll(/https:\/\/[^\s<>"'`]+|(?=http:\/\/)(?<=(?:^|[\s<>"'`])[([{]*)(?=(http:\/\/[^\s<>"'`]+))/g)) {
    if (match.index < offset) continue;
    const raw = match[1] ?? match[0];
    const label = trimUrlEnd(raw);
    const href = match[1] ? validLoopbackUrl(label, raw) : validHttpsUrl(label);
    if (!href) continue;
    parent.append(document.createTextNode(text.slice(offset, match.index)));
    const link = el('a', linkClass, label);
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    parent.append(link);
    offset = match.index + label.length;
  }
  parent.append(document.createTextNode(text.slice(offset)));
  return parent;
}

export function svg(tag, attrs) {
  const e = document.createElementNS(SVGNS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  return e;
}

// store('local'|'session', key) reads; with a value it writes; null removes.
export function store(kind, key, value) {
  try {
    const s = kind === 'local' ? window.localStorage : window.sessionStorage;
    if (value === undefined) { const raw = s.getItem(key); return raw ? JSON.parse(raw) : null; }
    if (value === null) s.removeItem(key); else s.setItem(key, JSON.stringify(value));
  } catch (e) { /* storage unavailable: the map still works, it just forgets */ }
  return null;
}

// Older clients stored an explicit urgency switch as prose in the fourth slot.
export function matchesLegacyNowSnooze(saved, sig) {
  try {
    const parts = JSON.parse(saved);
    if (!Array.isArray(parts) || typeof parts[3] !== 'string' || !/^(true|yes)$/i.test(parts[3])) return false;
    parts[3] = true;
    return JSON.stringify(parts) === sig;
  } catch {
    return false;
  }
}

export function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

const SNOOZE_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// When a snooze ends, in local time: "17:30" later today, else "27 Dec" ("3 Jan 2027" in another year).
// Pure, so the standalone Roadmap page can share it.
export function formatSnoozeUntil(untilMs, now = new Date()) {
  const d = new Date(untilMs);
  if (!Number.isFinite(untilMs) || !Number.isFinite(d.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  const sameYear = d.getFullYear() === now.getFullYear();
  if (sameYear && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  return d.getDate() + ' ' + SNOOZE_MONTHS[d.getMonth()] + (sameYear ? '' : ' ' + d.getFullYear());
}

// What a task's `due` date means: when to check on a blocked task, else its deadline.
export const dueWord = state => state === 'blocked' ? 'follow-up' : 'due';

// The date that may open a `delivery:` value: the same pattern as tasks.py _DELIVERY_DATE.
const DELIVERY_DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:[Tt][^\s.,;()\[\]}]+(?:[.,][0-9][^\s.,;()\[\]}]*)?)?(?=$|[\s;(\[]|[.,](?![0-9]))/;
// The YYYY-MM-DD to show: a timed delivery takes its day from this browser's clock, like its hour.
export function deliveryDay(isoDate, epoch) {
  const d = new Date(epoch * 1000);
  if (!Number.isFinite(epoch) || !Number.isFinite(d.getTime())) return isoDate || '';
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  return pad(d.getFullYear(), 4) + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}
// "2026-12-22 (by the weekend)" with when "22 Dec" reads "22 Dec (by the weekend)"; free text (no when) stays as written.
export function deliveryLabel(text, when) {
  if (!when) return text;
  const note = text.replace(DELIVERY_DATE, '').trim();
  return when + (note && !/^[.,;]/.test(note) ? ' ' : '') + note;
}

// Display > Text size, kept per browser. roadmap_page.js keeps its own copy (it stays import-free).
export const TEXT_SIZE_KEY = 'agents-map.text-size.v1';
export const TEXT_SIZES = ['100', '115', '130', '145'];
export function textSize() {
  const saved = String(store('local', TEXT_SIZE_KEY));
  return TEXT_SIZES.includes(saved) ? saved : '100';
}
// Sets --ui-scale on <html> for CSS, and data-text-size when it is not the default.
export function applyTextSize(size) {
  const root = document.documentElement;
  if (size === '100') delete root.dataset.textSize; else root.dataset.textSize = size;
  root.style.setProperty('--ui-scale', String(Number(size) / 100));
}
// 1, 1.15, 1.3 or 1.45: the factor panels and map labels use.
export function uiScale() {
  return parseFloat(document.documentElement.style.getPropertyValue('--ui-scale')) || 1;
}

export function fmtTokens(n) {
  if (n == null) return '';
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M';
  if (n >= 1000) return Math.round(n / 1000) + 'k';
  return String(n);
}

export function ago(sec, short) {
  if (!sec) return short ? '–' : 'unknown';
  const d = Math.max(0, Date.now() / 1000 - sec);
  const tail = short ? '' : ' ago';
  if (d < 90) return short ? 'now' : 'just now';
  if (d < 3600) return Math.round(d / 60) + ' min' + tail;
  if (d < 172800) return Math.round(d / 3600) + ' h' + tail;
  return Math.round(d / 86400) + ' d' + tail;
}

// A name the user typed, as the server will keep it: no control or format characters,
// single spaces, at most 80 characters. Empty means the name is refused.
export function cleanName(text) {
  return String(text).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 80).trim();
}

export function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

export function byName(a, b) { return a.name.localeCompare(b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0); }

// For each agent whose name several open ones have, what tells it from them: its project, and its app too where they
// share the project. By agent id; `windows` gives the projects' names.
export function namesakePlaces(agents, windows) {
  const projects = new Map(Array.from(windows, w => [w.id, w.name])), named = new Map(), places = new Map();
  const appOf = a => a.brain ? '' : hostTitle(a.host);   // a watched folder's card belongs to none
  for (const a of agents) {
    if (a.subagent_of) continue;   // shown under its parent
    const name = String(a.name).trim().toLowerCase();
    if (!named.has(name)) named.set(name, []);
    named.get(name).push(a);
  }
  for (const same of named.values()) {
    const open = same.filter(a => !a.closed);
    if (open.length < 2) continue;
    for (const a of same) {
      const project = projects.get(a.ws);
      const twoApps = open.some(b => projects.get(b.ws) === project && appOf(b) !== appOf(a));
      places.set(a.id, [project, twoApps && appOf(a)].filter(Boolean).join(' · '));
    }
  }
  return places;
}
