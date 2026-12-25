import {endWhenStuck, fetchGraph, ackItems, resolveSend, submitSend, receiptSend} from '/static/server.js';
import {projectCollections, ackPayload, replyLine, setSnooze} from '/static/attention.js';
import {appendLinkedText, applyTextSize, namesakePlaces, t3ThreadLink, textSize, TEXT_SIZE_KEY, workspaceHref} from '/static/util.js';
import {acceptedText, isSavedNotStarted, noticeText, sendNotice, sentStatus} from '/static/delivery.js';
import {attachSent, recordSent} from '/static/sent.js';
import {clearScreenshot, screenshotControl} from '/static/screenshot.js';
import {hasWritten, holdsReload, holdsWritten, unsent} from '/static/reload.js';

const $ = id => document.getElementById(id);
const refusal = (result, host) => sendNotice(result?.reason?.code, host) || sendNotice(result?.status, host);
const widths = ['390', '768', '1366'];
const labels = {
  pass: '✓ Works', polished: '✦ Polished', fail: '✕ Failed', 'dead-end': '⊘ Dead end',
  blocked: '⏸ Blocked', differs: '≠ Differs', walked: 'Walked',
  'built, not walked': 'Built, not walked', 'not known': 'Not known', 'not built': 'Not built'
};
const statusLabel = state => labels[state] ?? ({checked: 'Checked', 'not-applicable': 'Not applicable', 'not-tested': 'Not tested'}[state] || 'Walked');
const statusPill = state => pill(statusLabel(state), state);
const scoped = node => node != null && Object.hasOwn(node, 'walks');
const latestFor = (step, width, node) => step?.walks.find(w => applies(w, width) && (!scoped(node) || w.id === node.walks?.[width]));
const polishFor = (step, node) => scoped(node) ? latestFor(step, device, node)?.polish?.[device] : step.polish?.[device];
const structuralState = {yes: 'built, not walked', no: 'not built', unknown: 'not known'};
function displayState(step, node) {
  if (step.kind === 'dead-end') return step.state;
  if (!scoped(node) && step.state !== 'pass') return step.state;
  const current = latestFor(step, device, node)?.result;
  if (!current) {
    if (scoped(node) && !Object.keys(node.walks).length) return structuralState[step.built] ?? 'not known';
    return 'not-tested';
  }
  return current === 'pass' && polishFor(step, node)?.result === 'polished' ? 'polished' : current;
}
const otherIssues = (step, node) => scoped(node) ? [] : devices.filter(b => b.dataset.width !== device)
  .map(b => [b.textContent, latestFor(step, b.dataset.width)?.result])
  .filter(([, state]) => isProblem(state));
function tileStatus(host, step, node) {
  host.append(statusPill(displayState(step, node)));
  const current = latestFor(step, device, node)?.result;
  if (!isProblem(current) && otherIssues(step, node).length) host.append(el('span', 'j-meta', 'Other devices'));
  if ((scoped(node) || step.state === 'pass') && current === 'pass' && polishFor(step, node)?.result === 'needs-work') {
    host.append(pill('Needs polish', 'needs-work'));
  }
}
const api = '/api/journeys';
const query = new URLSearchParams(location.search).get('map');
const token = document.querySelector('meta[name=agents-map-token]').content;
const host = window.frameElement;
const obscureKey = 'agents-map.obfuscate.v1';
const brandName = document.querySelector('meta[name=agents-map-brand]')?.content || '';
let obfuscated = false, storageReadable = true;
function readObfuscate() {
  try { return localStorage.getItem(obscureKey) === 'true'; }
  catch { storageReadable = false; return false; }
}
function applyObfuscation(next) {
  obfuscated = next;
  document.documentElement.toggleAttribute('data-obfuscate', obfuscated);
  const mark = $('bar-brand');
  if (mark) mark.hidden = obfuscated;
  const label = !obfuscated && brandName ? 'Journeys · ' + brandName : 'Journeys';
  document.title = doc?.title ? doc.title + ' · ' + label : label;
}
const visible = () => !document.hidden && (!host || host.dataset.active === 'true');
const agentsLink = $('show-agents'), journeysLink = $('show-journeys');
function syncAppBar() {
  applyTextSize(textSize());
  agentsLink.href = host?.dataset.agentsUrl || '/';
  journeysLink.href = host?.dataset.journeysUrl || '/journeys' + location.search;
}
syncAppBar();
for (const link of [agentsLink, journeysLink]) link.addEventListener('click', e => {
  if (!host || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  if (link === agentsLink) host.dispatchEvent(new Event('show-agents'));
});
if (host) document.addEventListener('keydown', e => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.isComposing || !/^[1-9]$/.test(e.key)) return;
  e.preventDefault();
  if (e.repeat) return;
  host.dispatchEvent(new CustomEvent('show-agents', {detail: {viewIndex: +e.key - 1}}));
});
const drafts = new Map();
let doc, raw, journeyTag, audience, selected, imageKey, notice = '', refreshing = false, refreshAgain = false;
let panelMode = 'detail', panelAnchor, evidenceOpen = false;

function theme() {
  try {
    const value = JSON.parse(localStorage.getItem('agents-map.theme.v1'));
    if (value === 'light' || value === 'dark') document.documentElement.dataset.theme = value;
    else delete document.documentElement.dataset.theme;
  } catch { delete document.documentElement.dataset.theme; }
}
theme();
applyObfuscation(readObfuscate() || !!host?.ownerDocument?.documentElement?.hasAttribute('data-obfuscate'));
addEventListener('storage', event => {
  theme();
  if (event.key === TEXT_SIZE_KEY || event.key === null) applyTextSize(textSize());
});

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function button(label, click, hint = label, cls) {
  const n = el('button', cls, label);
  n.type = 'button'; n.title = hint; n.setAttribute('aria-label', hint);
  n.onclick = click;
  return n;
}
function pill(label, status) {
  const n = el('span', 'j-pill', label);
  if (status) n.dataset.state = status;
  return n;
}
function body(text) { return el('p', 'j-body', text); }
function addBody(node, text) { if (text) node.append(body(text)); }
const routeChoices = new Map();
let journeys = new Map(), steps = new Map(), device = widths[0], original = false, previewRequest, exactImage;
const devices = [...$('devices').children];
const deviceName = () => devices.find(b => b.dataset.width === device).textContent;
const alignmentButtons = [...$('row-alignment').children];
const alignmentKey = 'agents-map.journeys.row-alignment.v1';
function alignRows(value) {
  $('rows').classList.toggle('j-center', value === 'center');
  for (const b of alignmentButtons) b.setAttribute('aria-pressed', b.dataset.align === value);
}
try {
  if (localStorage.getItem(alignmentKey) === 'center') alignRows('center');
} catch { /* Keep the default if storage is unavailable. */ }
for (const b of alignmentButtons) b.onclick = () => {
  alignRows(b.dataset.align);
  try { localStorage.setItem(alignmentKey, b.dataset.align); } catch { /* Keep the choice for this page. */ }
};
const isProblem = state => ['fail', 'dead-end', 'blocked', 'differs'].includes(state);
const routesFor = journey => (Array.isArray(journey.routes) ? journey.routes : []).filter(r =>
  typeof r?.label === 'string' && r.label.trim() && Array.isArray(r.path) && r.path.length % 2 === 1 &&
  r.path.every((n, i) => i % 2 ? typeof n === 'string' : typeof n?.title === 'string' && steps.has(n.ref)));
