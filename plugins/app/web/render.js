import { canEdit, persistViewport, revealFolder } from './actions.js';
// Everything drawn on the map: boxes, chips, group frames, links, the view transform
// and the highlight. The only module that creates map DOM.

import { groupName, hasOversight, hostName, isIdle, isMinibrainAgent, isT3, layoutName, minibrainVersions, mixedHosts, subgroupName } from './model.js';
import { app, currentLayout, findSubgroup, groupOf, subgroupOf } from './state.js';
import { stateText } from './model.js';
import { backlogIcon, bellIcon, infoIcon, isDismissedReply, projectInboxCounts, topUserItems } from './attention.js';
import { $, el, svg, clamp, plural, store, t3ThreadLink, uiScale, workspaceHref } from './util.js';
import { CHIP_W, CHIP_H, SUB_W, SUB_H, CW, CH, nestedFramePixels, subframePixels, subframeTitleFit } from './grid.js';
import { boxOf, openMembers, scene, sceneConflicts } from './layout.js';
import { applyFill, fillId, groupHue, heatFill, scheme, subgroupHue, theme } from './colors.js';
import { decorateChip } from './decorations.js';

export const WARN = 60, CRIT = 80;   // context-ring thresholds, percent
const VIEW_KEY = 'agents-map.view.v2';
const stage = $('stage'), stageGrid = $('stage-grid') || stage, world = $('world');
const layerFrames = $('layer-frames'), layerBg = $('layer-bg'), layerFg = $('layer-fg'), edgeG = $('edge-g');

export let subframes = [];
export let frames = [];   // drawn group frames: {g, el, x, y, w, h, members}

const ringLength = 2 * Math.PI * 14;
function contextArc(pct) { return (pct / 100 * ringLength).toFixed(2) + ' ' + ringLength.toFixed(2); }
function contextText(pct, suffix, unknown) { return pct != null ? Math.round(pct) + suffix : unknown; }

function chipLabel(a, counts) {
  return a.name + ', ' + (a.brain ? a.model + ' in watched folder brain ' + a.win.name
    : a.cliName + ' ' + a.model + (a.effort ? ' ' + a.effort : '') +
    ', context ' + contextText(a.pct, ' percent', 'unknown') + (a.pinned ? ', pinned' : '') +
    (hasOversight(a) ? ', oversees ' + a.out.length + ', overseen by ' + a.inn.length : a.linked ? '' : ', no oversight links') +
    (a.talks.length ? ', talks with ' + a.talks.length : '') +
    ', window ' + a.win.name + ', ' + stateText(a, true)) +
    (a.subagentParent ? ', subagent of ' + a.subagentParent.name : '') +
    (a.subagents.length ? ', ' + plural(a.subagents.length, 'subagent', 'subagents') : '') +
    (a.ackItems.length ? ', ' + plural(a.ackItems.length, 'acknowledgment', 'acknowledgments') : '') +
    (counts.length ? ', ' + counts.join(', ') : '');
}

export function updateChipContext(a, before) {
  const node = a.el;
  if (!node || a.brain || before === a.pct || a.pct == null) return;
  node.querySelector('.disc .arc')?.setAttribute('stroke-dasharray', contextArc(a.pct));
  if (Math.round(before) === Math.round(a.pct)) return;
  const text = node.querySelector('.meta .pct');
  if (text) text.textContent = contextText(a.pct, '%', '–');
  node.setAttribute('aria-label', chipLabel(a, a.chipCounts));
}

// What moves on the map: the dashes of active lines and running borders, the blink of waiting and failed ones, and the halo
// of the ! badge. All of it changes at the same moments: one timer sets the rules of this one style sheet, so the page
// restyles only what moves and paints nothing in between. The clock gives the place in each cycle, so a redraw never starts
// one again, and what was paused is back in step at once.
const BEAT = 150;   // ms; whole beats in each cycle below, and a step well under half a dash and gap, or it seems to run back
const MOVING = '#world:not(.links-never) .edge.active:is(:not(.off), .on), #world :is(.live-border, .urgency-badge), #chat-tray:not([hidden], [inert]) .chat-chip.running';
const still = window.matchMedia('(prefers-reduced-motion: reduce)');
const motion = new CSSStyleSheet({media: '(prefers-reduced-motion: no-preference)'});
motion.replaceSync(`.edge.active {} .edge.active.up {} .live-border.running .lb-stroke, .rim-running {}
  .live-border.waiting .lb-stroke {} .live-border.failed .lb-stroke {} .urgency-badge::before {}`);
document.adoptedStyleSheets.push(motion);
const [lineDown, lineUp, running, waiting, failed, halo] = Array.from(motion.cssRules, rule => rule.style);
let beatTimer = 0;

function beat() {
  beatTimer = 0;
  if (document.hidden || still.matches || document.documentElement.classList.contains('show-journeys') || !document.querySelector(MOVING)) return;
  const now = Date.now(), n = Math.floor(now / BEAT), done = beats => n % beats / beats;
  const dash = 10 * done(8);   // 6 px dash + 4 px gap, or two dots of a bridge
  lineDown.strokeDashoffset = `calc(${-dash}px * var(--inv-k))`;
  lineUp.strokeDashoffset = `calc(${dash}px * var(--inv-k))`;
  running.strokeDashoffset = String(-28 * done(9));
  const tone = done(6) < 0.5 ? 'hi' : 'lo';
  waiting.stroke = `var(--wait-${tone})`;
  failed.stroke = `var(--err-${tone})`;
  halo.opacity = String((1 - Math.cos(2 * Math.PI * done(10))) / 2);
  beatTimer = setTimeout(beat, BEAT - now % BEAT);
}

// After anything that can start movement: a redraw, a hidden line lit, the map in view again, or motion allowed again. It
// stops by itself.
export function keepMoving() { if (!beatTimer) beat(); }
still.addEventListener('change', keepMoving);

// Minimal styles for Lane 3 controls without touching web/map.css.
const lane3Styles = new CSSStyleSheet();
lane3Styles.replaceSync(`
  .threads-chip {
    background: var(--surface); color: var(--ink-2); border-color: var(--border); font-weight: 400;
  }
  .threads-chip:hover { border-color: var(--ink-2); color: var(--ink); }
  .threads-chip.has-unread {
    color: var(--ink); border-color: var(--ink-2); font-weight: 700;
  }
  .threads-chip .att-ic { width: 11px; height: 11px; display: block; flex: none; }
  #bar .bar-threads { background: var(--surface); color: var(--ink-2); font-weight: 450; }
  #bar .bar-threads.has-unread { color: var(--ink); border-color: var(--ink-2); font-weight: 700; }
  #bar .bar-threads:hover { color: var(--ink); }
  #bar .bar-decide { background: var(--ink); color: var(--surface); border-color: var(--ink); }
  #bar .bar-decide:hover { filter: brightness(1.08); border-color: var(--ink); }
  :is(#world, #view-ghost).filtering .agent.nomatch.has-delivery-issue { opacity: 1; }
  :is(#world, #view-ghost).filtering .agent.nomatch.has-delivery-issue > :not(.tier-slot) { opacity: 0.16; }
  .bridge-confirm {
    display: flex; flex-wrap: wrap; align-items: center; gap: 6px;
    margin: 0 8px 8px; padding: 8px; border-radius: 8px;
    border: 1px solid var(--backlog-hi-border, var(--border-strong));
    background: var(--backlog-hi-bg, var(--surface));
  }
  .bridge-confirm button {
    font: inherit; font-size: var(--text-meta); font-weight: 600;
    padding: 4px 10px; border-radius: 6px; cursor: pointer;
    border: 1px solid var(--border-strong); background: var(--surface); color: var(--ink);
  }
  .bridge-confirm button[data-part="confirm-open-approve"] {
    background: var(--ink); color: var(--surface); border-color: var(--ink);
  }
  .bridge-confirm button:disabled { opacity: 0.5; cursor: default; }
  .sr-details {
    display: inline-flex; align-items: center; justify-content: center; gap: 3px;
  }
`);
document.adoptedStyleSheets.push(lane3Styles);

function subagentPill(a) {
  const total = a.subagents.length, folded = a.compactedSubagents.length, idle = a.compactedSubagents.every(isIdle);
  const text = folded && folded < total ? '+' + folded + (idle ? ' idle' : ' more') : total + ' sub';
  const pill = el('button', 'sub-pill', text);
  pill.type = 'button';
  pill.setAttribute('aria-controls', 'tip');
  pill.setAttribute('aria-label', plural(total, 'subagent', 'subagents') + ' of ' + a.name + (folded ? ', ' + folded + (idle ? ' idle' : ' hidden') : ''));
  return pill;
}

