// Turns dropped or picked files into media rows: pictures, PDF pages (one
// picture per page) and videos. Each row also gets a small JPEG thumbnail for
// the slide list and the phone remote.
import { put } from './db.js';

export const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

const THUMB_W = 320;
const MAX_SIDE = 3840; // larger pictures are scaled down to 4K
const PDF_BOX = { w: 2560, h: 1440 }; // PDF pages are drawn to fit this

export const ACCEPT = 'image/*,video/*,application/pdf,.pdf,.mov,.mp4,.m4v,.pptx,.ppt,.key';

export function kindOf(file) {
  const n = (file.name || '').toLowerCase();
  const t = file.type || '';
  if (t === 'application/pdf' || n.endsWith('.pdf')) return 'pdf';
  if (n.endsWith('.pptx') || t === 'application/vnd.openxmlformats-officedocument.presentationml.presentation') return 'pptx';
  if (/\.(ppt|key|pps|ppsx)$/.test(n)) return 'slides-file';
  if (t.startsWith('video/') || /\.(mp4|m4v|mov|webm)$/.test(n)) return 'video';
  if (t.startsWith('image/') || /\.(jpe?g|png|gif|webp|heic|avif|bmp)$/.test(n)) return 'image';
  return null;
}

const baseName = (name) => (name || 'Slide').replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim() || 'Slide';

function canvasOf(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

const toBlob = (canvas, type = 'image/jpeg', q = 0.8) =>
  new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not draw the picture'))), type, q));

async function thumbFrom(source, w, h) {
  const scale = Math.min(1, THUMB_W / w);
  const c = canvasOf(w * scale, h * scale);
  const g = c.getContext('2d');
  g.fillStyle = '#000';
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(source, 0, 0, c.width, c.height);
  return toBlob(c, 'image/jpeg', 0.72);
}

async function addImage(file) {
  let bmp;
  try { bmp = await createImageBitmap(file); } catch { throw new Error(`${file.name}: this picture type can't be shown. Save it as JPG or PNG.`); }
  let blob = file;
  let { width: w, height: h } = bmp;
  if (Math.max(w, h) > MAX_SIDE) {
    const s = MAX_SIDE / Math.max(w, h);
    const c = canvasOf(w * s, h * s);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    blob = await toBlob(c, 'image/jpeg', 0.92);
    w = c.width; h = c.height;
  }
  const thumb = await thumbFrom(bmp, bmp.width, bmp.height);
  bmp.close && bmp.close();
  const row = { id: uid(), kind: 'image', name: baseName(file.name), type: blob.type || 'image/png', blob, thumb, w, h };
  await put('media', row);
  return [row];
}

let pdfjs = null;
async function loadPdfJs() {
  if (pdfjs) return pdfjs;
  pdfjs = await import('../vendor/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdf.worker.min.mjs', import.meta.url).href;
  return pdfjs;
}

async function addPdf(file, onProgress) {
  const lib = await loadPdfJs();
  const task = lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false });
  const doc = await task.promise;
  const rows = [];
  const name = baseName(file.name);
  try {
    for (let i = 1; i <= doc.numPages; i++) {
      onProgress && onProgress(`${file.name}: page ${i} of ${doc.numPages}`);
      const page = await doc.getPage(i);
      const v1 = page.getViewport({ scale: 1 });
      const scale = Math.min(PDF_BOX.w / v1.width, PDF_BOX.h / v1.height);
      const vp = page.getViewport({ scale });
      const c = canvasOf(vp.width, vp.height);
      const g = c.getContext('2d');
      g.fillStyle = '#fff';
      g.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: g, canvas: c, viewport: vp }).promise;
      page.cleanup();
      const blob = await toBlob(c, 'image/png');
      const thumb = await thumbFrom(c, c.width, c.height);
      const row = { id: uid(), kind: 'image', name: doc.numPages > 1 ? `${name} ${i}` : name, type: 'image/png', blob, thumb, w: c.width, h: c.height };
      await put('media', row);
      rows.push(row);
    }
  } finally {
    task.destroy();
  }
  return rows;
}

async function addPptx(file, onProgress, notes) {
  const { renderPptx } = await import('./pptx.js');
  const name = baseName(file.name);
  const { slides, skipped } = await renderPptx(file, (i, n) => onProgress && onProgress(`${file.name}: slide ${i} of ${n}`));
  const rows = [];
  for (let i = 0; i < slides.length; i++) {
    const c = slides[i].canvas;
    const blob = await toBlob(c, 'image/png');
    const thumb = await thumbFrom(c, c.width, c.height);
    const row = { id: uid(), kind: 'image', name: slides.length > 1 ? `${name} ${i + 1}` : name, type: 'image/png', blob, thumb, w: c.width, h: c.height };
    await put('media', row);
    rows.push(row);
  }
  notes.push(`${file.name}: added ${rows.length} slide${rows.length === 1 ? '' : 's'}. PowerPoint import is approximate, so check each slide before the service: fonts the Mac doesn't have, effects and animations will look different.${skipped.length ? ` Left out: ${skipped.join(', ')}.` : ''} For an exact copy, export as PDF from PowerPoint or Keynote and add that instead.`);
  return rows;
}

function videoInfo(file) {
  return new Promise((resolve, reject) => {
    const v = document.createElement('video');
    const url = URL.createObjectURL(file);
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      v.removeAttribute('src');
      v.load();
      URL.revokeObjectURL(url);
      err ? reject(err) : resolve(val);
    };
    const timer = setTimeout(() => finish(new Error(`${file.name}: this video took too long to open.`)), 20000);
    v.muted = true;
    v.preload = 'auto';
    v.playsInline = true;
    v.addEventListener('error', () => finish(new Error(`${file.name}: Chrome can't play this video. Export it as MP4 (H.264).`)));
    v.addEventListener('loadedmetadata', () => {
      v.currentTime = Math.min(1, (v.duration || 0) / 3);
    });
    v.addEventListener('seeked', async () => {
      try {
        const w = v.videoWidth || 1280;
        const h = v.videoHeight || 720;
        const thumb = await thumbFrom(v, w, h);
        finish(null, { w, h, dur: v.duration, thumb });
      } catch (err) { finish(err); }
    }, { once: true });
    v.src = url;
  });
}

async function addVideo(file) {
  const info = await videoInfo(file);
  const row = { id: uid(), kind: 'video', name: baseName(file.name), type: file.type || 'video/mp4', blob: file, ...info };
  await put('media', row);
  return [row];
}

// Returns { rows, problems, notes } where rows are the new media rows in
// order, problems are files that weren't added, and notes are things to check.
export async function importFiles(files, onProgress) {
  const rows = [];
  const problems = [];
  const notes = [];
  for (const file of files) {
    const kind = kindOf(file);
    onProgress && onProgress(`Adding ${file.name}…`);
    try {
      if (kind === 'image') rows.push(...await addImage(file));
      else if (kind === 'pdf') rows.push(...await addPdf(file, onProgress));
      else if (kind === 'video') rows.push(...await addVideo(file));
      else if (kind === 'pptx') rows.push(...await addPptx(file, onProgress, notes));
      else if (kind === 'slides-file') problems.push(`${file.name}: only PowerPoint .pptx files can be added directly. For Keynote or old .ppt files choose File › Export › PDF (or save as .pptx), then add that.`);
      else problems.push(`${file.name}: not a picture, PDF or video.`);
    } catch (err) {
      console.error(err);
      const msg = (err && err.message) || 'could not be added.';
      problems.push(msg.startsWith(file.name) ? msg : `${file.name}: ${msg}`);
    }
  }
  return { rows, problems, notes };
}
