import { svg, t3Env } from './util.js';

// In-memory only. A draft owns its attachment, not the textarea that displays it.
const maxBytes = 8 * 1024 * 1024;

// An attachment is staged for one session (and, on a task card, one revision). Anywhere else it is dropped.
export const screenshotScope = (agent, ...parts) => JSON.stringify([agent?.ws, agent?.id, agent?.tab, t3Env(agent), ...parts]);
export function keepScreenshotFor(draft, scope) {
  if (draft.screenshotScope && draft.screenshotScope !== scope) clearScreenshot(draft);
}

export function clearScreenshot(draft) {
  delete draft.screenshot;
  delete draft.screenshotScope;
  delete draft.screenshotPending;
  delete draft.screenshotPendingKind;
  delete draft.screenshotNotice;
  draft.refreshScreenshot?.();
}

export function paperclipIcon() {
  const icon = svg('svg', {width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': 'true'});
  icon.appendChild(svg('path', {
    d: 'M12.5 7.4L7.2 12.7a3.2 3.2 0 01-4.5-4.5l5.9-5.9a2.1 2.1 0 013 3L5.7 11.2a1 1 0 01-1.4-1.4l5.2-5.2',
    fill: 'none', stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
  }));
  return icon;
}

// Safe read-only renderer for a staged screenshot or generic file (used by gone/moved fallbacks, C22).
export function renderStagedAttachment(item) {
  if (!item) return null;
  const box = document.createElement('div');
  box.className = 'screenshot-attachment';
  if (item.kind === 'file' || !item.preview) {
    const chip = document.createElement('span');
    chip.className = 'attachment-chip';
    chip.append(paperclipIcon(), document.createTextNode(item.name || 'Attached file'));
    box.appendChild(chip);
    return box;
  }
  const canvas = item.preview.cloneNode();
  canvas.getContext('2d')?.drawImage(item.preview, 0, 0);
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Attached screenshot');
  box.appendChild(canvas);
  return box;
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
  return {kind: 'screenshot', base64, preview};
}

async function encodeFile(file) {
  if (file.size > maxBytes) throw new Error('File exceeds 8 MiB');
  const data = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : '');
    };
    reader.onerror = () => reject(new Error('Could not read file'));
    reader.readAsDataURL(file);
  });
  return {kind: 'file', name: file.name || 'file', data};
}

