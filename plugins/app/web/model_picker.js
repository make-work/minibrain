// Presentation only. Keep the original catalog entries and their exact write targets.
import { el } from './util.js';

export function olderModels() {
  const label = el('label', 'agent-model-older');
  const checkbox = el('input');
  checkbox.type = 'checkbox';
  label.append(checkbox, 'Older models');
  return {label, checkbox};
}

const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
export const byEffort = (a, b) => efforts.indexOf(b) - efforts.indexOf(a);

// Only compare known ID grammars. A slash scopes an OpenCode model to its upstream.
// Effort and speed are choices on a release, whereas mini, Sol, Sonnet etc. have
// independent release histories. Prefer pinned Claude releases to moving aliases.
function describe({instance, model, codex}) {
  const split = model.lastIndexOf('/') + 1;
  const scope = [instance, model.slice(0, split)];
  let slug = model.slice(split);
  const suffix = slug.split(/[-:]/).at(-1);
  // Ultra can be a tier on OpenCode models and an effort on GPT.
  const tierSuffix = slug.endsWith('-codex-max') || (slug.endsWith('-ultra') && !slug.startsWith('gpt-'));
  const effort = efforts.includes(suffix) && !tierSuffix ? suffix : null;
  if (effort) slug = slug.slice(0, -effort.length - 1);
  const speed = slug.match(/-(fast|ultrafast|ultraspeed)$/)?.[1];
  if (speed) slug = slug.slice(0, -speed.length - 1);
  function release(line, tier, version, order, tag = '') {
    return {line, family: JSON.stringify([...scope, line, tier, tag]), group: JSON.stringify([...scope, line]),
      rank: order.indexOf(tier), version, tag, speed, effort};
  }
  // The size is part of the catalog name for Mistral Large 3. Other size
  // variants (including both GPT-OSS weights) are independently selectable.
  if (slug === 'mistral-large-3:675b') slug = 'mistral-large-3';
  const size = slug.match(/^gpt-oss:(\d+b)$/);
  if (size) return release('gpt-oss', '', undefined, [''], size[1]);
  let m = slug.match(/^gpt-(\d{1,2}(?:\.\d{1,2})?)(?:-(astra|sol|terra|luna|pro|codex-max|codex|codex-mini|codex-spark|mini|nano))?$/);
  if (m) {
    const tier = m[2] || '';
    const named = ['astra', 'sol', 'terra', 'luna'];
    const legacy = ['', 'codex-max', 'codex', 'codex-mini', 'codex-spark', 'mini', 'nano'];
    const info = release('gpt', tier, m[1], [...named, 'pro', ...legacy]);
    if (!split && (codex || instance === 'codexExec')) {
      info.namedCodex = named.includes(tier) && parseInt(m[1], 10) >= 6;
      info.legacyCodex = legacy.includes(tier) && parseInt(m[1], 10) === 5;
    }
    return info;
  }
  m = slug.match(/^(?:claude-)?(fable|mythos|opus|sonnet|haiku)(?:-(\d{1,2})(?:[.-](\d{1,2}))?)?(\[1m\])?$/);
  if (m) return release('claude', m[1], m[2] && [m[2], m[3]].filter(Boolean).join('.'),
    ['fable', 'mythos', 'opus', 'sonnet', 'haiku'], m[4]);
  m = slug.match(/^gemini-(\d{1,2}(?:\.\d{1,2})?)-(pro|flash|flash-lite|neon|carbon|hydrogen|helium)$/);
  if (m) return release('gemini', m[2], m[1], ['pro', 'flash', 'flash-lite', 'neon', 'carbon', 'hydrogen', 'helium']);
  m = slug.match(/^(deepseek-v|glm-|kimi-k|minimax-m|mimo-v|nemotron-|mistral-large-)(\d{1,2}(?:\.\d{1,2})?)(?:-(ultra|super|pro|code|flash|nano))?(?::(\d{4}))?$/);
  if (m) return release(m[1], m[3] || '', m[2] + (m[4] ? ':' + m[4] : ''),
    ['ultra', 'super', 'pro', '', 'code', 'flash', 'nano']);
  return null;
}

// T3 returns a short catalog per instance. Widen a bounded number of known
// families on open. A narrow search can still widen a line skipped at open.
export function catalogSearches(models, baseline, widened) {
  const short = new Set([...models, ...baseline].filter(m => m.shortCatalog).map(m => m.instance));
  const queries = new Set();
  for (const model of models) {
    const info = describe(model);
    if (short.has(model.instance) && info && !widened.has(info.line)) queries.add(info.line);
  }
  return [...queries].slice(0, 3);
}

const numeric = new Intl.Collator('en', {numeric: true});
const newer = (a, b) => numeric.compare(b, a);

// Search may return just one old hit. Compare against the unfiltered catalog too,
// but never turn a comparison entry into a selectable result.
export function modelChoices(models, keep, older, baseline = []) {
  const latest = new Map(), groups = new Map(), namedCodex = new Set();
  const entries = models.map(model => ({model, info: describe(model)}));
  for (const info of [...baseline.map(describe), ...entries.map(e => e.info)]) {
    if (!info) continue;
    const {group, family, version} = info;
    if (info.namedCodex) namedCodex.add(group);
    if (!groups.has(group)) groups.set(group, groups.size);
    if (version && (!latest.has(family) || newer(version, latest.get(family)) < 0)) latest.set(family, version);
  }
  const visible = entries.filter(({model, info}) => {
    if (older || !info || keep(model)) return true;
    if (info.legacyCodex && namedCodex.has(info.group)) return false;
    return info.version === latest.get(info.family);
  });
  visible.sort(({info: a}, {info: b}) => {
    if (!a || !b) return Number(!!b) - Number(!!a);
    return groups.get(a.group) - groups.get(b.group) || a.rank - b.rank ||
      newer(a.version || '', b.version || '') || newer(a.tag, b.tag) ||
      byEffort(a.effort, b.effort) || Number(!!a.speed) - Number(!!b.speed);
  });
  return visible.map(e => e.model);
}
