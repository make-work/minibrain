import { svg, t3Env } from './util.js';

// In-memory only. A draft owns its attachments, not the textarea that displays it.
const maxBytes = 8 * 1024 * 1024;

// An attachment is staged for one session (and, on a task card, one revision).
export const screenshotScope = (agent, ...parts) => JSON.stringify([agent?.ws, agent?.id, agent?.tab, t3Env(agent), ...parts]);
export function keepScreenshotFor(draft, scope, retain) {
  if (!draft.screenshotScope || draft.screenshotScope === scope) return;
  if (retain && (draft.attachments?.length || draft.screenshotPending)) {
    const batch = {scope: draft.screenshotScope, files: [...(draft.attachments || [])], preparing: !!draft.screenshotPending};
    // An in-progress read must finish at the old address, even after the new
    // editor has started a queue of its own.
    if (draft.screenshotPending) draft.screenshotPending.retained = batch;
    retain(batch);
  }
  clearScreenshot(draft);
}

// The only permitted difference when explicitly moving a file is the tab.
// Keep the actual editor and its normal staging callbacks in charge of edits.
const receivers = new WeakMap();
export function moveFilesTo(root, batch) {
  const box = root?.querySelector('.attachment-list');
  return receivers.get(box)?.(batch);
}

function sameDestination(a, b) {
  if (!a || !b) return false;
  const withoutTab = scope => JSON.parse(scope).filter((_, index) => index !== 2);
  return JSON.stringify(withoutTab(a)) === JSON.stringify(withoutTab(b));
}

export function clearScreenshot(draft) {
  delete draft.screenshot;
  delete draft.screenshotScope;
  delete draft.screenshotPending;
  delete draft.attachments;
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
  if (Array.isArray(item)) {
    const group = document.createElement('div');
    group.className = 'attachment-list';
    group.append(...item.map(renderStagedAttachment));
    return group;
  }
  if (!item) return null;
  const box = document.createElement('div');
  box.className = 'screenshot-attachment';
  if (!item.preview) {
    const chip = document.createElement('span');
    chip.className = 'attachment-chip';
    chip.append(paperclipIcon(), document.createTextNode(item.name || 'Attached file'));
    box.appendChild(chip);
    return box;
  }
  const canvas = item.preview.cloneNode();
  canvas.getContext('2d')?.drawImage(item.preview, 0, 0);
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', item.name || 'Attached screenshot');
  box.appendChild(canvas);
  if (item.name) {
    const label = document.createElement('span');
    label.className = 'attachment-filename';
    label.textContent = item.name;
    box.appendChild(label);
  }
  return box;
}

