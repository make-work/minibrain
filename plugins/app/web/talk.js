// What the user and one agent said about one card, under that card. The agent's app holds the conversation: the page reads
// the one on show, and keeps what it read in memory until names are masked.

import { app } from './state.js';
import { el, t3Env } from './util.js';
import { promoteSend, readThread, stopAgent } from './server.js';
import { noticeText, promoteNotice, sendNotice, stopNotice } from './delivery.js';
import { isSteerableT3, messageNode, progressExtraText, sameText, stableMessageFiles, stableMessageText } from './chat.js';
import { refresh } from './actions.js';
import { isUnread, talks as listedTalks } from './marks.js';

const POLL_MS = 2500;
const HOT_MS = 30_000;   // keeps polling this long after a send, whatever the agent's state says
const KEPT = 40;         // conversations kept in memory
const CLOCK_SLACK = 300;
const statuses = {sending: 'Sending...', uncertain: 'Delivery uncertain', not_started: 'Saved · did not start', sent: 'Sent',
  queued: 'Waiting its turn', unread: 'Not read yet', read: 'Read', no_reply: 'No reply'};

let H = null;
export function configureTalk(host) { H = host; }

const talks = new Map();   // key -> {messages, cut, sent: his own that the conversation may not hold yet, previews, hot, wrote}
const known = new Map();   // request id -> {kind, hash}: what this page itself sent, and about which version of the card
let view = null, claimed = false;

const keyOf = (id, env, thread) => JSON.stringify([env || '', id, thread]);
function talkOf(key) {
  const talk = talks.get(key) || {messages: [], cut: false, read: false, progress: null, sent: [], previews: new Map(), opened: new Set(), hot: 0, wrote: false};
  talks.delete(key);
  talks.set(key, talk);   // the latest used last
  for (const old of talks.keys()) {
    if (talks.size <= KEPT) break;
    if (!talks.get(old).wrote) talks.delete(old);
  }
  return talk;
}

// The threads he has written in, as the graph lists them: whether something new is there, never what it says.
const listed = (id, env, thread) =>
  listedTalks().find(t => t.thread === thread && t.agent === id && (t.env || '') === (env || '')) || null;

// One of his messages went out: it is in the conversation at once. `to` is {id, env} of the agent it went to.
export function noteSent(to, thread, message) {
  if (app.ui.obfuscate) return;
  const key = keyOf(to.id, to.env, thread), talk = talkOf(key);
  talk.sent.push({role: 'user', id: 'sent:' + message.request, at: Date.now() / 1000, known: new Set(talk.messages.map(m => m.id)), ...message});
  talk.wrote = true;
  talk.hot = Date.now() + HOT_MS;
  if (view?.key === key) view.sent();
}

// Whether he wrote about this version of a card, as far as this page knows.
export function wroteAbout(agent, thread, hash) {
  const talk = agent && talks.get(keyOf(agent.id, t3Env(agent), thread));
  return !!talk && [...talk.messages, ...talk.sent].some(message => message.role === 'user' && !!hash && message.hash === hash);
}

export function clearTalks() {
  unmountTalk();
  talks.clear();
  known.clear();
}

export function unmountTalk() {
  view?.dispose();
  view = null;
}

/* ---------- the one on show ---------- */
// A redraw of the stage takes the open conversation over as it is: startTalk() before, mountTalk() where a card has one, and
// settleTalk() once that card is on the page.
export function startTalk() {
  claimed = false;
  view?.hold();
}
export function settleTalk() {
  if (!claimed) unmountTalk();
  view?.shown();
}

// The node for this agent's conversation about `thread`; null where there can be none. `answer` sends one of his messages as
// the answer, and `canAnswer` says whether it could; `whole` opens the reply that a part comes from. `local`: no thread of
// its own, so only what he sent is here.
export function mountTalk(agent, thread, options = {}) {
  if (app.ui.obfuscate || !agent || !thread || app.graph?.demo) return null;
  const key = keyOf(agent.id, t3Env(agent), thread);
  const local = !!options.local;
  if (view?.key !== key || view.local !== local) {
    unmountTalk();
    view = createView(agent, thread, key, local);
  }
  claimed = true;
  view.sync(agent, options);
  return view.node;
}

