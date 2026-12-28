// Decide next: the cards of Now one at a time, each as large as the window allows. focus.js draws the cards and sends the
// answers, as in the inbox. This module decides which card is up, places its parts in two columns, and tells what became of
// each answer. Nothing here is stored: it ends with the view.

import { app, INBOX_IN_CHAT } from './state.js';
import { el, formatSnoozeStatus, t3Env } from './util.js';
import { backlogIcon } from './attention.js';
import { agentLink, openInHostLink, syncOpenInHostLink } from './render.js';
import { hostName } from './model.js';
import { canEdit } from './actions.js';
import { questionLive, questionState } from './questions.js';
import { cameUp, showWait } from './guard.js';
import { settleTalk, startTalk, syncTalk } from './talk.js';
import { topicIdFor } from './inbox.js';

let H = null, F = null;   // what panels.js and focus.js lend; focus.js keeps the state of this view in fs.next
const deciding = () => F.fs.next;
const cardUp = () => F.root.querySelector('.nx-shell > .nx');
const ownerOf = it => app.model.allById.get(it.agentId || it.closedAgentId);

/* ---------- which card is up ---------- */
function everyItem(round = deciding()) {
  const {allNow, allLater, allComing, allTeam} = app.model.attention, {item} = round, asked = F.fs.question;
  const items = new Map([...allTeam, ...allComing, ...allLater, ...allNow].map(it => [F.itemKey(it), it]));
  // A question stays while the map cannot read its agent.
  if (item?.question && asked?.ref === item.id && !items.has(F.itemKey(item)) && questionLive(asked)) items.set(F.itemKey(item), item);
  return items;
}

// An answer on its way counts as given until it turns out otherwise. One that may have arrived waits for him again.
function onItsWay(it) {
  if (it.question) return ['sending', 'recorded'].includes(questionState(it).phase);
  if (it.bridge) return F.answeringBridges.has(it.id);
  const state = H.pendingSends.get(F.cardKey('task', it));
  return !!state && !!(state.busy || state.marking) && !state.uncertain;
}
const asks = it => !!it && !F.isReadOnlyItem(it) && !it.snoozedUntil && !F.isResolvedForFocus(it) && !onItsWay(it) &&
  !it.approval && it.kind !== 'approval' && !it.answer_in_host;

// The cards that wait, in the order they come up: the one on show, those that came back, the rest of Now, then the skipped
// ones, as long as they are in Now.
function queue(n = deciding()) {
  if (!n) return [];
  const items = everyItem(n), now = F.waiting(n.scope).map(F.itemKey);
  const inScope = new Set(now), skipped = new Set(n.skipped);
  const order = [n.key, ...n.back, ...now.filter(key => !skipped.has(key)), ...n.skipped.filter(key => inScope.has(key))];
  return [...new Set(order)].filter(key => (!INBOX_IN_CHAT || inScope.has(key)) && asks(items.get(key)));
}

const without = (keys, key) => keys.filter(other => other !== key);

// Brings a card up, or Round complete without one.
function show(key) {
  const n = deciding(), item = everyItem().get(key) || null;
  H.closeSnoozePicker(false);
  const owner = item && ownerOf(item);
  Object.assign(n, {key: item && key, item, fate: '', word: '', was: null, fresh: true,
    complete: !item, workspace: owner?.ws, environment: t3Env(owner)});
  F.fs.selectedKey = n.key;
  if (item) F.fs.selectedTopicId = topicIdFor(item);
  F.render();
}

function advance() {
  const n = deciding();
  n.key = null;
  const [key] = queue();
  // Never widen the project filter silently (D22, §7.4); Round complete offers an explicit All projects action.
  show(key);
}

// Back to a card he asked for. The one he leaves for it comes right after.
function bringUp(key) {
  const n = deciding();
  n.skipped = without(n.skipped, key);
  n.back = without(n.back, key);
  if (n.key && n.key !== key) n.back = [n.key, ...without(n.back, n.key)];
  n.last = null;
  if (asks(everyItem().get(key)) && (!INBOX_IN_CHAT || queue().includes(key))) show(key);
  else advance();
}

export function startDeciding() {
  const {selectedKey} = F.fs;
  if (INBOX_IN_CHAT) F.begin();
  F.fs.pausedNext = null;
  F.fs.next = {
    key: null, item: null,   // the card on show, as he reads it: a newer version waits until he asks for it
    fate: '', word: '',      // 'changed' or 'ended' meanwhile, and what it says about that
    was: null,               // what the version before it said
    back: [], skipped: [],   // keys: those that came back, and those put off to the end of this round
    sent: new Map(),         // key -> the header's line for an answer on its way
    last: null,              // the line in the header: what became of the last thing he did
    touched: new Set(),      // keys of the cards on which no option is chosen for him any more
    steps: new Map(),        // question ref -> which of its questions is up
    project: F.fs.project, scope: INBOX_IN_CHAT ? F.scope() : null,
  };
  const waiting = queue();
  const selected = INBOX_IN_CHAT ? waiting.includes(selectedKey) : asks(everyItem().get(selectedKey));
  show(selected ? selectedKey : waiting[0]);
}