// Keep two device pixels per CSS pixel in the bubble. The staging strip uses the same canvas.
export function thumbnail(bitmap) {
  const {width, height} = bitmap;
  const scale = Math.min(1, 640 / width, 448 / height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function normalize(file) {
  // Leave room for images whose encoded input is larger than their normalized PNG.
  if (file.size > 4 * maxBytes) throw new Error('Screenshot is larger than 8 MiB');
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
    if (png.size > maxBytes) throw new Error('Screenshot is larger than 8 MiB');
    preview = thumbnail(bitmap);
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
  let preview;
  if (isPicture(file)) {
    const bitmap = await createImageBitmap(file).catch(() => null);
    if (bitmap) {
      try { preview = thumbnail(bitmap); } finally { bitmap.close(); }
    }
  }
  return {kind: 'file', name: file.name || 'file', data, preview};
}

const isPicture = file => /^image\/(png|jpeg)$/i.test(file.type);

// Only the names go into sent history. Never hold the encoded payload in the chat log.
export function attachmentMarks(items) {
  if (!items) return {};
  return {attached: true, attachments: items.map(item => item.name || null),
    preview: items.map(item => item.preview || null)};
}

export function screenshotControl(input, draft, {enabled, locked, change, onPaste, onEdit, allowFiles = false, dropTarget = null, scope}) {
  const box = document.createElement('div'), status = document.createElement('span');
  box.className = 'screenshot-attachment attachment-list';
  status.setAttribute('role', 'status');
  const dismiss = document.createElement('button');
  dismiss.type = 'button'; dismiss.textContent = '×';
  dismiss.onclick = () => {
    if (locked()) return;
    delete draft.screenshotPending;
    delete draft.screenshotNotice;
    draft.refreshScreenshot?.();
    input.focus();
  };
  box.append(status);
  let shown, attachBtn = null;
  if (allowFiles) {
    attachBtn = document.createElement('button');
    attachBtn.type = 'button';
    attachBtn.className = 'attach-btn';
    attachBtn.setAttribute('aria-label', 'Attach file');
    attachBtn.appendChild(paperclipIcon());
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.multiple = true;
    attachBtn.onclick = () => { if (enabled() && !locked()) picker.click(); };
    picker.onchange = () => {
      stage(Array.from(picker.files));
      picker.value = '';
    };
  }

  // Read sequentially, including pastes that arrive while a large PNG is encoding.
  // Journeys still takes a single pasted PNG.
  async function stage(files, pasted = false) {
    if (!enabled() || locked() || !files.length) return;
    onPaste?.();
    const pending = draft.screenshotPending;
    if (!pending) delete draft.screenshotNotice;
    const queue = pending || [];
    const report = message => {
      draft.screenshotNotice = [draft.screenshotNotice, message].filter(Boolean).join(' · ');
    };
    let full = false;
    for (const file of files) {
      const picture = file && pasted && isPicture(file);
      if (!file) report('Cannot attach a folder');
      else if (!picture && file.size > maxBytes) report(`${file.name || 'File'} is larger than 8 MiB`);
      else if (allowFiles && (draft.attachments?.length || 0) + queue.length >= 4) full = true;
      else queue.push({file, picture});
    }
    if (full) report('Up to 4 attachments');
    if (pending || !queue.length) {
      draft.refreshScreenshot?.();
      return;
    }
    draft.screenshotPending = queue;
    while (queue.length) {
      if (!queue.retained) draft.refreshScreenshot?.();
      const {file, picture} = queue[0];
      let item;
      try {
        item = await (picture ? normalize(file) : encodeFile(file));
      } catch (error) {
        if (queue.retained) queue.retained.notice = error.message || 'Could not prepare attachment';
        else if (draft.screenshotPending === queue) report(error.message || 'Could not prepare attachment');
      }
      if (draft.screenshotPending !== queue && !queue.retained) return;
      queue.shift();
      if (queue.retained) {
        if (item) queue.retained.files.push(item);
      } else if (item) {
        if (allowFiles) draft.attachments = [...(draft.attachments || []), item];
        else draft.screenshot = item;
        onEdit?.();
      }
    }
    if (queue.retained) {
      queue.retained.preparing = false;
      queue.retained.changed?.();
      delete queue.retained.changed;
      return;
    }
    delete draft.screenshotPending;
    draft.refreshScreenshot?.();
  }

  if (scope) receivers.set(box, batch => {
    const available = () => enabled() && !locked() && !draft.attachments && !draft.screenshotPending &&
      !batch.preparing && batch.files.length && sameDestination(batch.scope, scope());
    if (!available()) return null;
    return () => {
      if (!box.isConnected || !available()) return false;
      onPaste();
      draft.attachments = batch.files;
      onEdit?.();
      draft.refreshScreenshot?.();
      return true;
    };
  });

  function draw() {
    const media = draft.attachments || draft.screenshot;
    const pending = draft.screenshotPending?.[0];
    const text = pending ? (pending.picture ? 'Preparing screenshot…' : 'Preparing file…') : draft.screenshotNotice || '';
    status.textContent = text;
    if (text) {
      dismiss.setAttribute('aria-label', pending ? 'Cancel preparation' : 'Dismiss');
      status.append(' ', dismiss);
    }
    const active = enabled();
    box.hidden = !active || (!media && !text);
    if (attachBtn) {
      attachBtn.hidden = !active;
      attachBtn.disabled = locked();
    }
    if (shown !== media) {
      shown = media;
      box.replaceChildren(status);
      for (const item of draft.attachments || (media ? [media] : [])) {
        const group = renderStagedAttachment(item);
        group.className = 'attachment-item';
        const remove = document.createElement('button');
        remove.type = 'button'; remove.textContent = '×';
        remove.setAttribute('aria-label', item.name ? 'Remove ' + item.name : 'Remove screenshot');
        remove.onclick = () => {
          if (locked()) return;
          if (media !== (draft.attachments || draft.screenshot)) return;
          const rest = draft.attachments?.filter(other => other !== item);
          onEdit?.();
          if (!rest?.length && !draft.screenshotPending) clearScreenshot(draft);
          else {
            draft.attachments = rest?.length ? rest : undefined;
            delete draft.screenshot;
            delete draft.screenshotNotice;
            draft.refreshScreenshot?.();
          }
          input.focus();
        };
        group.appendChild(remove);
        box.insertBefore(group, status);
      }
    }
    for (const button of box.querySelectorAll('button')) button.disabled = locked();
  }

  draft.refreshScreenshot = () => {
    if (!input.isConnected) {
      delete draft.refreshScreenshot;
      return;
    }
    draw(); change();
  };

  input.addEventListener('paste', event => {
    if (!enabled() || locked()) return;
    const clipboard = event.clipboardData;
    if (!clipboard || clipboard.getData('text/plain').trim()) return;
    let files = Array.from(clipboard.files || []);
    if (!files.length) files = Array.from(clipboard.items || []).filter(i => i.kind === 'file').map(i => i.getAsFile()).filter(Boolean);
    if (!allowFiles) files = files.filter(isPicture).slice(0, 1);
    if (!files.length) return;
    event.preventDefault();
    stage(files, true);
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
      const files = Array.from(event.dataTransfer.files);
      const entries = Array.from(event.dataTransfer.items || []).filter(i => i.kind === 'file');
      stage(files.map((file, index) => entries[index]?.webkitGetAsEntry?.()?.isDirectory ? null : file));
    });
  }

  draw();
  return {box, button: attachBtn, draw};
}