function makeThreadsChip(count, unread) {
  const chip = el('button', 'open-chip threads-chip' + (unread > 0 ? ' has-unread' : ''));
  chip.type = 'button';
  chip.dataset.threads = String(count);
  chip.dataset.unread = String(unread);
  chip.setAttribute('aria-label', count + (count === 1 ? ' thread' : ' threads') + (unread > 0 ? ', ' + unread + ' unread' : ''));
  const ic = svg('svg', { class: 'att-ic', viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': 'true' });
  ic.appendChild(svg('path', {
    d: 'M2 3.2A1.7 1.7 0 0 1 3.7 1.5h4.6A1.7 1.7 0 0 1 10 3.2v3.6a1.7 1.7 0 0 1-1.7 1.7H5.5L3 10.6V8.5h-.3A1.7 1.7 0 0 1 2 6.8Z',
    fill: 'none', stroke: 'currentColor', 'stroke-width': unread > 0 ? 1.55 : 1.2, 'stroke-linejoin': 'round'
  }));
  chip.append(ic, el('span', 'pill-n', String(count)));
  return chip;
}

function makeUrgencyBadge(a, hasIssue) {
  const cls = a.run === 'waiting' && !hasIssue ? 'waiting' : 'failed';
  const badge = el('button', 'urgency-badge ' + cls + (hasIssue ? ' delivery-issue' : ''), '!');
  badge.type = 'button';
  badge.setAttribute('aria-controls', hasIssue ? 'popover' : 'tip');
  badge.setAttribute('aria-label', hasIssue ? 'Delivery issue' : a.run === 'waiting' ? 'Waiting for you' : 'Last run failed');
  return badge;
}

function buildChip(a, bandY = 0, projection = null) {
  const strip = !!a.subagentParent;
  const node = el('div', 'agent ' + a.cliClass);
  if (strip) node.classList.add('subagent');
  if (a.subagents.length) node.classList.add('has-subagents');
  node.tabIndex = 0;
  node.setAttribute('role', 'group');
  node.dataset.id = a.id;
  decorateChip(node, a.id);
  node.style.left = a.cx + 'px'; node.style.top = (a.cy - bandY) + 'px';
  if (a.out.length) node.classList.add('overseer');
  if (a.brain) node.classList.add('brain');
  else if (!a.linked) node.classList.add('unlinked');
  if (a.pinned) node.classList.add('pinned');
  if (a.run) node.classList.add(a.run);
  if (a.needs && !a.seen) node.classList.add('glow');
  if (a.pct != null && a.pct >= CRIT) node.classList.add('crit');
  else if (a.pct != null && a.pct >= WARN) node.classList.add('warn');

  if (!a.brain) {
    const disc = el('span', 'disc');
    const s = svg('svg', { viewBox: '0 0 32 32', 'aria-hidden': 'true' });
    s.appendChild(svg('circle', { 'class': 'track', cx: 16, cy: 16, r: 14 }));
    if (a.pct != null) {
      s.appendChild(svg('circle', { 'class': 'arc', cx: 16, cy: 16, r: 14, transform: 'rotate(-90 16 16)',
        'stroke-dasharray': contextArc(a.pct) }));
    }
    s.appendChild(svg('circle', { 'class': 'core', cx: 16, cy: 16, r: strip ? 11 : 10 }));
    disc.appendChild(s);
    disc.appendChild(el('span', 'abbr', a.abbr));
    disc.appendChild(el('span', 'run'));
    node.appendChild(disc);
  }

  const txt = el('span', 'txt'), top = el('span', 'top');
  top.appendChild(el('span', 'name', a.name));
  if (a.pinned) top.appendChild(pinMark());
  const deg = (a.out.length ? '→' + a.out.length : '') + (a.out.length && a.inn.length > 1 ? ' ' : '') + (a.inn.length > 1 ? '←' + a.inn.length : '');
  if (deg) top.appendChild(el('span', 'deg', deg));
  txt.appendChild(top);
  const meta = el('span', 'meta');
  if (a.subagents.length) meta.appendChild(subagentPill(a));
  if (!a.brain && !strip) {
    const badge = hostBadge(a);
    if (badge) meta.appendChild(badge);
    meta.appendChild(el('span', 'model', a.model + (a.effort ? ' · ' + a.effort : '')));
  }
  if (!a.brain) meta.appendChild(el('span', 'pct', contextText(a.pct, '%', '–')));
  if (meta.childElementCount) txt.appendChild(meta);
  node.appendChild(txt);

  const actions = el('span', 'agent-actions');
  if (canSendAgent(a)) {
    const chat = el('button', 'agent-chat');
    chat.type = 'button';
    chat.setAttribute('aria-label', 'Session: ' + a.name);
    chat.appendChild(chatIcon());
    actions.appendChild(chat);
  }
  const href = agentLink(a);
  if (href) {
    const open = el('a', 'agent-open');
    open.href = href;
    open.draggable = false;
    open.setAttribute('aria-label', app.ui.obfuscate && isMinibrainAgent(a) ? 'Open agent' : 'Open in ' + hostName(a));
    const other = otherHostLink(a);
    if (other) {
      open.textContent = isT3(a) ? 'T3' : 'Agent';
      open.classList.add('host-choice');
      const alt = el('a', 'agent-open host-choice', isT3(a) ? 'Agent' : 'T3');
      alt.href = other;
      alt.draggable = false;
      alt.setAttribute('aria-label', 'Open in ' + alt.textContent);
      alt.appendChild(openIcon());
      actions.append(open, alt);
    } else actions.appendChild(open);
    open.appendChild(openIcon());
  } else if (a.brain && app.graph?.watch?.reveal && !app.ui.obfuscate) {
    // No chat to open: the same action reveals the brain's folder instead.
    const open = el('button', 'agent-open');
    open.type = 'button';
    open.setAttribute('aria-label', 'Reveal folder');
    open.appendChild(openIcon());
    open.addEventListener('click', () => revealFolder(a.ws));
    actions.appendChild(open);
  }
  if (actions.childElementCount) node.appendChild(actions);

  const inboxCounts = (projection || projectInboxCounts(app.model, { obscure: app.ui.obfuscate })).agentCounts(a.id);
  const counts = [], tiers = agentPills(a, inboxCounts, counts), calm = el('div', 'calm-slot');
  const hasIssue = inboxCounts.issues > 0;
  node.classList.toggle('has-delivery-issue', hasIssue);
  if (a.run === 'waiting' || a.run === 'failed' || hasIssue) {
    if (hasIssue) counts.push('delivery issue');
    tiers.appendChild(makeUrgencyBadge(a, hasIssue));
  }
  if (tiers.childElementCount) node.appendChild(tiers);

  if (a.roadmaps?.length) {
    const first = a.roadmaps.find(r => r.mode === 'owner') || a.roadmaps[0];
    const chip = el('button', 'rm-chip');
    chip.type = 'button';
    chip.setAttribute('aria-label', 'Roadmap');
    if (!app.ui.obfuscate) chip.dataset.roadmap = first.id;
    if (first.lane) chip.dataset.lane = first.lane;
    const ic = svg('svg', { viewBox: '0 0 12 12', fill: 'none', 'aria-hidden': 'true' });
    ic.appendChild(svg('circle', { cx: 2.5, cy: 6, r: 1.4, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.35 }));
    ic.appendChild(svg('circle', { cx: 9.2, cy: 2.8, r: 1.4, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.35 }));
    ic.appendChild(svg('circle', { cx: 9.2, cy: 9.2, r: 1.4, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.35 }));
    ic.appendChild(svg('path', { d: 'M3.8 5.3 7.9 3.4M3.8 6.7 7.9 8.6', stroke: 'currentColor', 'stroke-width': 1.35, fill: 'none' }));
    chip.appendChild(ic);
    calm.appendChild(chip);
  }
  if (calm.childElementCount) node.appendChild(calm);

  if (a.run === 'running' || a.run === 'waiting' || a.run === 'failed') {
    node.appendChild(liveBorder(a.run, strip));
  }

  node.setAttribute('aria-label', chipLabel(a, counts));
  a.chipCounts = counts;
  a.el = node;
  return node;
}

// Same counters on a map box and its chats. Each surface owns its own issue and host controls.
export function agentPills(a, inboxCounts = {}, mapLabels = null) {
  // Only map boxes retain a zero for work that's currently snoozed or followed.
  const raw = mapLabels && topUserItems(a.nowItems || [], a.laterItems || []);
  const tiers = el('div', 'tier-slot');
  if (inboxCounts.now > 0 || raw?.topNow.some(it => !isDismissedReply(it))) {
    const count = inboxCounts.now;
    const text = count + ' now';
    mapLabels?.push(text);
    const chip = el('button', 'open-chip now-chip' + (count > 0 && !a.closed ? ' alert' : ''));
    chip.type = 'button';
    chip.setAttribute('aria-label', text);
    chip.append(bellIcon(), el('span', 'pill-n', String(count)));
    tiers.appendChild(chip);
  }
  const {backlog, backlogCue: cue} = inboxCounts;
  if (backlog > 0 || raw?.topLater.some(it => !isDismissedReply(it))) {
    const text = backlog + ' backlog' + (cue ? ', ' + cue : '');
    mapLabels?.push(text);
    const chip = el('button', 'open-chip backlog-chip' + (cue && !a.closed ? ' prio-high' : ''));
    chip.type = 'button';
    chip.setAttribute('aria-label', text);
    chip.append(backlogIcon(), el('span', 'pill-n', String(backlog)));
    tiers.appendChild(chip);
  }
  const fyiCount = inboxCounts.fyi;
  if (fyiCount) {
    const ack = el('button', 'ack-pill' + (a.unseenAcks && !a.closed ? ' unseen' : ''));
    ack.type = 'button';
    ack.setAttribute('aria-label', fyiCount + ' FYI');
    ack.append(infoIcon(), el('span', 'ack-n', String(fyiCount)));
    tiers.appendChild(ack);
  }
  const threadTotal = Math.max(inboxCounts.threads || 0, inboxCounts.unread || 0);
  if (!app.ui.obfuscate && threadTotal > 0) {
    mapLabels?.push(threadTotal + (threadTotal === 1 ? ' thread' : ' threads') + (inboxCounts.unread > 0 ? ', ' + inboxCounts.unread + ' unread' : ''));
    tiers.appendChild(makeThreadsChip(threadTotal, inboxCounts.unread || 0));
  }
  return tiers;
}

export function chatIcon(transcript = false) {
  const s = svg('svg', { viewBox: '0 0 18 18', fill: 'none', 'aria-hidden': 'true' });
  s.appendChild(svg('path', {
    d: 'M2 5A2.5 2.5 0 0 1 4.5 2.5H13.5A2.5 2.5 0 0 1 16 5V10A2.5 2.5 0 0 1 13.5 12.5H8L4.5 15.5V12.5A2.5 2.5 0 0 1 2 10Z',
    fill: 'none', stroke: 'currentColor', 'stroke-width': 1.75, 'stroke-linecap': 'round', 'stroke-linejoin': 'round'
  }));
  if (transcript) s.appendChild(svg('path', {
    d: 'M5.5 6h7M5.5 9h4', stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linecap': 'round'
  }));
  return s;
}

function openIcon() {
  const s = svg('svg', { viewBox: '0 0 18 18', fill: 'none', 'aria-hidden': 'true' });
  s.appendChild(svg('path', {
    d: 'M5.5 12.5 12.5 5.5M7 5.5h5.5V11',
    fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round'
  }));
  return s;
}

// Whole 28px dash cycles around each shape keep the seam even.
const chipBorder = {w: CHIP_W, h: CHIP_H, radius: 9, pathLength: 560};
const stripBorder = {w: SUB_W, h: SUB_H, radius: 6, pathLength: 476};

// Cut the dashes out of the finish itself. All decorated boxes share these masks, even
// during a picker preview. Running masks move on the plain border's beat.
let rims = false;
function addRims() {
  if (rims) return;
  rims = true;
  const defs = document.querySelector('#edges defs');
  for (const strip of [false, true]) {
    const {w, h, radius, pathLength} = strip ? stripBorder : chipBorder;
    const inset = strip ? 1.25 : 2;
    for (const run of ['running', 'waiting']) {
      const mask = svg('mask', {id: `rim-${run}${strip ? '-strip' : ''}`, 'mask-type': 'alpha'});
      mask.append(svg('rect', {class: 'rim-' + run, x: inset, y: inset, width: w - 2 * inset, height: h - 2 * inset,
        rx: radius - inset, pathLength}));
      defs.append(mask);
    }
  }
}

// The footer can be the only place a running agent is visible. One shared mask
// follows the box at every text size, independent of the map's zoom.
export function keepFooterMoving() {
  if (!$('rim-running-footer')) {
    const w = 188, h = 30, inset = 1.25;
    const mask = svg('mask', {id: 'rim-running-footer', 'mask-type': 'alpha', maskContentUnits: 'objectBoundingBox'});
    mask.append(svg('rect', {class: 'rim-running', transform: `scale(${1 / w} ${1 / h})`,
      x: inset, y: inset, width: w - 2 * inset, height: h - 2 * inset, rx: 10 - inset, pathLength: 420}));
    document.querySelector('#edges defs').append(mask);
  }
  keepMoving();
}

function liveBorder(run, strip) {
  addRims();
  const {w, h, radius, pathLength} = strip ? stripBorder : chipBorder;
  const s = svg('svg', { 'class': 'live-border ' + run, viewBox: `0 0 ${w + 8} ${h + 8}`, 'aria-hidden': 'true' });
  const attrs = { x: 4.5, y: 4.5, width: w - 1, height: h - 1, rx: radius - 0.5, ry: radius - 0.5, pathLength };
  if (run === 'running' || run === 'waiting') {
    s.appendChild(svg('rect', { 'class': 'lb-track', ...attrs }));
  }
  s.appendChild(svg('rect', { 'class': 'lb-stroke', ...attrs }));
  return s;
}

export function workspaceLink(ws, tab, session) {
  return app.graph?.demo ? null : workspaceHref(ws, tab, session);
}

export function folderAgentLink(w) {
  if (app.ui.obfuscate || app.graph?.demo || w.brain) return null;
  const id = isMinibrainAgent(w) ? w.id : w.agent_workspace_id;
  return /^minibrain-agent:[a-f0-9-]+$/i.test(id) ? workspaceLink(id) : null;
}

// T3 opens individual threads. Let the user pick one even when only one is visible.
export function folderT3Chats(w) {
  if (app.ui.obfuscate || app.graph?.demo || w.brain) return [];
  const projects = isT3(w) ? [w] : isMinibrainAgent(w)
    ? app.model.allWins.filter(p => isT3(p) && p.agent_workspace_id === w.id) : [];
  return projects.flatMap(p => p.agents.filter(a =>
    !a.closed && !a.stale && !a.subagent_of && a.ws === p.id && t3ThreadLink(a.open_url)));
}

// Only actual chat links go on a chip. Workspace links live on the folder.
export function otherHostLink(a) {
  if (app.ui.obfuscate || app.graph?.demo || a.brain) return null;
  const url = a.other_host_url;
  if (!isT3(a)) return t3ThreadLink(url);
  return /^minibrain-agent:\/\/workspace\/open\?workspace_id=[a-f0-9-]+&tab_id=[a-f0-9-]+&session_id=[a-f0-9-]+$/i.test(url) ? url : null;
}

export function agentLink(a) {
  if (a.brain || app.graph?.demo || (app.ui.obfuscate && (isT3(a) || isMinibrainAgent(a)))) return null;
  if (isT3(a)) return t3ThreadLink(a.open_url);
  return workspaceLink(a.ws, a.tab, a.id);
}

// Whose conversation can be opened, wherever Chat is offered: a session of an open window.
export const canChatAgent = a => !!a?.id && !!a.ws && !a.brain && !a.closed && !a.win?.closed;

// Who can be written to as well. Each app takes messages on its own terms: one can be ready while the other is not.
export function canSendAgent(a) {
  if (!app.model || !app.graph || app.graph.demo || app.ui.obfuscate || !canChatAgent(a)) return false;
  const hosts = app.graph.send_hosts;
  if (isT3(a)) return hosts?.t3code === true;
  if (isMinibrainAgent(a)) return hosts?.['minibrain-agent'] === true;
  return hosts ? hosts.repoprompt === true : app.graph.can_send === true;
}

// A freestanding pixel brain. The copper rim follows its outline on pale cards.
function minibrainAgentLogo() {
  const s = svg('svg', { viewBox: '0.5 0.5 11 11', 'aria-hidden': 'true' });
  s.appendChild(svg('path', {
    d: 'M3 2H9V3H10V4H11V9H10V10H8V9H4V8H3V7H1V4H2V3H3Z',
    fill: '#f5a112', stroke: '#bc710c', 'stroke-width': 0.9, 'stroke-linejoin': 'round'
  }));
  const facets = svg('g', { 'shape-rendering': 'crispEdges' });
  for (const [fill, d] of [
    ['#ffcc45', 'M3 2H9V3H3ZM2 3H4V4H2ZM1 4H2V6H1Z'],
    ['#ffe48a', 'M6 2H9V3H10V5H9V6H6V5H7V4H6Z'],
    ['#fff9d9', 'M7 2H8V3H9V4H8V5H7V4H6V3H7Z'],
    ['#e48112', 'M1 6H5V7H1ZM5 6H8V7H5ZM8 7H11V8H8Z'],
    ['#be6012', 'M3 7H8V8H3ZM4 8H9V9H4Z'],
    ['#ffbe36', 'M9 5H11V6H9ZM8 6H11V7H8ZM9 8H10V9H9Z'],
    ['#d4831c', 'M10 8H11V9H10ZM8 9H10V10H8Z'],
  ]) facets.appendChild(svg('path', { fill, d }));
  s.appendChild(facets);
  return s;
}

// Marks what comes from T3 Code or Minibrain Agent, also while names are masked; null for anything else. It stands
// beside the model, and is seen only while more than one app is on screen: on the map by the world's multi-host class.
export function hostBadge(it) {
  const agentApp = isMinibrainAgent(it);
  if (!agentApp && !isT3(it)) return null;
  const badge = el('span', 'host-badge ' + (agentApp ? 'ma' : 't3'), agentApp ? '' : 'T3');
  badge.title = hostName(it);
  if (agentApp) {
    badge.setAttribute('role', 'img');
    badge.setAttribute('aria-label', badge.title);
    badge.appendChild(minibrainAgentLogo());
  }
  return badge;
}

export function hostOpenMark(agent) {
  const badge = hostBadge(agent);
  if (badge) {
    badge.removeAttribute('title');
    badge.removeAttribute('role');
    badge.removeAttribute('aria-label');
    badge.setAttribute('aria-hidden', 'true');
    return badge;
  }
  const mark = el('span', 'host-badge rp', 'RP');
  mark.setAttribute('aria-hidden', 'true');
  return mark;
}

const hostHref = agent => !app.ui.obfuscate && !app.graph?.demo && agent && !agent.brain && !agent.closed && !agent.win?.closed
  ? agentLink(agent) : null;

// Standardized host-open control shown beside composers and in floating chat headers.
export function syncOpenInHostLink(link, agent) {
  if (agent?.id) link.dataset.hostOpenAgent = agent.id;
  const href = hostHref(agent);
  if (!href) {
    link.hidden = true;
    link.removeAttribute('href');
    link.removeAttribute('aria-label');
    return link;
  }
  const host = agent.host || (isMinibrainAgent(agent) ? 'minibrain-agent' : isT3(agent) ? 't3code' : 'repoprompt');
  if (link.dataset.host !== host) {
    link.dataset.host = host;
    if (link.classList.contains('icon-only')) link.replaceChildren(openIcon());
    else {
      const arrow = el('span', 'host-open-arrow', '↗');
      arrow.setAttribute('aria-hidden', 'true');
      link.replaceChildren(hostOpenMark(agent), arrow);
    }
  }
  link.href = href;
  link.setAttribute('aria-label', 'Open in ' + hostName(agent));
  link.hidden = false;
  return link;
}

export function openInHostLink(agent, opts = {}) {
  const link = el('a', 'host-open-link' + (opts.compact ? ' compact' : ''));
  if (opts.iconOnly) link.classList.add('icon-only');
  link.draggable = false;
  link.dataset.noGuard = 'true';
  return syncOpenInHostLink(link, agent);
}

// The quiet way on from the last message he sent. A transcript keeps one, and moves it to each newer message.
export function placeFollowUp(link, agent, node, before = null) {
  const href = hostHref(agent), meta = href && node?.querySelector('.chat-meta');
  if (!meta) { link.remove(); return; }
  const label = 'Follow up in ' + hostName(agent).replace(/^minibrain | Code$/, '');
  if (link.textContent !== label) link.textContent = label;
  link.className = 'chat-follow-up';
  link.href = href;
  link.draggable = false;
  link.dataset.noGuard = 'true';
  if (link.parentNode !== meta || (before && link.nextSibling !== before)) meta.insertBefore(link, before);
}

export function pinMark() {
  const s = svg('svg', { 'class': 'pin', viewBox: '0 0 12 12', 'aria-hidden': 'true' });
  s.appendChild(svg('path', { d: 'M7.4 0.8 11.2 4.6 10.1 5.2 8 7.3 8.3 9.9 7.5 10.7 5.1 8.3 1.6 11.8 0.9 11.8 0.9 11.1 4.4 7.6 2 5.2 2.8 4.4 5.4 4.7 7.5 2.6Z' }));
  return s;
}

function minibrainBadge(win) {
  const versions = minibrainVersions(win);
  const label = 'minibrain ' + (versions === 'version unmarked' ? '(' + versions + ')' : versions);
  const badge = el('span', 'mb-badge' + (win.minibrain.some(brain => brain.status === 'outdated') ? ' outdated' : ''));
  badge.title = label;
  badge.setAttribute('role', 'img');
  badge.setAttribute('aria-label', label);
  const icon = svg('svg', { width: 12, height: 12, viewBox: '0 0 12 12', 'aria-hidden': 'true', 'shape-rendering': 'crispEdges' });
  icon.appendChild(svg('path', { fill: 'currentColor', d: 'M3 2h6v1h1v1h1v5h-1v1H8V9H4V8H3V7H1V4h1V3h1z' }));
  icon.appendChild(svg('path', { fill: 'currentColor', opacity: '.4', d: 'M6 2h3v1h1v1h1v3H8V6H6z' }));
  badge.appendChild(icon);
  return badge;
}

export function reducedMotion() { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; }

let viewTransition, zoomGlideTimer = 0;
const frameKey = f => JSON.stringify([f.g.id, f.sg?.id]);
const visibleFrames = () => [...frames.filter(f => !f.el.classList.contains('dissolved')),
  ...subframes.filter(f => f.el.classList.contains('visible'))]
  .filter(f => !f.el.classList.contains('zoom-hidden'));

function clearZoomGlide() {
  clearTimeout(zoomGlideTimer);
  zoomGlideTimer = 0;
  world.classList.remove('zoom-glide');
}

export function cancelViewTransition() {
  if (!viewTransition) return;
  const {ghost, nodes, timer} = viewTransition;
  viewTransition = null;
  clearTimeout(timer);
  ghost.remove();
  for (const node of nodes) {
    node.style.transition = '';
    node.style.transformOrigin = '';
    node.style.opacity = '';
  }
}

export function captureViewTransition() {
  clearZoomGlide();
  if (!app.model?.wins.length || reducedMotion()) return;
  const oldView = {...app.ui.view};
  const oldWins = new Map(app.model.wins.map(({id, px, py, w, h, bg, fg}) => [id, {px, py, w, h, bg, fg}]));
  const oldFrames = new Map(visibleFrames().map(f => [frameKey(f), f]));
  const ghost = el('div', world.className);
  ghost.id = 'view-ghost';
  ghost.inert = true;
  ghost.setAttribute('aria-hidden', 'true');
  for (const name of ['--title-scale', '--win-title-gap', '--frame-title-gap', '--subframe-title-gap',
    '--subframe-title-scale', '--name-fs', '--far-name-lh',
    '--map-meta-scale', '--pill-cap', '--inv-k', '--att-scale']) {
    ghost.style.setProperty(name, world.style.getPropertyValue(name));
  }
  const {tx, ty, k} = oldView;
  ghost.style.transform = `translate(${tx}px,${ty}px) scale(${k})`;
  world.classList.remove('anim');
  const focused = document.activeElement;
  const outgoingFg = Array.from(layerFg.children);
  for (const {bg, fg} of oldWins.values()) { bg.remove(); fg.remove(); }
  for (const f of oldFrames.values()) f.el.remove();
  return {oldView, oldWins, oldFrames, outgoingFg, ghost, focused};
}

export function playViewTransition(snapshot) {
  if (!snapshot) return;
  const {oldView, oldWins, oldFrames, outgoingFg, ghost} = snapshot;
  const {tx, ty, k} = app.ui.view;
  const s = oldView.k / k;
  const nodes = [], finish = [];
  const move = 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1)';
  function prepare(node, transition, from, to) {
    nodes.push(node);
    node.style.transition = 'none';
    from();
    finish.push(() => { node.style.transition = transition; to(); });
  }
  function fade(node, timing = '190ms ease-out') {
    prepare(node, 'opacity ' + timing, () => { node.style.opacity = '0'; }, () => { node.style.opacity = ''; });
  }
  function flip(elements, x, y, sx, sy, place) {
    const startX = (oldView.tx + x * oldView.k - tx) / k;
    const startY = (oldView.ty + y * oldView.k - ty) / k;
    for (const node of elements) {
      prepare(node, move, () => {
        node.style.transformOrigin = '0 0';
        node.style.transform = `translate(${startX}px,${startY}px) scale(${sx},${sy})`;
      }, place);
    }
  }
  for (const w of app.model.wins) {
    const old = oldWins.get(w.id);
    if (old) flip([w.bg, w.fg], old.px, old.py, s * old.w / w.w, s * old.h / w.h, () => placeWin(w));
    else { fade(w.bg); fade(w.fg); }
  }
  const incomingFrames = new Set();
  for (const f of visibleFrames()) {
    const key = frameKey(f), old = oldFrames.get(key);
    incomingFrames.add(key);
    if (old && Math.abs((old.w / f.w) / (old.h / f.h) - 1) < 0.05) {
      flip([f.el], old.x, old.y, s, s, () => placeFrame(f));
    } else fade(f.el);
  }
  for (const [key, f] of oldFrames) if (!incomingFrames.has(key)) ghost.append(f.el);
  const leavingFg = new Set();
  for (const [id, old] of oldWins) {
    if (app.model.winById.has(id)) continue;
    ghost.append(old.bg);
    leavingFg.add(old.fg);
  }
  for (const fg of outgoingFg) if (leavingFg.has(fg)) ghost.append(fg);
  if (ghost.childElementCount) world.before(ghost);
  const title = $('focus-title');
  if (!title.hidden) fade(title);
  fade($('edges'), '180ms ease-out 80ms');
  void world.offsetWidth;
  for (const end of finish) end();
  ghost.style.opacity = '0';
  viewTransition = {ghost, nodes, timer: setTimeout(cancelViewTransition, 320)};
}

// Patch unread ● U pills and ! delivery issue badges on drawn chips in place (without rebuilding the map).
export function syncAgentChips({ issueAgents = null } = {}) {
  const m = app.model;
  if (!m) return;
  const projection = projectInboxCounts(m, { obscure: app.ui.obfuscate, issueAgents });
  let animate = false;
  for (const a of m.agents) {
    const node = a.el;
    if (!node) continue;
    const c = projection.agentCounts(a.id);
    const unread = app.ui.obfuscate ? 0 : (c.unread || 0);
    const threadTotal = app.ui.obfuscate ? 0 : Math.max(c.threads || 0, unread);
    const hasIssue = c.issues > 0;
    const wantBadge = a.run === 'waiting' || a.run === 'failed' || hasIssue;
    let tiers = node.querySelector('.tier-slot');
    const curThreads = tiers?.querySelector('.threads-chip') || null;
    const curBadge = tiers?.querySelector('.urgency-badge') || null;

    if (!tiers && (threadTotal > 0 || wantBadge)) {
      tiers = el('div', 'tier-slot');
      node.appendChild(tiers);
    }
    if (threadTotal > 0) {
      if (curThreads) {
        const nextUnread = String(unread);
        if (curThreads.dataset.threads !== String(threadTotal) || curThreads.dataset.unread !== nextUnread) {
          const fresh = makeThreadsChip(threadTotal, unread);
          curThreads.replaceWith(fresh);
        }
      } else if (tiers) {
        const chip = makeThreadsChip(threadTotal, unread);
        if (curBadge) tiers.insertBefore(chip, curBadge);
        else tiers.appendChild(chip);
      }
    } else if (curThreads) {
      curThreads.remove();
    }

    node.classList.toggle('has-delivery-issue', hasIssue);
    if (wantBadge) {
      const nextCls = a.run === 'waiting' && !hasIssue ? 'waiting' : 'failed';
      const nextLabel = hasIssue ? 'Delivery issue' : a.run === 'waiting' ? 'Waiting for you' : 'Last run failed';
      if (curBadge) {
        curBadge.className = 'urgency-badge ' + nextCls + (hasIssue ? ' delivery-issue' : '');
        curBadge.setAttribute('aria-controls', hasIssue ? 'popover' : 'tip');
        curBadge.setAttribute('aria-label', nextLabel);
      } else if (tiers) {
        tiers.appendChild(makeUrgencyBadge(a, hasIssue));
        animate = true;
      }
    } else if (curBadge) {
      curBadge.remove();
    }

    if (tiers && !tiers.childElementCount) tiers.remove();
    const baseCounts = (a.chipCounts || []).filter(s => !s.includes(' thread') && !s.endsWith(' unread') && s !== 'delivery issue');
    if (threadTotal > 0) baseCounts.push(threadTotal + (threadTotal === 1 ? ' thread' : ' threads') + (unread > 0 ? ', ' + unread + ' unread' : ''));
    if (hasIssue) baseCounts.push('delivery issue');
    a.chipCounts = baseCounts;
    node.setAttribute('aria-label', chipLabel(a, baseCounts));
  }
  if (animate) keepMoving();
}

// Rebuilds the map's DOM from app.model. Used at start and by every Refresh, so there
// is one drawing path.
export function renderAll(focused = document.activeElement, stageW, stageH) {
  cancelViewTransition();
  clearZoomGlide();
  const m = app.model;
  const projection = projectInboxCounts(m, { obscure: app.ui.obfuscate });
  const focusedChip = focused.closest('.agent');
  clearing = true;
  layerBg.textContent = ''; layerFg.textContent = ''; edgeG.textContent = '';
  clearing = false;
  lit = [];
  m.wins.forEach(function (w) {
    w.bg = el('div', 'win-bg');
    w.fg = el('div', 'win' + (w.agents.length ? '' : ' empty'));
    w.fg.dataset.id = w.id;
    if (w.closed) { w.bg.classList.add('closed'); w.fg.classList.add('closed'); }
    const title = el('a', 'win-title');
    const href = w.brain || isT3(w) || (app.ui.obfuscate && isMinibrainAgent(w)) ? null : workspaceLink(w.id, w.tab, w.session);
    if (href) title.href = href;
    title.draggable = false;
    if (w.workspaceColor) {
      const dot = el('span', 'workspace-dot');
      dot.dataset.color = w.workspaceColor;
      title.appendChild(dot);
    }
    title.appendChild(el('span', '', w.title));
    const header = el('div', 'win-header');
    w.mbEl = w.minibrain?.length ? minibrainBadge(w) : null;
    if (w.mbEl) header.appendChild(w.mbEl);
    header.appendChild(title);
    const agentFolder = folderAgentLink(w);
    const t3Chats = folderT3Chats(w);
    if (agentFolder || t3Chats.length) {
      const actions = el('span', 'folder-actions');
      if (agentFolder) {
        const link = el('a', 'folder-open', 'Agent');
        link.href = agentFolder;
        link.draggable = false;
        link.setAttribute('aria-label', 'Open in Agent');
        link.appendChild(openIcon());
        actions.appendChild(link);
      }
      if (t3Chats.length) {
        const button = el('button', 'folder-open folder-t3', 'T3 ▾');
        button.type = 'button';
        button.setAttribute('aria-label', 'Open in T3');
        button.setAttribute('aria-haspopup', 'menu');
        actions.appendChild(button);
      }
      header.appendChild(actions);
    }
    w.fg.appendChild(header);
    if (!w.agents.length) {
      const none = el('div', 'none'), badge = w.brain ? null : hostBadge(w);
      if (badge) none.appendChild(badge);
      none.append('no agents shown');
      w.fg.appendChild(none);
    }
    for (const a of w.agents) if (!a.subagentParent) w.fg.appendChild(buildChip(a, 0, projection));
    for (const {parent, agents, y, h, labelH} of w.subagentBands) {
      const band = el('div', 'subagent-band');
      band.style.top = y + 'px'; band.style.height = h + 'px';
      band.setAttribute('role', 'group');
      band.setAttribute('aria-label', 'Subagents of ' + parent.name);
      if (labelH) {
        const label = el('div', 'subagent-label', '↳ ' + parent.name);
        label.setAttribute('aria-hidden', 'true');   // already named by the group
        label.style.height = labelH + 'px';
        band.appendChild(label);
      }
      for (const a of agents) band.appendChild(buildChip(a, y, projection));
      w.fg.appendChild(band);
    }
    [w.bg, w.fg].forEach(function (e) { e.style.width = w.w + 'px'; e.style.height = w.h + 'px'; });
    layerBg.appendChild(w.bg);
    layerFg.appendChild(w.fg);
    w.titleEl = title;
  });
  m.links.forEach(function (l) {
    l.path = svg('path', { 'class': 'edge' + (l.talk ? ' talk' : '') + (l.activity ? ' active ' + l.activity : '') });
    edgeG.appendChild(l.path);
  });
  document.getElementById('lg-talks').hidden = !m.links.some(l => l.talk);
  m.bridges.forEach(function (l) {
    l.path = svg('path', { 'class': 'edge bridge' + (l.muted ? ' muted' : '') + (l.activity ? ' active ' + l.activity : '') });
    edgeG.appendChild(l.path);
  });
  sync(stageW, stageH);
  const nextAgent = focusedChip && m.allById.get(focusedChip.dataset.id);
  const nextChip = nextAgent?.el;
  if (nextAgent?.subagentCompacted) {
    nextAgent.subagentParent.el?.querySelector('.sub-pill')?.focus({preventScroll: true});
  } else if (nextChip) {
    // Two apps can be offered on one chip. Keep the exact destination on refresh,
    // or fall back to the chip when it is no longer available.
    const next = focused === focusedChip ? nextChip : focused.matches('.agent-open')
      ? [...nextChip.querySelectorAll('.agent-open')].find(b => b.getAttribute('href') === focused.getAttribute('href'))
      : nextChip.querySelector(
      focused.matches('.agent-chat') ? '.agent-chat'
        : focused.matches('.sub-pill') ? '.sub-pill'
        : focused.matches('.ack-pill') ? '.ack-pill'
        : focused.matches('.now-chip') ? '.now-chip'
        : focused.matches('.backlog-chip') ? '.backlog-chip'
        : focused.matches('.threads-chip') ? '.threads-chip'
        : focused.matches('.urgency-badge') ? '.urgency-badge'
        : '.rm-chip'
    );
    // During a rebuild transitions are off. Keep the actions visible through the
    // instant between losing focus on the old chip and gaining it on the link.
    const actions = next?.closest('.agent-actions');
    if (actions) actions.style.visibility = 'visible';
    (next || nextChip).focus({ preventScroll: true });
    if (actions) actions.style.removeProperty('visibility');
  }
}

// Which way a link is drawn: hidden when either end (agent or its window) hides its
// links; coloured by the first colour set among overseer, overseen, overseer's window,
// overseen's window.
// What an agent, window or group asks for its links: 'show' or 'hide' regardless of the
// Links setting (except Never), or null to follow it.
export function linksSetting(e) {
  if (!e) return null;
  return e.links === 'show' || e.links === 'hide' ? e.links : e.hide ? 'hide' : null;
}

// One end of a link follows the most specific choice: its agent's, else its window's, else
// the window's group's.
function endSetting(a) {
  const source = app.arr.windows[a.win.id] || app.arr.unplacedWindows?.[a.win.id];
  return linksSetting(app.arr.agents[a.id]) || linksSetting(source) || linksSetting(groupOf(a.win.id));
}

// A link is shown if either end asks to show its links (asking to see something's links
// means all of them), hidden if an end asks to hide them, and otherwise follows the setting.
function linkStyle(l) {
  const A = app.arr.agents, W = app.arr.windows, unplaced = app.arr.unplacedWindows;
  const ends = [endSetting(l.src), endSetting(l.dst)], show = ends.indexOf('show') >= 0;
  let color = null;
  const [one, other] = l.talk && l.dst.id < l.src.id ? [l.dst, l.src] : [l.src, l.dst];   // a reply does not recolour a talk
  [A[one.id], A[other.id], W[one.win.id] || unplaced?.[one.win.id], W[other.win.id] || unplaced?.[other.win.id]]
    .forEach(function (e) { if (e && e.color && !color) color = e.color; });
  return { show: show, off: !show && ends.indexOf('hide') >= 0, color: /^c[123]$/.test(color || '') ? color : null };
}

// Applies the arrangement to what is drawn: box positions, group frames, link styles
// and the too-close marks. Cheap; called after every arrangement change.
export function sync(stageW, stageH) {
  const m = app.model, mode = theme();
  m.wins.forEach(function (w) {
    const e = app.arr.windows[w.id];
    if (e) { w.px = e.x * CW; w.py = e.y * CH; }
  });
  // Boxes further right paint later, so a long title that reaches over its right-hand
  // neighbour's is cut by it, and every title's start stays readable (hover shows it whole).
  m.wins.slice().sort(function (a, b) { return a.px - b.px || a.py - b.py; })
    .forEach(function (w) { layerFg.appendChild(w.fg); });
  layerFrames.textContent = '';
  frames = []; subframes = [];
  // A group's frame wraps its subgroups' frames, which are drawn after it: they paint over
  // its tint, and their titles (in the band above each subgroup) take the pointer first.
  function drawFrame(g, sg, members, r, nested = false) {
    const node = el('div', sg ? 'frame subframe' : nested ? 'frame has-subgroups' : 'frame'), title = el('div', 'frame-title');
    node.dataset.gid = g.id; title.dataset.gid = g.id;
    if (sg) node.dataset.sgid = title.dataset.sgid = sg.id;
    title.appendChild(el('span', '', sg ? subgroupName(sg) : groupName(g)));
    node.appendChild(title);
    node.style.width = r.w + 'px'; node.style.height = r.h + 'px';
    layerFrames.appendChild(node);
    (sg ? subframes : frames).push({ g, sg, el: node, title, ...r, members });
    const hue = subgroupHue(g, sg);
    applyFill(node, hue && fillId(hue, 1), mode, true);
  }
  const c = sceneConflicts(scene());
  for (const g of app.arr.groups) {
    const members = openMembers(g).filter(w => app.arr.windows[w.id]);
    if (!members.length) continue;
    const subs = (g.subgroups || []).map(sg => ({sg, members: openMembers(sg).filter(w => app.arr.windows[w.id])}))
      .filter(s => s.members.length);
    const rects = subs.map(s => subframePixels(s.members.map(boxOf)));
    const inSub = new Set(subs.flatMap(s => s.members.map(w => w.id)));
    const loose = members.filter(w => !inSub.has(w.id));
    drawFrame(g, null, members, nestedFramePixels(members.map(boxOf), rects, loose.map(boxOf)), subs.length > 0);
    subs.forEach((s, i) => drawFrame(g, s.sg, s.members, rects[i]));
  }
  m.wins.forEach(function (w) {
    w.bg.classList.toggle('overlap', c.boxes.has(w.id));
  });
  // An agent's colour: its group's hue at its activity's intensity. Fills set earlier on a
  // window or an agent stay in the arrangement but are not used.
  for (const a of m.agents) a.el.dataset.heat = a.heat;
  for (const f of subframes) f.el.classList.toggle('overlap', c.subgroups.has(f.sg.id));
  frames.forEach(function (f) { f.el.classList.toggle('overlap', c.groups.has(f.g.id)); });
  app.externalConflicts = c.external.size;
  app.tooClose = c.total;
  m.links.forEach(function (l) {
    const s = linkStyle(l);
    l.path.classList.toggle('off', s.off);
    l.path.classList.toggle('force', s.show);
    ['c1', 'c2', 'c3'].forEach(function (slot) { l.path.classList.toggle(slot, s.color === slot); });
  });
  m.bridges.forEach(function (l) {   // shown and hidden like a link, in a colour of their own
    const s = linkStyle(l);
    l.path.classList.toggle('off', s.off);
    l.path.classList.toggle('force', s.show);
  });
  applyZoom();
  for (const mode of ['never', 'active', 'hover']) world.classList.toggle('links-' + mode, app.ui.links === mode);
  place();
  refreshHighlight();
  updateViewportScope(true, stageW, stageH);
}

/* ---------- geometry ---------- */
// A conversation keeps its source window for routing and per-source settings.
const drawnBox = a => app.model.winById.get(a.ws);
function rectOf(a) {
  const w = drawnBox(a);
  return { x: w.px + a.cx, y: w.py + a.cy, w: a.subagentParent ? SUB_W : CHIP_W, h: a.subagentParent ? SUB_H : CHIP_H };
}

function edgePath(S, T, sameSideLeft) {
  const sx = S.x + S.w / 2, sy = S.y + S.h / 2, tx = T.x + T.w / 2, ty = T.y + T.h / 2;
  if (Math.abs(tx - sx) < (S.w + T.w) / 2 + 26) {
    // stacked or same column: leave and arrive on the same side with a bulge
    const side = sameSideLeft ? -1 : 1;
    const x0 = sx + side * S.w / 2, x1 = tx + side * T.w / 2;
    const b = side * clamp(26 + Math.abs(ty - sy) * 0.16, 30, 150);
    const far = side > 0 ? Math.max(x0, x1) : Math.min(x0, x1);
    return 'M' + x0 + ',' + sy + ' C' + (far + b) + ',' + sy + ' ' + (far + b) + ',' + ty + ' ' + x1 + ',' + ty;
  }
  const dir = tx > sx ? 1 : -1;
  const ax = sx + dir * S.w / 2, bx = tx - dir * T.w / 2;
  const c = Math.max(46, Math.abs(bx - ax) * 0.42);
  return 'M' + ax + ',' + sy + ' C' + (ax + dir * c) + ',' + sy + ' ' + (bx - dir * c) + ',' + ty + ' ' + bx + ',' + ty;
}

export function placeWin(w) {
  const css = 'translate(' + w.px + 'px,' + w.py + 'px)';
  w.bg.style.transform = css; w.fg.style.transform = css;
}

export function placeLinks(list) {
  list.forEach(function (l) {
    l.path.setAttribute('d', edgePath(rectOf(l.src), rectOf(l.dst), drawnBox(l.src) === drawnBox(l.dst) && l.src.col === 0 && l.dst.col === 0));
  });
}

export function placeFrame(f, dx, dy) {
  f.el.style.transform = 'translate(' + (f.x + (dx || 0)) + 'px,' + (f.y + (dy || 0)) + 'px)';
}

export function place() {
  app.model.wins.forEach(placeWin);
  for (const f of [...frames, ...subframes]) placeFrame(f);
  placeLinks(app.model.links);
  placeLinks(app.model.bridges);
}

// The links and bridges to redraw while these windows move.
export function linksOf(wins) {
  const seen = new Set();
  wins.forEach(function (w) { w.agents.forEach(function (a) { a.out.forEach(function (l) { seen.add(l); }); a.inn.forEach(function (l) { seen.add(l); }); a.talks.forEach(function (l) { seen.add(l); }); }); });
  const moved = new Set(wins);
  for (const l of app.model.bridges) if (moved.has(drawnBox(l.src)) || moved.has(drawnBox(l.dst))) seen.add(l);
  return Array.from(seen);
}

/* ---------- zoom: one group or subgroup shown alone (app.ui.zoom, this tab only) ---------- */
let zoomIds = null;   // ids of the windows shown while zoomed in, else null

const shownMembers = t => t ? openMembers(t).filter(w => app.arr.windows[w.id]) : [];
function zoomTarget(z = app.ui.zoom) {
  const g = z && app.arr.groups.find(g => g.id === z.groupId);
  return g ? {g, sg: z.subgroupId ? g.subgroups?.find(s => s.id === z.subgroupId) || null : null} : null;
}

// The zoomed group or subgroup may have gone (another tab, undo, a changed View): step up.
function reconcileZoom() {
  const z = app.ui.zoom, t = zoomTarget();
  if (!z) return;
  if (!t || !shownMembers(t.g).length) { app.ui.zoom = null; return; }
  if (z.subgroupId && !shownMembers(t.sg).length) {
    if (z.baseSolo) app.ui.zoom = null;
    else if (z.prev && z.prev.groupId === z.groupId && !z.prev.subgroupId) app.ui.zoom = z.prev;
    else app.ui.zoom = {groupId: z.groupId, subgroupId: null, fitK: z.fitK, baseSolo: false, prev: null, prevView: z.prevView};
  }
}

function applyZoom() {
  reconcileZoom();
  const z = app.ui.zoom, t = zoomTarget();
  const shown = (t ? shownMembers(t.sg || t.g) : app.model.wins).flatMap(w => w.sources || [w]);
  zoomIds = t ? new Set(shown.map(w => w.id)) : null;
  app.ui.multiHost = mixedHosts(shown);
  world.classList.toggle('multi-host', app.ui.multiHost);
  const hide = (node, off) => {
    node.classList.toggle('zoom-hidden', off);
    if ('inert' in node && node.inert !== off) node.inert = off;
  };
  for (const w of app.model.wins) {
    const off = !!zoomIds && !zoomIds.has(w.id);
    hide(w.bg, off); hide(w.fg, off);
  }
  for (const f of frames) hide(f.el, !!z && f.g.id !== z.groupId);
  for (const f of subframes) hide(f.el, !!z && (f.g.id !== z.groupId || (!!z.subgroupId && f.sg.id !== z.subgroupId)));
  for (const l of [...app.model.links, ...app.model.bridges]) {
    l.path.classList.toggle('zoom-hidden', !!zoomIds && !(zoomIds.has(l.src.win.id) && zoomIds.has(l.dst.win.id)));
  }
}

export function zoomWinIds() { return zoomIds; }

// A View that shows one group and nothing else: its group is already the whole View.
export function soloView() { return frames.length === 1 && app.model.wins.every(w => groupOf(w.id)); }

// After app.ui.zoom changed: glide the neighbours in or out (reduced motion snaps) and
// redraw the breadcrumb. Opacity and `scale` only, so nothing re-lays out.
// `moveCamera` runs in the same frame, so the camera, frames and focus change together.
export function refreshZoom(moveCamera, glide = !reducedMotion()) {
  if (!app.model) return;
  const title = $('focus-title'), titleWasHidden = title.hidden;
  clearZoomGlide();
  if (glide) {
    world.classList.add('zoom-glide');
    void world.offsetWidth;   // commit the hidden neighbours' start state with the transition rule active
    applyZoom();
    moveCamera?.();
    finishWheelZoom();
    updateViewportScope(true);
    zoomGlideTimer = setTimeout(clearZoomGlide, 380);
    if (titleWasHidden && !title.hidden) title.animate([{opacity: 0}, {opacity: 1}], {duration: 240, easing: 'ease-out'});
  } else {
    world.classList.add('zoom-snap');   // no frame fade either: everything changes at once
    applyZoom();
    moveCamera?.();
    finishWheelZoom();
    updateViewportScope(true);
    void world.offsetWidth;
    world.classList.remove('zoom-snap');
  }
}

function zoomBounds() {
  const z = app.ui.zoom;
  if (!z) return null;
  const f = z.subgroupId ? subframes.find(f => f.g.id === z.groupId && f.sg.id === z.subgroupId)
    : frames.find(f => f.g.id === z.groupId);
  return f ? frameBounds(f) : null;
}

/* ---------- view: pan, zoom, fit ---------- */
let scope = { winIds: new Set(), focusedGroupId: null };
let scopeListener;

export function viewportScope() { return scope; }
export function onViewportScopeChange(listener) { scopeListener = listener; }

function crumb(act, label, hue, current, gid, sgid) {
  const b = el('button', 'crumb');
  b.type = 'button';
  b.dataset.act = act;
  if (gid) b.dataset.gid = gid;
  if (sgid) b.dataset.sgid = sgid;
  if (gid) {
    const dot = el('span', 'focus-dot'), tint = hue && scheme(fillId(hue, 1), theme());
    if (tint) { dot.style.background = tint.frameBg; dot.style.borderColor = tint.frameBorder; }
    b.appendChild(dot);
  }
  b.appendChild(el('span', 'crumb-name', label));
  if (current) b.setAttribute('aria-current', 'location');
  return b;
}

// The path from Everything to what is shown. A custom View always has one, focused or not, so
// Everything is one click away; Everything itself has one only while a group is alone on screen.
function focusPath(focused, zoomedSg) {
  const layout = currentLayout(), custom = layout.id !== 'main', z = app.ui.zoom;
  if (!focused && !custom) return [];
  const g = focused?.g, sg = zoomedSg && g?.subgroups?.find(s => s.id === zoomedSg);
  const crumbs = [];
  if (custom) crumbs.push(crumb('everything', layoutName(app.layouts[0])));
  // A View that is one group of the same name is named once, by its group.
  const sameAsGroup = custom && g && (z ? z.baseSolo : soloView()) && layoutName(layout) === groupName(g);
  // A View of one subgroup is named by that subgroup's path as it is now. Its group is not in the
  // View, so its name there is not a button.
  const single = !!layout.subgroup && !!sg;
  if (!sameAsGroup && !single) crumbs.push(crumb('view', layoutName(layout), null, !g));
  if (single) {
    const parent = el('span', 'crumb');
    parent.appendChild(el('span', 'crumb-name', groupName(g)));
    crumbs.push(parent);
  } else if (g) crumbs.push(crumb('group', groupName(g), groupHue(g), !sg, g.id));
  if (sg) crumbs.push(crumb('subgroup', subgroupName(sg), subgroupHue(g, sg), true, g.id, sg.id));
  return crumbs.flatMap((c, i) => {
    if (!i) return [c];
    const sep = el('span', 'crumb-sep', '›');
    sep.setAttribute('aria-hidden', 'true');
    return [sep, c];
  });
}

// Cards mark their app only while several are in view. With one in view, the path names it once, unless the whole map has no other.
function viewBadge() {
  const {wins, allWins} = app.model;
  if (app.ui.multiHost || !mixedHosts(allWins.filter(w => !w.emptyT3 && (!w.closed || app.arr.windows[w.id])))) return null;
  const win = wins.find(w => !w.brain && (!zoomIds || zoomIds.has(w.id)));
  return win ? hostBadge(win) : null;
}

function applyFocusState() {
  const id = scope.focusedGroupId, mode = theme(), title = $('focus-title'), z = app.ui.zoom;
  const focused = frames.find(f => f.g.id === id);
  // The subgroup shown alone: zoomed into, or all there is in this View.
  const own = findSubgroup(currentLayout().subgroup);
  const zoomedSg = own ? own.sg.id : z?.subgroupId && z.groupId === id ? z.subgroupId : null;
  for (const f of frames) f.el.classList.toggle('dissolved', f === focused);
  // Subgroups show inside their group in every view; only the one zoomed into dissolves.
  for (const f of subframes) {
    const zoomed = f.g.id === id && f.sg.id === zoomedSg;
    f.el.classList.toggle('visible', !zoomed);
    f.el.classList.toggle('dissolved', zoomed);
  }
  const path = focusPath(focused, zoomedSg), badge = path.length ? viewBadge() : null;
  title.hidden = !path.length;
  if (badge) path.push(badge);
  // Unchanged crumbs stay in place: a Live redraw must not swallow a click or drop keyboard focus.
  path.forEach((node, i) => {
    const old = title.childNodes[i];
    if (!old) title.appendChild(node);
    else if (!old.isEqualNode(node)) old.replaceWith(node);
  });
  while (title.childNodes.length > path.length) title.lastChild.remove();
  for (const w of app.model.wins) {
    const g = groupOf(w.id), sg = g ? subgroupOf(w.id, g) : null;
    const hue = subgroupHue(g, sg);
    if (w.mbEl) {
      const tint = hue && scheme(fillId(hue, 3), mode);
      if (tint) w.mbEl.style.setProperty('--mb-color', tint.border);
      else w.mbEl.style.removeProperty('--mb-color');
    }
    for (const a of w.agents) applyFill(a.el, heatFill(hue, a.heat), mode);
  }
}

function updateViewportScope(force = false, width, height) {
  if (!app.model) return;
  const {tx, ty, k} = app.ui.view;
  width ??= stage.clientWidth;
  height ??= stage.clientHeight;
  const empty = width <= 0 || height <= 0;
  const wx0 = -tx / k, wy0 = -ty / k, wx1 = (width - tx) / k, wy1 = (height - ty) / k;
  const intersects = (x, y, w, h, margin = 0) => x <= wx1 + margin && x + w >= wx0 - margin
    && y <= wy1 + margin && y + h >= wy0 - margin;
  const winIds = new Set();
  const loose = app.model.wins.filter(w => !groupOf(w.id));
  for (const w of app.model.wins) {
    if (zoomIds && !zoomIds.has(w.id)) continue;   // zoomed in: the neighbours are hidden, not on screen
    if (empty || intersects(w.px, w.py, w.w, w.h)) winIds.add(w.id);
  }
  const hits = (f, margin = 0) => intersects(f.x, f.y - CH, f.w, f.h + CH, margin);
  const hasLoose = margin => loose.some(w => intersects(w.px, w.py, w.w, w.h, margin));
  const prev = frames.find(f => f.g.id === scope.focusedGroupId);
  let focusedGroupId = null;
  if (app.ui.zoom) focusedGroupId = app.ui.zoom.groupId;
  else if (currentLayout().subgroup) focusedGroupId = findSubgroup(currentLayout().subgroup)?.g.id ?? null;
  else if (!empty && prev && hits(prev, 24 / k) && !hasLoose(-24 / k)
      && !frames.some(f => f !== prev && hits(f, -24 / k))) {
    focusedGroupId = prev.g.id;
  } else if (!empty && !hasLoose(0)) {
    const visible = frames.filter(f => hits(f));
    if (visible.length === 1) focusedGroupId = visible[0].g.id;
  }
  const focusChanged = focusedGroupId !== scope.focusedGroupId;
  const idsChanged = winIds.size !== scope.winIds.size || [...winIds].some(id => !scope.winIds.has(id));
  if (focusChanged || idsChanged) scope = {winIds, focusedGroupId};
  if (focusChanged || force) applyFocusState();
  if (focusChanged || idsChanged) scopeListener?.();
}
let animTimer = 0;
export const WHEEL_GAP_MS = 140;  // quiet interval between gestures, including slower mouse notches
const reduceWheelMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
let wheelPaint = null, titleSettleTimer = 0, paintedTitleScale = 1;

export function pendingWheelZoom() {
  if (!wheelPaint) return null;
  const paint = wheelPaint;
  return paint.settled ??= new Promise(resolve => { paint.resolve = resolve; });
}

function stopWheelPaint() {
  if (!wheelPaint) return;
  cancelAnimationFrame(wheelPaint.frame);
  clearTimeout(wheelPaint.timer);
  wheelPaint.resolve?.();
  wheelPaint = null;
  world.classList.remove('wheel-zoom', 'wheel-direct');
  stageGrid.classList.remove('wheel-grid-muted');
}

function stopTitleSettle() {
  if (!titleSettleTimer) return;
  clearTimeout(titleSettleTimer);
  titleSettleTimer = 0;
  world.classList.remove('wheel-title-settle');
}

export function finishWheelZoom() {
  stopTitleSettle();
  if (!wheelPaint) return;
  stopWheelPaint();
  paintCamera();
}

function scheduleWheelSettle(paint) {
  clearTimeout(paint.timer);
  // A tick can arrive after the transform has finished but within the same gesture.
  paint.timer = setTimeout(() => {
    if (wheelPaint !== paint) return;
    const ratio = titleScale(app.ui.view.k, uiScale()) / paintedTitleScale;
    const easeTitles = paint.gridMuted && !reduceWheelMotion.matches && !document.hidden
      && (ratio > 1.08 || ratio < 1 / 1.08);
    stopWheelPaint();
    if (easeTitles) {
      world.classList.add('wheel-title-settle');
      titleSettleTimer = setTimeout(stopTitleSettle, 180);
    }
    paintCamera();
  }, WHEEL_GAP_MS);
}

function paintWheel(paint) {
  if (wheelPaint !== paint) return;
  paint.frame = 0;
  // Don't flash the grid for a quick burst of ticks.
  if (!paint.gridMuted && !reduceWheelMotion.matches && performance.now() - paint.startedAt >= 65) {
    paint.gridMuted = true;
    stageGrid.classList.add('wheel-grid-muted');
  }
  const view = app.ui.view;
  paintWorldTransform(view);
  if (!paint.gridMuted) paintStageGrid(view);
  scheduleWheelSettle(paint);
}

reduceWheelMotion.addEventListener('change', () => {
  if (reduceWheelMotion.matches) finishWheelZoom();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) finishWheelZoom();
});
window.addEventListener('agents-view-change', () => {
  if (document.documentElement.classList.contains('show-journeys')) finishWheelZoom();
});
export function cancelCameraAnim() {
  clearTimeout(animTimer);
  animTimer = 0;
  world.classList.remove('anim');
}