export function pausedQueueCount() {
  const paused = F?.fs?.pausedNext;
  if (!paused) return 0;
  const remaining = queue(paused).length;
  if (!remaining && !paused.sent.size) {
    F.fs.pausedNext = null;
    return 0;
  }
  return remaining;
}

export function resumeDeciding() {
  const paused = F.fs.pausedNext;
  if (!paused) return startDeciding();
  F.fs.pausedNext = null;
  if (INBOX_IN_CHAT) {
    F.begin();
    F.fs.agentId = paused.scope.agentId;
    if (F.fs.query !== paused.scope.query) F.restoreSearch(paused.scope);
    F.fs.revealed = paused.scope.reveal;
  }
  F.fs.project = paused.project || F.fs.project;
  F.fs.next = paused;
  const waiting = queue(paused);
  if (INBOX_IN_CHAT && paused.item && waiting.includes(paused.key)) {
    // The version that was visible at pause stays until Show change.
    F.fs.selectedKey = paused.key;
    F.fs.selectedTopicId = topicIdFor(paused.item);
    F.render();
    cameUp(F.root);
    showWait(F.root);
    cardUp()?.focus({preventScroll: true});
  } else show(waiting[0]);
}

// Pause Decide next on a receipt's conversation while keeping Resume (n) available.
function pauseOnReceipt(line) {
  const n = deciding();
  if (!n || !line) return;
  H.closeSnoozePicker(false);
  n.project = F.fs.project;
  const hasMore = queue(n).length > 0 || n.sent.size > 0;
  F.fs.pausedNext = hasMore ? n : null;
  F.fs.next = null;
  F.inspectTopic(line.topicId || topicIdFor(line.key));
}

// Back to the list, with this card open. False when the view was not open.
export function leaveDeciding() {
  const n = deciding();
  if (!n) return false;
  H.closeSnoozePicker(false);
  n.project = F.fs.project;
  const remaining = queue(n).length;
  F.fs.pausedNext = (remaining > 0 || n.sent.size > 0) ? n : null;
  F.fs.next = null;
  F.render();
  if (INBOX_IN_CHAT) F.list();
  return true;
}

/* ---------- what he does, and what becomes of it ---------- */
function tell(line) {
  deciding().last = line;
  syncHead();
}

// He has answered, and the next card comes up at once. `label` and `words` say what he answered; `check` asks again what
// became of it. False outside this view.
export function decided(it, {label = '', words = '', picture = '', text = '', check = null}) {
  const n = deciding(), key = F.itemKey(it), topicId = topicIdFor(it), agent = F.ownerLabel(it);
  if (!n || (INBOX_IN_CHAT && n.key !== key)) return false;
  const name = [label, words && '“' + words + '”'].filter(Boolean).join(': ') || 'Screenshot';
  const line = {key, topicId, hash: it.content_hash, title: it.title || name, name, picture, agent, check, text: text || `Sending to ${agent}…`};
  n.sent.set(key, line);
  n.last = line;
  n.back = without(n.back, key);
  n.skipped = without(n.skipped, key);
  advance();
  return true;
}

// A link temporarily parks a round in its return place. Its outstanding
// receipts still belong to it, even if another round is now on screen.
export function pendingDecision(key) {
  if (!INBOX_IN_CHAT) return null;
  const {next, pausedNext, linkOrigin} = F.fs, from = linkOrigin?.place;
  return [next, pausedNext, from?.next, from?.pausedNext].find(n => n?.sent.has(key));
}

function syncResult(n) {
  if (n === deciding()) {
    if (n.item) syncNext();
    else F.render();
  } else if (INBOX_IN_CHAT && n === F.fs.pausedNext) F.syncPaused();
}

// The answer arrived. `open`: its card still asks, so it comes again, at the end of this round. False when nothing here
// tells of it.
export function arrived(key, text, {reopen = false, open = false, checkedRound = null} = {}) {
  const n = pendingDecision(key) || deciding() || F?.fs?.pausedNext;
  const line = n && (n.sent.get(key) || (n.last?.key === key ? n.last : null));
  // A card's own Check can confirm an uncertain answer after its header receipt was cleared.
  if (!n || (INBOX_IN_CHAT && !line && !(checkedRound === n && n.key === key))) return false;
  n.sent.delete(key);
  if (open) n.skipped = [...without(n.skipped, key), key];
  if (line && (n.last === line || n.key === key)) {
    n.last = {...line, text, tone: 'arrived', act: reopen ? {label: 'Reopen', run: reopenLast} : null};
  }
  const active = n === deciding();
  if (active && n.key === key) advance();   // checked on the card itself
  else if (INBOX_IN_CHAT) syncResult(n);
  else if (active) syncNext();
  return active && !!line;
}

