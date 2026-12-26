// Questions a T3 Code or Minibrain Agent session waits on. The map lists them by an opaque ref; the text is read only when
// the user opens one, and text and drafts stay in this page's memory until the question is gone. Masking keeps only one he is answering.

import { app } from './state.js';
import { el, hostTitle } from './util.js';
import { readMinibrainQuestion, readQuestion, respondMinibrainQuestion, respondQuestion } from './server.js';
import { refresh } from './actions.js';
import { holdsReload, holdsWritten } from './reload.js';

const MAX_QUESTIONS = 12, MAX_OPTIONS = 32, MAX_ANSWER = 2048;   // the last in Unicode characters
const HEX = /^[0-9a-f]{1,256}$/;

const RECORDED = 'Answer recorded';
const READ_NOTICES = {
  gone: 'No longer waiting for an answer',
  interaction_gone: 'No longer waiting for an answer',
  manual_approval_required: 'Approval required in T3 Code',
  invalid_bearer_token: 'T3 Code needs to be reconnected',
  not_connected: 'T3 Code is not connected',
  unsupported: 'This question can only be answered in T3 Code',
  busy: 'T3 Code is busy',
  uncertain: 'Answer may have been recorded; check in T3 Code',
  unavailable: 'Question not available',
};
const ANSWER_NOTICES = {
  ...READ_NOTICES,
  changed: 'Question changed; answer not recorded',
  interaction_changed: 'Question changed; answer not recorded',
  invalid: 'Answer not accepted',
  busy: 'T3 Code is busy; answer not recorded',
  unavailable: 'T3 Code is unavailable; answer not recorded',
};

const hostNotice = (table, code, host) => table[code]?.replace('T3 Code', hostTitle(host || 't3code')) || '';

function questionRequestId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
  return hex.replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
}

// key -> {key, ref, source, host, interactionId, wireInteractionId, agentId, env, phase, revision, questions, drafts, notice, reload, askingThreadId, askingEnv}.
// phase: 'loading', 'ready', 'sending', 'recorded', or 'closed' (no answer can be given; `reload`: it can be read again).
const entries = new Map();

// Use pending_interaction_id when present so consecutive same-kind questions never stick on recorded (A18).
export const questionKey = it => {
  if (!it) return '';
  if (it.pending_interaction_id) return `${it.agentId || ''}:${it.pending_interaction_id}`;
  return String(it.ref || it.id || '');
};

var changed;
// `fn(entry, outcome)` after a question was read ('') or its answer settled ('recorded' or 'failed').
export function onQuestionChange(fn) { changed = fn; }

// Whether the agent still asks this. A card the server could not confirm says nothing either way.
export function questionLive({ref, interactionId = '', agentId, env, host}) {
  const agent = app.model?.allById.get(agentId);
  if (!agent) return false;
  if (host === 'minibrain-agent' || agent.host === 'minibrain-agent') {
    if (agent.host !== 'minibrain-agent' || agent.closed || app.graph?.minibrain_agent?.connected !== true) return false;
    if (agent.stale) return true;
    const kind = agent.pending_kind === 'approval' || agent.pending_kind === 'question' ? agent.pending_kind
      : agent.state === 'waitingForApproval' ? 'approval'
      : agent.state === 'waitingForQuestion' ? 'question' : '';
    if (!kind) return false;
    if (interactionId) return agent.pending_interaction_id === interactionId;
    if (agent.pending_interaction_id) return ref === agent.id + ':' + agent.pending_interaction_id;
    return ref === agent.id + ':' + kind;
  }
  if (agent.env !== env) return false;
  if (agent.stale) return true;
  if (interactionId && agent.pending_interaction_id === interactionId) return true;
  return Array.isArray(agent.t3_questions) && agent.t3_questions.some(q =>
    q?.ref === ref && (!interactionId || !q.pending_interaction_id || q.pending_interaction_id === interactionId)
  );
}

function entryOf(it) {
  const key = questionKey(it), entry = entries.get(key);
  if (!entry) return null;
  const agent = app.model?.allById.get(it.agentId);
  const sameHostOrEnv = entry.host === 'minibrain-agent' ? agent?.host === 'minibrain-agent' : entry.env === agent?.env;
  if (entry.agentId === it.agentId && sameHostOrEnv && entry.interactionId === (it.pending_interaction_id || '')) return entry;
  entries.delete(key);   // the ref or interaction now belongs to another thread, environment, or follow-up question
  return null;
}