const screenshotStep = (node, step) => scoped(node) || node?.shotRef === undefined ? step : steps.get(node.shotRef);
const evidenceWalks = (step, node) => scoped(node) ? [latestFor(step, device, node)].filter(Boolean) : step?.walks || [];
const newestShot = (step, node) => evidenceWalks(step, node).find(w => w.images[device]);
const applies = (walk, width) => !walk.width || walk.width === width;
function getSelection() {
  const journey = journeys.get(selected?.journey);
  if (!journey || !selected.step) return {journey};
  const step = steps.get(selected.step);
  if (!step) return {};
  if (selected.story === undefined) return {journey, step, shotStep: step};
  const node = routesFor(journey).find(r => r.label === selected.story)?.path[selected.position * 2];
  if (node?.ref !== step.id) return {};
  return {journey, step, node, shotStep: screenshotStep(node, step), story: {
    storyJourney: journey.id, story: selected.story, position: String(selected.position)
  }};
}
function anchorFor(mode, {journey, step, story, position}) {
  return keyFor(mode, journey, step, story, position);
}
function selectionButton(label, hint, cls, mode, selection) {
  const b = button(label, () => select(mode, selection), hint, cls);
  b.dataset.anchor = anchorFor(mode, selection);
  b.setAttribute('aria-haspopup', 'dialog');
  b.setAttribute('aria-expanded', b.dataset.anchor === panelAnchor);
  return b;
}
function findAnchor(key = panelAnchor) {
  return key && $('rows').querySelector(`[data-anchor="${CSS.escape(key)}"]`);
}
function clearSelection() {
  selected = panelAnchor = null;
  imageKey = exactImage = null;
  evidenceOpen = false;
  notice = '';
  $('j-overlay').hidden = true;
  $('board').inert = false;
  $('rows').querySelector('[data-anchor][aria-expanded=true]')?.setAttribute('aria-expanded', 'false');
}
function closePanel(restoreFocus = true) {
  const anchor = findAnchor(), wasWork = panelMode === 'work' && !!panelAnchor;
  const fallback = wasWork && $('rows').querySelector(`[data-anchor="${CSS.escape(anchorFor('detail', selected))}"]`);
  clearSelection();
  if (wasWork) paintWork();
  const focus = anchor?.hidden ? fallback : anchor;
  if (restoreFocus) (focus && !focus.closest('[hidden]') ? focus : $('views').querySelector('[aria-pressed=true]'))?.focus({preventScroll: true});
}
function select(mode, selection, resetSent = true) {
  if (selected !== selection) { evidenceOpen = false; notice = ''; }
  selected = selection;
  panelMode = mode;
  panelAnchor = anchorFor(mode, selection);
  if (!findAnchor()) panelAnchor = anchorFor('detail', selection);
  if (mode === 'message') {
    const key = keyFor('header', headerContext(getSelection()));
    const draft = drafts.get(key);
    if (!draft || (resetSent && draft.sent)) drafts.set(key, newDraft(defaultRecipient()));
  }
  $('rows').querySelector('[data-anchor][aria-expanded=true]')?.setAttribute('aria-expanded', 'false');
  findAnchor()?.setAttribute('aria-expanded', 'true');
  $('detail').scrollTop = 0;
  renderDetail();
  ($('detail').querySelector('textarea') || $('detail')).focus({preventScroll: true});
}
function positionPanel() {
  if (!panelAnchor) return;
  const anchor = findAnchor(), panel = $('detail'), viewport = window.visualViewport;
  const x = viewport?.offsetLeft ?? 0, y = viewport?.offsetTop ?? 0;
  const width = viewport?.width ?? document.documentElement.clientWidth;
  const height = viewport?.height ?? document.documentElement.clientHeight;
  const panelTop = Math.max(y, document.querySelector('.j-app-bar').getBoundingClientRect().bottom);
  const rect = anchor?.getBoundingClientRect(), gap = 8;
  const clip = anchor?.closest('.j-flow')?.getBoundingClientRect();
  const top = Math.max(0, $('devices').closest('.j-toolbar').getBoundingClientRect().bottom);
  if (!rect || rect.bottom <= top || rect.top >= document.documentElement.clientHeight ||
      rect.right <= Math.max(0, clip?.left ?? 0) ||
      rect.left >= Math.min(document.documentElement.clientWidth, clip?.right ?? Infinity)) {
    if (!$('viewer').open) closePanel(false);
    return;
  }
  const above = rect.top - panelTop - 2 * gap, below = y + height - rect.bottom - 2 * gap;
  panel.style.width = `${Math.min(width - 2 * gap, panelMode === 'message' ? 365 : 430)}px`;
  const limit = Math.min(y + height - panelTop - 2 * gap, Math.max(145, above, below));
  panel.style.maxHeight = `${limit}px`;
  const h = panel.offsetHeight, w = panel.offsetWidth;
  const left = Math.max(x + gap, Math.min(rect.left, x + width - w - gap));
  const preferred = below >= h || below >= above ? rect.bottom + gap : rect.top - h - gap;
  panel.style.left = `${left}px`;
  panel.style.top = `${Math.max(panelTop + gap, Math.min(preferred, y + height - h - gap))}px`;
}
$('j-dismiss').onclick = () => closePanel();
addEventListener('resize', positionPanel);
addEventListener('scroll', e => { if (e.target === $('board') || e.target.matches?.('.j-flow')) positionPanel(); }, {capture: true, passive: true});
window.visualViewport?.addEventListener('resize', positionPanel);
window.visualViewport?.addEventListener('scroll', positionPanel);
const panelSize = new ResizeObserver(positionPanel);
panelSize.observe($('detail'));
$('detail').onkeydown = e => {
  if (e.key === 'Escape') { e.preventDefault(); closePanel(); }
  if (e.key !== 'Tab') return;
  const items = [...$('detail').querySelectorAll('button:not(:disabled), textarea, summary, a[href]')].filter(n => n.getClientRects().length);
  const first = items[0], last = items.at(-1);
  if (e.shiftKey && (e.target === first || e.target === $('detail'))) { e.preventDefault(); last?.focus(); }
  if (!e.shiftKey && e.target === last) { e.preventDefault(); first?.focus(); }
};
function headerContext({journey, step, story}) {
  return step ? {step: step.id, ...story} : {journey: journey.id};
}
// A draft is for the session its recipient has when it is chosen: the same name can pass to another one.
const newDraft = person => ({text: '', to: person?.name, session: person?.session, open: true});
function defaultRecipient(preferred) {
  return doc.people.find(p => p.name === preferred && p.open) || doc.people.find(p => p.open) || doc.people[0];
}
function hidePreview() {
  clearTimeout(previewRequest);
  previewRequest = null;
  $('preview').hidden = true;
  $('preview').replaceChildren();
}
function hoverPreview(button, node, walk) {
  button.onpointerenter = event => {
    if (event.pointerType === 'touch' || panelAnchor || $('viewer').open) return;
    hidePreview();
    const request = previewRequest = setTimeout(() => {
      const img = el('img'); img.alt = '';
      img.onload = () => {
        if (previewRequest !== request || !button.isConnected || !button.matches(':hover') || !img.naturalWidth) return;
        const preview = $('preview'), rect = button.getBoundingClientRect();
        const root = document.documentElement, gap = 8;
        const top = Math.max(gap, $('devices').closest('.j-toolbar').getBoundingClientRect().bottom + gap);
        const bottom = root.clientHeight - gap;
        const width = Math.min({390: 230, 768: 350, 1366: 500}[device], root.clientWidth - 24);
        const desired = width * img.naturalHeight / img.naturalWidth;
        const above = rect.top - gap - top, below = bottom - rect.bottom - gap;
        const height = Math.min(desired, Math.max(above, below) - 2);
        if (width <= 0 || height < Math.min(desired, 40)) return;
        const left = Math.min(root.clientWidth - gap - width, Math.max(gap, rect.left + (rect.width - width) / 2));
        const y = above > below ? rect.top - gap - height : rect.bottom + gap;
        const offset = typeof node.previewY === 'number' ? node.previewY : node.previewY?.[device];
        const fraction = Number.isFinite(offset) ? Math.max(0, Math.min(1, offset)) : 0;
        Object.assign(preview.style, {left: `${left}px`, top: `${y}px`, width: `${width}px`, height: `${height}px`});
        img.style.transform = `translateY(${-Math.max(0, desired - height) * fraction}px)`;
        preview.replaceChildren(img); preview.hidden = false;
      };
      img.src = imageURL(walk.images[device]);
    }, 150);
  };
  button.onpointerleave = button.onpointercancel = hidePreview;
}
addEventListener('scroll', hidePreview, {capture: true, passive: true});
addEventListener('resize', hidePreview);
addEventListener('keydown', e => { if (e.key === 'Escape') hidePreview(); });
for (const [i, b] of [...$('views').children].entries()) b.onclick = () => {
  if (original === !!i) return;
  original = !!i;
  clearSelection();
  if (doc) render();
};
for (const b of devices) b.onclick = () => {
  if (device === b.dataset.width) return;
  device = b.dataset.width;
  if (doc) render();
};
function renderBoard() {
  hidePreview();
  for (const [i, b] of [...$('views').children].entries()) b.setAttribute('aria-pressed', original === !!i);
  for (const b of devices) b.setAttribute('aria-pressed', b.dataset.width === device);
  $('title').textContent = doc.title;
  applyObfuscation(obfuscated);
  $('j-legend').replaceChildren(...Object.keys(labels).map(statusPill));
  const filters = [['All', undefined, doc.audiences.reduce((sum, g) => sum + g.journeys.length, 0)],
    ...doc.audiences.map(g => [g.name, g.name, g.journeys.length])];
  $('filters').replaceChildren(...filters.map(([name, value, count]) => {
    const b = button(`${name} · ${count}`, () => {
      if (audience === value) return;
      audience = value;
      if (selected && value != null && !doc.audiences.some(g => g.name === value && g.journeys.some(j => j.id === selected.journey))) {
        clearSelection(); render();
      } else renderBoard();
    });
    b.setAttribute('aria-pressed', audience === value);
    return b;
  }));
  $('filters').append(needsButton);
  $('rows').replaceChildren(...doc.audiences.filter(g => audience == null || g.name === audience).map(g => {
    const section = el('section', 'j-audience');
    section.append(el('h2', '', g.name));
    section.append(...g.journeys.map(renderRow));
    return section;
  }));
  paintWork();
}
function renderRow(j) {
  const row = el('article', 'j-row'); row.dataset.workRow = j.id;
  const heading = el('h3', 'j-rowhead');
  const selection = {journey: j.id};
  heading.append(selectionButton(j.title, `Open journey: ${j.title}`, 'j-name', 'detail', selection),
    selectionButton(noteCount(j.notes.length), messageHint(j.title, j.notes.length), 'j-bubble', 'message', selection));
  heading.append(workBadge(selection));
  if (j.address) heading.append(el('span', 'j-meta', j.address));
  row.append(heading);
  const routes = original ? [] : routesFor(j);
  const route = routes.find(r => r.label === routeChoices.get(j.id)) || routes[0];
  if (route) {
    const tabs = el('div', 'j-routes'); tabs.setAttribute('role', 'group'); tabs.setAttribute('aria-label', `Stories for ${j.title}`);
    for (const r of routes) {
      const nodes = r.path.filter((_, i) => i % 2 === 0);
      const sources = [...new Set(nodes.map(n => steps.get(n.ref)))];
      const notes = sources.reduce((sum, s) => sum + s.notes.length, 0);
      const problem = nodes.some(n => {
        const step = steps.get(n.ref);
        return scoped(n) ? isProblem(displayState(step, n)) :
          isProblem(step.state) || widths.some(w => isProblem(latestFor(step, w)?.result));
      });
      const label = `${r.label}${notes ? ` · ${noteCount(notes)}` : ''}${problem ? ' · ⚠' : ''}`;
      const tab = button(label, () => {
        if (r === route) return;
        chooseStory(j, row, r.label);
      },
        `${label}${problem ? ', contains QA issues' : ''}`);
      tab.classList.toggle('j-problem', problem); tab.setAttribute('aria-pressed', r === route);
      tab.dataset.workRoute = r.label;
      tab.append(el('span', 'j-route-work'));
      tabs.append(tab);
    }
    const flow = el('div', 'j-flow');
    flow.dataset.flow = keyFor(j.id, route.label);
    const shown = new Set();
    route.path.forEach((node, i) => {
      if (i % 2) {
        const edge = el('div', 'j-edge'); edge.append(el('span', '', node), el('i')); flow.append(edge);
      } else {
        flow.append(storyBox(j, route, node, i / 2, !shown.has(node.ref)));
        shown.add(node.ref);
      }
    });
    row.append(tabs, flow);
  }
  const refs = new Set(routes.flatMap(r => r.path.filter((_, i) => i % 2 === 0).map(n => n.ref)));
  const chain = el('div', 'j-chain');
  const remaining = route ? j.steps.filter(s => !refs.has(s.id)) : j.steps;
  if (remaining.length) {
    if (route) row.append(el('h4', 'j-kicker j-unmapped', 'Other original steps'));
    row.append(chain);
  }
  remaining.forEach((s, i) => {
    const unit = el('div', 'j-unit');
    if (i) unit.append(el('span', 'j-arrow', remaining[i - 1].actor === s.actor ? '→' : '⇒'));
    const shotCount = s.walks.reduce((sum, w) => sum + Object.keys(w.images).length, 0);
    const selection = {journey: j.id, step: s.id};
    const tile = el('div', 'j-original-tile'); tile.dataset.state = displayState(s);
    const b = selectionButton('', `${s.title}: ${statusLabel(displayState(s))}`, 'j-step', 'detail', selection);
    const hue = [...s.actor].reduce((sum, char) => (sum * 33 + char.codePointAt(0)) % 360, 0);
    b.style.setProperty('--actor', `hsl(${hue} 55% 55%)`);
    const badge = el('span', 'j-initial', s.actor[0].toUpperCase()); badge.title = s.actor;
    const status = el('span', 'j-tile-status'); tileStatus(status, s);
    b.append(badge, el('strong', '', s.title), status);
    if (shotCount) b.append(el('span', 'j-count', `▧ ${shotCount}`));
    const walk = newestShot(s);
    if (walk) hoverPreview(b, {}, walk);
    tile.append(b, selectionButton(noteCount(s.notes.length), messageHint(s.title, s.notes.length), 'j-bubble', 'message', selection));
    tile.append(workBadge(selection));
    unit.append(tile); chain.append(unit);
  });
  return row;
}
function chooseStory(journey, row, label) {
  const board = $('board'), section = row.parentElement;
  const {scrollTop, scrollLeft} = board;
  const closing = selected?.journey === journey.id;
  const restoreFocus = closing || row.contains(document.activeElement);
  hidePreview();
  if (closing) clearSelection();
  routeChoices.set(journey.id, label);
  const next = renderRow(journey);
  paintWorkRow(next, journey);
  row.replaceWith(next);
  paintWorkSection(section);
  if (board.scrollTop !== scrollTop) board.scrollTop = scrollTop;
  if (board.scrollLeft !== scrollLeft) board.scrollLeft = scrollLeft;
  if (closing) { renderDetail(); renderViewer(); }
  else if (panelAnchor) positionPanel();
  if (restoreFocus) {
    const tab = next.querySelector('[data-work-route][aria-pressed=true]');
    (next.hidden ? needsButton : tab)?.focus({preventScroll: true});
  }
}
function noteCount(count) { return `💬${count ? ` ${count}` : ''}`; }
function messageHint(title, count) {
  return `Message about ${title}${count ? ` · ${count} ${count === 1 ? 'note' : 'notes'} in Highlights` : ''}`;
}
function storyBox(journey, route, node, position, showBadge) {
  const step = steps.get(node.ref), source = screenshotStep(node, step), walk = newestShot(source, node);
  const tile = el('div', 'j-state'); tile.dataset.state = displayState(step, node);
  const selection = {journey: journey.id, step: step.id, story: route.label, position};
  const b = selectionButton('', `${node.title}: ${statusLabel(displayState(step, node))}`, 'j-state-title', 'detail', selection);
  const status = el('span', 'j-tile-status'); tileStatus(status, step, node);
  b.append(el('strong', '', node.title), status);
  const actions = el('div', 'j-state-actions');
  actions.append(selectionButton(noteCount(step.notes.length), messageHint(node.title, step.notes.length), 'j-bubble', 'message', selection));
  if (walk) {
    hoverPreview(tile, node, walk);
    actions.append(button('▧', () => {
      select('detail', selection); showImage(walkShot(source, walk, device, getSelection().story));
    }, `View ${deviceName()} screenshot: ${node.title}`, 'j-bubble'));
  }
  if (showBadge) actions.append(workBadge(selection));
  tile.append(b, actions);
  return tile;
}
async function post(op, data) {
  const response = await fetch(api + '/' + op, {method: 'POST', headers: {
    'Content-Type': 'application/json', 'X-Agents-Map-Token': token
  }, body: JSON.stringify({map: doc.id, ...data})});
  try { return await response.json(); }
  catch (error) {
    if (op !== 'send' || ![400, 403, 413, 415].includes(response.status)) throw error;
    return {error: response.status === 413 ? 'Send request is too large' : 'Not sent'};
  }
}
function composer(host, context, key, preferred, note, dock = host, inline = false) {
  const mount = el('div');
  const chosen = () => defaultRecipient(preferred);
  if (!inline) host.append(button('💬 Message', () => {
    if (!drafts.has(key) || (drafts.get(key).sent && !drafts.get(key).open)) {
      drafts.set(key, newDraft(chosen()));
    }
    else {
      const draft = drafts.get(key);
      draft.open = !draft.open;
      if (!draft.open) clearScreenshot(draft);
    }
    draw();
    mount.querySelector('textarea')?.focus();
  }, 'Message'));
  dock.append(mount);
  function draw() {
    mount.replaceChildren();
    const d = drafts.get(key);
    if (!d?.open) return;
    // Unreadable app data briefly shows everyone as closed; only a different open session is a change.
    const moved = () => { const now = doc.people.find(p => p.name === d.to); return !!now?.open && now.session !== d.session; };
    const attachmentScope = () => keyFor(doc.id, context, note?.hash, d.to, d.session);
    if (d.screenshotScope && d.screenshotScope !== attachmentScope()) clearScreenshot(d);
    const box = el('div', 'j-composer'); mount.append(box);
    if (note && d.sent && d.sentHash !== note.hash) { d.sent = ''; d.text = ''; }
    if (d.sent) {
      box.setAttribute('role', 'status'); box.textContent = noticeText(d.sent, !privateWork());
      if (d.sentOpen && privateWork()) {
        const open = el('a', '', `Open ${d.to} ↗`); open.href = d.sentOpen; box.append(' ', open);
      }
      return;
    }
    const people = el('div', 'j-people j-inline'), actions = el('div', 'j-actions');
    const input = el('textarea'), status = el('div', 'j-meta');
    input.setAttribute('aria-label', 'Message text'); input.dataset.draft = key;
    input.rows = 3; input.maxLength = 8192; input.value = d.text;
    status.setAttribute('role', 'status');
    const send = button('Send', () => act('send'));
    const sendClose = note && button('Send and close', () => act('send', true));
    const dismiss = note && button('Close note', () => act('close'));
    const attachment = screenshotControl(input, d, {enabled: privateWork, locked: () => !!d.busy,
      change: sync, onPaste: () => { d.screenshotScope = attachmentScope(); }});
    function sync() {
      const recipientOpen = doc.people.some(p => p.name === d.to && p.open);
      input.readOnly = !!d.busy;
      for (const [i, option] of [...people.children].entries()) option.disabled = d.busy || !doc.people[i].open;
      status.textContent = moved() && !d.busy && !d.uncertain ? 'Session changed; reselect recipient'
        : noticeText(d.error, !privateWork()) || (!doc.people.some(p => p.open) ? 'Direct send unavailable' : '');
      attachment.draw();
      send.disabled = d.busy || d.uncertain || !recipientOpen || moved() || !!d.screenshotPending ||
        (!!d.screenshot && !privateWork()) || (!d.text.trim() && !d.screenshot);
      if (sendClose) sendClose.disabled = send.disabled;
      if (dismiss) dismiss.disabled = !!d.busy;
    }
    for (const p of doc.people) {
      const option = button(p.name, () => {
        if (d.to !== p.name || d.session !== p.session) clearScreenshot(d);
        d.to = p.name;
        d.session = p.session;
        if (!d.uncertain) d.error = '';
        for (const other of people.children) other.setAttribute('aria-pressed', other === option);
        sync();
      }, `${p.name} · ${p.role}`);
      option.disabled = !p.open;
      option.setAttribute('aria-pressed', p.name === d.to && !moved());
      people.append(option);
    }
    input.oninput = () => { d.text = input.value; sync(); };
    input.onkeydown = e => {
      if (e.metaKey && e.key === 'Enter' && !e.isComposing) { e.preventDefault(); if (!send.disabled) act('send'); }
    };
    actions.append(send); if (note) actions.append(sendClose, dismiss);
    box.append(people, input, attachment.box, actions, status); sync();
    async function act(op, close = false) {
      if (d.busy || !input.isConnected || (op === 'send' && (send.disabled ||
          (d.screenshot && (!privateWork() || d.screenshotScope !== attachmentScope()))))) return;
      const screenshot = op === 'send' ? d.screenshot?.base64 : undefined;
      const {to, text} = d, target = selected, app = doc.people.find(p => p.name === to)?.host;
      const {journey, step, node} = getSelection();
      const sentContext = sentTitle(node?.title || step?.title || journey?.title);
      const subject = note?.title || note?.body;
      d.busy = true; d.error = ''; sync();
      try {
        const result = await post(op, op === 'close' ? {note: note.id, hash: note.hash} :
          {...context, to, text, session: d.session, ...(screenshot ? {screenshot} : {}), ...(close ? {close: true, hash: note.hash} : {})});
        if (result.accepted === true) {
          if (op === 'send' && privateWork()) await saveSent({id: result.request_id, name: to,
            target: result.recipient, text, status: sentStatus(result), context: sentContext, attached: !!screenshot,
            ...(subject ? {subject} : {})});
          clearScreenshot(d);
          d.sent = acceptedText(result, to, app);
          d.sentHash = note?.hash;
          const {workspace_id, tab_id, session_id} = result.recipient || {};
          d.sentOpen = isSavedNotStarted(result) && workspace_id ? workspaceHref(workspace_id, tab_id, session_id) : '';
          if (result.close_failed) d.sent += ' · Note could not be closed';
          if (close && !result.close_failed && !isSavedNotStarted(result)) { if (selected === target) notice = d.sent; await refresh(); }
        } else if (result.ok) {
          clearScreenshot(d);
          if (selected === target) notice = 'Note closed';
          await refresh();
        } else if (result.reason?.acceptance_unknown) {
          d.uncertain = true; d.error = 'Delivery uncertain';
        } else {
          d.error = result.error === 'direct send unavailable' || result.reason?.code === 'app_unavailable'
            ? 'Direct send unavailable' : refusal(result, app) || result.error || 'Not sent';
        }
      } catch {
        if (op === 'send') d.uncertain = true;
        d.error = op === 'send' ? 'Delivery uncertain' : 'Could not close note';
      } finally {
        d.busy = false;
        render();
      }
    }
  }
  draw();
}
const keyFor = (...parts) => JSON.stringify(parts);
function walkShot(step, walk, width, story) {
  return {key: keyFor('walk', step.id, walk.id, width, story), id: walk.images[width],
    label: `${step.title} · ${walk.title} · ${width}px`,
    context: {step: step.id, walk: walk.id, width, ...story}, by: walk.by};
}
function noteShot(context, note, id, index) {
  return {key: keyFor('note-image', context, index), id, label: note.title, context, by: note.by, note};
}
const imageURL = id => `${api}/img/${encodeURIComponent(id)}`;
function image(item) {
  const img = el('img'); img.src = imageURL(item.id); img.alt = item.label; return img;
}
function showImage(item, exact = false) {
  exactImage = exact ? item.context : null;
  imageKey = item.key;
  renderViewer();
}
function thumb(item) {
  if (!item.id) return el('div', 'j-placeholder');
  const b = button('', () => showImage(item), `View screenshot: ${item.label}`, 'j-thumb');
  b.append(image(item)); return b;
}
function notesContext(journey, step, note, story) {
  return {...(step ? {step: step.id, ...story} : {journey: journey.id}), note: note.id};
}
function appendShot(host, shot, prominent = false) {
  host.append(button(prominent ? '▧ View screenshot' : '▧ Screenshot', () => showImage(shot), `View screenshot: ${shot.label}`));
}
function renderDetail() {
  const panel = $('detail'), {journey, step, node, story, shotStep} = getSelection();
  if (!journey || !findAnchor()) { closePanel(false); panel.replaceChildren(); return; }
  hidePreview();
  const message = panelMode === 'message';
  const item = step || journey, title = node?.title || item.title;
  const work = panelMode === 'work';
  panel.setAttribute('aria-label', `${work ? 'Shared work' : message ? 'Message' : 'Highlights'}: ${title}`);
  const head = el('header', 'j-panel-head'), actions = el('div', 'j-inline');
  const highlights = item.notes.length ? `Highlights · ${item.notes.length} ${item.notes.length === 1 ? 'note' : 'notes'}` : 'Highlights';
  if (!work) actions.append(button(message ? highlights : '💬 Message', () => select(message ? 'detail' : 'message', selected, false)));
  actions.append(button('✕', () => closePanel(), 'Close popover'));
  head.append(el('h2', '', title), actions);
  panel.replaceChildren(head);
  $('j-overlay').hidden = false;
  $('board').inert = true;
  if (work) { renderWorkPanel(panel, item.id, title); positionPanel(); return; }
  if (message) {
    const context = headerContext({journey, step, story});
    composer(panel, context, keyFor('header', context), undefined, null, panel, true);
    positionPanel();
    return;
  }
  if (notice) {
    const outcome = el('p', 'j-meta', noticeText(notice, !privateWork())); outcome.setAttribute('role', 'status'); panel.append(outcome);
  }
  const evidence = el('details', 'j-evidence');
  evidence.append(el('summary', '', 'Technical evidence'));
  evidence.open = evidenceOpen;
  evidence.ontoggle = () => { if (evidence.isConnected) evidenceOpen = evidence.open; };
  addBody(evidence, item.body);
  const latest = latestFor(step, device, node);
  const featured = newestShot(shotStep, node);
  if (step) {
    const findings = new Set();
    const nodeDetail = node?.detail && node.detail.length <= 240 && node.detail !== title ? node.detail : null;
    const problemWalks = new Map();
    for (const b of devices) {
      if (scoped(node) && b.dataset.width !== device) continue;
      const walk = latestFor(step, b.dataset.width, node);
      if (isProblem(walk?.result)) problemWalks.set(walk, [...(problemWalks.get(walk) || []), b.textContent]);
    }
    for (const [walk, names] of problemWalks) {
      const scope = walk === latest ? '' : `${names.join(' / ')}: `;
      const finding = walk.summary || (walk === latest && nodeDetail ? null : walk.title);
      if (finding && finding !== title) findings.add(scope + finding);
      if (walk['blocked-by']) {
        const blocker = walk['blocked-by'];
        findings.add(`${scope}Blocked by ${steps.get(blocker)?.title || blocker}`);
      }
    }
    if (nodeDetail) findings.add(nodeDetail);
    else addBody(evidence, node?.detail);
    const facts = [['built', 'Built'], ['reach-dev', 'Reachable on DEV'], ['reach-prod', 'Reachable on PROD']]
      .filter(([key]) => step[key] != null)
      .map(([key, label]) => `${label}: ${step[key]}`);
    if (facts.length) evidence.append(el('p', 'j-meta', facts.join(' · ')));
    const review = polishFor(step, node);
    const attribution = [review?.by, review?.date].filter(Boolean);
    if (attribution.length) evidence.append(el('p', 'j-meta', `Polish review (${deviceName()}): ${attribution.join(' · ')}`));
    if (review?.result === 'needs-work' && (step.state === 'pass' || latest?.result === 'pass') && review.title) {
      findings.add(`Needs work (${deviceName()}): ${review.title}`);
    }
    for (const finding of findings) addBody(panel, finding);
    for (const walk of evidenceWalks(step, node)) {
      const entry = el('article', 'j-entry'), header = el('div', 'j-inline'), dock = el('div');
      header.append(statusPill(walk.result), el('span', 'j-meta', [walk.env, walk.date, walk.by, walk.width && `${walk.width}px`].filter(Boolean).join(' · ')));
      composer(header, {step: step.id, walk: walk.id, ...story}, keyFor('qa-walk', step.id, walk.id, story), walk.by, null, dock);
      entry.append(header, el('h4', '', walk.title), dock);
      addBody(entry, walk.body);
      if (walk.images[device]) entry.append(button('▧ Screenshot', () => showImage(walkShot(step, walk, device, story), true)));
      evidence.append(entry);
    }
  }
  if (item.notes.length) panel.append(el('h3', '', 'Notes'));
  for (const note of item.notes) {
    const entry = el('article', 'j-entry'), header = el('div', 'j-inline'), grid = el('div', 'j-shots');
    const context = notesContext(journey, step, note, story);
    header.append(pill(note.kind), el('h4', '', note.title), el('span', 'j-meta', note.by));
    const dock = el('div');
    composer(header, context, keyFor('note', context), note.by, note, dock);
    entry.append(header);
    addBody(entry, note.body);
    entry.append(dock);
    if (note.shot) {
      const at = note.shot.lastIndexOf('@');
      const id = note.shot.slice(0, at), width = note.shot.slice(at + 1);
      const walk = scoped(node) && width !== device ? undefined :
        evidenceWalks(step, node).find(w => w.id === id && w.images[width]);
      if (walk) entry.append(button(`▧ ${walk.title} · ${width}`, () => {
        showImage(walkShot(step, walk, width, story), true);
      }));
    }
    if (!scoped(node)) grid.append(...note.images.map((id, i) => thumb(noteShot(context, note, id, i))));
    entry.append(grid); panel.append(entry);
  }
  if (step) {
    const qa = el('div', 'j-inline j-qa-summary'), state = displayState(step, node);
    const local = state === 'polished' || step.kind === 'dead-end' ? state : latest?.result;
    const other = otherIssues(step, node);
    qa.append(el('span', 'j-meta', deviceName()), statusPill(local || (other.length ? 'not-tested' : state)));
    const distinct = new Map();
    for (const [name, result] of other) {
      if (result === local) continue;
      distinct.set(result, [...(distinct.get(result) || []), name]);
    }
    for (const [result, names] of distinct) qa.append(pill(`${names.join(' / ')}: ${labels[result]}`, result));
    if (featured) {
      appendShot(qa, walkShot(shotStep, featured, device, story), true);
      if (shotStep !== step) qa.append(el('span', 'j-meta', `From ${shotStep.title}`));
    }
    panel.append(qa);
    if (!isProblem(latest?.result) && latest?.summary && latest.summary !== title) addBody(panel, latest.summary);
  }
  if (!step) {
    const issues = el('div', 'j-inline j-qa-summary');
    for (const state of Object.keys(labels).filter(isProblem)) {
      const count = journey.steps.filter(s => s.state === state || widths.some(w => latestFor(s, w)?.result === state)).length;
      if (count) issues.append(pill(`${labels[state]} · ${count}`, state));
    }
    if (issues.childElementCount) panel.append(issues);
    else if (!item.notes.length) panel.append(el('p', 'j-meta', 'No issues reported'));
  }
  if (evidence.children.length > 1) panel.append(evidence);
  positionPanel();
}
function renderViewer() {
  const dialog = $('viewer'), {step, journey, shotStep, story, node} = getSelection();
  const images = evidenceWalks(shotStep, node).filter(w => w.images[device]).map(w => walkShot(shotStep, w, device, story));
  if (exactImage && step?.id === exactImage.step && (!scoped(node) || exactImage.width === device)) {
    const walk = evidenceWalks(step, node).find(w => w.id === exactImage.walk && w.images[exactImage.width]);
    if (walk) {
      const shot = walkShot(step, walk, exactImage.width, story);
      if (!images.some(item => item.key === shot.key)) images.push(shot);
    }
  }
  for (const note of scoped(node) ? [] : (step || journey)?.notes || []) {
    images.push(...note.images.map((id, i) => noteShot(notesContext(journey, step, note, story), note, id, i)));
  }
  const i = images.findIndex(item => item.key === imageKey), active = images[i];
  if (!active) { if (dialog.open) dialog.close(); return; }
  function move(delta) {
    imageKey = images[(i + delta + images.length) % images.length].key;
    renderViewer();
  }
  const controls = el('div', 'j-inline');
  controls.append(button('←', () => move(-1), 'Previous image'), button('→', () => move(1), 'Next image'),
    button('✕', () => dialog.close(), 'Close viewer'), el('span', 'j-meta', `${active.label} · ${i + 1}/${images.length}`));
  const message = el('div'), frame = el('div', 'j-viewer-frame');
  composer(controls, active.context, keyFor('viewer', active.key), active.by, active.note, message);
  const fit = button(viewerFit ? 'Actual size' : 'Fit to width', () => {
    viewerFit = !viewerFit;
    frame.classList.toggle('j-fit', viewerFit);
    fit.textContent = fit.title = viewerFit ? 'Actual size' : 'Fit to width';
    fit.setAttribute('aria-label', fit.textContent);
  });
  controls.append(fit);
  frame.classList.toggle('j-fit', viewerFit);
  frame.append(image(active));
  const toolbar = el('div', 'j-viewer-tools'); toolbar.append(controls, message);
  $('viewer-content').replaceChildren(toolbar, frame);
  if (!dialog.open) dialog.showModal();
  dialog.onkeydown = e => {
    if (e.target instanceof HTMLTextAreaElement) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); move(e.key === 'ArrowLeft' ? -1 : 1); }
  };
}
let viewerFit = true;
$('viewer').addEventListener('close', () => {
  if (!$('viewer').open) {
    imageKey = exactImage = null;
    positionPanel();
    if (visible() && panelAnchor && !$('detail').contains(document.activeElement)) $('detail').focus({preventScroll: true});
  }
});
function render() {
  const scroll = [$('board').scrollTop, $('detail').scrollTop, $('viewer').scrollTop];
  const flows = new Map([...$('rows').querySelectorAll('.j-flow')].map(n => [n.dataset.flow, n.scrollLeft]));
  const active = document.activeElement, key = active?.dataset.draft;
  const inPanel = $('detail').contains(active), inViewer = $('viewer').contains(active);
  const selection = key ? [active.selectionStart, active.selectionEnd] : null;
  renderBoard();
  $('board').scrollTop = scroll[0];
  for (const n of $('rows').querySelectorAll('.j-flow')) n.scrollLeft = flows.get(n.dataset.flow) || 0;
  renderDetail(); renderViewer();
  const host = $('viewer').open ? $('viewer') : panelAnchor ? $('detail') : null;
  const next = key && host && [...host.querySelectorAll('textarea[data-draft]')].find(n => n.dataset.draft === key);
  if (next) { next.focus({preventScroll: true}); next.setSelectionRange(...selection); }
  else if (inPanel || inViewer) (host || $('views').querySelector('[aria-pressed=true]')).focus({preventScroll: true});
  [$('detail').scrollTop, $('viewer').scrollTop] = scroll.slice(1);
}
// Shared work is a read-only projection of the Map, indexed by canonical Journey IDs.
const snoozeKey = 'agents-map.snooze.v1';
const privateWork = () => !!doc?.id && !doc.demo && storageReadable && !obfuscated;
const refreshSent = attachSent($('btn-sent'), privateWork,
  target => [...owners.values()].find(a => sameId(a.id, target?.session_id))?.place);