export function applyView(animate) {
  stopTitleSettle();
  stopWheelPaint();
  if (animate) {
    clearTimeout(animTimer);
    world.classList.add('anim');
    animTimer = setTimeout(function () { animTimer = 0; world.classList.remove('anim'); }, 340);
  }
  paintCamera();
}

function paintCamera() {
  const view = app.ui.view;
  // Measure before writing the transform and label styles, which do not size the stage.
  const width = app.model ? stage.clientWidth : 0, height = app.model ? stage.clientHeight : 0;
  paintWorldTransform(view);
  paintStageGrid(view);
  paintViewLabels(view.k);
  updateViewportScope(false, width, height);
}

function titleScale(k, s) {
  const lo = 1 + (s - 1) * 0.65;
  const hi = 2.25 + (s - 1) * 0.4;
  return clamp((0.82 * lo) / k, lo, hi);
}

function paintViewLabels(k) {
  // Display > Text size (1 to 1.45) enlarges map labels too; world geometry never changes.
  const s = uiScale(), more = (s - 1) / 0.45;              // 0 at 100%, 1 at 145%
  paintedTitleScale = titleScale(k, s);
  world.style.setProperty('--title-scale', paintedTitleScale.toFixed(3));
  world.style.setProperty('--win-title-gap', clamp(3.6 / k, 7, 10).toFixed(2) + 'px');
  world.style.setProperty('--frame-title-gap', clamp(5 / k, 8, 15).toFixed(2) + 'px');
  // A subgroup's title stays inside the band of its group's frame at any zoom and text size.
  const sub = subframeTitleFit(k, paintedTitleScale);
  world.style.setProperty('--subframe-title-gap', sub.gap.toFixed(2) + 'px');
  world.style.setProperty('--subframe-title-scale', (Math.floor(sub.scale * 1000) / 1000).toFixed(3));
  // world px; about 9 px on screen when far out (more with larger text), capped so two lines fit the 54 px box
  const nameSize = clamp((9.4 * s) / k, 12.5 * Math.min(s, 1.3), s === 1 ? 20 : Math.min(23, 20 * s));
  world.style.setProperty('--name-fs', nameSize.toFixed(2) + 'px');
  world.style.setProperty('--far-name-lh', s > 1 ? '1.1' : '1.18');
  world.style.setProperty('--map-meta-scale', Math.min(s, 1.18).toFixed(3));
  world.style.setProperty('--pill-cap', (1.15 + 0.15 * more).toFixed(3));
  world.style.setProperty('--inv-k', (1 / k).toFixed(4));   // world px per screen px, so marching dashes keep their size on screen
  world.style.setProperty('--att-scale', Math.max(s, s / k).toFixed(3));   // badges never read smaller than at zoom 1
  world.classList.toggle('far', nameSize > 16.5 || (s > 1 && nameSize > 15));   // no room left for the model line
}

