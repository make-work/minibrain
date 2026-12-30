// A live Session pane can move between a map slot and Focus without losing its log or editor.

import { app } from './state.js';
import { appendLinkedText, el, proseLink, t3Env } from './util.js';
import { formatRecordDay, formatTimeHHMM } from './attention.js';
import { agentLink, canSendAgent, openInHostLink, placeFollowUp, syncOpenInHostLink } from './render.js';
import { hostName, stateText } from './model.js';
import { flash, refresh } from './actions.js';
import { openChatFile, promoteSend, readChatImage, stopAgent } from './server.js';
import { controllers, deliveryChanged, destination, focusSession, nearConversationEnd, readActivity, sameTarget, sessionReply } from './conversation.js';
import { queuedRead } from './read_queue.js';
import { talks } from './marks.js';
import { acceptedText, isSavedNotStarted, messageTooLong, noticeText, promoteNotice, sendNotice, sentStatus, stopNotice } from './delivery.js';
import { onSentChange, recordSent, screenshotMark, sentTarget, updateSentStatus } from './sent.js';
import { attachmentMarks, screenshotControl, screenshotScope, thumbnail } from './screenshot.js';
import { holdsReload } from './reload.js';
import { keepsField } from './drafts.js';

const PAGE = 24;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOT_MS = 30_000;          // keeps polling this long after a send, whatever the agent's state says
const CLOCK_SLACK_MS = 300_000;
const MAX_OUTGOING = 20;

let H = null;
export function configureChat(host) { H = host; }