const sentTitle = title => `Journeys · ${(title || doc.title).slice(0, 100)}`;
async function saveSent(entry) { try { await recordSent(entry); } catch { /* Never affect delivery. */ } }
const localDateTime = new Intl.DateTimeFormat(undefined, {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'});
const workKey = it => keyFor(it.source, it.id);
const attentive = it => it.tier === 'ack' || (it.tier === 'now' && !it.snoozedUntil);
let workGraph, workTag, workFetch, workIndex = new Map(), owners = new Map(), listedWork = [], workSignature;
let needsMe = false;
const workDrafts = new Map(), pendingWork = new Map();
function workRequestId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return [...bytes].map(n => n.toString(16).padStart(2, '0')).join('')
    .replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
}

function indexWork() {
  workIndex = new Map(); owners = new Map(); listedWork = [];
  if (!privateWork() || !workGraph || workGraph.demo) return;
  const unique = new Map(), ambiguous = new Set(doc.ambiguous || []);
  function count(id) { unique.set(id, (unique.get(id) || 0) + 1); }
  for (const group of doc.audiences) for (const j of group.journeys) {
    count(j.id);
    for (const step of j.steps) count(step.id);
  }
  const places = namesakePlaces(workGraph.agents, workGraph.windows);
  owners = new Map(workGraph.agents.map(a => [a.id, {...a, place: places.get(a.id)}]));
  const {allNow, allAck, allLater, allComing, allTeam} = projectCollections(workGraph.collections, workGraph.agents);
  listedWork = [...allNow, ...allAck, ...allLater, ...allComing, ...allTeam];
  const seen = new Set(), prefix = doc.id + '/';
  for (const it of listedWork) {
    const id = it.journey === undefined ? doc.work?.[it.source + '/' + it.id] :
      typeof it.journey === 'string' && it.journey.startsWith(prefix) ? it.journey.slice(prefix.length) : null;
    if (unique.get(id) !== 1 || ambiguous.has(id) || seen.has(workKey(it))) continue;
    seen.add(workKey(it));
    if (!workIndex.has(id)) workIndex.set(id, []);
    workIndex.get(id).push(it);
  }
}
const workAt = id => workIndex.get(id) || [];
const routeWork = route => [...new Set((route?.path || []).filter((_, i) => i % 2 === 0).map(n => n.ref))].flatMap(workAt);
const journeyWork = j => [...workAt(j.id), ...j.steps.flatMap(s => workAt(s.id)), ...routesFor(j).flatMap(routeWork)];
function workCounts(items) {
  const unique = [...new Map(items.filter(attentive).map(it => [workKey(it), it])).values()];
  const fyi = unique.filter(it => it.tier === 'ack').length, decisions = unique.length - fyi;
  return [decisions && `${decisions} ${decisions === 1 ? 'decision' : 'decisions'}`, fyi && `${fyi} FYI`].filter(Boolean).join(' · ');
}
function workBadge(selection) {
  const b = selectionButton('Work', 'Shared work', 'j-work-badge', 'work', selection);
  b.dataset.workTarget = selection.step || selection.journey;
  b.hidden = true;
  return b;
}
const needsButton = button('Needs me', () => {
  needsMe = !needsMe;
  clearSelection();
  if (needsMe && !original) {
    for (const j of journeys.values()) {
      const routes = routesFor(j), current = routes.find(r => r.label === routeChoices.get(j.id)) || routes[0];
      const match = routes.find(r => routeWork(r).some(attentive));
      if (match && !routeWork(current).some(attentive)) routeChoices.set(j.id, match.label);
    }
  }
  render();
});
needsButton.id = 'needs-me';
function setHidden(node, hidden) { if (node.hidden !== hidden) node.hidden = hidden; }
function setText(node, text) { if (node.textContent !== text) node.textContent = text; }
function setAttr(node, name, value) { if (node.getAttribute(name) !== value) node.setAttribute(name, value); }
function paintWorkRow(row, journey) {
  for (const b of row.querySelectorAll('[data-work-target]')) {
    const items = workAt(b.dataset.workTarget), label = workCounts(items) || 'Work';
    setHidden(b, !items.length && b.dataset.anchor !== panelAnchor);
    setText(b, label);
    setAttr(b, 'aria-label', `Shared work · ${label}`);
  }
  setHidden(row, needsMe && !journeyWork(journey).some(attentive) && selected?.journey !== journey.id);
  const routes = routesFor(journey), byRoute = new Map(routes.map(r => [r.label, routeWork(r)]));
  const common = new Set((byRoute.values().next().value || []).filter(it =>
    [...byRoute.values()].every(items => items.some(other => workKey(other) === workKey(it)))).map(workKey));
  for (const tab of row.querySelectorAll('[data-work-route]')) {
    const label = workCounts((byRoute.get(tab.dataset.workRoute) || []).filter(it => !common.has(workKey(it))));
    setText(tab.querySelector('.j-route-work'), label ? ` · ${label}` : '');
    setAttr(tab, 'aria-label', label ? `${tab.title} · ${label}` : tab.title);
  }
}
function paintWorkSection(section) {
  setHidden(section, !section.querySelector('.j-row:not([hidden])'));
}
function paintWork() {
  refreshSent();
  const rows = $('rows');
  const counts = workCounts([...journeys.values()].filter(j => audience == null ||
    doc.audiences.some(g => g.name === audience && g.journeys.includes(j))).flatMap(journeyWork));
  if (!counts) needsMe = false;
  const label = counts ? `Needs me · ${counts}` : 'Needs me';
  setHidden(needsButton, !counts);
  setText(needsButton, label);
  setAttr(needsButton, 'aria-label', label);
  setAttr(needsButton, 'aria-pressed', String(needsMe));
  for (const row of rows.querySelectorAll('[data-work-row]')) paintWorkRow(row, journeys.get(row.dataset.workRow));
  for (const section of rows.children) paintWorkSection(section);
}
function updateWork() {
  try { indexWork(); } catch { workIndex.clear(); owners.clear(); }
  if (!privateWork() && panelMode === 'work' && panelAnchor) {
    closePanel(false);
    $('detail').replaceChildren();
  }
  paintWork();
  if (panelMode !== 'work' || !panelAnchor) return;
  const {journey, step} = getSelection();
  if (signatureFor(step?.id || journey?.id) !== workSignature) render();
}
async function refreshWork(fresh = false) {
  if (!fresh && !visible()) return false;
  if (workFetch) {
    if (!fresh) return workFetch;
    await workFetch;
    return refreshWork(true);
  }
  if (!privateWork()) { workGraph = workTag = null; updateWork(); return false; }
  workFetch = (async () => {
    const ctrl = new AbortController(), unwatch = endWhenStuck(ctrl);
    try {
      const result = await fetchGraph(true, {etag: workTag, signal: ctrl.signal});
      if (result.status === 200) workGraph = result.data;
      workTag = result.etag;
    } catch { workGraph = workTag = null; }
    finally { unwatch(); }
    updateWork();
    return !!workGraph && privateWork();
  })();
  try { return await workFetch; } finally { workFetch = null; }
}
function dropPrivateScreenshots() {
  if (privateWork()) return;
  for (const collection of [drafts, workDrafts]) for (const draft of collection.values()) clearScreenshot(draft);
}
function changeObfuscation(next) {
  applyObfuscation(next);
  dropPrivateScreenshots();
  if (panelAnchor || $('viewer').open) render();   // a notice there may name an app
}
addEventListener('storage', event => {
  if (event.key === obscureKey || event.key === snoozeKey || event.key === null) {
    if ((event.key === obscureKey || event.key === null) && !obfuscated && readObfuscate()) {
      changeObfuscation(true);
    }
    dropPrivateScreenshots();
    updateWork(); refreshWork();
  }
});
host?.addEventListener('journeys-obfuscate-change', event => {
  changeObfuscation(event.detail.obfuscate);
  updateWork(); refreshWork();
});
addEventListener('focus', () => refreshWork());

const ownerOf = it => owners.get(it.agentId);
// Replies from here go to RepoPrompt and Minibrain Agent; a T3 Code thread is opened by its own link.
const inT3 = a => a?.host === 't3code';
const hostSends = a => workGraph?.send_hosts ? workGraph.send_hosts[a?.host || 'repoprompt'] === true : !a?.host && workGraph?.can_send;
const eligible = a => privateWork() && !inT3(a) && hostSends(a) && a?.id && a.ws && a.tab && !a.brain;
// T3 Code ids are case-sensitive, and only the link tells its environments apart.
const foldId = id => typeof id === 'string' && !id.startsWith('t3code:') ? id.toLowerCase() : id;
const sameId = (a, b) => typeof a === 'string' && typeof b === 'string' && foldId(a) === foldId(b);
const ownerIdentity = a => keyFor(...[a?.id, a?.ws, a?.tab].map(foldId), inT3(a) ? a.open_url || '' : '');
const signatureFor = id => JSON.stringify(workAt(id).map(it => [it, ownerIdentity(ownerOf(it)), ownerOf(it)?.name, ownerOf(it)?.place, !!eligible(ownerOf(it))]));
function renderWorkPanel(panel, id, title) {
  workSignature = signatureFor(id);
  const canonical = doc.id + '/' + id;
  const items = workAt(id);
  const outcome = el('p', 'j-meta', noticeText(notice, !privateWork())); outcome.setAttribute('role', 'status');
  outcome.id = 'j-work-outcome'; outcome.hidden = !notice; panel.append(outcome);
  const extra = el('details', 'j-work-extra');
  for (const it of items) {
    const entry = el('article', 'j-entry j-work-item'), owner = ownerOf(it);
    const label = {now: it.snoozedUntil ? 'Snoozed' : 'Decision', ack: 'FYI', later: 'Backlog', coming: 'Upcoming', team: 'Team'}[it.tier];
    const head = el('div', 'j-inline'); head.append(pill(label), el('h4', '', it.title));
    if (owner?.name) {
      const t3Link = inT3(owner) && privateWork() ? t3ThreadLink(owner.open_url) : null;
      const a = el(t3Link || (owner.ws && !owner.brain && !inT3(owner)) ? 'a' : 'span', 'j-meta', [owner.name, owner.place].filter(Boolean).join(' · '));
      if (t3Link) a.href = t3Link;
      else if (a.tagName === 'A') a.href = workspaceHref(owner.ws, owner.tab, owner.id);
      head.append(a);
    }
    entry.append(head);
    const time = it.snoozedUntil || (Number.isFinite(it.dueAt) ? it.dueAt * 1000 : null);
    const date = time ? new Date(time) : null;
    if (date && Number.isFinite(date.getTime())) entry.append(el('p', 'j-meta', `${it.snoozedUntil ? 'Until' : 'Due'} ${localDateTime.format(date)}`));
    else if (it.due) entry.append(el('p', 'j-meta', `Due ${it.due}`));
    const copy = new Set([it.nowReason, it.summary, it.next].map(value => value?.trim()).filter(Boolean));
    copy.delete(it.title?.trim());
    for (const value of copy) entry.append(appendLinkedText(el('p', 'j-body'), value));
    workActions(entry, canonical, id, it, owner, title);
    (!items.some(other => ['now', 'ack'].includes(other.tier)) || ['now', 'ack'].includes(it.tier) ? panel : extra).append(entry);
  }
  if (extra.childElementCount) {
    extra.prepend(el('summary', '', `Team & backlog · ${extra.childElementCount}`));
    panel.append(extra);
  }
  if (!items.length && !notice) panel.append(el('p', 'j-meta j-work-empty', workGraph ? 'No linked work' : 'Shared work unavailable'));
}

const workRevision = (it, owner) => keyFor(ownerIdentity(owner), it.agentId, it.journey, it.tier,
  it.content_hash, it.title, it.nowFlag, it.nowReason, it.summary, it.next, it.due, it.dueAt);
function workActions(entry, canonical, id, it, owner, title) {
  const itemKey = workKey(it), key = keyFor(canonical, itemKey, ownerIdentity(owner));
  if (!workDrafts.has(key)) workDrafts.set(key, {text: ''});
  const state = workDrafts.get(key), controls = el('div', 'j-inline'), mount = el('div');
  const status = el('p', 'j-meta'); status.setAttribute('role', 'status');
  const revision = workRevision(it, owner);
  const exactItem = () => privateWork() && doc.id + '/' + id === canonical && workAt(id).find(live =>
    workKey(live) === itemKey && workRevision(live, ownerOf(live)) === revision);
  const ack = ackPayload([it]);
  if (ack.length) controls.append(button('Acknowledge', () => act(async () => {
    if (!await refreshWork(true)) return 'Shared work unavailable';
    if (!exactItem()) return 'Work changed';
    await ackItems(ack);
    await refreshWork(true);
    return 'Acknowledged';
  }, 'Could not acknowledge')));
  if (it.tier === 'now') {
    const snooze = duration => {
      const live = exactItem();
      if (!live) return;
      setSnooze(live, duration); updateWork();
    };
    if (it.snoozedUntil) controls.append(button('Unsnooze', () => snooze(null)));
    else controls.append(button('Snooze 1 hour', () => snooze('hour')), button('Tomorrow', () => snooze('tomorrow'), 'Snooze until tomorrow'));
  }
  const reply = button('Reply', () => {
    state.open = !state.open;
    if (!state.open) clearScreenshot(state);
    draw(); mount.querySelector('textarea')?.focus();
  });
  if (eligible(owner)) controls.append(reply);
  entry.append(controls, mount, status);
  const prefix = `Re: ${it.tier === 'ack' ? 'FYI' : 'task'} ${it.id} - ${it.title}\njourney: ${canonical}\n${replyLine(it, listedWork)}\n\n`;
  function draw() {
    const focused = entry.contains(document.activeElement);
    rebuild();
    if (focused && entry.isConnected && !entry.contains(document.activeElement) && document.activeElement === document.body) {
      (mount.querySelector('textarea') || $('detail')).focus({preventScroll: true});
    }
  }
  function rebuild() {
    mount.replaceChildren();
    const changed = () => (!!state.text && state.revision !== revision) ||
      (!!(state.screenshot || state.screenshotPending) && state.screenshotRevision !== revision);
    status.textContent = !state.request && changed() ? 'Work changed' : noticeText(state.notice, !privateWork());
    for (const b of controls.children) b.disabled = !!state.busy;
    reply.setAttribute('aria-expanded', !!state.open);
    if (!state.open || !eligible(owner)) return;
    const input = el('textarea'); input.rows = 3; input.value = state.text;
    input.dataset.draft = key; input.setAttribute('aria-label', `Reply to ${owner.name}`);
    input.readOnly = !!(state.busy || state.request);
    const send = button(state.request ? 'Check status' : 'Send', () => state.request ? check() : sendReply());
    const attachment = screenshotControl(input, state, {enabled: () => eligible(owner),
      locked: () => !!(state.busy || state.request), change: sync,
      onPaste: () => { state.screenshotRevision = revision; }});
    function sync() {
      attachment.draw();
      status.textContent = !state.request && changed() ? 'Work changed' : noticeText(state.notice, !privateWork());
      send.disabled = !!state.busy || (!state.request && (changed() || state.screenshotPending || (!input.value.trim() && !state.screenshot) ||
        new TextEncoder().encode(prefix + input.value).length > 8192));
    }
    input.oninput = () => { state.text = input.value; state.revision = revision; state.notice = ''; sync(); };
    input.onkeydown = e => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.isComposing && !send.disabled) {
        e.preventDefault(); send.click();
      }
    };
    mount.append(input, attachment.box, send); sync();
  }
  async function act(run, fallback) {
    if (state.busy) return;
    state.busy = true;
    const selection = selected;
    draw();
    if (entry.isConnected && document.activeElement === document.body) $('detail').focus({preventScroll: true});
    try { state.notice = await run(); } catch { state.notice = fallback; }
    finally {
      state.busy = false; (state.draw || draw)();
      if (selection === selected && panelMode === 'work' && privateWork() && !exactItem()) {
        notice = state.notice;
        if (!workAt(id).length) $('detail').querySelector('.j-work-empty')?.remove();
        const banner = $('j-work-outcome');
        if (banner) { banner.textContent = notice; banner.hidden = false; }
      }
    }
  }
  async function accept(result) {
    const {request} = state;
    const saved = saveSent({id: result.request_id || request.id, name: request.name, target: request.target,
      text: request.words, status: sentStatus(result), context: request.context, subject: request.subject,
      attached: request.attached});
    const notStarted = isSavedNotStarted(result);   // then nobody has read it: the FYI stays
    let outcome = notStarted ? 'Saved, did not start' : result.status === 'queued' ? 'Queued' : 'Sent';
    if (request.ack.length && !notStarted) {
      try { await ackItems(request.ack); } catch { outcome += ' · Could not acknowledge'; }
    }
    if (request.unrecorded) outcome += ' · Not on record';
    await saved;
    clearScreenshot(state);
    clearRequest(); state.open = false; state.text = '';
    await refreshWork(true);
    return outcome;
  }
  function clearRequest() { state.request = null; pendingWork.delete(itemKey); }
  function sendReply() {
    const image = state.screenshot, screenshot = image?.base64;
    if (!eligible(owner) || state.request || state.screenshotPending || (!state.text.trim() && !screenshot) ||
        (state.text && state.revision !== revision) || (screenshot && state.screenshotRevision !== revision) ||
        new TextEncoder().encode(prefix + state.text).length > 8192) return;
    const words = state.text, context = sentTitle(title), anchor = panelAnchor;
    act(async () => {
      if (!await refreshWork(true)) return 'Shared work unavailable';
      if (!exactItem() || !eligible(owner)) return 'Work changed';
      const lookup = {workspace_id: owner.ws, session_id: owner.id, ...(owner.tab ? {tab_id: owner.tab} : {})};
      const resolved = await resolveSend(lookup) || {};
      const {target} = resolved;
      const code = resolved.reason?.code || resolved.status;
      if (!target && code !== 'app_unavailable' && sendNotice(code, owner.host)) return sendNotice(code, owner.host);
      if (!target || !sameId(target.session_id, lookup.session_id) || !sameId(target.workspace_id, lookup.workspace_id) ||
          !sameId(target.tab_id, lookup.tab_id) || !target.app_epoch) return 'Direct send unavailable';
      // Resolve can be slow; check the current record again before submitting.
      if (!await refreshWork(true)) return 'Shared work unavailable';
      if (!exactItem() || !eligible(owner) || panelAnchor !== anchor || state.screenshot !== image) return 'Work changed';
      if (pendingWork.has(itemKey)) return 'A reply still needs a delivery check';
      const request = state.request = {id: workRequestId(), target, words, context, ack,
        name: ownerOf(exactItem()).name, subject: it.title || it.id || '', attached: !!screenshot};
      pendingWork.set(itemKey, request);
      // On record as on the map: nothing about a chat-only task, and a reply to an FYI with the FYI it acknowledges.
      const card = {source: it.source, id: it.id, hash: it.content_hash || '', title: it.title || '',
        summary: [it.summary, it.next].filter(Boolean).join('\n'), options: []};
      const record = it.chatOnly ? null : it.tier === 'ack' ? {kind: 'acknowledgment', name: request.name, words, card}
        : {kind: 'chat', name: request.name, words};
      let result;
      try { result = await submitSend(request.id, target, prefix + words, null, screenshot, false, record); }
      catch (e) {
        if ([400, 403, 413, 415].includes(e.status)) { clearRequest(); return (screenshot && e.data?.error) || 'Not sent'; }
      }
      return settle(result);
    }, 'Direct send unavailable');
  }
  async function settle(result) {
    if (result?.recorded === false) state.request.unrecorded = true;
    if (result?.accepted === true) return accept(result);
    if (result?.accepted === false && result.reason?.acceptance_unknown === false) {
      clearRequest();
      return refusal(result, owner.host) || 'Not sent';
    }
    return 'Delivery uncertain';
  }
  function check() {
    if (!privateWork() || !state.request) return;
    act(async () => settle(await receiptSend(state.request.id, state.request.target.app_epoch)), 'Delivery uncertain');
  }
  state.draw = draw;
  draw();
}