// An answer, or a `message` about a card he has left, did not arrive or may not have: that card comes next. It never takes
// him away from the one he is on. False when it does not wait for him any more.
export function cameBack(key, {message = false, unsure = null, text = ''} = {}) {
  const n = (!message && pendingDecision(key)) || deciding(), it = n && everyItem(n).get(key);
  const state = it && H.pendingSends.get(message ? F.messageKey(it) : F.cardKey('task', it));
  if (state?.busy) return true;   // it is being checked
  unsure ??= !!state?.uncertain;
  if (!it || (INBOX_IN_CHAT && (!asks(it) || !F.waiting(n.scope).some(item => F.itemKey(item) === key)))) {
    if (INBOX_IN_CHAT && n?.sent.delete(key)) {
      // There is no longer a matching card for Show or Check. End the
      // sending receipt without offering to act on a different owner.
      if (n.last?.key === key) n.last = {name: n.last.name, tone: unsure ? 'unsure' : 'bad',
        text: text || (unsure ? 'May not have arrived' : 'Not sent to ' + n.last.agent)};
      syncResult(n);
    }
    return false;
  }
  const idle = state?.failed === 'not_started';
  const line = n.sent.get(key) || (n.last?.key === key ? n.last : {key, topicId: topicIdFor(it), title: it.title, name: it.title, agent: F.ownerLabel(it)});
  n.sent.delete(key);
  if (!INBOX_IN_CHAT && !asks(it)) return false;
  if (n.key !== key && !n.back.includes(key)) n.back.push(key);
  n.skipped = without(n.skipped, key);
  n.last = {
    ...line, tone: unsure || idle ? 'unsure' : 'bad',
    text: text || (idle ? line.agent + ' did not start' : unsure ? 'May not have arrived' : 'Not sent to ' + line.agent),
    act: unsure && state && line.check && H.canCheck(state) ? {label: 'Check', run: () => checkLast(state)} : {label: 'Show', run: () => bringUp(key)},
  };
  syncResult(n);
  return n === deciding();
}

async function checkLast(state) {
  const n = deciding(), line = {...n.last, text: 'Checking…', act: null};
  tell(line);
  await line.check();
  if (deciding() === n && n.last === line && !state.busy) cameBack(line.key);   // its agent could not be asked
}

async function reopenLast() {
  const n = deciding(), line = n.last;
  tell({...line, act: null});
  const reopened = await F.reopen(everyItem().get(line.key), line.hash);
  if (deciding() !== n || (!reopened && n.last?.key !== line.key)) return;
  if (!reopened) return tell(line);
  n.touched.add(line.key);
  bringUp(line.key);
  tell({...line, tone: '', text: 'Taken back', act: null});
}

const undo = (key, run = () => {}) => ({label: 'Undo', run: () => { run(); bringUp(key); }});

function skip() {
  const n = deciding(), {key, item} = n;
  n.back = without(n.back, key);
  n.skipped = [...without(n.skipped, key), key];
  n.last = {key, name: item.title, text: 'Skipped', act: undo(key)};
  advance();
}

// He has snoozed the card on show.
export function snoozed() {
  const n = deciding(), it = n?.item && everyItem().get(n.key), {key} = n || {};
  if (!it?.snoozedUntil) return;
  n.last = {key, name: it.title, text: formatSnoozeStatus(it.snoozedUntil), act: undo(key, () => {
    const live = everyItem().get(key);
    if (live?.snoozedUntil === it.snoozedUntil) H.applySnooze(live, null);
  })};
  advance();
}

// He has dismissed the card on show without answering.
export function dismissed(it, undoFn, opId = null) {
  const n = deciding();
  if (!n || !it) return false;
  const key = F.itemKey(it), topicId = topicIdFor(it);
  n.back = without(n.back, key);
  n.skipped = without(n.skipped, key);
  const line = {
    key, topicId, opId, hash: it.content_hash, title: it.title, name: it.title, text: 'Dismissed',
    act: undoFn ? {label: 'Undo', run: async () => {
      const cur = deciding();
      if (!cur || cur.last?.opId !== opId) return;
      const pendingLine = {...cur.last, act: null};
      tell(pendingLine);
      const restored = await undoFn();
      if (deciding() !== cur) return;
      if (!restored) {
        if (cur.last === pendingLine) tell(line);
        return;
      }
      if (cur.last === pendingLine) {
        bringUp(key);
        tell({...pendingLine, tone: '', text: 'Restored', act: null});
      } else if (!cur.back.includes(key) && cur.key !== key) {
        cur.back.push(key);
        syncNext();
      }
    }} : null,
  };
  n.last = line;
  advance();
  return true;
}

// A question was read, or its answer is on its way, recorded or refused. True when the header tells of it.
export function questionMoved(entry, outcome) {
  const key = (entry.source || 't3:question') + '/' + entry.ref;
  const n = (outcome && pendingDecision(key)) || deciding();
  if (!n) return false;
  if (outcome === 'recorded') return arrived(key, 'Sent to ' + n.sent.get(key)?.agent);
  if (outcome) return cameBack(key, {unsure: entry.phase === 'closed' && !entry.reload});
  if (n.key !== key) return false;
  if (entry.phase === 'sending') {
    const {answers} = questionState(n.item);
    return decided(n.item, {label: answers.length > 1 ? answers.length + ' answers' : answers[0]});
  }
  cameUp(F.root);   // what is read now has buttons of its own
  return false;
}

// Which part of a question with several is up, and the way to another: its buttons wait like those of a new card.
export function stepOf(ref) {
  const n = deciding();
  return n && {at: n.steps.get(ref) || 0, go: at => {
    n.steps.set(ref, at);
    cameUp(F.root);
    F.render();
    cardUp().querySelector('.nx-rest').scrollTop = 0;
  }};
}