/* ---------- Markdown, built as DOM nodes only ---------- */
const FENCE = /^\s*(`{3,}|~{3,})/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?/;
const RULE = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
const FILE_TOKEN = /\ue000[0-9a-f]+:\d+\ue001/g;
const FILE_LINK_URL = /^(\ue000[0-9a-f]+:\d+\ue001)(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?$/;

function hasUnescapedPipe(line) {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') i++;
    else if (line[i] === '|') return true;
  }
  return false;
}

function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) {
    let slashes = 0;
    for (let i = s.length - 2; i >= 0 && s[i] === '\\'; i--) slashes++;
    if (slashes % 2 === 0) s = s.slice(0, -1);
  }
  const cells = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\') {
      let j = i;
      while (j < s.length && s[j] === '\\') j++;
      const count = j - i;
      if (j < s.length && s[j] === '|' && count % 2 === 1) {
        cur += '\\'.repeat(count - 1) + '|';
        i = j;
      } else {
        cur += '\\'.repeat(count);
        i = j - 1;
      }
    } else if (s[i] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAlign(line) {
  if (!hasUnescapedPipe(line)) return null;
  const trimmed = line.trim();
  const outer = trimmed.startsWith('|') && trimmed.endsWith('|');
  const cells = splitTableRow(line);
  if (!cells.length || (cells.length === 1 && !outer)) return null;
  const cellRe = cells.length === 1 ? /^:?-{3,}:?$/ : /^:?-{1,}:?$/;
  const aligns = [];
  for (const cell of cells) {
    if (!cellRe.test(cell)) return null;
    const left = cell.startsWith(':'), right = cell.endsWith(':');
    aligns.push(left && right ? 'center' : right ? 'right' : left ? 'left' : '');
  }
  return aligns;
}

function startsTable(lines, at) {
  if (at + 1 >= lines.length || !hasUnescapedPipe(lines[at])) return null;
  const aligns = parseTableAlign(lines[at + 1]);
  if (!aligns) return null;
  const headers = splitTableRow(lines[at]);
  return headers.length === aligns.length ? {headers, aligns} : null;
}

const startsBlock = (lines, at) => [FENCE, HEADING, ITEM, QUOTE, RULE].some(block => block.test(lines[at])) || !!startsTable(lines, at);

const INLINE = new RegExp([
  /(?<tick>`+)(?<code>[\s\S]+?)(?<!`)\k<tick>(?!`)/,
  // Skip over address text as a unit so emphasis cannot split an ID or path.
  /(?<address>:\/\/[^\s<>"'`]+)/,
  // Before bold, for ***both***. Bold and code inside count whole, with their stars. Each character can be read in only
  // one way, which keeps long texts quick.
  /(?<![\w*])\*(?=[^\s*]|\*\*[^\s*])(?<star>(?:[^*`]|`[^`]*`|`(?![^`]*`)|\*\*[^*]+\*\*)+)(?<=\S)\*(?![\w*])/,
  // Underscores inside a file name (a__b, __init__.py) never close, only those at the end of a word.
  /(?<strong>\*\*|(?<!\w)__(?!\w+__[.\/]\w))(?=\S)(?<bold>[\s\S]+?)(?<=\S)\k<strong>(?:(?<=\*)|(?!\w|[.\/?&=%#-]\w))/,
  /(?<!\w)_(?=[^\s_])(?<under>(?:[^_]|(?<=[^\W_])_+(?=[^\W_]))+)(?<=\S)_(?!\w|[.\/?&=%#-]\w)/,
  /\[(?<label>[^\[\]\n]+)\]\((?:<(?<bracket>t3-thread:\/\/[^<>\s]+)>|(?<url>[^\s()]+))\)/,
  /<(?<thread>t3-thread:\/\/[^<>\s]+)>/,
].map(part => part.source).join('|'), 'g');

function buildFileMap(files) {
  if (files instanceof Map) return files;
  if (!Array.isArray(files) || !files.length) return null;
  const map = new Map();
  for (const item of files) {
    if (item && typeof item.token === 'string' && typeof item.id === 'string' && typeof item.name === 'string') {
      map.set(item.token, item);
    }
  }
  return map.size ? map : null;
}

function fileButton(file, label = file.name) {
  const button = el('button', 'chat-file', label || file.name);
  button.type = 'button';
  const action = file.action === 'open' ? 'open' : 'reveal';
  button.dataset.fileAction = action;
  button.setAttribute('aria-label', (action === 'open' ? 'Open ' : 'Reveal ') + file.name);
  button.addEventListener('click', () => {
    if (app.ui.obfuscate || app.graph?.demo || button.disabled) return;
    button.disabled = true;
    openChatFile(file.id, !!app.ui.obfuscate)
      .catch(() => {
        if (!app.ui.obfuscate) flash('Could not ' + (action === 'open' ? 'open ' : 'reveal ') + file.name, null, 5000, {sensitive: true});
      })
      .finally(() => { button.disabled = false; });
  });
  return button;
}

function appendTextWithFiles(parent, text, fileMap, link = true) {
  const str = String(text ?? '');
  if (!fileMap?.size) {
    if (link) appendLinkedText(parent, str);
    else if (str) parent.append(document.createTextNode(str));
    return parent;
  }
  let offset = 0;
  for (const match of str.matchAll(FILE_TOKEN)) {
    const file = fileMap.get(match[0]);
    if (!file) continue;
    const before = str.slice(offset, match.index);
    if (before) {
      if (link) appendLinkedText(parent, before);
      else parent.append(document.createTextNode(before));
    }
    parent.append(fileButton(file));
    offset = match.index + match[0].length;
  }
  const rest = str.slice(offset);
  if (rest) {
    if (link) appendLinkedText(parent, rest);
    else parent.append(document.createTextNode(rest));
  }
  return parent;
}

function replaceTokensWithNames(text, fileMap) {
  if (!fileMap?.size) return text;
  return text.replace(FILE_TOKEN, token => fileMap.get(token)?.name ?? token);
}

// Inside an address, * and _ belong to it, except at its end. They stand aside while emphasis is matched.
const shield = text => text.replace(/(?<=\]\(<?[a-z0-9.+-]+):\/\/[^\s<>()"'`]+|:\/\/[^\s<>"'`]+/g, address => {
  let end = address.length;
  while (end && '*_.,;:!?)]}'.includes(address[end - 1])) end--;
  return address.slice(0, end).replaceAll('_', '\ue002').replaceAll('*', '\ue003') + address.slice(end);
});
const unshield = text => text.replaceAll('\ue002', '_').replaceAll('\ue003', '*');

function appendInline(parent, text, depth, context) {
  const {fileMap, env} = context;
  text = shield(text);
  const words = (node, part, link = true) => appendTextWithFiles(node, unshield(part), fileMap, link);
  let offset = 0;
  for (const match of depth < 4 ? text.matchAll(INLINE) : []) {
    if (match.groups.address) continue;   // leave the whole token for appendLinkedText
    const {code, bold, star, under, thread, bracket, label = thread} = match.groups;
    const url = unshield(match.groups.url || bracket || thread || '');
    words(parent, text.slice(offset, match.index));
    offset = match.index + match[0].length;
    if (code !== undefined) {
      const inner = unshield(code).replace(/^ (.+) $/s, '$1');
      if (fileMap?.has(inner)) parent.append(fileButton(fileMap.get(inner)));
      else {
        const codeNode = el('code');
        appendTextWithFiles(codeNode, inner, fileMap, false);
        parent.append(codeNode);
      }
    } else if (label !== undefined) {
      const fileUrlMatch = fileMap?.size ? FILE_LINK_URL.exec(url) : null;
      const linkedFile = fileUrlMatch ? fileMap.get(fileUrlMatch[1]) : null;
      if (linkedFile) {
        const cleanLabel = replaceTokensWithNames(unshield(label), fileMap);
        parent.append(fileButton(linkedFile, cleanLabel === '[path]' ? linkedFile.name : cleanLabel));
      } else {
        // Only an address the page would link by itself becomes a link; anything else stays words.
        const link = proseLink(url, replaceTokensWithNames(unshield(label), fileMap), {env, agents: app.model?.allById});
        if (link) parent.append(link);
        else words(parent, label, false);
      }
    } else parent.append(appendInline(el(bold !== undefined ? 'strong' : 'em'), bold ?? star ?? under, depth + 1, context));
  }
  words(parent, text.slice(offset));
  return parent;
}

function appendCode(parent, lines, at, fileMap = null) {
  const fence = FENCE.exec(lines[at])[1], code = [];
  for (at++; at < lines.length; at++) {
    const line = lines[at].trim();
    if (line.startsWith(fence) && !line.replaceAll(fence[0], '')) { at++; break; }
    code.push(lines[at]);
  }
  const pre = el('pre'), codeNode = el('code');
  appendTextWithFiles(codeNode, code.join('\n'), fileMap, false);
  pre.append(codeNode);
  parent.append(pre);
  return at;
}

function appendTable(parent, lines, at, depth, context, spec) {
  const wrap = el('div', 'chat-table-wrap');
  const table = el('table', 'chat-table');
  const thead = el('thead'), hr = el('tr');
  spec.headers.forEach((cell, i) => {
    const th = el('th', spec.aligns[i] ? 'align-' + spec.aligns[i] : '');
    appendInline(th, cell, depth + 1, context);
    hr.append(th);
  });
  thead.append(hr);
  const tbody = el('tbody');
  for (at += 2; at < lines.length; at++) {
    const rowLine = lines[at];
    if (!rowLine.trim() || FENCE.test(rowLine) || HEADING.test(rowLine) || QUOTE.test(rowLine) || RULE.test(rowLine) || !hasUnescapedPipe(rowLine)) break;
    const cells = splitTableRow(rowLine);
    const tr = el('tr');
    for (let i = 0; i < spec.aligns.length; i++) {
      const td = el('td', spec.aligns[i] ? 'align-' + spec.aligns[i] : '');
      appendInline(td, cells[i] ?? '', depth + 1, context);
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(thead, tbody);
  wrap.append(table);
  parent.append(wrap);
  return at;
}

function appendList(parent, lines, at, context) {
  const open = [];   // {indent, list}, outermost first
  let words = [];
  const flush = () => {
    if (words.length) appendInline(open.at(-1).list.lastElementChild, words.join('\n'), 0, context);
    words = [];
  };
  while (at < lines.length) {
    const item = ITEM.exec(lines[at]);
    if (item) {
      flush();
      const indent = item[1].replaceAll('\t', '    ').length, ordered = /\d/.test(item[2]);
      while (open.length > 1 && indent < open.at(-1).indent) open.pop();
      const deeper = open.length && indent >= open.at(-1).indent + 2;
      if (!open.length || deeper || (open.at(-1).list.tagName === 'OL') !== ordered) {
        if (open.length && !deeper) open.pop();
        const list = el(ordered ? 'ol' : 'ul');
        if (ordered) list.start = parseInt(item[2], 10);
        (open.length ? open.at(-1).list.lastElementChild : parent).append(list);
        open.push({indent, list});
      }
      open.at(-1).list.append(el('li'));
      words.push(item[3]);
      at++;
    } else if (!lines[at].trim()) {
      const next = lines.slice(at).find(line => line.trim());
      if (!next || !(ITEM.test(next) || /^\s{2,}/.test(next))) break;
      at++;
    } else if (/^\s{2,}/.test(lines[at]) && FENCE.test(lines[at])) {
      flush();
      at = appendCode(open.at(-1).list.lastElementChild, lines, at, context.fileMap);
    } else if (/^\s{2,}/.test(lines[at]) || !startsBlock(lines, at)) words.push(lines[at++].trim());
    else break;
  }
  flush();
  return at;
}

export function renderMarkdown(text, depth = 0, files = null, env = '') {
  const fileMap = buildFileMap(files), context = {fileMap, env};
  const out = document.createDocumentFragment(), lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const take = (block, at) => {
    const from = at;
    while (at < lines.length && block.test(lines[at])) at++;
    return lines.slice(from, at);
  };
  for (let at = 0; at < lines.length;) {
    const line = lines[at], heading = HEADING.exec(line);
    if (!line.trim()) at++;
    else if (FENCE.test(line)) at = appendCode(out, lines, at, fileMap);
    else if (heading) {
      out.append(appendInline(el('h' + Math.min(6, heading[1].length + 2)), heading[2], 0, context));
      at++;
    } else if (RULE.test(line)) { out.append(el('hr')); at++; }
    else if (ITEM.test(line)) at = appendList(out, lines, at, context);
    else if (QUOTE.test(line) && depth < 4) {
      const quoted = take(QUOTE, at);
      out.append(el('blockquote'));
      out.lastChild.append(renderMarkdown(quoted.map(row => row.replace(QUOTE, '')).join('\n'), depth + 1, fileMap, env));
      at += quoted.length;
    } else {
      const table = startsTable(lines, at);
      if (table) at = appendTable(out, lines, at, depth, context, table);
      else {
        const words = [line];
        for (at++; at < lines.length && lines[at].trim() && !startsBlock(lines, at); at++) words.push(lines[at]);
        out.append(appendInline(el('p'), words.join('\n'), 0, context));
      }
    }
  }
  return out;
}

/* ---------- messages on their way: shown at once, until the conversation holds them ---------- */
const outgoing = new Map();   // composer key -> [{text, at, status, attached, preview, known, matched, accepted}]
const previews = new Map();   // composer key -> Map(message id -> the screenshot sent with it)
// Include accepted messages still waiting to appear, even if their slot was closed.
holdsReload(() => [...outgoing.values()].some(rows => rows.some(sent => !sent.matched)) ||
  [...controllers('session')].some(pane => pane.holdsReload()));

function forgetOutgoing() {
  outgoing.clear();
  previews.clear();
}

// Nothing of any conversation stays behind.
export function clearChats() {
  forgetOutgoing();
  for (const pane of controllers('session')) pane.wipe();
}

onSentChange(sessionId => {   // null: the user cleared what was sent from here
  if (sessionId !== null) return;
  forgetOutgoing();
  for (const pane of controllers('session')) pane.draw();
});

const oneLine = text => (text || '').replace(/\s+/g, ' ').trim();
// Normalize per-poll random file tokens to stable file ids so DOM signatures survive refreshes.
export function stableMessageText(text, files) {
  const fileMap = buildFileMap(files);
  const str = String(text ?? '');
  if (!fileMap?.size) return str;
  return str.replace(FILE_TOKEN, token => {
    const file = fileMap.get(token);
    return file ? `\ue000id:${file.id}\ue001` : token;
  });
}

export function stableMessageFiles(files) {
  if (!Array.isArray(files) || !files.length) return null;
  return files.map(file => [file.id, file.name, file.action]);
}

// The server shows [path] or a file token for a host path, so a sent message can come back with some of its words replaced.
export function sameText(shown, sent, files = null) {
  let normalized = oneLine(shown);
  const fileMap = buildFileMap(files);
  if (fileMap?.size) normalized = normalized.replace(FILE_TOKEN, token => fileMap.has(token) ? '[path]' : token);
  const parts = normalized.split('[path]'), last = parts.pop();
  let rest = oneLine(sent);
  if (!parts.length) return rest === last;
  if (!rest.startsWith(parts[0])) return false;
  for (const part of parts) {
    const at = rest.indexOf(part);
    if (at < 0) return false;
    rest = rest.slice(at + part.length);
  }
  return rest.endsWith(last);
}

function settleOutgoing(key, loaded, readAt) {
  const list = outgoing.get(key) || [];
  for (const sent of list) {
    if (sent.matched) continue;
    // Two screenshot-only messages have identical captions. Prefer the
    // receipt and never move a preview onto another sender's message.
    const hit = loaded.find(m => m.role === 'user' && !m.other && m.request && m.request === sent.request) ||
      loaded.find(m => m.role === 'user' && !m.other && !m.request && !sent.known.has(m.id) &&
        (m.at == null || m.at * 1000 >= sent.at - CLOCK_SLACK_MS) && sameText(m.text, sent.text, m.files));
    if (!hit) continue;
    sent.matched = hit.id;
    for (const other of list) other.known.add(hit.id);
    if (sent.preview && (hit.request || !hit.attachment_previews)) {
      if (!previews.has(key)) previews.set(key, new Map());
      previews.get(key).set(hit.id, sent.preview);
    }
  }
  // One the app rewrote never matches: it goes once the conversation has moved on without it.
  const passed = sent => sent.accepted && readAt - sent.accepted > 60_000 &&
    loaded.some(message => message.at * 1000 > sent.accepted);
  const left = list.filter(sent => sent.status === 'sending' || !(sent.matched || passed(sent)));
  if (left.length) outgoing.set(key, left);
  else outgoing.delete(key);
  return left.filter(sent => !sent.matched);
}

function addOutgoing(key, sent) {
  const list = outgoing.get(key) || [];
  if (!list.includes(sent)) outgoing.set(key, [...list, sent].slice(-MAX_OUTGOING));
}
function dropOutgoing(key, sent) {
  const left = (outgoing.get(key) || []).filter(other => other !== sent);
  if (left.length) outgoing.set(key, left);
  else outgoing.delete(key);
}

/* ---------- one message ---------- */
function formatChatTime(ms) {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return '';
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  const day = formatRecordDay(`${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
  return (day === 'Today' ? '' : day + ' · ') + formatTimeHHMM(ms / 1000);
}

const outcomes = {sending: 'Sending...', sent: 'Sent', queued: 'Queued', not_started: 'Saved · did not start'};

// Keep just a thumbnail in the bubble. Full-size data lives only in the open viewer.
function showPicture(slot, canvas, id, name) {
  canvas.className = 'chat-shot';
  canvas.style.width = Math.max(1, canvas.width / 2) + 'px';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Sent screenshot');
  const zoom = el('button', 'chat-shot-open');
  zoom.type = 'button';
  zoom.setAttribute('aria-label', 'Open ' + (name || 'screenshot'));
  zoom.appendChild(canvas);
  zoom.addEventListener('click', async () => {
    if (app.ui.obfuscate || zoom.hasAttribute('aria-busy')) return;
    zoom.setAttribute('aria-busy', 'true');
    const url = id && await readChatImage(id).catch(() => null);
    zoom.removeAttribute('aria-busy');
    if (zoom.isConnected && !app.ui.obfuscate && zoom.getClientRects().length) {
      H.openLightbox(url || canvas.toDataURL(), name || 'Screenshot', zoom);
    }
  });
  if (name) slot.prepend(zoom);
  else slot.replaceChildren(zoom);
}

// An old screenshot starts as the normal attachment mark. Read only those in
// view, in the same slot as the original file, never by matching caption text.
export function chatPictures(list) {
  const observer = new IntersectionObserver(entries => {
    for (const {target: slot, isIntersecting} of entries) {
      if (!isIntersecting || !list.contains(slot) || app.ui.obfuscate) continue;
      observer.unobserve(slot);
      const id = slot.dataset.pendingShot;
      if (!id) continue;
      delete slot.dataset.pendingShot;
      void load(slot, id);
    }
  });
  async function load(slot, id) {
    try {
      const url = await readChatImage(id);
      if (!url || app.ui.obfuscate || !list.contains(slot)) return;
      const image = new Image();
      image.src = url;
      await image.decode();
      if (!app.ui.obfuscate && list.contains(slot)) showPicture(slot, thumbnail(image), id, slot.dataset.fileName);
    } catch { /* The file may have expired. Leave its mark in place. */ }
  }
  return {
    sync() {
      observer.disconnect();
      if (!app.ui.obfuscate) for (const slot of list.querySelectorAll('[data-pending-shot]')) observer.observe(slot);
    },
    dispose() { observer.disconnect(); },
  };
}

function attachmentSlot(name, preview, id) {
  const slot = el('div', 'chat-attachment');
  if (name || !preview) {
    const chip = slot.appendChild(el('span', 'chat-attached-file'));
    chip.append(screenshotMark(name ? 'File attached' : 'Screenshot attached'), ' ' + (name || 'Screenshot'));
  }
  if (preview) {
    const canvas = preview.cloneNode();
    canvas.getContext('2d').drawImage(preview, 0, 0);
    showPicture(slot, canvas, id, name);
  } else if (id) {
    slot.dataset.pendingShot = id;
    if (name) slot.dataset.fileName = name;
  }
  return slot;
}

// Who wrote a message that reached this agent, when he did not.
function senderName({other, sender, text}) {
  if (!other) return '';
  if (String(text).startsWith('[Agents Map: automatic notice')) return 'Automatic notice';
  return 'From ' + (app.model?.allById.get(sender)?.name || (sender && !sender.startsWith('t3code:') ? sender : 'another agent'));
}

// `said` words the status; `answer`: his choice or answer stands out from what he only said.
// `other`: another agent wrote it to this one. It never looks like his own words.
export function messageNode({other = false, sender = '', role, text, at, status = '', said = outcomes[status], attached = false, attachment = '', attachments, attachment_previews: images, preview = null, answer = false, files = null, env = ''}) {
  const mine = role === 'user' && !other, node = el('div', 'chat-msg ' + (mine ? 'out' : other ? 'out from-agent' : 'in'));
  const bubble = node.appendChild(el('div', 'chat-bubble ' + (mine ? 'out' : 'in')));
  const fileMap = buildFileMap(files);
  if (mine) {
    const marks = attachments || (attachment || attached || preview ? [attachment] : []);
    if (marks.length) {
      const gallery = bubble.appendChild(el('div', 'chat-attachments'));
      marks.forEach((name, i) => gallery.appendChild(attachmentSlot(name, preview?.[i], images?.[i])));
    }
    const words = el('span', 'chat-text'), decided = answer && /^(?:Choice|Action|Answer): [^\n]*/.exec(text)?.[0];
    if (decided) words.append(el('strong', '', decided));
    appendTextWithFiles(words, decided ? text.slice(decided.length) : text, fileMap, true);
    if (words.hasChildNodes() && words.textContent) bubble.append(words);
  } else bubble.append(el('div', 'chat-md'));
  if (!mine) bubble.lastChild.append(renderMarkdown(text, 0, fileMap, env));
  if (status) node.dataset.status = status;
  const meta = [formatChatTime(at), senderName({other, sender, text}), said].filter(Boolean).join(' · ');
  if (meta) node.append(el('div', 'chat-meta', meta));
  return node;
}

const STEERABLE_T3_CLIS = new Set(['claudeCode', 'claudeAgent', 'codexExec', 'codex', 'openCode', 'opencode', 'pi', 'muse']);

export function isSteerableT3(agent) {
  if (!agent || agent.host !== 't3code' || typeof agent.cli !== 'string') return false;
  return STEERABLE_T3_CLIS.has(agent.cli.split('_')[0]);
}

export function progressExtraText(progress) {
  if (!progress) return '';
  const parts = [];
  if (Number.isInteger(progress.changed_files) && progress.changed_files > 0) {
    parts.push(progress.changed_files === 1 ? '1 file' : `${progress.changed_files} files`);
  }
  if (progress.pending_plan && progress.pending_plan !== progress.step) parts.push(progress.pending_plan);
  return parts.join(' · ');
}

// Chrome clips a textarea placeholder without drawing its CSS ellipsis. Keep the full accessible label.
export function composerPlaceholder(input, initial = '') {
  let full = initial, width = 0, font = '';
  function fit() {
    let text = full;
    if (width) {
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.font = font;
      if (ctx.measureText(text).width > width - 2) {
        const chars = Array.from(text);
        let low = 0, high = chars.length;
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          if (ctx.measureText(chars.slice(0, mid).join('') + '…').width <= width - 2) low = mid;
          else high = mid - 1;
        }
        text = chars.slice(0, low).join('').trimEnd() + '…';
      }
    }
    if (input.placeholder !== text) input.placeholder = text;
  }
  new ResizeObserver(([entry]) => {
    const next = getComputedStyle(input).font;
    if (width === entry.contentRect.width && font === next) return;
    width = entry.contentRect.width;
    font = next;
    fit();
  }).observe(input);
  fit();
  return text => { if (full !== text) { full = text; fit(); } };
}

/* ---------- the pane ---------- */
// The pane of this agent, made anew only for another agent or T3 Code environment: a refresh never disturbs it.
export function mountChat(agent, mount = focusSession) {
  const key = H.composerKey(agent);
  if (mount.current?.key !== key && mount.current?.node.dataset.agentId === agent.id) mount.current.moved(agent);
  const pane = mount.use(destination(agent), () => createPane(agent, key));
  pane.sync(agent);
  return pane;
}

export function unmountChat() { focusSession.release(); }

function createPane(agent, key) {
  const env = t3Env(agent);
  const state = H.pendingSends.get(key) || {draft: H.composerDrafts.get(key) || ''};
  state.keepFailed = true;
  let cur = agent, disposed = false;
  let loaded = [], earlier = null, readAt = 0, problem = '', loading = null, wantNewest = false, wantOlder = false, hotUntil = 0;
  let newest = null;   // the newest page, held back while older messages that it does not join are being read
  let progress = null, stopping = null;   // live step & Stop state; cleared on close, obfuscate, or turn end
  const promoting = new Map();            // request id -> {busy, notice}
  let seenRun = null, seenFacts = '', stick = true;
  const drawn = new Map();   // message id -> {signature, node}

  const node = el('div', 'fs-detail fs-card fs-chat');
  node.tabIndex = -1;
  node.dataset.agentId = agent.id;
  const log = node.appendChild(el('div', 'chat-log'));
  log.setAttribute('role', 'log');
  log.setAttribute('aria-label', 'Conversation');
  log.tabIndex = 0;
  const older = log.appendChild(el('button', 'chat-older', 'Load older'));
  older.type = 'button';
  const list = log.appendChild(el('div', 'chat-list'));
  const pictures = chatPictures(list);
  const note = log.appendChild(el('div', 'chat-note'));
  note.setAttribute('role', 'status');
  const noteText = note.appendChild(el('span'));
  const retry = note.appendChild(el('button', 'chat-retry', 'Retry'));
  retry.type = 'button';

  const progMsg = el('div', 'chat-progress');
  const progBubble = progMsg.appendChild(el('div', 'chat-bubble in-redacted chat-progress-bar'));
  progBubble.setAttribute('role', 'status');
  const progDot = progBubble.appendChild(el('span', 'chat-progress-dot'));
  progDot.setAttribute('aria-hidden', 'true');
  const progBody = progBubble.appendChild(el('span', 'chat-progress-body'));
  const progStep = progBody.appendChild(el('span', 'chat-progress-step'));
  const progExtra = progBody.appendChild(el('span', 'chat-progress-extra'));
  const progStop = progBubble.appendChild(el('button', 'chat-stop', 'Stop turn'));
  progStop.type = 'button';
  progStop.dataset.tierControl = 'chat-stop';
  const progNotice = progMsg.appendChild(el('div', 'chat-meta chat-progress-notice'));
  progNotice.setAttribute('role', 'status');
  const newReplyBtn = node.appendChild(el('button', 'chat-new-reply-btn', 'New reply ↓'));
  newReplyBtn.type = 'button';
  newReplyBtn.hidden = true;
  newReplyBtn.dataset.noGuard = 'true';
  newReplyBtn.dataset.tierControl = 'chat-new-reply';

  const activeTurnId = () => progress?.active_turn_id || (cur.host === 'minibrain-agent' ? cur.active_turn_id : '') || progress?.turn_id || '';
  const canStopActive = () => {
    const turnId = activeTurnId();
    if (!turnId) return false;
    if (progress?.can_stop === true) return true;
    return cur.host === 'minibrain-agent' && !!cur.active_turn_id && UUID_RE.test(turnId) &&
      app.graph?.minibrain_agent?.connected === true && app.graph?.send_hosts?.['minibrain-agent'] === true;
  };

  async function requestStop() {
    if (disposed || app.ui.obfuscate || app.graph?.demo || stopping?.busy) return;
    const turnId = activeTurnId();
    if (!turnId || !canStopActive()) return;
    const reqId = H.requestId();
    stopping = {turnId, busy: true, notice: '', settledTurn: null};
    draw();
    let res;
    try { res = await stopAgent(cur.id, {env, turnId, requestId: reqId}); }
    catch (error) { res = {ok: false, status: 'error', reason: error.data?.reason || error.data?.error || (error.status === 0 ? 'app_unavailable' : 'outcome_unknown')}; }
    if (disposed || app.ui.obfuscate) return;
    if (res?.ok) {
      stopping = {turnId, busy: false, notice: 'Stopping...', settledTurn: null};
      hotUntil = Date.now() + HOT_MS;
      draw();
      load();
      setTimeout(refresh, 400);
    } else {
      const code = res?.reason || res?.status;
      stopping = {turnId, busy: false, notice: stopNotice(code, cur.host) || 'Could not stop', settledTurn: null};
      draw();
      load();
    }
  }
  progStop.addEventListener('click', requestStop);

  async function requestPromote(sent) {
    const reqId = sent.request;
    if (disposed || app.ui.obfuscate || app.graph?.demo || !reqId || promoting.get(reqId)?.busy) return;
    promoting.set(reqId, {busy: true, notice: ''});
    draw();
    let res;
    try { res = await promoteSend(cur.id, {env, requestId: reqId, turnId: progress?.turn_id || null}); }
    catch (error) { res = {ok: false, status: 'error', reason: error.data?.reason || error.data?.error || (error.status === 0 ? 'app_unavailable' : 'outcome_unknown')}; }
    if (disposed || app.ui.obfuscate) return;
    if (res?.ok) {
      promoting.delete(reqId);
      sent.status = 'sent';
      deliveryChanged(key);
      void updateSentStatus(reqId, 'sent');
      hotUntil = Date.now() + HOT_MS;
      draw();
      load();
      setTimeout(refresh, 400);
    } else {
      const code = res?.reason || res?.status;
      promoting.set(reqId, {busy: false, notice: promoteNotice(code, cur.host) || 'Cannot send now'});
      draw();
      if (['not_queued', 'not_running', 'turn_changed'].includes(code)) load();
    }
  }

  const wait = node.appendChild(el('div', 'chat-wait'));
  const waitText = wait.appendChild(el('span'));
  const waitOpen = wait.appendChild(el('a', 'chat-wait-open', 'Open ↗'));

  const form = node.appendChild(el('form', 'chat-foot'));
  const row = el('div', 'chat-input-row'), input = row.appendChild(el('textarea', 'chat-in'));
  keepsField(input);
  const setPlaceholder = composerPlaceholder(input);
  input.rows = 1;
  const send = row.appendChild(el('button', 'chat-send', 'Send'));
  send.type = 'submit';
  const hostOpen = openInHostLink(agent), followUp = el('a');
  const status = el('div', 'chat-status'), notice = status.appendChild(el('span', 'send-notice'));
  notice.setAttribute('role', 'status');
  const check = status.appendChild(el('button', 'chat-check', 'Check status'));
  check.type = 'button';
  const failOpen = status.appendChild(el('a', 'chat-open'));
  const stopped = H.stoppedNote();
  const attachment = screenshotControl(input, state, {
    enabled: () => canSendAgent(cur), locked: () => H.deliveryLocked(state),
    change: () => { if (canSendAgent(cur)) drawControls(); deliveryChanged(key); },
    scope: () => sameTarget(cur) && screenshotScope(cur),
    onPaste: () => H.stageScreenshot(key, state, screenshotScope(H.liveAgent(cur))),
    onEdit: () => H.forgetOutcome(key, state),
    allowFiles: true, dropTarget: form,
  });
  if (attachment.button) row.insertBefore(attachment.button, send);
  row.insertBefore(hostOpen, send);
  form.append(stopped, attachment.box, row, status);

  const readable = () => !disposed && !app.ui.obfuscate && !app.graph?.demo && !cur.brain;
  let atEnd = true, lastTop = 0, autoScroll = false, prevHeight = 0;
  const nearBottom = () => nearConversationEnd(log);
  const followingEnd = () => {
    if (!log.clientHeight) return atEnd;
    if (autoScroll || nearBottom()) return true;
    return atEnd && Math.abs(log.scrollTop - lastTop) <= 2;
  };
  const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  let knownIncomingIds = null;
  const hideNewReply = () => { newReplyBtn.hidden = true; };
  const toBottom = (smooth = false) => {
    hideNewReply();
    atEnd = true;
    if (smooth && !reducedMotion()) {
      autoScroll = true;
      log.scrollTo({top: log.scrollHeight, behavior: 'smooth'});
    } else {
      autoScroll = false;
      log.scrollTop = log.scrollHeight;
    }
    lastTop = log.scrollTop;
  };
  newReplyBtn.addEventListener('click', () => {
    if (newest) showNewest();
    else toBottom(true);
    look();
  });
  const cancelAutoScroll = () => { autoScroll = false; };
  for (const type of ['wheel', 'pointerdown', 'touchstart', 'keydown']) {
    log.addEventListener(type, cancelAutoScroll, {passive: true});
  }
  // A resized window or growing content keeps the end of the conversation in view, if that is where it was.
  log.addEventListener('scroll', () => {
    if (!log.clientHeight) return;
    lastTop = log.scrollTop;
    const near = nearBottom();
    if (autoScroll) {
      if (near) { autoScroll = false; atEnd = true; hideNewReply(); }
    } else {
      atEnd = near;
      if (atEnd) hideNewReply();
    }
    if (atEnd && newest) showNewest();
    look();
  });
  const resized = new ResizeObserver(() => {
    const h = log.clientHeight;
    const wasHidden = !prevHeight;
    prevHeight = h;
    if (!h || !activity.visible()) return;
    if (wasHidden ? atEnd : followingEnd()) toBottom();
    look();
  });
  resized.observe(log);
  resized.observe(list);

  /* ----- reading ----- */
  // The newest page, or the one before those shown. One request at a time; what is asked for meanwhile follows it.
  async function load(olderPage = false) {
    activity.stop();
    if (!readable() || !activity.visible() || (olderPage && earlier === null)) return;
    if (olderPage) older.disabled = true;
    if (loading) {
      if (olderPage) wantOlder = true;
      else wantNewest = true;
      return;
    }
    const ctrl = loading = new AbortController(), before = olderPage ? earlier : null, news = talks();
    let page;
    try { page = await queuedRead(cur, {env, limit: PAGE, before, signal: ctrl.signal}); }
    catch (error) { page = {ok: false, error: error.data?.error || (error.status === 0 ? 'server' : 'unavailable')}; }
    if (loading !== ctrl) return;   // closed or masked meanwhile: whatever came back is not shown
    loading = null;
    if (olderPage) older.disabled = false;
    if (!readable()) { wipe(); return; }
    const from = log.scrollHeight - log.scrollTop;
    if (page?.ok) {
      problem = '';
      if (before === null) {
        mergeNewest(page);
        progress = page.progress || null;
        const curTurn = activeTurnId();
        if (stopping && !stopping.busy) {
          if (stopping.notice === 'Stopping...') {
            if (!curTurn || curTurn !== stopping.turnId) stopping = null;
          } else if (stopping.settledTurn === null) {
            stopping.settledTurn = curTurn;
          } else if (curTurn && curTurn !== stopping.settledTurn) {
            stopping = null;
          }
        }
      } else {
        const have = new Set(loaded.map(message => message.id));
        loaded = [...page.messages.filter(message => !have.has(message.id)), ...loaded];
        earlier = page.earlier ?? null;
      }
      readAt = Date.now();
    } else problem = page?.error || 'unavailable';
    draw();
    if (page?.ok && before === null) {
      listed = news;
      sessionReply(key, latestReply(page.messages)?.at);
      deliveryChanged(key);
    }
    look();
    if (before !== null) {
      log.scrollTop = log.scrollHeight - from;   // what was being read stays where it was
      autoScroll = false;
      atEnd = nearBottom();
      lastTop = log.scrollTop;
    }
    if (wantOlder) {
      wantOlder = older.disabled = false;
      load(true);
    } else if (wantNewest) {
      wantNewest = false;
      load();
    } else activity.schedule();
  }

  let listed = [];
  const latestReply = rows => rows.findLast(m => m.role === 'assistant' && !m.writing && m.placed !== 'unplaced' && m.at);
  function pause() {
    loading?.abort();
    loading = null;
    wantNewest = wantOlder = older.disabled = false;
  }
  const activity = readActivity(node, {
    load, pause,
    poll: () => readable() && ((cur.run === 'running' && app.ui.live) || Date.now() < hotUntil),
    candidate() {
      if (newest || problem) return null;
      const reply = latestReply(loaded);
      return reply && {at: reply.at, node: drawn.get(reply.id)?.node};
    },
    seen(reply, full) {
      sessionReply(key, reply.at, true);
      // Only the foreground full transcript can acknowledge multiple inbox threads.
      if (!full || !nearBottom()) return;
      const edge = log.getBoundingClientRect();
      const from = loaded.find(m => {
        if (m.role !== 'assistant' || m.writing || m.placed === 'unplaced' || !m.at) return false;
        const box = drawn.get(m.id)?.node.getBoundingClientRect();
        return box && box.bottom > edge.top && box.top < edge.bottom;
      })?.at;
      for (const t of listed) {
        if (t.agent === cur.id && (t.env || '') === env && t.replied >= from && t.replied <= reply.at) H.sawTalk(t, t.replied, t.topic_id || '');
      }
    },
  });
  const look = activity.look;

  // Older pages stay as long as the newest one still joins them, and otherwise until the end is in view again.
  function mergeNewest(page) {
    const ids = new Set(page.messages.map(message => message.id)), joint = loaded.findIndex(message => ids.has(message.id));
    newest = null;
    if (joint > 0) loaded = [...loaded.slice(0, joint), ...page.messages];
    else if (joint < 0 && loaded.length && !stick && !followingEnd()) newest = page;
    else {
      loaded = page.messages;
      earlier = page.earlier ?? null;
    }
  }

  function showNewest() {
    loaded = newest.messages;
    earlier = newest.earlier ?? null;
    newest = null;
    stick = true;
    draw();
  }

  function wipe() {
    pause();
    activity.stop();
    loaded = [];
    earlier = newest = null;
    progress = stopping = null;
    promoting.clear();
    problem = '';
    drawn.clear();
    syncOpenInHostLink(hostOpen, cur);
    draw();
  }

  /* ----- drawing ----- */
  function draw() {
    if (disposed) return;
    const masked = !!app.ui.obfuscate, bottom = stick || followingEnd();
    const waiting = masked ? [] : settleOutgoing(key, loaded, readAt);
    const shots = previews.get(key);
    const nodes = [];
    if (!masked) {
      for (const message of loaded) {
        const preview = shots?.get(message.id) || null;
        const signature = JSON.stringify([message.role, stableMessageText(message.text, message.files), message.at,
          message.screenshot === true, message.attachment || '', message.attachments, message.attachment_previews, stableMessageFiles(message.files), !!preview, senderName(message)]);
        let held = drawn.get(message.id);
        if (held?.signature !== signature) {
          held = {signature, node: messageNode({role: message.role, other: message.other, sender: message.sender, text: message.text, env: t3Env(cur),
            at: message.at == null ? NaN : message.at * 1000, attached: message.screenshot === true,
            attachment: message.attachment || '', attachments: message.attachments, attachment_previews: message.attachment_previews, files: message.files || null, preview})};
          held.node.dataset.messageId = message.id;
          drawn.set(message.id, held);
        }
        nodes.push(held.node);
      }
      for (const sent of waiting) {
        const promo = sent.request ? promoting.get(sent.request) : null;
        const canPromote = !masked && !app.graph?.demo && cur.host === 't3code' && cur.run === 'running' &&
          sent.status === 'queued' && !!sent.request && canSendAgent(cur) && isSteerableT3(cur);
        const sig = JSON.stringify([sent.status, canPromote, !!promo?.busy, promo?.notice || '']);
        if (sent.node?.dataset.sig !== sig) {
          sent.node = messageNode({role: 'user', ...sent});
          sent.node.dataset.sig = sig;
          if (canPromote || promo?.notice) {
            const meta = sent.node.querySelector('.chat-meta') || sent.node.appendChild(el('div', 'chat-meta'));
            if (canPromote) {
              const btn = meta.appendChild(el('button', 'fs-text-btn chat-promote', promo?.busy ? 'Sending now...' : 'Send now'));
              btn.type = 'button';
              btn.disabled = !!promo?.busy;
              btn.dataset.tierControl = 'chat-promote:' + sent.request;
              btn.addEventListener('click', () => requestPromote(sent));
            }
            if (promo?.notice) meta.append(el('span', 'chat-promote-notice', noticeText(promo.notice, masked)));
          }
        }
        nodes.push(sent.node);
      }
      const running = cur.run === 'running' && readable();
      if (!running) {
        progress = null;
        if (stopping && !stopping.busy && (!stopping.notice || stopping.notice === 'Stopping...')) stopping = null;
      }
      const showStopNotice = !masked && !app.graph?.demo && !!stopping?.notice && !(stopping.busy && stopping.notice === 'Stopping...');
      if (running || showStopNotice) {
        progMsg.classList.toggle('chat-msg', running);
        progMsg.classList.toggle('in', running);
        progMsg.classList.toggle('chat-typing', running);
        progBubble.hidden = !running;
        if (running) {
          const curTurn = activeTurnId();
          const isStopping = !!stopping?.busy || (stopping?.notice === 'Stopping...' && stopping.turnId === curTurn);
          const canStop = !masked && !app.graph?.demo && canStopActive();
          progStep.textContent = isStopping && !canStop ? 'Stopping...' : (progress?.step || 'Working...');
          const extra = isStopping && !canStop ? '' : progressExtraText(progress);
          progExtra.textContent = extra;
          progExtra.hidden = !extra;
          progStop.hidden = !canStop;
          progStop.disabled = isStopping;
          progStop.textContent = isStopping ? 'Stopping...' : 'Stop turn';
        }
        progNotice.textContent = showStopNotice && !(running && stopping.notice === 'Stopping...') ? noticeText(stopping.notice, masked) : '';
        progNotice.hidden = !progNotice.textContent;
        nodes.push(progMsg);
      }
    }
    placeFollowUp(followUp, cur, nodes.findLast(made => made.matches('.chat-msg.out:not(.from-agent)')));
    // Only what changed moves, so selected text and scrolling survive a poll.
    let next = list.firstChild;
    for (const wanted of nodes) {
      if (wanted === next) next = next.nextSibling;
      else list.insertBefore(wanted, next);
    }
    while (next) {
      const gone = next;
      next = next.nextSibling;
      gone.remove();
    }
    pictures.sync();
    older.hidden = masked || earlier === null;
    noteText.textContent = masked ? 'Messages hidden'
      : problem ? sendNotice(problem, cur.host) || 'Conversation unavailable'
      : !nodes.length && (readAt || !readable()) ? 'No messages yet' : '';
    note.classList.toggle('chat-empty', !nodes.length);
    note.hidden = !noteText.textContent;
    retry.hidden = masked || !problem;
    log.setAttribute('aria-busy', String(!!loading && !readAt));
    const currentIncoming = new Set(loaded.filter(m => m.role !== 'user' && !m.writing).map(m => m.id));
    let newIncomingArrived = !!newest;
    if (knownIncomingIds !== null) {
      for (const id of currentIncoming) if (!knownIncomingIds.has(id)) { newIncomingArrived = true; break; }
    }
    if (readAt) knownIncomingIds = currentIncoming;
    if (bottom) toBottom();
    else if (newIncomingArrived && !masked) newReplyBtn.hidden = false;
    if (log.clientHeight) stick = false;
  }

  function autosize() {
    if (!node.isConnected || !node.getClientRects().length) return;
    const bottom = followingEnd();
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight + 2, 140) + 'px';
    if (bottom) toBottom();
  }

  function drawControls() {
    if (disposed) return;
    const keepEnd = followingEnd();
    const canSend = canSendAgent(cur), sending = !!state.sent, href = app.ui.obfuscate ? null : agentLink(cur);
    const hadFocus = !canSend && form.contains(document.activeElement);
    form.hidden = !canSend;
    if (hadFocus) node.focus({preventScroll: true});
    const waiting = cur.run === 'waiting' && !app.ui.obfuscate;
    wait.hidden = !waiting;
    if (waiting) {
      const said = stateText(cur);
      waitText.textContent = said ? said[0].toUpperCase() + said.slice(1) : 'Waiting in ' + hostName(cur);
      waitOpen.hidden = !href;
      if (href) waitOpen.href = href;
    }
    // While its bubble says it is on its way, the words are there and not in the field.
    const words = sending || app.ui.obfuscate ? '' : state.draft || '';
    if (input.value !== words) input.value = words;
    setPlaceholder('Message ' + cur.name + '...');
    input.setAttribute('aria-label', 'Message ' + cur.name);
    input.readOnly = H.deliveryLocked(state);
    send.textContent = H.syncStopped(stopped, state, canSend ? cur : null) ? 'Send & resume' : 'Send';
    send.hidden = !!state.uncertain;
    send.disabled = !sendable();
    syncOpenInHostLink(hostOpen, cur);
    attachment.draw();
    if (sending) attachment.box.hidden = true;
    check.hidden = !H.canCheck(state);
    check.disabled = !!state.busy;
    failOpen.hidden = !href || !(state.failed || state.uncertain);
    if (href) failOpen.href = href;
    failOpen.textContent = 'Open ' + cur.name + ' ↗';
    notice.textContent = tooLong() ? 'Over 8192 bytes' : sending ? '' : noticeText(state.notice, app.ui.obfuscate);
    status.hidden = !notice.textContent && check.hidden && failOpen.hidden;
    autosize();
    if (keepEnd && log.clientHeight) toBottom();
  }

  const tooLong = () => messageTooLong(input.value, cur.host);
  const sendable = () => canSendAgent(cur) && !state.busy && !state.request && !state.screenshotPending && !tooLong() &&
    !!(input.value.trim() || state.attachments);

  function sync(next) {
    cur = next;
    if (!state.request && !state.sent) H.keepDraftFiles(key, state, screenshotScope(cur));
    if (!state.request && !state.busy && !H.targetFits(state, cur)) state.target = null;
    drawControls();
    const facts = JSON.stringify([cur.last, cur.replies?.at(-1), cur.state_at]);
    const prevRun = seenRun, moved = cur.run !== prevRun, changed = moved || facts !== seenFacts;
    seenRun = cur.run;
    seenFacts = facts;
    if (prevRun !== null && prevRun !== 'running' && cur.run === 'running' &&
        stopping && !stopping.busy && stopping.notice !== 'Stopping...') {
      stopping = null;
    }
    if (moved || (changed && !activity.scheduled)) {
      draw();
      load();
    } else if (!activity.scheduled && !loading) activity.schedule();
  }

  /* ----- sending ----- */
  function render() {
    drawControls();
    draw();
  }

  // Told in the pane; when that is closed by now, on the bar.
  function tellProblem(to) {
    if (state.render || app.ui.obfuscate || state.obfuscated) return;
    const said = state.failed || state.uncertain ? state.notice : H.isStopped(state, to) ? 'Thread is stopped; message not sent' : '';
    const href = agentLink(to);
    if (said) flash(to.name + ': ' + said, href ? {label: 'Open ' + to.name + ' ↗', href} : null, 15000, {sensitive: true});
  }

  function returnDraft(sent) {
    dropOutgoing(key, sent);
    state.sent = null;
    state.render?.();
  }

  async function accept(result) {
    const masked = app.ui.obfuscate || state.obfuscated, request = H.clearAcceptedSend(key, state);
    state.busy = false;
    state.sent = null;
    if (!request) return;
    if (!masked) {
      Object.assign(request.sent, {request: request.id, status: sentStatus(result), accepted: Date.now()});
      addOutgoing(key, request.sent);
      void recordSent({
        id: request.id, name: request.name, target: sentTarget(request.target, cur), text: request.text,
        status: sentStatus(result), context: request.context, at: request.sent.at, attached: request.sent.attached,
        attachments: request.sent.attachments,
      });
      if (isSavedNotStarted(result) || result.recorded === false) {
        const href = agentLink(cur);
        flash(acceptedText(result, request.name, cur.host), href ? {label: 'Open ' + request.name + ' ↗', href} : null, 15000, {sensitive: true});
      }
    }
    state.render?.();
    for (const pane of controllers('session')) if (pane.key === key) pane.watch();
    setTimeout(refresh, 400);
  }

  input.addEventListener('input', () => {
    state.obfuscated = false;
    state.draft = input.value;
    if (input.value) H.composerDrafts.set(key, input.value);
    else H.composerDrafts.delete(key);
    H.forgetOutcome(key, state);
    deliveryChanged(key);
    if (stopping && !stopping.busy && cur.run !== 'running') { stopping = null; draw(); }
    drawControls();
  });
  input.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    // A held Enter that opened this chat must not send its saved draft.
    if (e.repeat || state.uncertain) return;
    form.requestSubmit();
  });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (!sendable() || !activity.visible()) return;
    if (!sameTarget(cur)) {
      flash(sendNotice('target_changed', cur.host) || 'Session changed');
      void refresh();
      return;
    }
    if (stopping && !stopping.busy) stopping = null;
    const to = cur, words = input.value, image = state.attachments, warned = H.stoppedShown(stopped);
    const sent = {text: words, at: Date.now(), status: 'sending', ...attachmentMarks(image),
      known: new Set(loaded.map(message => message.id))};
    Object.assign(state, {busy: true, obfuscated: false, draft: words, sent});
    H.pendingSends.set(key, state);
    deliveryChanged(key);
    addOutgoing(key, sent);
    stick = true;
    render();
    const ready = await H.freshTarget(state, () => H.liveAgent(to), target => H.resolveDelivery(state, target),
      () => canSendAgent(to) && !state.obfuscated && sameTarget(to), warned);
    H.dropMovedScreenshot(key, state, to.id);
    if (!ready || state.obfuscated || !sameTarget(to) || !H.targetFits(state, to) || !canSendAgent(to) || state.attachments !== image) {
      state.busy = false;
      const masked = app.ui.obfuscate || state.obfuscated;
      if (masked) H.releasePending(key, state);
      else if (!state.failed && canSendAgent(to) && !H.isStopped(state, to)) {
        Object.assign(state, {failed: true, notice: state.notice || 'Could not send'});
      }
      returnDraft(sent);
      tellProblem(to);
      return;
    }
    state.request = {id: H.requestId(), epoch: state.target.app_epoch, target: state.target, name: to.name, text: words,
      context: 'Map', allowResume: warned, sent, record: {kind: 'chat', name: to.name, words}};
    sent.request = state.request.id;
    await H.submitDelivery(key, state, words, accept, undefined, image);
    H.dropMovedScreenshot(key, state, to.id);
    if (state.sent === sent) {   // not taken, or nobody knows
      returnDraft(sent);
      for (const pane of controllers('session')) if (pane.key === key) pane.watch();
      tellProblem(to);
    }
  });
  check.addEventListener('click', () => {
    if (canSendAgent(cur)) H.checkDelivery(key, state, accept, 'Delivery uncertain; check ' + hostName(cur))
      .then(() => H.dropMovedScreenshot(key, state, cur.id));
  });
  older.addEventListener('click', () => load(true));
  retry.addEventListener('click', () => load());

  const detach = H.attachDeliveryView(key, state, render);
  if (canSendAgent(cur) && !state.request && !state.busy && !state.resolving && !state.target) {
    // Looks ahead, so a stopped thread is told before anything is sent.
    state.resolving = H.resolveDelivery(state, cur, true).finally(() => { state.resolving = null; state.render?.(); });
  }

  return {
    kind: 'session', key, node, sync, draw, wipe,
    pending: () => !!state.busy || !!state.request || !!state.uncertain ||
      (outgoing.get(key) || []).some(sent => sent.status === 'queued' && !sent.matched),
    holdsReload: () => !atEnd,
    // A new T3 Code environment can reuse the thread ID. Never attach the old file there.
    moved(next) { if (!state.request && !state.sent) H.keepDraftFiles(key, state, screenshotScope(next)); },
    // Something was sent: its reply can come before the map says that the agent runs.
    watch() {
      hotUntil = Date.now() + HOT_MS;
      load();
    },
    // A message to read, with older pages read until it is there. Without it the end of the conversation stays in view.
    async reveal(id, offset = null) {
      // A reload can resume on an older page. Only an explicit jump takes focus.
      if (offset === null) node.focus({preventScroll: true});
      for (let pages = 0; !disposed && pages < 12; pages++) {
        if (offset !== null && !activity.visible()) return;
        const wanted = list.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
        if (wanted) {
          atEnd = false;
          autoScroll = false;
          if (offset === null) wanted.scrollIntoView({block: 'start'});
          else log.scrollTop += wanted.getBoundingClientRect().top - log.getBoundingClientRect().top - offset;
          lastTop = log.scrollTop;
          return;
        }
        if (readAt && earlier === null) return;
        await (loading ? new Promise(done => setTimeout(done, 100)) : load(!!readAt));
        if (problem) return;
      }
    },
    // Once the pane is on the page, where its field can be measured.
    shown() {
      activity.sync();
      autosize();
      if (atEnd && log.clientHeight) toBottom();
      prevHeight = log.clientHeight;
      look();
    },
    focus() {
      if (form.hidden) node.focus({preventScroll: true});
      else input.focus({preventScroll: true});
    },
    atEnd: followingEnd,
    toBottom() { if (log.clientHeight) toBottom(false); else atEnd = true; },
    syncScroll() {
      autoScroll = false;
      if (!log.clientHeight) return;
      atEnd = nearBottom();
      lastTop = log.scrollTop;
    },
    dispose() {
      disposed = true;
      detach();
      resized.disconnect();
      pictures.dispose();
      activity.dispose();
      loaded = [];
      newest = null;
      progress = stopping = null;
      promoting.clear();
      drawn.clear();
      list.replaceChildren();
    },
  };
}
