// The map's one metadata tag around what the user sends. Attribute values are escaped; his words are not,
// so the reader takes the first opening line and the last closing line and a tag typed by him survives.

export const escapeAttr = value => String(value)
  .replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('\n', '&#10;');

export const isTag = text => typeof text === 'string' && text.startsWith('<agents_map ');

export function messageTag(attrs, body = '') {
  const parts = Object.entries(attrs)
    .filter(([, value]) => value !== null && value !== undefined && value !== false && value !== '')
    .map(([key, value]) => ` ${key}="${escapeAttr(value)}"`).join('');
  return `<agents_map${parts}>\n${body ? body + '\n' : ''}</agents_map>`;
}