/* ---------- a newer version, or the end, of the card he is reading ---------- */
// What a card shows here. A revision that changes none of it is no news to him. Of its own page only the hash tells.
const face = it => JSON.stringify([it.preview && it.content_hash, it.agentId, it.bridgeTo, it.bridgeEnv, it.pending_interaction_id,
  it.approval, it.answer_in_host, it.title, it.nowReason, it.summary, it.next, it.continuing, it.impact, it.stakes, it.gate, it.due,
  it.dueAt, it.waitingOn, it.choices, it.actions, it.image?.url, it.prevImage?.url, it.metrics, it.checks, it.table]);

function look() {
  const n = deciding(), {item} = n;
  if (!item || n.fresh) return;
  const live = everyItem().get(n.key), source = app.graph.collections?.find(col => col.id === item.source), who = F.ownerLabel(item);
  let fate = '', word = '';
  if (!live && (item.question || item.bridge)) [fate, word] = ['ended', 'No longer waiting'];
  else if (!live && source && !source.incomplete) [fate, word] = ['ended', who ? who + ' closed this' : 'Closed'];
  else if (INBOX_IN_CHAT && live && live.agentId === item.agentId && (n.workspace !== ownerOf(live)?.ws ||
      n.environment !== t3Env(ownerOf(live)))) [fate, word] = ['ended', 'Agent changed'];
  else if (live && F.isReadOnlyItem(live)) [fate, word] = ['ended', 'No longer waiting'];
  else if (live && F.isDismissedForFocus?.(live)) [fate, word] = ['ended', 'Dismissed in another window'];
  else if (live && F.isResolvedForFocus(live)) [fate, word] = ['ended', 'Answered in another window'];
  else if (live && (face(live) !== face(item) || (INBOX_IN_CHAT && live.content_hash !== item.content_hash &&
      F.hasPins(F.messageKey(item))))) [fate, word] = ['changed', 'Changed just now'];
  else if (live && live.content_hash !== item.content_hash) adopt(item, live.content_hash);
  if (fate !== n.fate) cameUp(F.root);
  Object.assign(n, {fate, word});
}

// What he did on this card counts for the version that is current, as that one looks the same.
function adopt(it, hash) {
  const key = F.messageKey(it), was = it.content_hash;
  for (const kept of [F.wordsFor, F.answeredInWords]) if (kept.get(key) === was) kept.set(key, hash);
  if (!cardUp()?.querySelector('.rc-choice-row.selected')) deciding().touched.add(F.itemKey(it));   // nor is an option chosen for him now
  H.cardHashes.set(F.cardKey('task', it), hash);
  it.content_hash = hash;
}

// Seeing the new version is his review of it: his words count for it, and what he had picked does not.
function showChange() {
  const n = deciding(), was = said(cardUp()), it = everyItem().get(n.key) || n.item, key = F.cardKey('task', it), words = F.messageKey(it);
  H.cardChoices.set(key, '');   // nothing selected in the list either, not the recommended one
  H.cardHashes.set(key, it.content_hash);
  if (F.wordsFor.has(words)) F.wordsFor.set(words, it.content_hash);
  n.touched.add(n.key);
  Object.assign(n, {item: it, was, fate: '', word: '', fresh: true, workspace: ownerOf(it)?.ws, environment: t3Env(ownerOf(it))});
  F.render();
}

const TEXTS = ['.fs-title', '.fs-body > p', '.fs-facts > :not(.nx-word)', '.fs-continuing-text', '.impact-stripe > span', '.rc-gate-text',
  '.rc-opt-lbl', '.rc-choice-desc', '.rc-kpi-val', '.rc-kpi-lbl', '.rc-check-lbl', '.rc-check-meta', '.rc-cmp-table :is(th, td)'];
// A paragraph is itself wherever it stands, an option goes by its letter, and the rest by its place.
const placeOf = (node, part, i) => part + (part === '.fs-body > p' ? node.textContent : node.closest('[data-choice]')?.dataset.choice ?? i);

// What a card says, part by part, and the pictures it shows.
function said(card) {
  const texts = new Map(), pictures = new Set([...card.querySelectorAll('.nx-stage img, .rc-choice-row > img')].map(img => img.src));
  for (const part of TEXTS) card.querySelectorAll(part).forEach((node, i) => texts.set(placeOf(node, part, i), node.textContent));
  return {texts, pictures};
}

function markNew(card, {texts, pictures}) {
  for (const part of TEXTS) card.querySelectorAll(part).forEach((node, i) => {
    if (texts.get(placeOf(node, part, i)) === node.textContent) return;
    const mark = el('mark', 'nx-changed');
    mark.append(...node.childNodes);
    node.append(mark);
  });
  for (const img of card.querySelectorAll('.rc-choice-row > img')) img.classList.toggle('nx-changed', !pictures.has(img.src));
  if (!card.querySelector('.nx-changed')) card.querySelector('[data-tier-control^="preview:"]')?.classList.add('nx-changed');   // then it is in there
}

/* ---------- the two columns ---------- */
const parts = new WeakMap();   // a placed card -> its buttons, which the card itself shows, hides and disables

function button(cls, label, run, control) {
  const btn = el('button', cls, label);
  btn.type = 'button';
  btn.dataset.fsCtrl = control;
  btn.addEventListener('click', run);
  return btn;
}