function paintWorldTransform(view) {
  world.style.transform = 'translate(' + view.tx + 'px,' + view.ty + 'px) scale(' + view.k + ')';
}

function paintStageGrid(view) {
  let gw = (CW / 2) * view.k, gh = CH * view.k;
  if (gw < 14) { gw = CW * view.k; gh = 2 * CH * view.k; }
  if (gw < 12) {
    stageGrid.style.backgroundImage = 'none';
  } else {
    stageGrid.style.backgroundImage = '';
    stageGrid.style.backgroundSize = gw.toFixed(2) + 'px ' + gh.toFixed(2) + 'px';
    stageGrid.style.backgroundPosition = view.tx.toFixed(2) + 'px ' + view.ty.toFixed(2) + 'px';
  }
}

export function restoreView() {
  const layout = currentLayout(), viewport = layout.viewport;
  const saved = viewport || (layout.id === 'main' && store('session', VIEW_KEY));
  if (!app.ui.autofit && saved && !saved.auto && Number.isFinite(saved.k) && saved.k >= 0.12 && saved.k <= 2.6
      && [saved.tx, saved.ty].every(n => Number.isFinite(n) && Math.abs(n) <= 1e9)) {
    app.ui.view = {k: saved.k, tx: saved.tx, ty: saved.ty, auto: false};
    applyView(false);
    if (layout.subgroup && !scope.winIds.size) fit(false, false);   // its subgroup has moved since
  } else fit(false, false);
  if (!viewport && !app.ui.autofit) persistViewport();
  if (layout.id === 'main') store('session', VIEW_KEY, null);
}

