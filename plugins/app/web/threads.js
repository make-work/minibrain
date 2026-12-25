// Chats that begin on the map: the id each one gets, and the lines above his words that bring a reply back to it.

const ID_MAX = 24, TITLE_MAX = 60;

// Readable, and a valid task file name in case the chat becomes a task. Its random end keeps it apart from every other
// task and chat, also from closed ones and those of agents that share a folder, which the page never sees.
export function chatId(text) {
  const words = text.trim().split('\n')[0].normalize('NFKD').replace(/[\p{M}'\u2019]/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const cut = words.length > ID_MAX ? words.slice(0, ID_MAX + 1).replace(/-[^-]*$/, '').slice(0, ID_MAX) : words;
  const end = Array.from(crypto.getRandomValues(new Uint8Array(5)), n => (n % 36).toString(36)).join('');
  return (cut || 'chat') + '-' + end;
}

// Its first line. One that is not known is read from the id, without the random end.
export function chatTitle(text, id = '') {
  const line = text.trim().split('\n')[0].trim();
  if (line) return line.length > TITLE_MAX ? line.slice(0, TITLE_MAX).trimEnd() + '\u2026' : line;
  const words = id.replace(/-[a-z0-9]{5}$/, '').replaceAll('-', ' ');
  return words && words[0].toUpperCase() + words.slice(1);
}

const rule = id => `Start every reply in this chat with the line "Re: ${id}".`;
export const openingLines = id => `New chat: ${id}\n${rule(id)} If it becomes a task, use that ID.\n\n`;
export const chatLines = (id, title) => `Re: chat ${id} - ${title}\n${rule(id)}\n\n`;
