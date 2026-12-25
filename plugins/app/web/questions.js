// Questions a T3 Code agent waits on. The map lists them by an opaque ref; the text is read only when the user
// opens one, and text and drafts stay in this page's memory until the question is gone. Masking keeps only one he is answering.

import { app } from './state.js';
import { el } from './util.js';
import { readQuestion, respondQuestion } from './server.js';
import { refresh } from './actions.js';
import { holdsReload, holdsWritten } from './reload.js';

const MAX_QUESTIONS = 12, MAX_OPTIONS = 32, MAX_ANSWER = 2048;   // the last in Unicode characters
const HEX = /^[0-9a-f]{1,256}$/;

const RECORDED = 'Answer recorded';
const READ_NOTICES = {
  gone: 'No longer waiting for an answer',
  unsupported: 'This question can only be answered in T3 Code',
  busy: 'T3 Code is busy',
  uncertain: 'Answer may have been recorded; check in T3 Code',
  unavailable: 'Question not available',
};
const ANSWER_NOTICES = {
  ...READ_NOTICES,
  changed: 'Question changed; answer not recorded',
  invalid: 'Answer not accepted',
  busy: 'T3 Code is busy; answer not recorded',
  unavailable: 'T3 Code is unavailable; answer not recorded',
};

// ref -> {ref, agentId, env, phase, revision, questions, drafts, notice, reload}. No entry: listed, never opened.
// phase: 'loading', 'ready', 'sending', 'recorded', or 'closed' (no answer can be given; `reload`: it can be read again).
const entries = new Map();

let changed = () => {};
// `fn(entry, outcome)` after a question was read ('') or its answer settled ('recorded' or 'failed').
export function onQuestionChange(fn) { changed = fn; }

// Whether the agent still asks this. A card the server could not confirm says nothing either way.
export function questionLive({ref, agentId, env}) {
  const agent = app.model?.allById.get(agentId);
  return !!agent && agent.env === env && (agent.stale ||
    (Array.isArray(agent.t3_questions) && agent.t3_questions.some(q => q?.ref === ref)));
}

function entryOf(it) {
  const entry = entries.get(it.id);
  if (!entry) return null;
  if (entry.agentId === it.agentId && entry.env === app.model.allById.get(it.agentId)?.env) return entry;
  entries.delete(it.id);   // the ref now belongs to another thread or environment
  return null;
}

function prune() {
  for (const [ref, entry] of entries) if (entry.phase !== 'sending' && !questionLive(entry)) entries.delete(ref);
}
window.addEventListener('agents-map-rebuilt', prune);

// A question is read only when the user opens it, so a reload would close it. One without an answer that is not on screen,
// or that can't be answered here, has nothing to lose.
holdsReload(() => [...entries.values()].some(({ref, phase, drafts}) => phase !== 'closed' &&
  (phase !== 'ready' || drafts.some(draft => draft.choices.size) ||
    [...document.querySelectorAll('.fs-question')].some(card => card.question?.ref === ref))));
holdsWritten(() => [...entries.values()].some(({phase, drafts}) => phase === 'ready' && drafts.some(draft => draft.text.trim())));

function forgetText(entry) {
  entry.revision = '';
  entry.questions = entry.drafts = null;
}