function smallPicture(url) {
  const img = el('img');
  img.alt = '';
  img.draggable = false;
  img.addEventListener('error', () => { img.hidden = true; H.refreshTaskImage(url); });
  img.src = url;
  return img;
}

// Places the parts of a card from the inbox: the question on the left, what he answers with on the right. A part that a card
// does not have is no matter, and one that is not known here stays where it was.
function place(card, it) {
  const one = sel => card.querySelector(sel), all = sel => [...card.querySelectorAll(sel)], control = name => one(`[data-tier-control^="${name}:"]`);
  const ask = one('.fs-scroll'), foot = one('.fs-foot') || el('div', 'fs-foot'), agent = ownerOf(it), actions = !!it.actions?.length;

  // What works on the list, on the whole agent or beside the decision stays in the inbox. Why nobody can take an answer is said.
  for (const node of all('.copy-ref, [data-tier-control^="roadmap:"], .fs-agent-tools, .fs-agent-model, .fs-nested' +
    (INBOX_IN_CHAT ? '' : ', .fs-message-label') +
    (agent && !agent.closed ? ', .fs-run-pill' : ''))) node.remove();
  const tools = one('.fs-item-tools');
  if (tools?.childElementCount) one('.fs-agent-line')?.append(tools);
  else tools?.remove();

  const question = one('.fs-q'), asked = question ? placeQuestion(one, question) : one('.fs-title');
  const hero = one('.rc-hero-wrap');
  if (hero) placePicture(one, hero);
  ask.classList.toggle('flat', !hero);

  const rest = el('div', 'nx-rest'), options = one('.rc-choice-list');
  for (const row of all('.rc-choice-row[data-choice]')) {
    const url = it.choices.find(choice => choice.key === row.dataset.choice)?.image?.url;
    if (url) row.prepend(smallPicture(url));
  }
  if (options) {
    asked.id ||= 'nx-asked';
    options.classList.add('nx-opts');
    options.setAttribute('role', 'group');
    options.setAttribute('aria-labelledby', asked.id);
  }
  if (options) rest.append(options);
  one('.fs-decide')?.remove();
  question?.remove();

  // The field, with what it sends in it; the answer; and what puts the card off.
  const field = one('.fs-question-in'), discuss = control('message-send'), send = control('send'), answer = control('answer');
  const attach = one('.fs-foot-actions .attach-btn, .fs-followup-row .attach-btn');
  const hasFullOpen = Boolean(one('.fs-foot-right .fs-link-btn'));
  const hostOpen = one('.fs-foot-actions .host-open-link, .fs-followup-row .host-open-link') || (!hasFullOpen && agent ? (() => {
    const link = openInHostLink(agent);
    link.dataset.tierControl = 'host-open:' + F.itemKey(it);
    return link;
  })() : null);
  const say = one('.fs-followup-row') || (field && el('div')), bar = el('div', 'nx-say-end');
  if (say) {
    if (attach) bar.append(attach);
    if (hostOpen) bar.append(hostOpen);
    if (discuss) bar.append(discuss);
    say.classList.add('nx-say');
    say.append(...[field, bar].filter(Boolean));
    say.addEventListener('click', e => { if (!e.target.closest('button, a, textarea')) say.querySelector('textarea').focus(); });
  }
  const act = el('div', 'nx-do'), quiet = el('div', 'nx-quiet'), check = control('check'), status = one('.fs-foot > .card-send-status');
  act.append(...(one('.fs-foot-right')?.children || []));
  const href = !app.ui.obfuscate && agent && !agent.closed ? agentLink(agent) : null;
  if (!act.childElementCount && href) act.append(H.taskLink(href, 'Open in ' + hostName(agent) + ' ↗', 'fs-pri-btn fs-link-btn'));
  if (!act.querySelector('.fs-pri-btn')) act.lastElementChild?.classList.replace('fs-sec-btn', 'fs-pri-btn');
  if (check) {
    check.classList.add('fs-pri-btn');
    act.append(check);
  }
  const own = button('fs-pri-btn nx-own', '', () => deciding().fate === 'changed' ? showChange() : leaveEnded(), 'decide-on');
  act.append(own);
  const later = button('fs-quiet-btn nx-skip', 'Skip', skip, 'skip');
  const dismiss = one('.fs-foot-left > .fs-dismiss-btn');
  quiet.append(...[later, one('.fs-snooze-slot'), one('.fs-foot-left > :is(.snooze-btn, .snooze-group, .snooze-badge)'), dismiss].filter(Boolean));
  one('.fs-foot-actions')?.remove();
  foot.append(...[one('.rc-pins-list'), one('.fs-message') || say, act, quiet].filter(Boolean));
  foot.classList.add('nx-foot');

  const side = el('section', 'nx-answer');
  side.append(...[rest, one('.fs-talk'), foot].filter(Boolean));
  ask.classList.add('nx-ask');
  card.classList.add('nx');
  card.classList.toggle('alone', !options && !actions && !!(send || field));   // his words are the only answer
  card.replaceChildren(ask, side);
  parts.set(card, {own, later, send, answer, act, bar, status, actions, open: status?.querySelector('a') || null});
  return card;
}

