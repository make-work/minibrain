// T3 configures a thread. Providers decide when the selection takes effect.
import { app } from './state.js';
import { el, t3Env, t3ThreadLink } from './util.js';
import { t3Model } from './server.js';
import { byEffort, catalogSearches, modelChoices, olderModels } from './model_picker.js';

const pending = new Map();
const notices = {
  busy: 'Wait for the turn to finish to switch providers', pending: 'Another change is in progress',
  stale: 'Thread or model changed', denied: 'Change not allowed', unsupported: 'T3 declined this request',
  mismatch: 'T3 reports a different selection', uncertain: 'Outcome unknown', unavailable: 'T3 unavailable',
};

export function t3Identity(a) {
  const url = t3ThreadLink(a.open_url);
  if (!url || !a.ws?.startsWith('t3code:p:') || a.closed || a.win?.closed || a.stale || a.brain || a.subagent_of ||
      app.graph?.send_hosts?.t3code !== true) return null;
  try {
    const [, , , env, tid] = url.split('/');
    if ('t3code:' + decodeURIComponent(tid) === a.id && decodeURIComponent(env) === t3Env(a)) {
      return JSON.stringify([a.id, a.ws, t3Env(a)]);
    }
  } catch { /* malformed thread address */ }
  return null;
}

export function openT3Models({agent, key, button, menu, current, choice, message, position}) {
  const target = {agent: agent.id, ws: agent.ws, env: t3Env(agent)};
  const search = el('input', 'agent-model-search');
  search.type = 'search';
  search.placeholder = 'Search models…';
  search.setAttribute('aria-label', 'Search T3 models');
  search.autocomplete = 'off';
  search.spellcheck = false;
  search.maxLength = 200;
  const older = olderModels();
  const observed = new Map();
  let widened = new Set();
  const summary = el('div', 'agent-model-summary');
  const results = el('div', 'agent-model-results');
  results.setAttribute('role', 'menu');
  results.setAttribute('aria-label', 'Models');
  let serial = 0, timer;
  const refresh = () => load();
  function status(text) {
    const note = el('div', 'agent-choice-note', text);
    note.setAttribute('role', 'status');
    results.replaceChildren(note);
    position();
  }
  function render(reply) {
    const selected = m => m.instance === reply.instance && m.model === reply.model;
    summary.textContent = 'Configured · ' + [reply.instance, reply.model, reply.effort].filter(Boolean).join(' · ');
    results.replaceChildren();
    if (!menu.contains(search)) {
      menu.replaceChildren(summary, search, older.label, results);
      search.focus({preventScroll: true});
    }
    older.checkbox.onchange = () => render(reply);
    const groups = new Map();
    for (const m of modelChoices(reply.models, () => false, older.checkbox.checked, [...observed.values()])) {
      if (!groups.has(m.instance)) groups.set(m.instance, []);
      groups.get(m.instance).push(m);
    }
    const items = [...groups.values()].sort(([a], [b]) => (b.instance === reply.instance) - (a.instance === reply.instance));
    for (const models of items) {
      const {provider, instance} = models[0];
      results.append(el('div', 'agent-choice-provider', provider === instance ? provider : `${provider} · ${instance}`));
      for (const model of models) {
        const active = selected(model);
        const choose = effort => submit(model.revision ?? reply.revision, model, effort);
        if (!model.values.length) {
          choice(model.label, () => choose(null), active, results).title = model.model;
          continue;
        }
        // Keep the catalog compact. Open the effort choices before committing a model change.
        const efforts = () => {
          results.replaceChildren();
          choice('‹ All models', () => { render(reply); search.focus(); }, undefined, results);
          results.append(el('div', 'agent-choice-provider', model.label + ' · Effort'));
          for (const effort of [null, ...[...model.values].sort(byEffort)]) {
            choice(effort ?? 'Default', () => choose(effort), active && effort === reply.effort, results);
          }
          results.scrollTop = 0;
          position();
          const first = results.querySelector('[aria-checked=true]') || results.querySelector('[aria-checked]');
          first.tabIndex = 0;
          first.focus({preventScroll: true});
        };
        const item = choice(model.label + (active && reply.effort ? ' · ' + reply.effort : '') + ' ›', efforts, undefined, results);
        item.title = model.model;
        if (active) item.setAttribute('aria-current', 'true');
      }
    }
    if (!items.length) status(reply.idle ? 'No matching models' : 'No matches · Other providers available when idle');
    const first = results.querySelector('button');
    if (first) first.tabIndex = 0;
    results.scrollTop = 0;
    position();
  }
  async function settle(request) {
    message('Saving…');
    const result = await request;
    if (pending.get(key) === request) pending.delete(key);
    if (!current()) return;
    if (result?.status !== 'confirmed') return message(notices[result?.status] || notices.uncertain, refresh);
    menu.hidePopover();
    button.focus({preventScroll: true});
  }
  function submit(revision, {instance, model}, effort) {
    if (pending.has(key)) return settle(pending.get(key));
    ++serial;
    clearTimeout(timer);
    const request = t3Model({...target, revision, instance, model, effort})
      .catch(error => ({status: error.status === 403 ? 'denied' : 'uncertain'}));
    pending.set(key, request);
    settle(request);
  }
  async function load() {
    if (!current()) return;
    if (pending.has(key)) return settle(pending.get(key));
    const turn = ++serial;
    if (!menu.contains(search)) message('Checking…');
    const query = search.value.trim();
    const read = search => t3Model({...target, search}).catch(() => null);
    const valid = r => r?.status === 'controls' && r.revision && Array.isArray(r.models) &&
      Object.keys(target).every(k => r[k] === target[k]);
    const stale = () => turn !== serial || !current() || pending.has(key);
    const reply = await read(query);
    if (stale()) return;
    if (!valid(reply)) return message(notices[reply?.status] || notices.unavailable, refresh);
    // A complete provider catalog supersedes earlier hits. A narrowed search
    // or a truncated list still needs those hits for version comparisons.
    if (!query) {
      const partial = new Set(reply.models.filter(m => m.shortCatalog).map(m => m.instance));
      for (const [id, m] of observed) if (!partial.has(m.instance)) observed.delete(id);
    }
    const comparison = [];
    const searched = new Set(query ? widened : []);
    // Only the blank menu can gain rows. Narrow searches use wider hits for comparison only.
    const terms = catalogSearches(reply.models, [...observed.values()], searched);
    for (const term of terms) {
      if (term === query) {
        searched.add(term);
        continue;
      }
      const more = await read(term);
      if (stale()) return;
      if (!valid(more)) {
        if (more?.status === 'stale') return message(notices.stale, refresh);
        continue;
      }
      if (more.instance !== reply.instance || more.model !== reply.model ||
          more.effort !== reply.effort || more.idle !== reply.idle) return message(notices.stale, refresh);
      searched.add(term);
      // T3 can clip even the GPT search before it reaches the previous generation.
      if (!query && term === 'gpt' && more.models.some(m => m.codex && m.shortCatalog)) terms.push('gpt-5');
      for (const m of more.models) {
        if (query) comparison.push(m);
        else if (!reply.models.some(other => other.instance === m.instance && other.model === m.model)) {
          // Revalidation on write must repeat the search that actually offered this ID.
          reply.models.push({...m, revision: more.revision});
        }
      }
    }
    // Remember every release seen in this popover, including narrow primary hits.
    // Only rows from the current response can authorize a selection.
    for (const m of [...reply.models, ...comparison]) {
      const id = JSON.stringify([m.instance, m.model]);
      if (!observed.has(id) || m.shortCatalog) observed.set(id, m);
    }
    widened = searched;
    render(reply);
  }
  search.addEventListener('input', () => {
    ++serial;
    clearTimeout(timer);
    older.checkbox.onchange = null;
    status('Searching…');
    timer = setTimeout(load, 220);
  });
  menu.addEventListener('turnchange', () => {
    // Keep an effort choice under the pointer stable. Submission rechecks the turn.
    if (document.activeElement === search && !pending.has(key)) load();
  });
  menu.addEventListener('beforetoggle', () => clearTimeout(timer));
  load();
}
