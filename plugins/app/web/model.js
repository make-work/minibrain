import { app, findSubgroup, membership, visible } from './state.js';
// Turns a graph document into linked objects: windows with their agents, agents with
// their links, and each box's size. No DOM apart from one canvas to measure text.

import { CHIP_W, CHIP_H, GAP, GAP_Y, PAD, PAD_Y, SUB_INDENT, SUB_H, SUB_GAP_Y, SUB_LABEL_H, CW, GAPX, boxSize, colsFor } from './grid.js';
import { clamp, hostTitle, t3Env } from './util.js';
import { applyCollections, isActiveWork } from './attention.js';

const CLI = {
  codexExec: ['Codex', 'CX'], claudeCode: ['Claude Code', 'CC'], antigravity: ['Antigravity', 'AG'],
  openCode: ['OpenCode', 'OC'], cursor: ['Cursor', 'CU'], grokBuild: ['Grok Build', 'GB'],
  devin: ['Devin', 'DV'], claudeCodeGLM: ['Claude Code (GLM)', 'GL'], kimiCode: ['Kimi Code', 'KM'],
  customClaudeCompatible: ['Custom (Claude-compatible)', 'CM'],
  t3code: ['T3 Code', 'T3'],   // a thread whose own agent kind is unknown
  minibrain: ['Watched folder', 'MB']   // a brain found in a watched folder: a card without a session
};

export const cliOrder = new Map(Object.keys(CLI).map((cli, i) => [cli, i]));

let measure = null;
function titleWidth(text) {
  if (!measure) { measure = document.createElement('canvas').getContext('2d'); measure.font = '650 13px system-ui, -apple-system, sans-serif'; }
  return measure.measureText(text).width;
}

export function duration(sec) { return sec >= 3600 ? Math.round(sec / 360) / 10 + ' h' : Math.round(sec / 60) + ' min'; }

// Which of an overseer's drawn lanes can wake it: every one, or those chosen one by one.
export function wakingLanes(a) {
  const w = a.wake || {}, chosen = new Set(w.lanes || []);
  return a.out.filter(function (l) { return w.all || chosen.has(l.dst.id); });
}

// One line for an overseer's auto-wake settings, as the app's panel sets them; null for others.
function wakeSummary(a) {
  if (!a.wake || !(a.out.length || a.out_hidden)) return null;
  const w = a.wake, n = wakingLanes(a).length;
  const who = w.all ? 'all lanes' : n ? n + ' of ' + a.out.length + ' lanes' : 'off';
  const parts = [who];
  if (who !== 'off') parts.push(w.limit ? '≤' + duration(w.limit) : 'no delay');
  if (w.idle) parts.push('idle ' + duration(w.idle));
  return 'wake: ' + parts.join(' · ');
}

function mainOverseer(a) {
  let best = null;
  a.inn.forEach(function (l) { if (!best || l.src.out.length > best.out.length) best = l.src; });
  return best;
}

// Sets a box's column count, pixel and cell size, and each chip's place inside it.
// Automatic columns follow the agents currently drawn, so boxes grow and shrink.
// Columns the user fixed stay as set.
export function sizeBox(w, arr, shared) {
  const stored = (arr.windows[w.id] || shared?.windows[w.id]);
  const primary = w.agents.filter(a => !a.subagentParent);
  const n = primary.length, strips = w.agents.length - n;
  const fixed = stored?.fixed && stored.cols;
  const cols = fixed || colsFor(n + Math.ceil(strips / 2));
  // Remember only stable primary cards. Strips can widen the drawn window temporarily.
  w.colsKeep = fixed || colsFor(primary.filter(a => a.linked || a.pinned || a.brain).length);
  const emptyCells = clamp(Math.ceil((titleWidth(windowTitle(w.sourceName, w.count)) * 1.7 + 16 + GAPX) / CW), 4, 8);
  function position(agents, x, y, stride) {
    agents.forEach((a, i) => {
      a.col = i % cols;
      a.cx = x + a.col * (CHIP_W + GAP);
      a.cy = y + Math.floor(i / cols) * stride;
    });
  }
  position(primary, PAD, PAD_Y, CHIP_H + GAP_Y);
  const bottom = Math.ceil(n / cols) * (CHIP_H + GAP_Y);
  let bandHeight = 0;
  w.subagentBands = [];
  for (const parent of primary) {
    if (!parent.subagents.length) continue;
    const agents = parent.subagents.filter(a => !a.subagentCompacted);
    if (!agents.length) continue;
    const labelH = n > 1 ? SUB_LABEL_H : 0;
    const y = bottom + bandHeight + SUB_GAP_Y;
    const h = labelH + Math.ceil(agents.length / cols) * (SUB_H + SUB_GAP_Y) - SUB_GAP_Y;
    w.subagentBands.push({parent, agents, y, h, labelH});
    position(agents, PAD + SUB_INDENT, y + labelH, SUB_H + SUB_GAP_Y);
    bandHeight += SUB_GAP_Y + h;
  }
  Object.assign(w, boxSize(n, cols, emptyCells, bandHeight));
}