// The picture takes the room that is left, and what was a version switch beside the title goes into it.
function placePicture(one, hero) {
  const versions = one('.rc-ver-switch');
  hero.classList.add('nx-stage');
  hero.querySelector('.rc-hero-img').decoding = 'sync';   // drawn with the rest, so that a redraw does not flicker
  if (versions) {
    versions.classList.add('nx-switch');
    ['Before', 'After'].forEach((name, i) => { versions.children[i].textContent = name; });
    hero.querySelector('.rc-hero-box').append(versions);
  }
  hero.closest('.fs-decide')?.before(hero);
}

// A question is the title of its card, and its tags are its facts. Returns what holds its words.
function placeQuestion(one, question) {
  const title = one('.fs-title'), text = question.querySelector('.fs-q-text'), tags = [...question.querySelectorAll('.fs-q-meta > *')];
  if (tags.length) factsOf(one('.fs-top')).append(...tags);
  if (text.textContent.length <= 160 && !text.textContent.includes('\n')) {
    title.textContent = text.textContent;
    return title;
  }
  const body = el('div', 'tier-body fs-body');   // too long for a title
  body.append(el('p', 'fs-lead nx-whole', text.textContent));
  one('.fs-top').after(body);
  return body.firstChild;
}

function factsOf(top) {
  return top.querySelector('.fs-facts') || top.appendChild(el('div', 'fs-facts'));
}

/* ---------- drawing ---------- */
// Everything that a card shows besides its own words. While this stays the same, a refresh leaves the card alone.
function signOf(it) {
  const agent = ownerOf(it), asked = it.question && questionState(it), field = cardUp()?.querySelector('.fs-followup-in');
  return JSON.stringify([it.content_hash, it.agentId, it.closedAgentId, it.agent_why, it.projectName, Number.isFinite(it.snoozedUntil) ? it.snoozedUntil : it.snoozedUntil ? 'indefinite' : null, it.overdue, it.days_until_due, it.reply, canEdit(),
    agent && [agent.name, agent.abbr, agent.stopped, agent.closed, H.sendEnabled(agent), agentLink(agent)], asked && [asked.phase, asked.notice],
    !!field && field.value.trim() !== F.unsentMessage(F.messageKey(it)).words]);
}

function frame() {
  const shell = el('div', 'nx-shell'), head = el('div', 'fs-window'), end = el('div', 'fs-window-end'), tools = el('div', 'fs-window-tools fs-tools item-controls');
  const name = el('span', 'sr-only', 'Decide next'), last = el('div', 'nx-last'), list = button('', 'List', leaveDeciding, 'list');
  name.id = 'tier-now';   // names the window, as the tab does in the list
  last.setAttribute('role', 'status');
  list.prepend(backlogIcon());
  tools.append(list);
  const host = openInHostLink(null);
  host.dataset.fsCtrl = 'open-app';
  end.append(el('span', 'nx-left'), host, tools);
  head.append(name, last, end);
  F.reviewWindowButtons(head, tools, {round: true});
  shell.append(head, el('div'));
  return shell;
}

function progress(left, sending) {
  return sending ? `${left} left · ${sending} sending` : left ? `${left} left` : '';
}

// A reply can fail after the last card. Keep the receipt visible and let
// him return to that card without announcing that the round is complete.
function renderRoundDone(n, left) {
  const sending = [...n.sent.values()];
  const narrowed = F.fs.project !== 'All' || !!(INBOX_IN_CHAT && n.scope?.query?.trim());
  const otherNow = left || !narrowed ? 0 : INBOX_IN_CHAT
    ? F.waiting({...n.scope, project: 'All', query: ''}).filter(asks).length
    : F.allWaitingCount();
  if (!left && !sending.length && !n.last && !otherNow) return F.allClear();
  const detail = el('div', 'fs-detail');
  const box = el('div', 'fs-all-clear');
  const stopped = INBOX_IN_CHAT && !n.last?.key && ['bad', 'unsure'].includes(n.last?.tone);
  if (!left && !sending.length && !stopped) {
    const circle = el('div', 'fs-clear-circle', '✓');
    circle.setAttribute('aria-hidden', 'true');
    box.appendChild(circle);
  }
  const heading = progress(left, sending.length) || (stopped ? n.last.text : 'Round complete');
  box.appendChild(el('div', 'fs-clear-title', heading));
  if (sending.length) {
    const list = el('div', 'nx-round-receipts');
    for (const line of sending) {
      const btn = el('button', 'fs-sec-btn nx-receipt-chip');
      btn.type = 'button';
      btn.dataset.noGuard = 'true';
      btn.append(el('strong', '', line.title || line.name), el('span', '', line.text));
      btn.addEventListener('click', () => pauseOnReceipt(line));
      list.appendChild(btn);
    }
    box.appendChild(list);
  } else if (n.last?.topicId || n.last?.key) {
    const openLast = el('button', 'fs-sec-btn', n.last.title || n.last.name);
    openLast.type = 'button';
    openLast.dataset.noGuard = 'true';
    openLast.addEventListener('click', () => pauseOnReceipt(n.last));
    box.appendChild(openLast);
  }
  const actions = el('div', 'fs-clear-actions');
  if (otherNow > 0) {
    const label = F.fs.project !== 'All' ? `All projects (${otherNow})` : `All decisions (${otherNow})`;
    const widen = el('button', 'fs-sec-btn', label);
    widen.type = 'button';
    widen.dataset.noGuard = 'true';
    widen.addEventListener('click', () => {
      F.fs.project = n.project = 'All';
      if (n.scope) {
        n.scope.project = 'All';
        if (n.scope.query) {
          Object.assign(n.scope, {query: '', settledRemote: [], settledCursor: '', pending: false});
          F.restoreSearch(n.scope);
        }
      }
      advance();
    });
    actions.appendChild(widen);
  }
  if (left) {
    const resume = button('fs-pri-btn', 'Resume', advance, 'decide-resume');
    resume.dataset.noGuard = 'true';
    actions.appendChild(resume);
  }
  const listBtn = el('button', left ? 'fs-sec-btn' : 'fs-pri-btn', 'List');
  listBtn.type = 'button';
  listBtn.dataset.noGuard = 'true';
  listBtn.addEventListener('click', leaveDeciding);
  actions.appendChild(listBtn);
  box.appendChild(actions);
  detail.appendChild(box);
  return detail;
}