export function screenshotControl(input, draft, {enabled, locked, change, onPaste, allowFiles = false, dropTarget = null}) {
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
  let shownPreview = null, shownFile = null, canvas = null, chip = null;
  box.append(status);

  let attachBtn = null, picker = null;
  if (allowFiles) {
    attachBtn = document.createElement('button');
    attachBtn.type = 'button';
    attachBtn.className = 'attach-btn';
    attachBtn.setAttribute('aria-label', 'Attach file');
    attachBtn.appendChild(paperclipIcon());
    picker = document.createElement('input');
    picker.type = 'file';
    picker.hidden = true;
    picker.tabIndex = -1;
    picker.setAttribute('aria-hidden', 'true');
    attachBtn.addEventListener('click', () => {
      if (!enabled() || locked()) return;
      picker.value = '';
      picker.click();
    });
    picker.addEventListener('change', () => {
      const file = picker.files?.[0];
      picker.value = '';
      if (file) void stageFile(file);
    });
  }

  async function stageFile(file) {
    if (!allowFiles || !enabled() || locked() || !file) return;
    onPaste?.();
    const token = draft.screenshotPending = {};
    draft.screenshotPendingKind = 'file';
    delete draft.screenshotNotice;
    draft.refreshScreenshot?.();
    try {
      const attached = await encodeFile(file);
      if (draft.screenshotPending === token) draft.screenshot = attached;
    } catch (error) {
      if (draft.screenshotPending === token) draft.screenshotNotice = error.message || 'Could not prepare file';
    } finally {
      if (draft.screenshotPending === token) {
        delete draft.screenshotPending;
        delete draft.screenshotPendingKind;
        draft.refreshScreenshot?.();
      }
    }
  }

  function draw() {
    const item = draft.screenshot;
    const isFile = item?.kind === 'file';
    const text = draft.screenshotPending
      ? (draft.screenshotPendingKind === 'file' ? 'Preparing file…' : 'Preparing screenshot…')
      : draft.screenshotNotice || '';
    status.textContent = text;
    const active = enabled();
    box.hidden = !active || (!item && !text);
    remove.disabled = locked();
    remove.setAttribute('aria-label', isFile ? 'Remove attached file' : 'Remove screenshot');
    if (attachBtn) {
      attachBtn.hidden = !active;
      attachBtn.disabled = locked() || !!draft.screenshotPending;
    }
    if (item || draft.screenshotPending || text) {
      if (!remove.parentNode) box.insertBefore(remove, status);
    } else remove.remove();
    const preview = !isFile ? item?.preview || null : null;
    if (preview !== shownPreview) {
      shownPreview = preview;
      canvas?.remove();
      canvas = null;
      if (preview) {
        canvas = preview.cloneNode();
        canvas.getContext('2d').drawImage(preview, 0, 0);
        canvas.setAttribute('role', 'img'); canvas.setAttribute('aria-label', 'Attached screenshot');
        box.prepend(canvas);
      }
    }
    const fileItem = isFile ? item : null;
    if (fileItem !== shownFile) {
      shownFile = fileItem;
      chip?.remove();
      chip = null;
      if (fileItem) {
        chip = document.createElement('span');
        chip.className = 'attachment-chip';
        chip.append(paperclipIcon(), document.createTextNode(fileItem.name));
        box.prepend(chip);
      }
    }
  }

  draft.refreshScreenshot = () => {
    if (!input.isConnected) {
      delete draft.refreshScreenshot;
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
    draft.screenshotPendingKind = 'screenshot';
    delete draft.screenshotNotice;
    draft.refreshScreenshot?.();
    try {
      const image = await normalize(file);
      if (draft.screenshotPending === token) draft.screenshot = image;
    } catch (error) {
      if (draft.screenshotPending === token) draft.screenshotNotice = error.message || 'Could not prepare screenshot';
    } finally {
      if (draft.screenshotPending === token) {
        delete draft.screenshotPending;
        delete draft.screenshotPendingKind;
        draft.refreshScreenshot?.();
      }
    }
  });

  if (allowFiles) {
    const zone = dropTarget || input.closest('form') || input;
    const hasFiles = event => Array.from(event.dataTransfer?.types || []).includes('Files');
    let dragDepth = 0;
    const clearDrag = () => { dragDepth = 0; zone.classList.remove('drag-over'); };
    zone.addEventListener('dragenter', event => {
      if (!enabled() || locked() || !hasFiles(event)) return;
      event.preventDefault();
      dragDepth++;
      zone.classList.add('drag-over');
    });
    zone.addEventListener('dragover', event => {
      if (!enabled() || locked() || !hasFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      zone.classList.add('drag-over');
    });
    zone.addEventListener('dragleave', event => {
      if (dragDepth <= 0) return;
      dragDepth--;
      if (dragDepth <= 0 || !zone.contains(event.relatedTarget)) clearDrag();
    });
    zone.addEventListener('drop', event => {
      const wasDragging = dragDepth > 0 || zone.classList.contains('drag-over');
      clearDrag();
      if (!enabled() || locked() || !hasFiles(event)) return;
      if (!wasDragging && !event.dataTransfer?.files?.length) return;
      event.preventDefault();
      const firstItem = event.dataTransfer?.items?.[0];
      if (firstItem?.webkitGetAsEntry?.()?.isDirectory) {
        onPaste?.();
        delete draft.screenshot;
        draft.screenshotNotice = 'Cannot attach a folder';
        draft.refreshScreenshot?.();
        return;
      }
      const file = event.dataTransfer?.files?.[0];
      if (file) void stageFile(file);
    });
  }

  draw();
  return {box, button: attachBtn, draw};
}