// The app an agent or window lives in.
export const isT3 = it => it?.host === 't3code';
export const isMinibrainAgent = it => it?.host === 'minibrain-agent';
export const hostName = it => hostTitle(it?.host);

const PLAIN_STATES = new Set(['queued', 'stopped', 'unknown']);   // said as they are, never as idle
const WAITING = { waitingForUser: 'waiting for your reply', waitingForQuestion: 'waiting for your answer', waitingForApproval: 'waiting for your approval' };

// The run state in words; `short` for a table cell.
export function stateText(a, short) {
  if (a.brain) return short ? '–' : 'no session (watched folder)';
  if (a.closed) return short ? 'closed' : 'workspace closed';
  if (a.stale) return short ? 'not confirmed' : isT3(a) ? 'not confirmed: last seen as ' + (WAITING[a.state] || a.state)
    : 'not confirmed: saved as ' + (WAITING[a.state] || a.state) + ' before the app last started';
  if (a.run === 'waiting') {
    // What only T3 Code itself can settle: the map has no card for it. Masked, the app goes unnamed.
    const settle = app.ui.obfuscate ? '' : a.answer_in_host ? 'answer' : isT3(a) && a.state === 'waitingForApproval' ? 'approval' : '';
    if (settle) {
      return short ? settle + ' in T3 Code' + (a.also_running ? ' · running' : '')
        : 'waiting for your ' + settle + ' in T3 Code' + (a.also_running ? ' · still running' : '');
    }
    if (a.also_running) return short ? 'waiting · running' : (WAITING[a.state] || 'waiting') + ' · still running';
    return WAITING[a.state] || 'waiting';
  }
  if (a.run === 'running') return a.bg_subagents > 0 ? (short ? 'background' : 'working in background') : 'running';
  if (PLAIN_STATES.has(a.state) || (isT3(a) && a.state === 'idle')) return a.state;
  return short ? a.state : 'idle, last run ' + a.state;
}

// How active an agent is, 1 (quiet) to 4, from what the snapshot says: 4 running or waiting
// for the user (and confirmed), 3 active within 15 minutes, 2 within 3 hours, 1 older or unknown.
// Takes a graph document's raw agent; the link estimate and the redraw key use it too.
export const HEAT_ACTIVE = 15 * 60, HEAT_RECENT = 3 * 3600;   // seconds
export function heatOf(raw, generated) {
  if (raw.stale !== true && (raw.state === 'running' || String(raw.state).indexOf('waitingFor') === 0)) return 4;
  if (typeof raw.last !== 'number' || typeof generated !== 'number') return 1;
  const age = Math.max(0, generated - raw.last);
  return age <= HEAT_ACTIVE ? 3 : age <= HEAT_RECENT ? 2 : 1;
}

// Follow the latest recent event. An instruction lasts longer while its target is working.
export function linkActivity(raw, target, generated) {
  if (!Number.isFinite(generated)) return null;
  let latest = -Infinity, direction = null;
  for (const kind of ['msg', 'watch', 'wake', 'attn']) {
    const at = raw[kind];
    if (Number.isFinite(at) && at > latest && generated - at <= HEAT_ACTIVE) {
      latest = at;
      direction = kind === 'msg' || kind === 'watch' ? 'down' : 'up';
    }
  }
  return direction || (target.heat === 4 && Number.isFinite(raw.msg) && generated - raw.msg <= HEAT_RECENT ? 'down' : null);
}

// Context used, in percent of the window, or null when either is unknown.
export function pctOf(raw) { return raw.used && raw.window ? Math.min(100, raw.used / raw.window * 100) : null; }

function windowTitle(name, count) { return name + (count > 1 ? ' ×' + count : ''); }