// Between two redraws: something about its agent, or about what can be done with his last message, may have changed.
export function syncTalk() { view?.sync(); }
export function syncTalkTools() { view?.tools(); }

// Text he has selected in it would be let go by a redraw.
export function selectingTalk() {
  const selection = getSelection();
  return !!view && !selection.isCollapsed && view.node.contains(selection.anchorNode);
}

function createView(agent, thread, key, local) {
  const env = t3Env(agent), talk = talkOf(key);
  let cur = agent, options = {}, disposed = false, loading = null, again = false, timer = 0, problem = '', facts = null;
  let folded = null;   // ids behind Earlier, set once as the card opens: what he can see never folds away under him
  let stopping = null, wasRunning = null;
  const promoting = new Map();   // request id -> {busy, notice}
  const drawn = new Map();   // message id -> {signature, node, more, answer, promote, promoteNotice}

  const node = el('section', 'fs-talk');
  node.setAttribute('aria-label', 'Conversation');
  const list = node.appendChild(el('div', 'chat-list'));
  const progRow = node.appendChild(el('div', 'talk-progress'));
  progRow.hidden = true;
  const progBar = progRow.appendChild(el('div', 'talk-progress-bar'));
  progBar.setAttribute('role', 'status');
  const progDot = progBar.appendChild(el('span', 'chat-progress-dot'));
  progDot.setAttribute('aria-hidden', 'true');
  const progBody = progBar.appendChild(el('span', 'chat-progress-body'));
  const progStep = progBody.appendChild(el('span', 'chat-progress-step'));
  const progExtra = progBody.appendChild(el('span', 'chat-progress-extra'));
  const progStop = progBar.appendChild(el('button', 'chat-stop', 'Stop'));
  progStop.type = 'button';
  progStop.dataset.tierControl = 'talk-stop';
  const progNotice = progRow.appendChild(el('div', 'chat-meta chat-progress-notice'));
  progNotice.setAttribute('role', 'status');
  const note = node.appendChild(el('div', 'chat-note'));
  note.setAttribute('role', 'status');
  const noteText = note.appendChild(el('span')), retry = note.appendChild(el('button', 'chat-retry', 'Retry'));
  retry.type = 'button';
  retry.addEventListener('click', () => load());

  async function requestStop() {
    if (disposed || app.ui.obfuscate || app.graph?.demo || stopping?.busy) return;
    const turnId = talk.progress?.turn_id;
    if (!turnId || talk.progress?.can_stop !== true) return;
    const reqId = H.requestId();
    stopping = {turnId, busy: true, notice: '', settledTurn: null};
    draw();
    let res;
    try { res = await stopAgent(cur.id, {env, turnId, requestId: reqId}); }
    catch (error) { res = {ok: false, status: 'error', reason: error.data?.reason || error.data?.error || (error.status === 0 ? 'app_unavailable' : 'outcome_unknown')}; }
    if (disposed || app.ui.obfuscate) return;
    if (res?.ok) {
      stopping = {turnId, busy: false, notice: 'Stopping...', settledTurn: null};
      talk.hot = Date.now() + HOT_MS;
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

  async function promoteQueued(message) {
    const reqId = message?.request;
    if (disposed || app.ui.obfuscate || app.graph?.demo || !reqId || promoting.get(reqId)?.busy) return;
    promoting.set(reqId, {busy: true, notice: ''});
    tools();
    let res;
    try { res = await promoteSend(cur.id, {env, requestId: reqId, turnId: talk.progress?.turn_id || null}); }
    catch (error) { res = {ok: false, status: 'error', reason: error.data?.reason || error.data?.error || (error.status === 0 ? 'app_unavailable' : 'outcome_unknown')}; }
    if (disposed || app.ui.obfuscate) return;
    if (res?.ok) {
      promoting.delete(reqId);
      for (const row of [...talk.sent, ...talk.messages]) {
        if (row.request === reqId && row.status === 'queued') row.status = 'sent';
      }
      talk.hot = Date.now() + HOT_MS;
      draw();
      load();
      setTimeout(refresh, 400);
    } else {
      const code = res?.reason || res?.status;
      promoting.set(reqId, {busy: false, notice: promoteNotice(code, cur.host) || 'Cannot send now'});
      tools();
      if (['not_queued', 'not_running', 'turn_changed'].includes(code)) load();
    }
  }

  const entry = () => listed(cur.id, env, thread);
  // Also when its agent or its workspace is closed: the app still has what was said.
  const readable = () => !disposed && !app.ui.obfuscate && !local && Array.isArray(app.graph?.threads) && (talk.wrote || !!entry());

  // A card with something new opens at it, unless he scrolls, types or presses something first.
  let openAt = isUnread(entry()), read = 0, inView = false, end = null;
  const touched = () => { openAt = false; };
  for (const type of ['wheel', 'pointerdown', 'keydown']) document.addEventListener(type, touched, {capture: true, passive: true});
  // In Decide next it scrolls by itself, under the options. Until he scrolls it or presses something in it, its last message
  // stays in view, or the beginning of one that is too long.
  let kept = null, reads = false;   // where he is in it while the card is drawn again; null at its end
  const own = () => !!node.closest('.nx-answer');
  for (const type of ['wheel', 'pointerdown', 'keydown']) node.addEventListener(type, () => { reads = true; }, {passive: true});
  function toEnd() {
    const last = list.lastElementChild;
    if (!own()) return last?.scrollIntoView({block: 'nearest'});
    reads = false;
    node.scrollTop = node.scrollHeight;
    if (last) node.scrollTop -= Math.max(0, node.getBoundingClientRect().top + parseFloat(getComputedStyle(node).paddingTop) - last.getBoundingClientRect().top);
  }
  function toNews() {
    if (!openAt) return;
    requestAnimationFrame(() => {
      const target = [...list.querySelectorAll('.chat-msg.in')].at(-1) || list.lastElementChild, scroll = node.closest('.fs-scroll');
      if (openAt && !disposed && scroll) target?.scrollIntoView({block: target.offsetHeight > scroll.clientHeight ? 'start' : 'nearest'});
      openAt = false;
    });
  }
  // It has been on screen once its last message was, or most of it.
  const watch = new IntersectionObserver(seen => {
    const {isIntersecting, intersectionRatio, intersectionRect} = seen.at(-1);
    inView = isIntersecting && (intersectionRatio >= 0.5 || intersectionRect.height >= 60);
    look();
  }, {threshold: [0, 0.25, 0.5, 0.75, 1]});
  // After a second there he has seen it. One that turns up just as he moves on stays new.
  let seeing = 0, counted = 0;   // the timer, and the time up to which it counts
  function look() {
    const inSight = inView && !!entry() && document.visibilityState === 'visible';
    if (inSight && read <= counted) return;
    clearTimeout(seeing);
    counted = inSight ? read : 0;
    if (inSight) seeing = setTimeout(() => { if (entry()) H.sawTalk(entry(), counted); }, 1000);
  }
  document.addEventListener('visibilitychange', look);

  /* ----- reading ----- */
  async function load() {
    clearTimeout(timer);
    timer = 0;
    if (!readable()) return;
    if (loading) { again = true; return; }
    const ctrl = loading = new AbortController(), news = entry()?.replied || 0;
    let page;
    try { page = await readThread(cur.id, {env, thread, signal: ctrl.signal}); }
    catch (error) { page = {ok: false, error: error.data?.error || (error.status === 0 ? 'server' : 'unavailable')}; }
    if (loading !== ctrl) return;   // closed or masked meanwhile
    loading = null;
    if (!readable()) return;
    if (page?.ok) {
      problem = '';
      talk.messages = page.messages;
      talk.cut = page.cut === true;
      talk.read = true;
      talk.progress = page.progress || null;
      if (stopping && !stopping.busy) {
        if (stopping.notice === 'Stopping...') {
          if (!talk.progress || talk.progress.turn_id !== stopping.turnId) stopping = null;
        } else if (stopping.settledTurn === null) {
          stopping.settledTurn = talk.progress?.turn_id || '';
        } else if (talk.progress?.turn_id && talk.progress.turn_id !== stopping.settledTurn) {
          stopping = null;
        }
      }
      settleSent();
      // The map can be a few seconds behind what he sees here. A reply that is still being written hasn't been seen yet.
      read = Math.max(news, ...page.messages.map(message => message.role === 'user' || message.writing ? 0 : message.at || 0));
    } else {
      problem = page?.error || 'unavailable';
      talk.progress = null;
      if (problem === 'closed_or_missing' && entry()) H.sawTalk(entry(), news);   // deleted in its app: nothing is left to see
    }
    draw();
    if (page?.ok) toNews();
    look();
    if (again) {
      again = false;
      load();
    } else schedule();
  }

  // His own bubble goes once the conversation holds that message. One without a request there is known by its words.
  function settleSent() {
    talk.sent = talk.sent.filter(sent => {
      const hit = talk.messages.find(message => message.role === 'user' && (message.request ? message.request === sent.request
        : !sent.known.has(message.id) && (message.at == null || message.at >= sent.at - CLOCK_SLACK) && sameText(message.text, sent.text, message.files)));
      if (!hit) return true;
      for (const other of talk.sent) other.known.add(hit.id);
      if (sent.preview) talk.previews.set(hit.id, sent.preview);
      hit.kind ??= sent.kind;
      hit.hash ??= sent.hash;
      if (sent.kind && hit.request) known.set(hit.request, {kind: sent.kind, hash: sent.hash});
      return false;
    });
    for (const message of talk.messages) if (message.request) Object.assign(message, {...known.get(message.request), ...message});
  }

  // Quiet unless he waits for something: a reply that comes later moves the graph's entry, which reads again.
  function schedule() {
    clearTimeout(timer);
    timer = 0;
    const last = items().at(-1), waits = (last?.role === 'user' && last.status !== 'no_reply') || last?.writing === true || !!entry()?.awaited;
    if (!readable() || !((waits && cur.run === 'running' && app.ui.live) || Date.now() < talk.hot)) return;
    timer = setTimeout(() => {
      if (document.visibilityState === 'visible' && node.getClientRects().length) load();
      else schedule();
    }, POLL_MS);
  }

  /* ----- drawing ----- */
  // In order of time. A message that still stands in its field, on its way or uncertain, is not here as well.
  function items() {
    const inField = new Set([...H.pendingSends.values()].map(state => state.request?.id).filter(Boolean));
    const all = talk.messages.filter(message => !message.request || !inField.has(message.request));
    for (const sent of talk.sent) {
      const after = all.findLastIndex(message => message.at == null || message.at <= sent.at);
      all.splice(after + 1, 0, sent);
    }
    return local ? all.filter(message => message.role === 'user' && ['discussion', 'follow-up'].includes(message.kind)) : all;
  }

  function build(message, last) {
    // The last one says what became of it, and any other only that it may never have arrived.
    const mine = message.role === 'user', status = mine && (last || ['uncertain', 'not_started'].includes(message.status)) ? message.status || '' : '';
    const made = messageNode({...message, at: message.at == null ? NaN : message.at * 1000, status, said: statuses[status],
      attached: message.screenshot === true, attachment: message.attachment || '', files: message.files || null,
      preview: talk.previews.get(message.id) || message.preview || null, answer: true});
    const held = {node: made};
    made.dataset.messageId = message.id;
    const tool = (label, name, run) => {
      const button = el('button', 'fs-text-btn', label);
      button.type = 'button';
      button.dataset.tierControl = name + ':' + message.id;
      button.addEventListener('click', run);
      let meta = made.querySelector('.chat-meta');
      if (!meta) meta = made.appendChild(el('div', 'chat-meta'));
      return meta.appendChild(button);
    };
    if (mine) {
      if (status === 'queued' && message.request && cur.host === 't3code') {
        held.promote = tool('Send now', 'talk-promote', () => promoteQueued(message));
        const meta = made.querySelector('.chat-meta') || made.appendChild(el('div', 'chat-meta'));
        held.promoteNotice = meta.appendChild(el('span', 'talk-promote-notice'));
        held.promoteNotice.hidden = true;
      }
      if (last) held.answer = tool('Use as my answer', 'talk-answer', () => { if (options.canAnswer?.(message)) options.answer(message); });
      return held;
    }
    const bubble = made.querySelector('.chat-bubble'), text = made.querySelector('.chat-md');
    if (message.placed === 'unplaced') {
      bubble.classList.add('loose');
      bubble.prepend(el('div', 'fs-loose', cur.name + ' did not say where this belongs'));
    }
    held.more = tool('Show all', 'talk-more', () => {
      talk.opened.add(message.id);
      clip(held, message.id);
    });
    held.text = text;
    if (message.part) held.whole = tool('Whole reply', 'talk-whole', () => options.whole?.(message.id));
    sizes.observe(text);
    return held;
  }

  // A long reply shows its first lines. Its height is known only on the page.
  function clip(held, id) {
    if (!held.text?.isConnected) return;
    const line = parseFloat(getComputedStyle(held.text).lineHeight) || 20;
    const long = !talk.opened.has(id) && held.text.scrollHeight > line * 8;
    held.text.classList.toggle('fs-clip', long);
    held.more.hidden = !long;
  }
  // A frame later: cutting it changes the very height that is being reported.
  const sizes = new ResizeObserver(entries => requestAnimationFrame(() => {
    for (const {target} of entries) {
      const id = target.closest('.chat-msg')?.dataset.messageId;
      if (id && drawn.has(id)) clip(drawn.get(id), id);
    }
    if (own() && !reads) toEnd();   // the field below it may have grown as well
  }));
  sizes.observe(node);

  // Behind Earlier: what came before his last message, and what the agent said on the way to its answer. A reply that names
  // this card, and the last one that belongs here, are never behind it.
  function fold(all) {
    if (folded || local || !talk.read) return;
    const mine = all.findLastIndex(message => message.role === 'user'), since = all.slice(mine + 1);
    const shown = new Set([all[mine], all.findLast(message => message.role === 'assistant'),
      since.findLast(message => message.placed !== 'unplaced'), ...since.filter(message => message.placed === 'line')]);
    folded = new Set(all.filter(message => !shown.has(message)).map(message => message.id));
  }

  function earlier(count) {
    const button = el('button', 'fs-earlier', `Earlier (${count}${talk.cut ? '+' : ''})`);
    button.type = 'button';
    button.dataset.tierControl = 'talk-earlier';
    button.addEventListener('click', () => {
      folded = new Set();
      draw();
      if (own()) node.scrollTop = 0;
    });
    return button;
  }

  function draw() {
    if (disposed) return;
    const all = items(), lastMine = all.findLast(message => message.role === 'user'), nodes = [];
    fold(all);
    const hidden = all.filter(message => folded?.has(message.id)).length;
    if (hidden) nodes.push(earlier(hidden));
    for (const message of all) {
      if (folded?.has(message.id)) continue;
      const last = message === lastMine;
      const signature = JSON.stringify([stableMessageText(message.text, message.files), message.at, message.placed,
        message.part, message.screenshot, message.attachment || '', stableMessageFiles(message.files), last, message.status, message.request || '']);
      let held = drawn.get(message.id);
      if (held?.signature !== signature) {
        held = {...build(message, last), signature};
        drawn.set(message.id, held);
      }
      held.message = message;
      nodes.push(held.node);
    }
    // Only what changed moves, so selected text survives a new message.
    const following = atEnd();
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
    for (const [id, held] of drawn) if (!held.node.isConnected && !nodes.includes(held.node)) drawn.delete(id);
    const masked = !!app.ui.obfuscate, demo = !!app.graph?.demo;
    const lastItem = all.at(-1);
    const waits = (lastItem?.role === 'user' && lastItem.status !== 'no_reply') || lastItem?.writing === true || !!entry()?.awaited;
    const running = !masked && !demo && !local && cur.run === 'running' && waits;
    if (cur.run !== 'running') {
      talk.progress = null;
      if (stopping && !stopping.busy && (!stopping.notice || stopping.notice === 'Stopping...')) stopping = null;
    }
    const showNotice = !masked && !demo && !!stopping?.notice && !(stopping.busy && stopping.notice === 'Stopping...');
    progBar.hidden = !running;
    if (running) {
      const isStopping = !!stopping?.busy || (stopping?.notice === 'Stopping...' && stopping.turnId === talk.progress?.turn_id);
      const canStop = !masked && !demo && talk.progress?.can_stop === true && !!talk.progress?.turn_id;
      progStep.textContent = isStopping && !canStop ? 'Stopping...' : (talk.progress?.step || 'Working...');
      const extra = isStopping && !canStop ? '' : progressExtraText(talk.progress);
      progExtra.textContent = extra;
      progExtra.hidden = !extra;
      progStop.hidden = !canStop;
      progStop.disabled = isStopping;
      progStop.textContent = isStopping ? 'Stopping...' : 'Stop';
    }
    progNotice.textContent = showNotice && !(running && stopping.notice === 'Stopping...') ? noticeText(stopping.notice, masked) : '';
    progNotice.hidden = !progNotice.textContent;
    progRow.hidden = !running && progNotice.hidden;
    noteText.textContent = problem ? sendNotice(problem, cur.host) || 'Conversation unavailable' : '';
    note.hidden = !problem;
    node.hidden = !nodes.length && !problem && progRow.hidden;
    node.classList.toggle('due', readable() && !talk.read);   // Decide next keeps its room free, so that nothing moves
    tools();
    const newest = end?.dataset.messageId !== list.lastElementChild?.dataset.messageId;
    if (end !== list.lastElementChild) {
      watch.disconnect();
      end = list.lastElementChild;
      inView = !end;
      if (end) watch.observe(end);
    }
    if (following && (newest || !own() || !reads)) toEnd();   // with nothing new, he stays where he has scrolled to
  }

  // The end of the card is in view and he scrolled there: it stays in view. A card he has not scrolled never moves.
  function atEnd() {
    const scroll = node.closest('.fs-scroll') || node, near = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 60;
    return own() ? near || !reads : near && scroll.scrollTop > 0;
  }

  function tools() {
    const masked = !!app.ui.obfuscate, demo = !!app.graph?.demo;
    for (const held of drawn.values()) {
      if (held.answer) held.answer.hidden = !options.canAnswer?.(held.message);
      if (held.whole) held.whole.hidden = !options.whole;   // its agent can close or come back meanwhile
      if (held.promote) {
        const req = held.message?.request;
        if (req && held.message?.status !== 'queued') promoting.delete(req);
        const promo = req ? promoting.get(req) : null;
        const canPromote = !masked && !demo && cur.host === 't3code' && cur.run === 'running' &&
          held.message?.status === 'queued' && !!req && H.sendEnabled(cur) && isSteerableT3(cur);
        held.promote.hidden = !canPromote;
        held.promote.disabled = !!promo?.busy;
        held.promote.textContent = promo?.busy ? 'Sending now...' : 'Send now';
        if (held.promoteNotice) {
          held.promoteNotice.textContent = !masked && promo?.notice ? noticeText(promo.notice, masked) : '';
          held.promoteNotice.hidden = !held.promoteNotice.textContent;
        }
      }
    }
  }

  return {
    key, local, node, tools,
    sync(next = app.model?.allById.get(cur.id) || cur, given = options) {
      const first = facts === null;
      const nextRunning = next.run === 'running';
      if (wasRunning === false && nextRunning && stopping && !stopping.busy && stopping.notice !== 'Stopping...') {
        stopping = null;
      }
      wasRunning = nextRunning;
      cur = next;
      options = given;
      const now = JSON.stringify([cur.run === 'running', entry()]);
      if (first || now !== facts) draw();
      else tools();
      if (now === facts) return;
      facts = now;
      load();
    },
    sent() {
      if (stopping && !stopping.busy) stopping = null;
      draw();
      toEnd();
      load();
    },
    hold() { kept = own() && reads ? node.scrollTop : null; },
    shown() {
      for (const [id, held] of drawn) clip(held, id);
      if (!own()) return;
      if (kept === null) toEnd();
      else node.scrollTop = kept;
    },
    dispose() {
      disposed = true;
      loading?.abort();
      loading = null;
      clearTimeout(timer);
      talk.progress = null;
      stopping = null;
      promoting.clear();
      sizes.disconnect();
      watch.disconnect();
      clearTimeout(seeing);
      document.removeEventListener('visibilitychange', look);
      for (const type of ['wheel', 'pointerdown', 'keydown']) document.removeEventListener(type, touched, {capture: true});
    },
  };
}