// The part of the stage not covered by the group index (left) or the table (right).
export function visibleArea() {
  const index = $('index'), table = $('table-panel');
  const left = index.classList.contains('collapsed') ? 0 : index.offsetWidth + 20;
  const right = table.hidden ? 0 : table.offsetWidth;
  return { left: left, w: Math.max(200, stage.clientWidth - left - right), h: Math.max(200, stage.clientHeight) };
}

function frameBounds(f) {
  return {x0: f.x, y0: f.y - CH, x1: f.x + f.w, y1: f.y + f.h};
}

// Capture committed geometry after sync, not the transient positions during a drag.
export function packingFootprint() {
  const groups = new Map(frames.map(f => [f.g.id, frameBounds(f)]));
  const subgroups = new Map(subframes.map(f => [f.sg.id, frameBounds(f)]));
  return {layout: currentLayout().id, map: mapBounds(), groups, subgroups};
}

function mapBounds() {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  function add(x, y, w, h) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x + w); y1 = Math.max(y1, y + h); }
  app.model.wins.forEach(function (w) {
    const title = groupOf(w.id) ? 0 : 28;
    add(w.px, w.py - title, w.w, w.h + title);
  });
  frames.forEach(function (f) {
    const {x0, y0, x1, y1} = frameBounds(f);
    add(x0, y0, x1 - x0, y1 - y0);
  });
  return isFinite(x0) ? { x0: x0, y0: y0, x1: x1, y1: y1 } : { x0: 0, y0: 0, x1: 0, y1: 0 };
}