function groupLetters(n) {
  return (n >= 26 ? groupLetters(Math.floor(n / 26) - 1) : '') + String.fromCharCode(65 + n % 26);
}

function aliases(items, label) {
  return new Map(items.map(item => item.id).sort().map((id, i) => [id, label(i)]));
}

export function layoutName(layout) {
  return app.ui.obfuscate ? 'View ' + (app.layouts.indexOf(layout) + 1) : layout.name;
}

export function subgroupName(sg, groups = app.arr.groups) {
  if (!app.ui.obfuscate) return sg.name;
  for (const g of groups) {
    const index = g.subgroups?.findIndex(s => s.id === sg.id) ?? -1;
    if (index >= 0) return 'Subgroup ' + (index + 1);
  }
  return 'Subgroup';
}

export function groupName(group, names = app.model?.groupNames) { return app.ui.obfuscate ? names?.get(group.id) ?? 'Group' : group.name; }

export function subgroupPath({g, sg}) { return groupName(g) + ' › ' + subgroupName(sg); }

// The name a new View of a subgroup starts with: its path, or its own name where the path is too long.
export function subgroupViewName({g, sg}) {
  const path = g.name + ' › ' + sg.name;
  return path.length > 80 ? sg.name : path;
}

export function minibrainVersions(win) {
  const multiple = win.minibrain.length > 1;
  return win.minibrain.map(({ name, version, status }) => {
    const value = version ?? (multiple ? 'unmarked' : 'version unmarked');
    const target = status === 'outdated' ? ' (map bundles ' + win.appVersion + ')' : '';
    return (multiple ? name + ': ' : '') + value + target;
  }).join(', ');
}

function windowHay(w, g, groupNames, groups) {
  const sg = g?.subgroups?.find(s => s.members.includes(w.id));
  return [w.name, !app.ui.obfuscate && w.folder ? w.folder : '', g ? groupName(g, groupNames) : '', sg ? subgroupName(sg, groups) : ''].join(' ').toLowerCase();
}

export function refreshSearchNames(model, arr) {
  const groups = new Map(arr.groups.map(g => [g.id, g]));
  const members = membership(arr.groups);
  for (const w of model.allWins) {
    w.hay = windowHay(w, groups.get(members.get(w.id)), model.groupNames, arr.groups);
  }
}

const subagentRank = a => a.run === 'waiting' || a.run === 'failed' ? 0 : a.run === 'running' ? 1 : 2;
export function compareSubagents(a, b) {
  return subagentRank(a) - subagentRank(b) || (b.last || 0) - (a.last || 0) ||
    a.sourceName.localeCompare(b.sourceName) || a.id.localeCompare(b.id);
}

// A nested session belongs to its root card. Resolve each chain once, including
// malformed paths in older or imported snapshots, without recursing through it.
function groupSubagents(agents, byId) {
  if (!agents.some(a => a.subagent_of)) return;
  const roots = new Map(agents.filter(a => !a.subagent_of).map(a => [a, a]));
  for (const a of agents) {
    if (roots.has(a)) continue;
    const path = new Set();
    let current = a;
    while (!roots.has(current) && !path.has(current)) {
      path.add(current);
      current = byId.get(current.subagent_of);
      if (current?.win !== a.win) { current = null; break; }
    }
    const parent = roots.get(current) || null;
    for (const child of path) {
      roots.set(child, parent);
      if (!parent) continue;
      child.subagentParent = parent;
      child.subagentCompacted = !(child.run || child.linked || child.pinned || child.nowItems.length ||
        child.ackItems.length || child.laterItems.length || child.teamItems.some(isActiveWork) || child.roadmaps.length);
      parent.subagents.push(child);
    }
  }
  for (const parent of agents) {
    if (!parent.subagents.length) continue;
    parent.subagents.sort(compareSubagents);
    parent.compactedSubagents = parent.subagents.filter(a => a.subagentCompacted);
  }
}

