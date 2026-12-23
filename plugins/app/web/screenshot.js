import { t3Env } from './util.js';

// In-memory only. A draft owns its attachment, not the textarea that displays it.
const maxBytes = 8 * 1024 * 1024;
const unsaved = new Set();
// Journeys runs in a frame that keeps its layout while Agents Map covers it.
function frameVisible() {
  const frame = window.frameElement;
  if (!frame) return true;
  const style = getComputedStyle(frame);
  return !frame.hidden && frame.getAttribute('aria-hidden') !== 'true' && style.visibility !== 'hidden' &&
    style.display !== 'none' && frame.getClientRects().length > 0;
}
function warn(event) {
  if (![...unsaved].some(draft => draft.screenshotVisible?.())) return;
  event.preventDefault(); event.returnValue = true;
}
function update(draft) {
  const wasDirty = unsaved.size > 0;
  if (draft.screenshot || draft.screenshotPending) unsaved.add(draft);
  else unsaved.delete(draft);
  if (!wasDirty && unsaved.size) window.addEventListener('beforeunload', warn);
  else if (wasDirty && !unsaved.size) window.removeEventListener('beforeunload', warn);
  draft.refreshScreenshot?.();
}

// An image is staged for one session (and, on a task card, one revision). Anywhere else it is dropped.
export const screenshotScope = (agent, ...parts) => JSON.stringify([agent?.ws, agent?.id, agent?.tab, t3Env(agent), ...parts]);
export function keepScreenshotFor(draft, scope) {
  if (draft.screenshotScope && draft.screenshotScope !== scope) clearScreenshot(draft);
}

export function clearScreenshot(draft) {
  delete draft.screenshot;
  delete draft.screenshotScope;
  delete draft.screenshotPending;
  delete draft.screenshotNotice;
  update(draft);
}

async function normalize(file) {
  // Leave room for images whose encoded input is larger than their normalized PNG.
  if (file.size > 4 * maxBytes) throw new Error('Clipboard image is too large');
  let bitmap;
  try { bitmap = await createImageBitmap(file); }
  catch { throw new Error('Could not decode clipboard image'); }
  const {width, height} = bitmap;
  let png, preview;
  try {
    if (!width || !height || width > 8192 || height > 8192 || width * height > 24_000_000) {
      throw new Error('Screenshot exceeds 8192 pixels per side or 24 megapixels');
    }
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    try {
      canvas.getContext('2d').drawImage(bitmap, 0, 0);
      png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    } finally { canvas.width = canvas.height = 0; }
    if (!png) throw new Error('Could not encode screenshot');
    if (png.size > maxBytes) throw new Error('Screenshot exceeds 8 MiB as PNG');
    preview = document.createElement('canvas');
    const scale = Math.min(1, 96 / width, 56 / height);
    preview.width = Math.max(1, Math.round(width * scale));
    preview.height = Math.max(1, Math.round(height * scale));
    preview.getContext('2d').drawImage(bitmap, 0, 0, preview.width, preview.height);
  } finally { bitmap.close(); }
  const base64 = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(new Error('Could not read screenshot'));
    reader.readAsDataURL(png);
  });
  return {base64, preview};
}

export function screenshotControl(input, draft, {enabled, locked, change, onPaste}) {
  const box = document.createElement('div'), status = document.createElement('span');
  box.className = 'screenshot-attachment';
  const remove = document.createElement('button');
  remove.type = 'button'; remove.textContent = '×';
  remove.setAttribute('aria-label', 'Remove screenshot');
  status.setAttribute('role', 'status');
  remove.onclick = () => {
    if (locked()) return;
    clearScreenshot(draft);
    input.focus();
  };
  let shown, canvas;
  box.append(status);
  draft.screenshotVisible = () => enabled() && frameVisible() && !!box.getClientRects().length;
  function draw() {
    const image = draft.screenshot;
    const text = draft.screenshotPending ? 'Preparing screenshot…' : draft.screenshotNotice || '';
    status.textContent = text;
    box.hidden = !enabled() || (!image && !text);
    remove.disabled = locked();
    if (image || draft.screenshotPending || text) {
      if (!remove.parentNode) box.insertBefore(remove, status);
    } else remove.remove();
    if (image?.preview !== shown) {
      shown = image?.preview;
      canvas?.remove();
      canvas = null;
      if (image) {
        canvas = image.preview.cloneNode();
        canvas.getContext('2d').drawImage(image.preview, 0, 0);
        canvas.setAttribute('role', 'img'); canvas.setAttribute('aria-label', 'Attached screenshot');
        box.prepend(canvas);
      }
    }
  }
  draft.refreshScreenshot = () => {
    if (!input.isConnected) {
      delete draft.refreshScreenshot;
      delete draft.screenshotVisible;
      return;
    }
    draw(); change();
  };
  input.addEventListener('paste', async event => {
    if (!enabled() || locked()) return;
    const clipboard = event.clipboardData;
    const supported = item => /^(image\/png|image\/jpeg)$/i.test(item.type);
    const file = Array.from(clipboard?.files || []).find(supported) ||
      Array.from(clipboard?.items || []).find(item => item.kind === 'file' && supported(item))?.getAsFile();
    if (!file || clipboard.getData('text/plain').trim()) return;
    event.preventDefault();
    onPaste?.();
    const token = draft.screenshotPending = {};
    delete draft.screenshot;
    delete draft.screenshotNotice;
    update(draft);
    try {
      const image = await normalize(file);
      if (draft.screenshotPending === token) draft.screenshot = image;
    } catch (error) {
      if (draft.screenshotPending === token) draft.screenshotNotice = error.message || 'Could not prepare screenshot';
    } finally {
      if (draft.screenshotPending === token) {
        delete draft.screenshotPending;
        update(draft);
      }
    }
  });
  draw();
  return {box, draw};
}