// Draws what is up. On a `refresh` the card he is reading stays as it is, unless more than its number, its mark and its
// buttons is new. `restore` gives the focus and the scroll position back.
export function renderNext(popover, {refresh, restore}) {
  const n = deciding();
  look();
  if (!n.item && !(INBOX_IN_CHAT && n.complete)) {   // completed rounds remain at their receipts
    const [key] = queue();
    if (key && !n.last && !n.sent.size) return show(key);
  }
  let shell = popover.querySelector(':scope > .nx-shell');
  if (!shell) popover.replaceChildren(shell = frame());
  const old = shell.lastElementChild, same = !n.fresh && !!n.item && old.dataset.itemKey === n.key;
  // The words of a question that is no longer asked are forgotten: what is on show is all there is.
  if (same && (n.fate ? refresh || n.item.question : refresh && signOf(everyItem().get(n.key) || n.item) === n.sign)) {
    syncTalk();   // a reply may have come in
    return syncNext();
  }
  if (n.item && !n.fate) n.item = everyItem().get(n.key) || n.item;

  const active = document.activeElement, caret = same && old.contains(active) && active.matches('textarea, input[type="text"]')
    ? [active.selectionStart, active.selectionEnd] : null, scrolled = same ? old.querySelector('.nx-rest').scrollTop : 0,
    askScrolled = same ? old.querySelector('.nx-ask')?.scrollTop || 0 : 0;
  startTalk();   // the conversation on show moves over to the new drawing
  const remaining = !n.item && INBOX_IN_CHAT ? queue() : null;
  const card = n.item ? place(F.draw(n.item), n.item) : renderRoundDone(n, remaining?.length || 0);
  if (n.item) F.tagLinks(card);
  old.replaceWith(card);
  settleTalk();
  if (n.item) {
    if (n.was) markNew(card, n.was);
    card.querySelector('.nx-rest').scrollTop = scrolled;
    const ask = card.querySelector('.nx-ask');
    if (ask && askScrolled) ask.scrollTop = askScrolled;
    n.sign = signOf(n.item);
  }
  const waiting = remaining || queue();
  if (n.fresh) {
    n.fresh = false;
    cameUp(F.root);
    card.classList.add('fresh');
    (n.item ? card : card.querySelector('.fs-pri-btn'))?.focus({preventScroll: true});
    warm(waiting[1]);
  } else restore();
  if (caret && document.activeElement !== active && document.activeElement?.setSelectionRange) document.activeElement.setSelectionRange(...caret);
  syncNext(waiting);
}

// Has the pictures of the card after this one ready.
function warm(key) {
  const it = everyItem().get(key);
  for (const picture of [it?.image, it?.prevImage, ...(it?.choices || []).map(choice => choice.image)]) if (picture?.url) new Image().src = picture.url;
}

/* ---------- what may change under his hands ---------- */
function syncHead(waiting = queue()) {
  const n = deciding(), head = F.root.querySelector('.nx-shell > .fs-window');
  if (!head || !n) return;
  const left = waiting.length, sending = n.sent.size, count = head.querySelector('.nx-left'), box = head.querySelector('.nx-last');
  count.textContent = progress(left, sending);
  const host = head.querySelector('.host-open-link');
  const agent = n.item && !n.fate && ownerOf(n.item);
  if (!agent) delete host.dataset.hostOpenAgent;
  syncOpenInHostLink(host, agent);
  // The card that came back says itself what happened. An answer can be taken back while its card is as he answered it.
  if (n.last?.key === n.key && ['bad', 'unsure'].includes(n.last?.tone)) n.last = null;
  if (n.last?.act?.label === 'Reopen' || (n.last?.act?.label === 'Undo' && n.last?.text === 'Dismissed')) {
    const live = everyItem().get(n.last.key);
    if (!live || F.isReadOnlyItem(live) || live.content_hash !== n.last.hash || !canEdit()) n.last = {...n.last, act: null};
  }
  const {name = '', picture = '', text = '', tone = '', act = null} = n.last || {}, shown = JSON.stringify([name, picture, text, tone, act?.label, !!n.last?.key]);
  const line = n.last;
  if (box.dataset.shown === shown && box.line === line) return;
  const held = box.contains(document.activeElement);
  box.dataset.shown = shown;
  box.line = line;
  box.className = 'nx-last' + (tone && ' ' + tone);
  const receiptTrigger = text && n.last?.key
    ? (() => {
        const btn = el('button', 'nx-last-open', name);
        btn.type = 'button';
        btn.dataset.fsCtrl = 'last-inspect';
        btn.dataset.noGuard = 'true';
        btn.addEventListener('click', () => { if (line === deciding()?.last) pauseOnReceipt(line); });
        return btn;
      })()
    : (text ? el('b', '', name) : null);
  box.replaceChildren(...(text ? [picture && smallPicture(picture), receiptTrigger, el('span', '', text),
    act && button('', act.label, () => { if (line === deciding()?.last) act.run(); }, 'last')].filter(Boolean) : []));
  if (held) (box.querySelector('button') || cardUp())?.focus({preventScroll: true});
}