function fitGeometry(b, top) {
  const area = visibleArea();
  const padX = 24, padTop = Math.max(top, 44), padBottom = 24;
  const bw = Math.max(1, b.x1 - b.x0), bh = Math.max(1, b.y1 - b.y0);
  const availW = Math.max(120, area.w - 2 * padX);
  const availH = Math.max(120, area.h - padTop - padBottom);
  return {area, padX, padTop, bw, bh, availW, availH, k: clamp(Math.min(availW / bw, availH / bh), 0.12, 1.25)};
}

export function fitRect(b, animate, persist = true, top = 0) {
  if (persist && !canEdit()) return;
  const view = app.ui.view, {area, padX, padTop, bw, bh, availW, availH, k} = fitGeometry(b, top);
  view.k = k;
  view.tx = area.left + padX + (availW - bw * view.k) / 2 - b.x0 * view.k;
  view.ty = padTop + (availH - bh * view.k) / 2 - b.y0 * view.k;
  view.auto = false;
  applyView(animate);
  if (persist) persistViewport();
}

const FOCUS_TITLE_TOP = 42;

let fittedBounds;
export function fitChangedBounds() {
  const bounds = zoomBounds() || mapBounds();
  if (Object.keys(bounds).some(key => bounds[key] !== fittedBounds?.[key])) fit(true, false);
}

