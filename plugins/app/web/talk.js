// One card's attributable conversation. The map and Focus share the same controller on transfer.

import { app } from './state.js';
import { el, t3Env } from './util.js';
import { promoteSend, stopAgent } from './server.js';
import { cardScroller, controllers, focusThread, nearConversationEnd, readActivity, sameTarget } from './conversation.js';
import { queuedRead } from './read_queue.js';
import { holdsReload } from './reload.js';
import { noticeText, promoteNotice, sendNotice, stopNotice } from './delivery.js';
import { chatPictures, isSteerableT3, messageNode, progressExtraText, sameText, stableMessageFiles, stableMessageText } from './chat.js';
import { updateSentStatus } from './sent.js';
import { refresh } from './actions.js';
import { placeFollowUp } from './render.js';
import { isUnread, talks as listedTalks } from './marks.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOT_MS = 30_000;   // keeps polling this long after a send, whatever the agent's state says
const KEPT = 40;         // conversations kept in memory
const CLOCK_SLACK = 300;
const REPLY_SKEW = 5;   // seconds, only for the final reply on the page we asked for
const statuses = {sending: 'Sending...', uncertain: 'Delivery uncertain', not_started: 'Saved · did not start', sent: 'Sent',
  queued: 'Waiting its turn', unread: 'Not read yet', read: 'Read', no_reply: 'No reply'};

let H = null;
export function configureTalk(host) { H = host; }

const talks = new Map();   // key -> {messages, cut, sent: his own that the conversation may not hold yet, previews, hot, wrote}
const known = new Map();   // request id -> {kind, hash}: what this page itself sent, and about which version of the card
holdsReload(() => [...talks.values()].some(talk => talk.sent.some(m => ['sending', 'uncertain', 'queued'].includes(m.status))));

const keyOf = (agent, thread) => JSON.stringify([t3Env(agent), agent.id, thread, agent.ws || '']);
function talkOf(key) {
  const talk = talks.get(key) || {messages: [], cut: false, read: false, progress: null, sent: [], previews: new Map(), hot: 0, wrote: false};
  talks.delete(key);
  talks.set(key, talk);   // the latest used last
  for (const old of talks.keys()) {
    if (talks.size <= KEPT) break;
    if (!talks.get(old).wrote && ![...controllers('thread')].some(view => view.key === old)) talks.delete(old);
  }
  return talk;
}

// The threads he has written in, as the graph lists them: whether something new is there, never what it says.
const listed = (id, env, thread) =>
  listedTalks().find(t => t.thread === thread && t.agent === id && (t.env || '') === (env || '')) || null;

// One of his messages went out: it is in the conversation at once. `to` is {id, env} of the agent it went to.
export function noteSent(to, thread, message) {
  if (app.ui.obfuscate) return;
  const key = keyOf(to, thread), talk = talkOf(key);
  talk.sent.push({role: 'user', id: 'sent:' + message.request, at: Date.now() / 1000, known: new Set(talk.messages.map(m => m.id)), ...message});
  talk.wrote = true;
  talk.hot = Date.now() + HOT_MS;
  for (const view of controllers('thread')) if (view.key === key) view.sent();
}

// Whether he wrote about this version of a card, as far as this page knows.
export function wroteAbout(agent, thread, hash) {
  const talk = agent && talks.get(keyOf(agent, thread));
  return !!talk && [...talk.messages, ...talk.sent].some(message => message.role === 'user' && !!hash && message.hash === hash);
}

// Keep agent, environment and thread together. A receipt from another conversation cannot settle this one.
export function activeTalkStatuses() {
  const out = new Map();
  for (const [key, talk] of talks) {
    for (const m of [...talk.messages, ...talk.sent]) {
      if (m.role !== 'user' || !['sending', 'queued', 'uncertain', 'not_started'].includes(m.status)) continue;
      const prev = out.get(key), issue = m.status === 'uncertain' || m.status === 'not_started';
      if (!prev || (issue !== prev.hasIssue ? issue : m.at > prev.at)) {
        out.set(key, {status: m.status, at: m.at, hasIssue: issue, isSending: !issue});
      }
    }
  }
  return out;
}

export function clearTalks() {
  unmountTalk();
  talks.clear();
  known.clear();
}