export function syncNext(waiting = queue()) {
  const n = deciding();
  if (!n) return;
  look();
  syncHead(waiting);
  showWait(F.root);
  const card = cardUp(), held = card && parts.get(card);
  if (!held || !n.item) return;
  const said = n.word || (n.was ? 'Changed just now' : ''), top = card.querySelector('.fs-top');
  let word = top.querySelector('.nx-word');
  if (said && !word) {
    word = el('span', 'fs-meta-pill nx-word');
    word.setAttribute('role', 'status');
    factsOf(top).prepend(word);
  }
  if (word && word.textContent !== said) word.textContent = said;
  if (word) word.hidden = !said;
  card.classList.toggle('over', !!n.fate);
  card.classList.toggle('ended', n.fate === 'ended');
  held.own.textContent = n.fate === 'changed' ? 'Show change' : 'Next';
  held.later.hidden = !waiting.some(key => key !== n.key);
  if (n.fate === 'ended') for (const field of card.querySelectorAll('.nx-say textarea')) field.readOnly = true;
  for (const link of card.querySelectorAll('.host-open-link[data-host-open-agent]')) {
    syncOpenInHostLink(link, app.model?.allById.get(link.dataset.hostOpenAgent) || null);
  }
  syncNextButtons(card);
}

// One answer stands in the big place: his pick or the card's own buttons, or else his words. Beside a pick these can still
// go alone, from the field.
export function syncNextButtons(card) {
  const held = parts.get(card), {item} = deciding();
  if (!held) return;
  const {send, answer, act, bar, status, actions, open} = held, state = H.pendingSends.get(F.cardKey('task', item)), unsure = !!state?.uncertain;
  if (answer) {
    const big = !actions && send.hidden, home = big ? act : bar;
    if (answer.parentElement !== home) home.prepend(answer);
    if (big) answer.hidden = unsure;   // there also before he has written, but off
    for (const button of [send, answer]) {
      button.classList.toggle('fs-pri-btn', button.parentElement === act);
      button.classList.remove('fs-sec-btn');
    }
  }
  if (status && !item.bridge) {   // a bridge request marks its own
    status.classList.toggle('bad', !!state?.failed);
    status.classList.toggle('unsure', unsure);
  }
  if (open) {   // where nobody can be asked what became of an answer, he looks there himself
    const home = unsure && !H.canCheck(state) ? act : status;
    open.className = home === act ? 'fs-pri-btn fs-link-btn' : '';
    if (open.parentElement !== home) home.append(open);
  }
}

/* ---------- a card that is no longer the one he was reading ---------- */
function leaveEnded() {
  deciding().last = null;
  advance();
}

// Then only its own button and what puts it off work. Sees every click on it before its button does.
function holdOld(e) {
  const n = deciding(), node = n && e.target.closest('.nx :is(button, a, form)');
  if (!node) return;
  look();
  if (!n.fate || node.matches('.nx-own, .host-open-link')) return;
  if (e.type !== 'submit' && !node.closest('.rc-choice-row, .rc-pin-btn, .rc-pin-del, .nx-do, [data-tier-control^="answer:"], .fs-dismiss-btn') && !(n.fate === 'ended' && node.closest('.nx-foot'))) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  syncNext();
}

/* ---------- keys ---------- */
// A letter picks an option, and Enter goes to the field. There it answers a card without options, as in the list, and
// talks on any other.
export function decideKeydown(e) {
  const card = cardUp(), step = {ArrowDown: 60, ArrowUp: -60}[e.key];
  if (e.key === 'Enter') {
    if (!e.repeat && document.activeElement?.closest('button, a[href]')) return true;
    e.preventDefault();
    const field = !e.repeat && card?.querySelector('.nx-say textarea');
    if (field) field.focus();
    return true;
  }
  if (step && card) {
    const ask = card.querySelector('.nx-ask');
    (ask.scrollHeight > ask.clientHeight ? ask : card).scrollBy(0, step);
  }
  else if (e.key.length !== 1 || e.key === ' ') return ['ArrowLeft', 'ArrowRight'].includes(e.key);
  else if (/^[a-z]$/i.test(e.key) && !e.repeat) card?.querySelector(`.rc-choice-row[data-choice="${e.key.toUpperCase()}"]:not(:disabled)`)?.click();
  e.preventDefault();
  return true;
}

export function configureDecide(host, lent) {
  H = host;
  F = lent;
  F.root.addEventListener('click', holdOld, true);
  if (INBOX_IN_CHAT) F.root.addEventListener('submit', holdOld, true);
}