/* ---------- a reload after an update ---------- */
let kept = host?.place;   // where this page was before it, until its first map is drawn
const allDrafts = () => [...drafts.values(), ...workDrafts.values()];
holdsWritten(() => allDrafts().some(d => d.screenshot || d.screenshotPending || (!d.sent && d.text.trim())));
holdsReload(() => pendingWork.size > 0 || allDrafts().some(d => d.busy || d.uncertain || d.request));
if (host) host.journeys = {
  unsent, hasWritten,
  place: () => kept || (doc && {
    map: doc.id, audience, device, original, needsMe, routes: [...routeChoices], board: [$('board').scrollLeft, $('board').scrollTop],
    ...(panelAnchor ? {selected, panelMode, panel: $('detail').scrollTop} : {}),
  }),
};
async function returnTo(place) {
  kept = null;
  if (place.map !== doc.id) return;
  ({audience, device, original} = place);
  if (!doc.audiences.some(g => g.name === audience)) audience = undefined;
  for (const [id, label] of place.routes) routeChoices.set(id, label);
  function draw() {
    render();
    $('board').scrollTo(...place.board);
  }
  draw();
  const work = place.needsMe || place.panelMode === 'work';
  if (work) await refreshWork();   // what needs him, and the panel of shared work, come with the work itself
  if (place.needsMe && !selected) { needsMe = true; draw(); }
  if (!place.selected || selected) return;
  select(place.panelMode, place.selected, false);
  $('detail').scrollTop = place.panel;
}