// The existing Focus and Decide delegates share their redraw cycle.
export function unmountTalk() { focusThread.release(); }
export function startTalk() { focusThread.start(); }
export function settleTalk() { focusThread.settle(); }

// The node for this agent's conversation about `thread`; null where there can be none. `answer` sends one of his messages as
// the answer, and `canAnswer` says whether it could; `whole` opens the reply that a part comes from. `local`: no thread of
// its own, so only what he sent is here.
export function mountTalk(agent, thread, options = {}, mount = focusThread) {
  if (app.ui.obfuscate || !agent || !thread || app.graph?.demo) return null;
  const key = keyOf(agent, thread);
  const local = !!options.local;
  const id = JSON.stringify(['thread', key, options.topicId || '', local]);
  const view = mount.use(id, () => createView(agent, thread, key, local, options));
  view.sync(agent, options);
  return view.node;
}

// Between two redraws: something about its agent, or about what can be done with his last message, may have changed.
export function syncTalk() { focusThread.current?.sync(); }
export function syncTalkTools() { focusThread.current?.tools(); }

// Text he has selected in it would be let go by a redraw.
export function selectingTalk() {
  const selection = getSelection();
  return !selection.isCollapsed && !!focusThread.current?.node.contains(selection.anchorNode);
}

function createView(agent, thread, key, local, options) {
  const env = t3Env(agent), talk = talkOf(key);
  let cur = agent, disposed = false, loading = null, again = false, problem = '', facts = null;
  let folded = null;   // ids behind Earlier, set once as the card opens: what he can see never folds away under him
  let stopping = null, wasRunning = null;
  const promoting = new Map();   // request id -> {busy, notice}
  const drawn = new Map();   // message id -> {signature, node, answer, promote, promoteNotice}

  const node = el('section', 'fs-talk');
  node.setAttribute('aria-label', 'Conversation');
  const list = node.appendChild(el('div', 'chat-list'));
  const pictures = chatPictures(list);
  const progRow = node.appendChild(el('div', 'talk-progress'));
  progRow.hidden = true;
  const progBar = progRow.appendChild(el('div', 'talk-progress-bar'));
  progBar.setAttribute('role', 'status');
  const progDot = progBar.appendChild(el('span', 'chat-progress-dot'));
  progDot.setAttribute('aria-hidden', 'true');
  const progBody = progBar.appendChild(el('span', 'chat-progress-body'));
  const progStep = progBody.appendChild(el('span', 'chat-progress-step'));
  const progExtra = progBody.appendChild(el('span', 'chat-progress-extra'));
  const progStop = progBar.appendChild(el('button', 'chat-stop', 'Stop turn'));
  progStop.type = 'button';
  progStop.dataset.tierControl = 'talk-stop';
  const progNotice = progRow.appendChild(el('div', 'chat-meta chat-progress-notice'));
  progNotice.setAttribute('role', 'status');
  const newReplyBtn = node.appendChild(el('button', 'fs-new-reply-btn', 'New reply ↓'));
  newReplyBtn.type = 'button';
  newReplyBtn.hidden = true;
  newReplyBtn.dataset.noGuard = 'true';
  newReplyBtn.dataset.tierControl = 'talk-new-reply';
  const note = node.appendChild(el('div', 'chat-note'));
  note.setAttribute('role', 'status');
  const noteText = note.appendChild(el('span')), retry = note.appendChild(el('button', 'chat-retry', 'Retry'));
  retry.type = 'button';
  retry.addEventListener('click', () => load());

  const activeTurnId = () => talk.progress?.active_turn_id || (cur.host === 'minibrain-agent' ? cur.active_turn_id : '') || talk.progress?.turn_id || '';
  const canStopActive = () => {
    const turnId = activeTurnId();
    if (!turnId) return false;
    if (talk.progress?.can_stop === true) return true;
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
      void updateSentStatus(reqId, 'sent');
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
  let openAt = isUnread(entry(), options.topicId || ''), observedNode = null;
  let knownIncoming = null, hasUnseenBelow = false;
  const touched = e => { if (node.closest('.chat-slot, .focus-stage')?.contains(e.target)) openAt = false; };
  for (const type of ['wheel', 'pointerdown', 'keydown']) document.addEventListener(type, touched, {capture: true, passive: true});
  // In Decide next it scrolls by itself, under the options. Until he scrolls it or presses something in it, its last message
  // stays in view, or the beginning of one that is too long.
  let kept = null, reads = false;   // where he is in it while the card is drawn again; null at its end
  let followEnd = false, lastTop = 0, autoScroll = false;
  // A taller reply, a status strip or a new card footer can move the end
  // out of view without the reader moving back through the conversation.
  let readingBack = false;
  const own = () => !!node.closest('.nx-answer');
  const cancelAutoScroll = () => { autoScroll = false; };
  for (const type of ['wheel', 'pointerdown', 'keydown']) node.addEventListener(type, () => { reads = true; autoScroll = false; }, {passive: true});
  function reducedMotion() {
    return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  }
  function hideNewReply() {
    hasUnseenBelow = false;
    newReplyBtn.hidden = true;
  }
  function toEnd(smooth = false) {
    readingBack = false;
    node.classList.remove('reading-earlier');
    hideNewReply();
    const last = list.lastElementChild;
    if (!own()) {
      const scroll = cardViewport();
      followEnd = true;
      if (scroll) {
        if (smooth && !reducedMotion()) {
          autoScroll = true;
          scroll.scrollTo({top: scroll.scrollHeight, behavior: 'smooth'});
        } else {
          autoScroll = false;
          scroll.scrollTop = scroll.scrollHeight;
        }
        lastTop = scroll.scrollTop;
        return;
      }
      return last?.scrollIntoView({block: 'end', behavior: smooth && !reducedMotion() ? 'smooth' : 'auto'});
    }
    reads = false;
    node.scrollTop = node.scrollHeight;
    if (last) node.scrollTop -= Math.max(0, node.getBoundingClientRect().top + parseFloat(getComputedStyle(node).paddingTop) - last.getBoundingClientRect().top);
  }
  newReplyBtn.addEventListener('click', () => {
    toEnd(true);
    look();
  });
  let scrollHost = null;
  const cardViewport = () => cardScroller(node.closest('.fs-scroll'));
  const onHostScroll = event => {
    const scroll = cardViewport() || node;
    // Scrolls inside the message field and code samples are unrelated.
    if (event.target !== scroll) return;
    if (scroll.clientHeight) {
      const near = nearConversationEnd(scroll);
      if (near) readingBack = false;
      else if (!autoScroll && scroll.scrollTop !== lastTop) readingBack = true;
      lastTop = scroll.scrollTop;
      if (near) node.classList.remove('reading-earlier');
      if (!own()) {
        if (autoScroll) {
          if (near) { autoScroll = false; followEnd = true; }
        } else {
          followEnd = near;
        }
      }
      if (near && hasUnseenBelow) hideNewReply();
    }
    look();
  };
  function bindScrollHost() {
    // Capture both scroll positions across a resize without remounting this conversation.
    const nextHost = node.closest('.chat-expanded .fs-detail') || node.closest('.fs-scroll') || node;
    if (scrollHost === nextHost) return;
    if (scrollHost) {
      scrollHost.removeEventListener('scroll', onHostScroll, true);
      for (const type of ['wheel', 'pointerdown', 'touchstart', 'keydown']) scrollHost.removeEventListener(type, cancelAutoScroll, true);
    }
    scrollHost = nextHost;
    scrollHost.addEventListener('scroll', onHostScroll, {passive: true, capture: true});
    for (const type of ['wheel', 'pointerdown', 'touchstart', 'keydown']) scrollHost.addEventListener(type, cancelAutoScroll, {passive: true, capture: true});
  }
  function toNews() {
    if (!openAt) return;
    requestAnimationFrame(() => {
      const target = [...list.querySelectorAll('.chat-msg.in')].at(-1) || list.lastElementChild, scroll = cardViewport();
      if (openAt && !disposed && scroll) {
        target?.scrollIntoView({block: target.offsetHeight > scroll.clientHeight ? 'start' : 'nearest'});
        lastTop = scroll.scrollTop;
        followEnd = nearConversationEnd(scroll);
      }
      openAt = false;
    });
  }
  let loadedNews = 0;
  const activity = readActivity(node, {
    load, poll,
    pause() { loading?.abort(); loading = null; again = false; },
    candidate() {
      const t = entry();
      if (!observedNode || problem || !t) return null;
      const reply = drawn.get(observedNode.dataset.messageId)?.message;
      if (!reply?.at) return null;
      // Never credit a newer graph update or a later unplaced/partial message.
      const same = t.replied === loadedNews && (!t.reply_at || t.reply_at === loadedNews) &&
        reply === talk.messages.findLast(m => m.role === 'assistant');
      const skew = loadedNews - reply.at;
      return {node: observedNode, at: same && skew > 0 && skew <= REPLY_SKEW ? loadedNews : reply.at};
    },
    seen(reply) {
      const t = entry();
      if (t) H.sawTalk(t, reply.at, options.topicId || t.topic_id || '');
    },
  });
  const look = activity.look;
  const watch = new IntersectionObserver(entries => {
    const last = entries.at(-1);
    if (last?.isIntersecting && (last.intersectionRatio >= 0.5 || last.intersectionRect.height >= 60)) hideNewReply();
    look();
  }, {threshold: [0, 0.25, 0.5, 0.75, 1]});

  /* ----- reading ----- */
  async function load() {
    activity.stop();
    if (!readable() || !activity.visible()) return;
    if (loading) { again = true; return; }
    const ctrl = loading = new AbortController(), news = entry()?.replied || 0;
    let page;
    try { page = await queuedRead(cur, {env, thread, signal: ctrl.signal}); }
    catch (error) { page = {ok: false, error: error.data?.error || (error.status === 0 ? 'server' : 'unavailable')}; }
    if (loading !== ctrl) return;   // closed or masked meanwhile
    loading = null;
    if (!readable()) return;
    if (page?.ok) {
      problem = '';
      loadedNews = news;
      talk.messages = page.messages;
      talk.cut = page.cut === true;
      talk.read = true;
      talk.progress = page.progress || null;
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
      settleSent();
    } else {
      problem = page?.error || 'unavailable';
      talk.progress = null;
      const t = entry();
      if (problem === 'closed_or_missing' && activity.full && t?.replied === news && news) {
        H.sawTalk(t, news, options.topicId || t.topic_id || '');
      }
    }
    draw();
    if (page?.ok) toNews();
    look();
    if (again) {
      again = false;
      load();
    } else activity.schedule();
  }

  // His own bubble goes once the conversation holds that message. One without a request there is known by its words.
  function settleSent() {
    talk.sent = talk.sent.filter(sent => {
      const hit = talk.messages.find(message => message.role === 'user' && (message.request ? message.request === sent.request
        : !sent.known.has(message.id) && (message.at == null || message.at >= sent.at - CLOCK_SLACK) && sameText(message.text, sent.text, message.files)));
      if (!hit) return true;
      for (const other of talk.sent) other.known.add(hit.id);
      if (sent.preview && (hit.request || !hit.attachment_previews)) talk.previews.set(hit.id, sent.preview);
      hit.kind ??= sent.kind;
      hit.hash ??= sent.hash;
      if (sent.kind && hit.request) known.set(hit.request, {kind: sent.kind, hash: sent.hash});
      return false;
    });
    for (const message of talk.messages) if (message.request) Object.assign(message, {...known.get(message.request), ...message});
  }

  // Quiet unless he waits for something: a reply that comes later moves the graph's entry, which reads again.
  function poll() {
    const last = items().at(-1);
    const waits = (last?.role === 'user' && last.status !== 'no_reply') || last?.writing === true || !!entry()?.awaited;
    return readable() && ((waits && cur.run === 'running' && app.ui.live) || Date.now() < talk.hot);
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
    const made = messageNode({...message, env, at: message.at == null ? NaN : message.at * 1000, status, said: statuses[status],
      attached: message.screenshot === true, attachment: message.attachment || '', attachments: message.attachments, files: message.files || null,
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
    if (message.part) held.whole = tool('Whole reply', 'talk-whole', () => options.whole?.(message.id));
    sizes.observe(text);
    return held;
  }

  // A reply's height may change after it is drawn; a frame later keeps the end in view and looks again.
  const sizes = new ResizeObserver(() => requestAnimationFrame(() => {
    if (disposed) return;
    if (own() ? !reads : followEnd && atEnd()) toEnd();   // the field below it may have grown as well
    look();
  }));
  sizes.observe(node);
  sizes.observe(list);

  const followUp = el('a');

  // Behind Earlier: what came before his last message, and what the agent said on the way to its answer. A reply that names
  // this card, and the last one that belongs here, are never behind it.
  function fold(all) {
    if (folded || local || !talk.read) return;
    const mine = all.findLastIndex(message => message.role === 'user'), since = all.slice(mine + 1);
    const shown = new Set([all[mine], all.findLast(message => message.role === 'assistant'),
      since.findLast(message => message.placed !== 'unplaced'), ...since.filter(message => message.placed === 'line')]);
    folded = new Set(all.filter(message => !shown.has(message)).map(message => message.id));
  }

  function showEarlier() {
    const scroll = own() ? node : cardViewport(), top = scroll?.scrollTop;
    openAt = autoScroll = followEnd = false;
    reads = readingBack = true;
    folded = new Set();
    draw(true);
    if (scroll) scroll.scrollTop = own() ? 0 : top;
    if (!own()) node.classList.add('reading-earlier');
  }
  function earlier(count) {
    const button = el('button', 'fs-earlier', `Earlier (${count}${talk.cut ? '+' : ''})`);
    button.type = 'button';
    button.dataset.tierControl = 'talk-earlier';
    button.addEventListener('click', showEarlier);
    return button;
  }

  // In a short window a reply or Retry can appear above the editor after the
  // reader has scrolled to it. Keep that field in place while it is in view.
  function keepEditor() {
    const scroll = cardViewport();
    if (!scroll?.matches('.fs-detail')) return;
    const field = scroll.querySelector('.fs-foot .fs-followup-in');
    if (!field || (!scroll.scrollTop && document.activeElement !== field)) return;
    const before = field.getBoundingClientRect(), box = scroll.getBoundingClientRect();
    if (before.top < box.top || before.bottom > box.bottom + 1) return;
    return () => { scroll.scrollTop += field.getBoundingClientRect().top - before.top; };
  }

  function selectingTalkInView() {
    const selection = getSelection();
    return selection && !selection.isCollapsed && cardViewport()?.contains(selection.anchorNode);
  }

  function draw(revealingEarlier = false) {
    if (disposed) return;
    const all = items(), lastMine = all.findLast(message => message.role === 'user'), nodes = [];
    fold(all);
    const hidden = all.filter(message => folded?.has(message.id)).length;
    if (hidden) nodes.push(earlier(hidden));
    for (const message of all) {
      if (folded?.has(message.id)) continue;
      const last = message === lastMine;
      const signature = JSON.stringify([stableMessageText(message.text, message.files), message.at, message.placed,
        message.part, message.screenshot, message.attachment || '', message.attachments, message.attachment_previews, stableMessageFiles(message.files), last, message.status, message.request || '']);
      let held = drawn.get(message.id);
      if (held?.signature !== signature) {
        held = {...build(message, last), signature};
        drawn.set(message.id, held);
      }
      held.message = message;
      nodes.push(held.node);
    }
    const newestMine = lastMine && drawn.get(lastMine.id);
    placeFollowUp(followUp, cur, newestMine?.node, newestMine?.answer);
    // Only what changed moves, so selected text survives a new message.
    const restoreEditor = revealingEarlier ? null : keepEditor();
    const following = !revealingEarlier && !restoreEditor && atEnd();
    const incoming = all.findLast(m => m.role === 'assistant' && !m.writing && m.placed !== 'unplaced');
    const followReply = incoming && knownIncoming && !knownIncoming.has(incoming.id) &&
      !own() && !revealingEarlier && !readingBack && !node.classList.contains('reading-earlier') &&
      !selectingTalkInView() && activity.visible();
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
      const curTurn = activeTurnId();
      const isStopping = !!stopping?.busy || (stopping?.notice === 'Stopping...' && stopping.turnId === curTurn);
      const canStop = !masked && !demo && canStopActive();
      const rawStep = isStopping && !canStop ? 'Stopping...' : (talk.progress?.step || 'Working...');
      // Distinguish session-wide progress from verified task-attributed progress (C02).
      progStep.textContent = talk.progress?.attributed === true || !cur.name ? rawStep : `${cur.name} · ${rawStep}`;
      const extra = isStopping && !canStop ? '' : progressExtraText(talk.progress);
      progExtra.textContent = extra;
      progExtra.hidden = !extra;
      progStop.hidden = !canStop;
      progStop.disabled = isStopping;
      progStop.textContent = isStopping ? 'Stopping...' : 'Stop turn';
    }
    progNotice.textContent = showNotice && !(running && stopping.notice === 'Stopping...') ? noticeText(stopping.notice, masked) : '';
    progNotice.hidden = !progNotice.textContent;
    progRow.hidden = !running && progNotice.hidden;
    noteText.textContent = problem ? sendNotice(problem, cur.host) || 'Conversation unavailable' : '';
    note.hidden = !problem;
    node.hidden = !nodes.length && !problem && progRow.hidden;
    node.classList.toggle('due', readable() && !talk.read);   // Decide next keeps its room free, so that nothing moves
    tools();

    // Detect newly arrived incoming replies while the user is scrolled above the bottom (C16).
    const incomingMsgs = all.filter(m => m.role !== 'user' && !m.writing);
    const incomingIds = new Set(incomingMsgs.map(m => m.id));
    let arrivedNewIncoming = false;
    if (knownIncoming !== null) {
      for (const id of incomingIds) if (!knownIncoming.has(id)) { arrivedNewIncoming = true; break; }
    }
    if (talk.read) knownIncoming = incomingIds;

    // Observe the last attributable final incoming bubble (not outgoing user messages).
    const targetNode = incoming ? drawn.get(incoming.id)?.node || null : null;
    const newestChanged = observedNode?.dataset.messageId !== targetNode?.dataset.messageId;
    if (observedNode !== targetNode) {
      watch.disconnect();
      observedNode = targetNode;
      if (observedNode) watch.observe(observedNode);
    }
    bindScrollHost();
    restoreEditor?.();
    const scroll = cardViewport() || node;
    const overflowsAbove = !nearConversationEnd(scroll);
    if (followReply || (following && (newestChanged || arrivedNewIncoming || !own() || !reads))) {
      toEnd();
    } else if (arrivedNewIncoming && overflowsAbove) {
      hasUnseenBelow = true;
      newReplyBtn.hidden = false;
    }
  }

  // Follow the end whenever the end of the conversation is in view (or stayed pinned across layout changes).
  function atEnd() {
    const scroll = cardViewport() || node;
    if (!scroll?.clientHeight) return own() ? !reads : followEnd;
    const near = nearConversationEnd(scroll);
    if (own()) return near || !reads;
    return autoScroll || near || (followEnd && Math.abs(scroll.scrollTop - lastTop) <= 2);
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
    kind: 'thread', key, local, node, tools,
    unfoldTo(id) {
      openAt = false;
      if (folded?.has(id)) showEarlier();
    },
    pending: () => items().some(m => m.role === 'user' && ['sending', 'queued', 'uncertain'].includes(m.status)),
    sync(next = sameTarget(cur) ? app.model.allById.get(cur.id) : cur, given = options) {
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
      if (now === facts) {
        if (!activity.scheduled && !loading) activity.schedule();
        return;
      }
      facts = now;
      if (!activity.scheduled || !nextRunning) load();
    },
    sent() {
      if (stopping && !stopping.busy) stopping = null;
      draw();
      toEnd();
      load();
    },
    hold() { kept = own() && reads ? node.scrollTop : null; },
    shown() {
      bindScrollHost();
      activity.sync();
      if (!own()) {
        const scroll = cardViewport();
        if (scroll?.clientHeight && followEnd) toEnd();
        return;
      }
      if (kept === null) toEnd();
      else node.scrollTop = kept;
    },
    atEnd,
    toBottom() { toEnd(false); },
    syncScroll() {
      autoScroll = false;
      const scroll = cardViewport() || node;
      if (!scroll?.clientHeight) return;
      lastTop = scroll.scrollTop;
      if (!own()) {
        followEnd = nearConversationEnd(scroll);
        readingBack = !followEnd;
      }
    },
    dispose() {
      disposed = true;
      activity.dispose();
      talk.progress = null;
      stopping = null;
      promoting.clear();
      sizes.disconnect();
      pictures.dispose();
      watch.disconnect();
      if (scrollHost) {
        scrollHost.removeEventListener('scroll', onHostScroll, true);
        for (const type of ['wheel', 'pointerdown', 'touchstart', 'keydown']) scrollHost.removeEventListener(type, cancelAutoScroll, true);
      }
      scrollHost = null;
      for (const type of ['wheel', 'pointerdown', 'keydown']) document.removeEventListener(type, touched, {capture: true});
    },
  };
}
