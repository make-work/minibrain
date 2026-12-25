// Words he has written and not sent. They survive a reload of this tab, and nothing else: closing it forgets them.
// While names are masked no field shows them.
import { store } from './util.js';

// What he writes on a chat-only task is stored nowhere, so it stays in memory alone.
const storable = ([key]) => !key.startsWith('private:');
// A field whose words are kept here: a reload brings them back, so it need not wait for them, nor the browser ask.
export function keepsField(field, key) { if (storable([key])) field.dataset.kept = ''; }

// A Map of JSON values that is saved with every change.
export function keptMap(name) {
  const slot = 'agents-map.' + name + '.v1', saved = store('session', slot);
  const map = new Map(saved && typeof saved === 'object' && !Array.isArray(saved) ? Object.entries(saved) : []);
  for (const op of ['set', 'delete', 'clear']) {
    const run = map[op].bind(map);
    map[op] = (...args) => {
      const result = run(...args), kept = [...map].filter(storable);
      store('session', slot, kept.length ? Object.fromEntries(kept) : null);
      return result;
    };
  }
  // Whether a reload would bring these words back: they are in the browser's storage, which can be full or shut.
  map.keeps = (key, words) => map.get(key) === words && storable([key]) && store('session', slot)?.[key] === words;
  return map;
}