// The scale Fit would choose for the zoomed group or subgroup, without moving the camera.
export function zoomFitScale() {
  const b = zoomBounds();
  return b ? fitGeometry(b, FOCUS_TITLE_TOP).k : app.ui.view.k;
}

// Fits the whole View, or while zoomed in, the zoomed group or subgroup.
export function fit(animate, persist = true) {
  if (persist && !canEdit()) return;
  const zoomed = zoomBounds();
  const solo = zoomed || soloView();
  fittedBounds = zoomed || mapBounds();
  fitRect(fittedBounds, animate, false, solo ? FOCUS_TITLE_TOP : 0);
  if (zoomed) app.ui.zoom.fitK = app.ui.view.k;
  app.ui.view.auto = true;   // keep fitting when the browser window is resized
  if (persist) persistViewport();
}

export function fitWindow(w, animate, persist = true) { fitRect({ x0: w.px, y0: w.py - 28, x1: w.px + w.w, y1: w.py + w.h }, animate, persist); }

export function fitGroup(g, animate, persist = true) {
  const f = frames.filter(function (x) { return x.g.id === g.id; })[0];
  if (f) fitRect({ x0: f.x, y0: f.y - CH, x1: f.x + f.w, y1: f.y + f.h }, animate, persist, FOCUS_TITLE_TOP);
}