function prune() {
  for (const [key, entry] of entries) {
    if (entry.phase !== 'sending' && !questionLive(entry)) entries.delete(key);
  }
}
window.addEventListener('agents-map-rebuilt', prune);

// A question is read only when the user opens it, so a reload would close it. One without an answer that is not on screen,
// or that can't be answered here, has nothing to lose.
holdsReload(() => [...entries.values()].some(({ref, interactionId, phase, drafts}) => phase !== 'closed' && phase !== 'recorded' &&
  (phase !== 'ready' || drafts.some(draft => draft.choices.size) ||
    [...document.querySelectorAll('.fs-question')].some(card =>
      card.question?.ref === ref && (card.question?.interactionId || '') === (interactionId || '')))));
holdsWritten(() => [...entries.values()].some(({phase, drafts}) => phase === 'ready' && drafts.some(draft => draft.text.trim())));

function forgetText(entry) {
  entry.revision = '';
  entry.wireInteractionId = '';
  entry.questions = entry.drafts = null;
}

// Masking names forgets every question but one he is answering. What remains of an answer under way is that it was given.
export function clearQuestions() {
  for (const [key, entry] of entries) {
    if (entry.phase === 'ready') continue;
    forgetText(entry);
    if (entry.phase !== 'sending' && entry.phase !== 'recorded' && !(entry.phase === 'closed' && !entry.reload)) entries.delete(key);
  }
}

function close(entry, notice, reload = false) {
  Object.assign(entry, {phase: 'closed', notice, reload});
}

/* ---------- the two requests ---------- */
const text = value => typeof value === 'string' ? value : '';

// The questions as this page draws them, or null when any part is not what the server promises.
function parseQuestions(raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_QUESTIONS) return null;
  const questions = [];
  for (const q of raw) {
    const options = q?.options;
    if (!Array.isArray(options) || options.length > MAX_OPTIONS || !text(q.question) ||
        !options.every(o => text(o?.label)) || (!options.length && q.allowCustomAnswer !== true)) return null;
    questions.push({
      header: text(q.header), question: q.question, multi: q.multiSelect === true, custom: q.allowCustomAnswer === true,
      required: q.required !== false, min: Number.isInteger(q.minSelections) && q.minSelections > 0 ? q.minSelections : 1,
      options: options.map(o => ({label: o.label, description: text(o.description), preview: text(o.preview)})),
    });
  }
  return questions;
}

const errorCode = data => (data?.status === 'error' || data?.status === 'needs_approval' || data?.status === 'approval') &&
  Object.hasOwn(ANSWER_NOTICES, data.error) ? data.error : null;

// Reads one question, and only from a press on it. Nothing else in the page may call this.
export async function openQuestion(it) {
  const agent = app.model?.allById.get(it.agentId);
  const known = entryOf(it);
  if (app.ui.obfuscate || !agent || it.approval === true || it.kind === 'approval' || it.answer_in_host === true ||
      (known && !(known.phase === 'closed' && known.reload))) return;
  const key = questionKey(it), host = agent.host || 't3code';
  const entry = {
    key, ref: it.id, source: it.source || (host === 'minibrain-agent' ? 'minibrain:question' : 't3:question'),
    interactionId: it.pending_interaction_id || '', wireInteractionId: '',
    agentId: agent.id, env: agent.env, host,
    askingThreadId: it.asking_thread_id || '', askingEnv: it.asking_env || agent.env || '',
    phase: 'loading', revision: '', questions: null, drafts: null, notice: '', reload: false,
  };
  entries.set(key, entry);
  changed?.(entry, '');
  let data = null;
  try { data = host === 'minibrain-agent' ? await readMinibrainQuestion(agent.id) : await readQuestion(entry.ref); }
  catch (error) { data = error.data; }
  if (entries.get(key) !== entry || app.ui.obfuscate) return;   // masked, gone or asked by another thread meanwhile
  if (data?.asking_thread_id) entry.askingThreadId = data.asking_thread_id;
  if (data?.asking_env) entry.askingEnv = data.asking_env;
  const code = errorCode(data);
  if (data?.status === 'ready') {
    const canAnswer = host !== 'minibrain-agent' || data.can_respond !== false;
    const hasInteraction = host !== 'minibrain-agent' || (typeof data.interaction_id === 'string' && !!data.interaction_id);
    const questions = canAnswer && hasInteraction && HEX.test(data.revision) ? parseQuestions(data.questions) : null;
    if (!canAnswer) close(entry, hostNotice(READ_NOTICES, 'not_connected', host), true);
    else if (questions) {
      Object.assign(entry, {phase: 'ready', revision: data.revision, wireInteractionId: data.interaction_id || '', questions,
        drafts: questions.map(() => ({choices: new Set(), text: '', useText: false}))});
    } else close(entry, hostNotice(READ_NOTICES, 'unsupported', host));
  } else if (data?.status === 'approval' || code === 'manual_approval_required') {
    close(entry, hostNotice(READ_NOTICES, 'manual_approval_required', host));
  } else if (data?.status === 'none' || code === 'gone' || code === 'interaction_gone') {
    close(entry, hostNotice(READ_NOTICES, 'gone', host));
  } else if (code === 'unsupported' || code === 'uncertain') {
    close(entry, hostNotice(READ_NOTICES, code, host));
  } else {
    const reloadCode = code === 'busy' || code === 'invalid_bearer_token' || code === 'not_connected' ? code : 'unavailable';
    close(entry, hostNotice(READ_NOTICES, reloadCode, host), true);
  }
  changed?.(entry, '');
  if (data?.status === 'none' || code === 'gone' || code === 'interaction_gone') refresh();
}