// Masking names forgets every question but one he is answering. What remains of an answer under way is that it was given.
export function clearQuestions() {
  for (const [ref, entry] of entries) {
    if (entry.phase === 'ready') continue;
    forgetText(entry);
    if (entry.phase !== 'sending' && entry.phase !== 'recorded' && !(entry.phase === 'closed' && !entry.reload)) entries.delete(ref);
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

const errorCode = data => data?.status === 'error' && Object.hasOwn(ANSWER_NOTICES, data.error) ? data.error : null;

// Reads one question, and only from a press on it. Nothing else in the page may call this.
export async function openQuestion(it) {
  const agent = app.model?.allById.get(it.agentId);
  const known = entryOf(it);
  if (app.ui.obfuscate || !agent || (known && !(known.phase === 'closed' && known.reload))) return;
  const entry = {ref: it.id, agentId: agent.id, env: agent.env, phase: 'loading', revision: '', questions: null, drafts: null,
    notice: '', reload: false};
  entries.set(entry.ref, entry);
  changed(entry, '');
  let data = null;
  try { data = await readQuestion(entry.ref); } catch (error) { data = error.data; }
  if (entries.get(entry.ref) !== entry || app.ui.obfuscate) return;   // masked, gone or asked by another thread meanwhile
  const code = errorCode(data);
  if (data?.status === 'ready') {
    const questions = HEX.test(data.revision) ? parseQuestions(data.questions) : null;
    if (questions) {
      Object.assign(entry, {phase: 'ready', revision: data.revision, questions,
        drafts: questions.map(() => ({choices: new Set(), text: '', useText: false}))});
    } else close(entry, READ_NOTICES.unsupported);
  } else if (code === 'gone' || code === 'unsupported' || code === 'uncertain') close(entry, READ_NOTICES[code]);
  else close(entry, code === 'busy' ? READ_NOTICES.busy : READ_NOTICES.unavailable, true);
  changed(entry, '');
  if (code === 'gone') refresh();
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
  if (app.ui.obfuscate || entries.get(entry.ref) !== entry || !questionLive(entry) || !canSubmit(entry)) return;
  const answers = entry.drafts.map(d => ({choices: picks(d), text: words(d)}));
  entry.phase = 'sending';
  entry.notice = '';
  changed(entry, '');
  let data = null, submitError = null;
  // Sent once. Without a clear reply it may have arrived, so it is never sent again.
  try { data = await respondQuestion(entry.ref, entry.revision, answers); }
  catch (error) { submitError = error; data = error.data; }
  if (entries.get(entry.ref) !== entry) return;
  const recorded = !submitError && data?.status === 'recorded';
  const code = recorded ? '' : errorCode(data) || REFUSALS[submitError?.status] || 'uncertain';
  if (recorded) {
    forgetText(entry);
    Object.assign(entry, {phase: 'recorded', notice: RECORDED});
  } else if (code === 'invalid' || code === 'busy' || code === 'unavailable') {   // not recorded: the draft can go again
    if (entry.questions) Object.assign(entry, {phase: 'ready', notice: ANSWER_NOTICES[code]});
    else entries.delete(entry.ref);   // masked meanwhile
  } else {
    if (code !== 'uncertain') forgetText(entry);
    close(entry, ANSWER_NOTICES[code], code === 'changed');
  }
  changed(entry, recorded ? 'recorded' : 'failed');
  prune();
  refresh();   // the map lists what is still asked
}

const answerText = (entry, i) => words(entry.drafts[i]) || picks(entry.drafts[i]).map(at => entry.questions[i].options[at].label).join(', ');

// How far the answer to a question is, what its card says about it, and what is answered so far.
export function questionState(it) {
  const entry = entryOf(it);
  return {phase: entry?.phase || '', notice: entry?.notice || '', answers: (entry?.questions || []).map((_, i) => answerText(entry, i))};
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

  const sync = () => {
    for (const block of blocks) block.sync();
    const over = entry?.phase === 'ready' && entry.drafts.some(tooLong);
    notice.textContent = over ? 'Over ' + MAX_ANSWER + ' characters' : entry?.notice || '';
    status.hidden = !notice.textContent;
    if (send) send.disabled = more ? entry.phase !== 'ready' || !complete(entry.questions[at], entry.drafts[at]) : !canSubmit(entry);
  };
  if (entry?.questions) {
    const change = () => { entry.notice = ''; sync(); };
    entry.questions.forEach((_, i) => {
      if (at < 0 || at === i) blocks.push(questionBlock(entry, i, change, at >= 0 && count > 1 ? `${i + 1} of ${count}` : ''));
    });
    if (at >= 0 && count > 1) blocks.push(questionSteps(entry, at, step.go));
  }

  if (!app.ui.obfuscate) {
    if (entry?.phase === 'closed') {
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
      send = right.appendChild(el('button', 'fs-pri-btn', more ? 'Next question' : entry.phase === 'sending' ? 'Submitting...'
        : entry.questions?.length > 1 ? 'Submit answers' : 'Submit answer'));
      send.type = 'button';
      send.dataset.action = 'submit';   // keeps Enter elsewhere on the card from pressing it
      send.dataset.tierControl = 'question-submit:' + it.id;
      send.addEventListener('click', () => { settle(); if (more) step.go(at + 1); else submit(entry); });
    }
  }
  sync();
  return {nodes: blocks.map(block => block.box), foot};
}