// The scale at which the current View is fitted. An empty custom View has none: any zoom out leaves it.
export function viewFitScale() {
  if (!app.model?.wins?.length) return Infinity;
  return fitGeometry(mapBounds(), soloView() ? FOCUS_TITLE_TOP : 0).k;
}

// The zoom-out floor: about 85% of the fitted View, so the map keeps some breathing room but
// never shrinks to a speck. Tiny Views cap at 0.85 rather than locking above 1.0.
function minZoomScale(fitK) {
  if (!app.model?.wins?.length) return 0.12;
  return clamp(Math.min(1.0, fitK ?? viewFitScale()) * 0.85, 0.12, 0.85);
}

export function zoomAt(px, py, factor, smooth = false, fitK) {
  smooth = smooth && !reduceWheelMotion.matches;
  const view = app.ui.view;
  // a saved viewport below the floor stays put on zoom out instead of jumping inward
  const floor = factor >= 1 ? view.k : Math.min(view.k, minZoomScale(fitK));
  const k = clamp(view.k * factor, floor, 2.6);
  if (k === view.k) {
    if (!smooth) finishWheelZoom();
    return;
  }
  if (animTimer) cancelCameraAnim();
  view.tx = px - (px - view.tx) * (k / view.k);
  view.ty = py - (py - view.ty) * (k / view.k);
  view.k = k; view.auto = false;
  // First tick, trackpad pinch and reduced motion move the camera immediately.
  // All three can reuse the drawn labels until the gesture finishes.
  if (!wheelPaint) {
    stopTitleSettle();
    wheelPaint = {frame: 0, timer: 0, startedAt: performance.now(), gridMuted: false};
  }
  const paint = wheelPaint;
  world.classList.toggle('wheel-zoom', smooth);
  world.classList.toggle('wheel-direct', !smooth);
  if (!smooth) {
    if (paint.frame) cancelAnimationFrame(paint.frame);
    paintWheel(paint);
  } else if (!paint.frame) {
    clearTimeout(paint.timer);  // the previous tick must not settle ahead of this frame
    paint.frame = requestAnimationFrame(() => paintWheel(paint));
  }
  persistViewport(true);
}

export function centerOn(a) {
  if (!canEdit()) return;
  const view = app.ui.view, r = rectOf(a), area = visibleArea();
  const ws = $('workspace');
  const chatRight = ws && $('table-panel').hidden ? (parseFloat(ws.style.getPropertyValue('--chat-inset-right')) || 0) : 0;
  const chatBottom = ws ? (parseFloat(ws.style.getPropertyValue('--chat-inset-bottom')) || 0) : 0;
  const w = Math.max(200, area.w - chatRight), h = Math.max(200, area.h - chatBottom);
  view.k = Math.max(view.k, 0.9);
  view.tx = area.left + w / 2 - (r.x + r.w / 2) * view.k;
  view.ty = h / 2 - (r.y + r.h / 2) * view.k;
  view.auto = false;
  applyView(true);
  persistViewport();
}

/* ---------- highlight: what is lit for the thing hovered or pinned ---------- */
let lit = [];
// Removing the focused chip sends a focusout, which changes the hover before the new model has any chips.
// The redraw under way lights what is hovered by then, once it has drawn them.
let clearing = false;

export function targetAgents(t) {
  const m = app.model;
  if (!t) return [];
  if (t.kind === 'agent') { const a = m.byId.get(t.id); return a ? [a] : []; }
  if (t.kind === 'window') { const w = m.winById.get(t.id); return w ? w.agents : []; }
  const g = app.arr.groups.find(g => g.id === (t.kind === 'subgroup' ? t.gid : t.id));
  const target = t.kind === 'subgroup' ? g?.subgroups?.find(sg => sg.id === t.id) : g;
  return target ? openMembers(target).flatMap(w => w.agents) : [];
}

export function refreshHighlight() {
  if (clearing) return;
  const m = app.model;
  lit.forEach(function (x) { x.classList.remove('hl', 'hl-self', 'on', 'in'); });
  lit = [];
  m.agents.forEach(function (a) { a.el.classList.remove('selected'); });
  m.wins.forEach(function (w) { w.fg.classList.remove('selected'); });
  const pin = app.ui.pin;
  if (pin && pin.kind === 'agent' && m.byId.get(pin.id)) m.byId.get(pin.id).el.classList.add('selected');
  if (pin && pin.kind === 'window' && m.winById.get(pin.id)) m.winById.get(pin.id).fg.classList.add('selected');

  const t = app.ui.hover || pin;
  const list = targetAgents(t), set = new Set(list);
  world.classList.toggle('dim', list.length > 0);
  function light(node, a, b) { node.classList.add(a); if (b) node.classList.add(b); lit.push(node); }
  if (t && t.kind === 'window' && m.winById.get(t.id)) light(m.winById.get(t.id).bg, 'hl');
  if (t && t.kind === 'group') frames.forEach(function (f) { if (f.g.id === t.id) light(f.el, 'hl'); });
  if (t?.kind === 'subgroup') {
    const f = subframes.find(f => f.g.id === t.gid && f.sg.id === t.id);
    if (f) light(f.el, 'hl');
  }
  list.forEach(function (a) { light(a.el, 'hl', t.kind === 'agent' ? 'hl-self' : null); });
  // Lit links go last so they paint over dimmed ones.
  function raise(path) {
    if (edgeG.moveBefore) edgeG.moveBefore(path, null);
    else edgeG.appendChild(path);
  }
  list.forEach(function (a) {
    a.out.forEach(function (l) { light(l.dst.el, 'hl'); light(l.path, 'on'); raise(l.path); });
    a.inn.forEach(function (l) {
      if (set.has(l.src)) return;   // drawn as an outgoing link of another agent in the set
      light(l.src.el, 'hl'); light(l.path, 'on', 'in'); raise(l.path);
    });
  });
  for (const l of [...m.bridges, ...m.links.filter(l => l.talk)]) {   // neither end is above the other
    if (!set.has(l.src) && !set.has(l.dst)) continue;
    light(l.src.el, 'hl'); light(l.dst.el, 'hl'); light(l.path, 'on'); raise(l.path);
  }
  keepMoving();
}

export function winOfGroupLabel(wid) { const g = groupOf(wid); return g ? groupName(g) : null; }