// An answer is the user's own words or their choices, never both. The side not in use stays on the card, out of the answer.
const words = draft => draft.useText ? draft.text.trim() : '';
const picks = draft => draft.useText ? [] : [...draft.choices].sort((a, b) => a - b);
const tooLong = draft => [...words(draft)].length > MAX_ANSWER;

function complete(question, draft) {
  if (words(draft)) return question.custom && !tooLong(draft);
  const picked = picks(draft).length;
  if (!picked) return !question.required;
  return question.multi ? picked >= question.min : picked === 1;
}

function canSubmit(entry) {
  return entry.phase === 'ready' && entry.questions.every((q, i) => complete(q, entry.drafts[i])) &&
    entry.drafts.some(d => picks(d).length || words(d));
}

// What a reply without a known code means. The map's own server refuses a request before acting on it, so nothing
// was recorded then. After anything else (no reply, a server error, an unknown one) it may have been.
const REFUSALS = {400: 'invalid', 403: 'unavailable', 404: 'unavailable', 413: 'invalid'};

async function submit(entry) {
  if (app.ui.obfuscate || entries.get(entry.key) !== entry || !questionLive(entry) || !canSubmit(entry)) return;
  const answers = entry.drafts.map(d => ({choices: picks(d), text: words(d)}));
  entry.phase = 'sending';
  entry.notice = '';
  changed?.(entry, '');
  let data = null, submitError = null;
  // Sent once. Without a clear reply it may have arrived, so it is never sent again.
  try {
    data = entry.host === 'minibrain-agent'
      ? await respondMinibrainQuestion({
          agent: entry.agentId, interaction_id: entry.wireInteractionId, revision: entry.revision,
          answers, request_id: questionRequestId(),
        })
      : await respondQuestion(entry.ref, entry.revision, answers);
  }
  catch (error) { submitError = error; data = error.data; }
  if (entries.get(entry.key) !== entry) return;
  if (data?.asking_thread_id) entry.askingThreadId = data.asking_thread_id;
  if (data?.asking_env) entry.askingEnv = data.asking_env;
  const recorded = !submitError && data?.status === 'recorded';
  const code = recorded ? '' : errorCode(data) || (data?.status === 'needs_approval' ? 'manual_approval_required' : null) ||
    REFUSALS[submitError?.status] || 'uncertain';
  if (recorded) {
    forgetText(entry);
    Object.assign(entry, {phase: 'recorded', notice: RECORDED});
  } else if (code === 'invalid' || code === 'busy' || code === 'unavailable') {   // not recorded: the draft can go again
    if (entry.questions) Object.assign(entry, {phase: 'ready', notice: hostNotice(ANSWER_NOTICES, code, entry.host)});
    else entries.delete(entry.key);   // masked meanwhile
  } else {
    if (code !== 'uncertain') forgetText(entry);
    const reload = code === 'changed' || code === 'interaction_changed' || code === 'invalid_bearer_token' || code === 'not_connected';
    close(entry, hostNotice(ANSWER_NOTICES, code, entry.host), reload);
  }
  changed?.(entry, recorded ? 'recorded' : 'failed');
  prune();
  refresh();   // the map lists what is still asked
}