let pollTimer, pollRequest;
async function refresh() {
  if (!visible()) return;
  if (refreshing) { refreshAgain = true; return; }
  refreshing = true;
  const ctrl = pollRequest = new AbortController(), unwatch = endWhenStuck(ctrl);
  try {
    const result = await fetch(api + (query ? '?' + new URLSearchParams({map: query}) : ''), {
      cache: 'no-store', headers: journeyTag ? {'If-None-Match': journeyTag} : {},
      signal: ctrl.signal
    });
    if (result.status !== 304 || !journeyTag) {
      if (!result.ok) throw Error();
      const next = await result.text();
      if (next !== raw) {
        raw = journeyTag = null;
        doc = JSON.parse(next);
        journeys = new Map(doc.audiences.flatMap(group => group.journeys.map(j => [j.id, j])));
        steps = new Map([...journeys.values()].flatMap(j => j.steps.map(s => [s.id, s])));
        try { indexWork(); } catch { workIndex.clear(); owners.clear(); }
        render();
        raw = next;
        if (kept) returnTo(kept);
      }
      journeyTag = result.headers.get('ETag');
    }
    setText($('warnings'), doc.warnings.join(' · '));
    refreshWork();
  } catch {   // a hidden page aborts plainly; a stuck server does with a TimeoutError
    if (!ctrl.signal.aborted || ctrl.signal.reason?.name === 'TimeoutError') setText($('warnings'), 'Journeys unavailable');
  }
  finally {
    unwatch();
    pollRequest = null;
    refreshing = false;
    if (refreshAgain) { refreshAgain = false; refresh(); }
  }
}
function syncPolling() {
  clearInterval(pollTimer);
  if (!visible()) {
    pollRequest?.abort();
    hidePreview();
    return;
  }
  refresh();
  pollTimer = setInterval(refresh, 3000);
}
document.addEventListener('visibilitychange', syncPolling);
host?.addEventListener('journeys-view-change', () => {
  if (host.dataset.active !== 'true') {
    const viewer = $('viewer'), sent = $('sent-log');
    if (viewer.open) viewer.close();
    if (sent?.open) sent.dispatchEvent(new Event('cancel', {cancelable: true}));
  }
  syncAppBar();
  syncPolling();
});
syncPolling();