export function buildModel(graph, arr, layout, shared) {
  const obscure = app.ui.obfuscate;
  const windowNames = obscure && aliases(graph.windows, i => 'window ' + String(i + 1).padStart(2, '0'));
  const agentNames = obscure && aliases(graph.agents, i => 'agent ' + (i + 1));
  const groupNames = obscure && aliases(arr.groups, i => 'Group ' + groupLetters(i));
  const members = membership(arr.groups);
  const groups = new Map(arr.groups.map(g => [g.id, g]));
  const allById = new Map(), allWinById = new Map();
  const allWins = graph.windows.map(function (w) {
    const count = w.count || 1;
    const sourceName = String(w.name), name = windowNames ? windowNames.get(w.id) : sourceName;
    const o = { id: w.id, name, sourceName, count, title: windowTitle(name, count),
      folder: app.ui.obfuscate ? null : (w.folder || null), workspaceColor: w.color, tab: w.tab || null, session: w.session || null, closed: w.closed === true, brain: w.brain === true, host: w.host || 'repoprompt',
      agents: [], peers: new Map(), px: 0, py: 0 };
    if (w.minibrain?.length) {
      o.appVersion = graph.appVersion;
      o.minibrain = w.minibrain.map(({ name, version, status }, i) => ({
        name: obscure ? 'Brain ' + (i + 1) : name, version, status
      }));
    }
    o.hay = windowHay(o, groups.get(members.get(o.id)), groupNames, arr.groups);
    allWinById.set(o.id, o);
    return o;
  });
  const allAgents = [];
  graph.agents.forEach(function (raw) {
    const win = allWinById.get(raw.ws);
    if (!win) return;
    const a = Object.assign({}, raw);
    a.out = []; a.inn = []; a.win = win;
    a.subagentParent = null; a.subagentCompacted = false;
    a.subagents = []; a.compactedSubagents = [];
    a.sourceName = String(a.name); a.name = agentNames ? agentNames.get(a.id) : a.sourceName; a.model = String(a.model ?? 'unknown'); a.state = String(a.state); a.cli = String(a.cli);
    // What the app last saved, shown only while it can still be true (the server marks the rest stale).
    a.stale = a.stale === true;
    a.brain = raw.brain === true;   // no session behind it: no run state, context, links or send
    a.host = raw.host || 'repoprompt';
    a.open_url = obscure ? null : (raw.open_url || null);
    a.env = t3Env(raw.open_url);   // kept while masked: it keys drafts and deliveries, and is never shown
    a.also_running = raw.also_running === true;   // asks something, and works on meanwhile
    a.answer_in_host = raw.answer_in_host === true;   // asks something that only its own app can answer
    a.bg_subagents = Number.isFinite(raw.bg_subagents) ? raw.bg_subagents : 0;
    a.stopped = raw.stopped === true;
    a.run = a.stale ? null : a.state === 'running' ? 'running' : a.state.indexOf('waitingFor') === 0 ? 'waiting' : (a.state === 'failed' || a.state === 'error') ? 'failed' : null;
    a.needs = a.run === 'waiting' || a.run === 'failed';   // needs Attention: bar count and filter read this flag
    a.heat = heatOf(raw, graph.generated);
    a.pct = pctOf(a);
    a.replies = !obscure && Array.isArray(raw.replies) ? raw.replies.filter(n => typeof n === 'number' && Number.isFinite(n)) : [];
    const c = Object.prototype.hasOwnProperty.call(CLI, a.cli) ? CLI[a.cli] : [a.cli, a.cli.slice(0, 2).toUpperCase()];
    a.cliName = c[0]; a.abbr = c[1];
    a.cliClass = a.cli === 'codexExec' ? 'codex' : a.cli === 'claudeCode' ? 'claude' : 'other';
    a.hay = (a.name + ' ' + a.model + ' ' + (a.effort || '') + ' ' + a.cliName + ' ' + (a.brain ? '' : a.stale ? 'unconfirmed' : a.state) + (a.run ? ' active ' + a.run : '') + (a.needs ? ' attention' : '') + (a.pinned ? ' pinned' : '') + (obscure ? '' : isT3(a) ? ' t3 t3code' : isMinibrainAgent(a) ? ' minibrain' : '')).toLowerCase();
    allById.set(a.id, a);
    allAgents.push(a);
  });
  const only = layout.subgroup && new Set(findSubgroup(layout.subgroup, arr.groups)?.sg.members);   // empty when it is gone
  const wins = allWins.filter(w => (!w.closed || arr.windows[w.id])
    && (only ? only.has(w.id) : visible(layout, w.id, members.get(w.id))));
  const winById = new Map(wins.map(w => [w.id, w]));
  const collections = Array.isArray(graph.collections) ? graph.collections : [];
  const attention = applyCollections(collections, allAgents, allById, obscure);
  const roadmaps = collections.filter(c => c && c.has_graph).map((r, i) => ({
    ...r,
    title: obscure ? 'Roadmap ' + (i + 1) : r.title,
    // Lane names also feed chip data attributes and drawer filters. Keep only the session mapping when masked.
    lanes: obscure ? Object.fromEntries(Object.entries(r.lanes || {}).map(([sid, info]) => [sid, {...info, lane: null}])) : r.lanes,
  }));
  allAgents.forEach(a => { a.roadmaps = []; });
  roadmaps.forEach(r => {
    if (r.owner_id && allById.has(r.owner_id)) {
      allById.get(r.owner_id).roadmaps.push({ id: r.id, title: r.title, mode: 'owner', lane: null, open: r.open, attention: r.attention });
    }
    for (const [sid, info] of Object.entries(r.lanes || {})) {
      if (sid === r.owner_id || !allById.has(sid)) continue;
      allById.get(sid).roadmaps.push({ id: r.id, title: r.title, mode: 'lane', lane: info.lane, open: info.open, attention: info.attention });
    }
  });
  const links = [], overseers = new Set();
  let linkCount = 0;
  graph.links.forEach(function (raw) {
    const l = { src: allById.get(raw.o), dst: allById.get(raw.t) };
    if (!l.src || !l.dst) return;
    l.activity = linkActivity(raw, l.dst, graph.generated);
    linkCount++;
    overseers.add(raw.o);
    if (l.src.win !== l.dst.win) {
      l.src.win.peers.set(l.dst.win, (l.src.win.peers.get(l.dst.win) || 0) + 1);
      l.dst.win.peers.set(l.src.win, (l.dst.win.peers.get(l.src.win) || 0) + 1);
    }
    l.src.linked = l.dst.linked = true;
    const src = winById.has(l.src.win.id), dst = winById.has(l.dst.win.id);
    if (!src || !dst) {
      if (src) l.src.out_hidden = (l.src.out_hidden || 0) + 1;
      if (dst) l.dst.in_hidden = (l.dst.in_hidden || 0) + 1;
      return;
    }
    l.src.out.push(l); l.dst.inn.push(l);
    links.push(l);
  });
  groupSubagents(allAgents, allById);
  for (const a of allAgents) if (!a.subagentCompacted) a.win.agents.push(a);
  const agents = allAgents.filter(a => !a.subagentCompacted && winById.has(a.win.id));
  const byId = new Map(agents.map(a => [a.id, a]));
  agents.forEach(function (a) {
    a.wakeText = wakeSummary(a);
    if (a.wakeText) a.hay += ' ' + a.wakeText.toLowerCase();
  });
  allWins.forEach(function (w) {
    // overseers first (busiest first), then agents grouped under their main overseer,
    // agents without links last
    w.agents.forEach(function (a) { a.boss = mainOverseer(a); });
    w.agents.sort(function (a, b) {
      const ra = a.linked ? 0 : a.pinned ? 1 : 2, rb = b.linked ? 0 : b.pinned ? 1 : 2;   // linked, pinned, the rest
      if (ra !== rb) return ra - rb;
      if (a.brain && b.brain && a.model !== b.model) return a.model === 'brain' ? -1 : 1;   // the brain's own card first
      const ao = a.out.length > 0, bo = b.out.length > 0;
      if (ao !== bo) return ao ? -1 : 1;
      const bySource = a.sourceName.localeCompare(b.sourceName) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      if (ao) return b.out.length - a.out.length || bySource;
      const ka = a.boss ? a.boss.sourceName + a.boss.id : '', kb = b.boss ? b.boss.sourceName + b.boss.id : '';
      return ka.localeCompare(kb) || bySource;
    });
    sizeBox(w, arr, shared);
  });
  return { groupNames, linkCount, overseerCount: overseers.size, allWins, allWinById, allAgents, allById, wins: wins, agents: agents, links: links, byId: byId, winById: winById,
    generated: graph.generated, hidden: graph.hidden || {},
    warnings: (graph.warnings || []).map(w => obscure
      ? w.replace(/^(.*? unreadable for (?:window )?)'.*'\.$/s, '$1•••.')
        .replace(/^(Roadmap |Collection )'.*'( [^'\n]*\.)$/s, '$1•••$2')
        .replace(/^(?:RepoPrompt CE|Minibrain Agent) data /, 'App data ')
        .replace(/^[^:\n/]+\/[^:\n]+:/, '•••:')
      : w),
    attention: attention, roadmaps: roadmaps };
}