const answerText = (entry, i) => words(entry.drafts[i]) || picks(entry.drafts[i]).map(at => entry.questions[i].options[at].label).join(', ');

// How far the answer to a question is, what its card says about it, and what is answered so far.
export function questionState(it) {
  const entry = entryOf(it);
  return {
    phase: entry?.phase || '',
    notice: entry?.notice || '',
    askingThreadId: entry?.askingThreadId || it?.asking_thread_id || '',
    askingEnv: entry?.askingEnv || it?.asking_env || entry?.env || '',
    answers: (entry?.questions || []).map((_, i) => answerText(entry, i)),
  };
}

/* ---------- the card's body and footer ---------- */
let labelSeq = 0;

function optionRow(option, multi, control) {
  const row = el('button', 'rc-choice-row fs-q-option' + (multi ? ' multi' : ''));
  row.type = 'button';
  row.dataset.tierControl = control;
  const mark = row.appendChild(el('span', 'fs-q-mark'));
  mark.setAttribute('aria-hidden', 'true');
  const main = row.appendChild(el('span', 'rc-choice-main'));
  main.appendChild(el('span', 'rc-choice-top')).appendChild(el('span', 'rc-opt-lbl', option.label));
  if (option.description) main.appendChild(el('span', 'rc-choice-desc', option.description));
  if (option.preview) main.appendChild(el('span', 'fs-q-preview', option.preview));   // its source, never rendered
  return row;
}

// `place`: which one it is, where only one is on show.
function questionBlock(entry, index, change, place = '') {
  const question = entry.questions[index], draft = entry.drafts[index];
  const key = 'question:' + entry.ref + ':' + index;
  const box = el('section', 'fs-q');
  box.setAttribute('role', 'group');
  const tags = [place || question.header, question.multi && (question.min > 1 ? 'Multiple · min ' + question.min : 'Multiple'),
    !question.required && 'Optional'].filter(Boolean);
  if (tags.length) {
    const meta = box.appendChild(el('div', 'fs-q-meta'));
    for (const tag of tags) meta.appendChild(el('span', 'fs-meta-pill', tag));
  }
  const title = box.appendChild(el('h3', 'fs-q-text', question.question));
  title.id = 'fs-q-' + ++labelSeq;
  box.setAttribute('aria-labelledby', title.id);

  const list = el('div', 'rc-choice-list'), rows = [];
  question.options.forEach((option, i) => {
    const row = optionRow(option, question.multi, key + ':' + i);
    row.addEventListener('click', () => {
      if (entry.phase !== 'ready') return;
      const was = draft.choices.has(i);
      if (!question.multi) draft.choices.clear();
      // Coming back from the words, a press on a choice made earlier takes it up again.
      if (was && !draft.useText) draft.choices.delete(i);
      else draft.choices.add(i);
      draft.useText = false;
      change();
    });
    rows.push(row);
    list.appendChild(row);
  });
  if (rows.length) box.appendChild(list);

  let field = null;
  if (question.custom) {
    field = box.appendChild(el('textarea', 'fs-question-in'));
    field.rows = 2;
    field.value = draft.text;
    field.placeholder = rows.length ? 'Other...' : 'Answer...';
    field.setAttribute('aria-label', (rows.length ? 'Other answer: ' : 'Answer: ') + question.question);
    field.dataset.tierControl = key + ':text';
    const use = () => {
      if (entry.phase !== 'ready') return;
      draft.text = field.value;
      draft.useText = !!field.value.trim();
      change();
    };
    field.addEventListener('input', use);
    field.addEventListener('click', () => { if (!draft.useText && field.value.trim()) use(); });
  }

  const sync = () => {
    const locked = entry.phase !== 'ready';
    rows.forEach((row, i) => {
      const on = draft.choices.has(i);
      row.classList.toggle('selected', on && !draft.useText);
      row.classList.toggle('unused', on && draft.useText);
      row.setAttribute('aria-pressed', String(on && !draft.useText));
      row.disabled = locked;
    });
    if (field) {
      field.readOnly = locked;
      field.classList.toggle('selected', !!words(draft));
      field.classList.toggle('unused', !draft.useText && !!field.value.trim());
    }
  };
  return {box, sync};
}

// Every question of the card in one line, with its answer. One that follows an open one cannot be gone to yet.
function questionSteps(entry, at, go) {
  const box = el('div', 'nx-steps');
  entry.questions.forEach((question, i) => {
    const row = box.appendChild(el('button'));
    row.type = 'button';
    row.dataset.tierControl = 'question-step:' + entry.ref + ':' + i;
    if (i === at) row.setAttribute('aria-current', 'step');
    row.append(el('span', 'n'), el('span', '', question.header || question.question), el('b'));
    row.addEventListener('click', () => go(i));
  });
  const sync = () => [...box.children].forEach((row, i) => {
    const answer = answerText(entry, i);
    row.firstChild.textContent = answer ? '✓' : String(i + 1);
    row.firstChild.classList.toggle('done', !!answer);
    row.lastChild.textContent = answer;
    row.disabled = !entry.questions.slice(0, i).every((q, before) => complete(q, entry.drafts[before]));
  });
  return {box, sync};
}

// What the card shows for this question now: {nodes, foot, sync}. `openLink` makes the way out to the thread, or null.
// `step` shows one question at a time: `at` is the one that is up, and `go(i)` brings up another.
export function renderQuestion(it, {openLink, settle, step = null}) {
  const entry = app.ui.obfuscate ? null : entryOf(it), count = entry?.questions?.length || 0;
  const at = step && count ? Math.min(step.at, count - 1) : -1, more = at >= 0 && at < count - 1;
  const blocks = [], foot = el('div', 'fs-foot');
  const status = foot.appendChild(el('div', 'card-send-status'));
  const notice = status.appendChild(el('span'));
  notice.setAttribute('role', 'status');
  const actions = foot.appendChild(el('div', 'fs-foot-actions'));
  actions.appendChild(el('div', 'fs-foot-left'));
  const right = actions.appendChild(el('div', 'fs-foot-right'));
  let send = null;

  const approvalOnly = !app.ui.obfuscate && (it.approval === true || it.kind === 'approval' || it.answer_in_host === true);
  const approvalNotice = approvalOnly ? hostNotice(READ_NOTICES, 'manual_approval_required', it.host || 'minibrain-agent') : '';

  const sync = () => {
    for (const block of blocks) block.sync();
    const over = entry?.phase === 'ready' && entry.drafts.some(tooLong);
    notice.textContent = approvalOnly ? approvalNotice : over ? 'Over ' + MAX_ANSWER + ' characters' : entry?.notice || '';
    status.hidden = !notice.textContent;
    if (send) send.disabled = more ? entry.phase !== 'ready' || !complete(entry.questions[at], entry.drafts[at]) : !canSubmit(entry);
  };
  if (!approvalOnly && entry?.questions) {
    const change = () => { entry.notice = ''; sync(); };
    entry.questions.forEach((_, i) => {
      if (at < 0 || at === i) blocks.push(questionBlock(entry, i, change, at >= 0 && count > 1 ? `${i + 1} of ${count}` : ''));
    });
    if (at >= 0 && count > 1) blocks.push(questionSteps(entry, at, step.go));
  }

  if (!app.ui.obfuscate) {
    // Host-only approvals never show an answer form; only Open in [host] (D33).
    if (approvalOnly) {
      const link = openLink();
      if (link) right.appendChild(link);
    } else {
      if (entry?.phase === 'closed' || entry?.phase === 'recorded') {
        const link = openLink();
        if (link) right.appendChild(link);
      }
      if (!entry || entry.phase === 'loading' || (entry.phase === 'closed' && entry.reload)) {
        const show = right.appendChild(el('button', 'fs-pri-btn', entry?.phase === 'loading' ? 'Loading...' : 'Show question'));
        show.type = 'button';
        show.disabled = entry?.phase === 'loading';
        show.dataset.tierControl = 'question-show:' + it.id;
        show.addEventListener('click', () => { settle(); openQuestion(it); });
      } else if (entry.phase === 'ready' || entry.phase === 'sending') {
        const confirming = entry.phase === 'sending' && !questionLive(entry);
        send = right.appendChild(el('button', 'fs-pri-btn', more ? 'Next question'
          : confirming ? 'Confirming...'
          : entry.phase === 'sending' ? 'Submitting...'
          : entry.questions?.length > 1 ? 'Submit answers' : 'Submit answer'));
        send.type = 'button';
        send.dataset.action = 'submit';   // keeps Enter elsewhere on the card from pressing it
        send.dataset.tierControl = 'question-submit:' + it.id;
        send.addEventListener('click', () => { settle(); if (more) step.go(at + 1); else submit(entry); });
      }
    }
  }
  sync();
  return {nodes: blocks.map(block => block.box), foot};
}
