// Presenter window: the slide list, editing, Live and Next views, notes and
// the controls. The projector window (projector.html) only shows what this
// window tells it to, so editing here never changes the projector until GO,
// Show, Home, Black or a hotkey is pressed.
import { el, $, $$, fmtTime, store } from './util.js';
import * as db from './db.js';
import { importFiles, ACCEPT, uid } from './media.js';
import { sectionsOf, normalize, groupsOf, lastSectionId, moveSlideTo } from './sections.js';
import { ask, tell } from './ask.js';
import { setupRemoteHost, openPairingSheet } from './remote-host.js';

export const APP_VERSION = '0.3.0';
const CHANNEL = 'cpwt-slides-projector';
const GO_GUARD_MS = 400;
const COLLAPSE_KEY = 'cpwt-slides.collapsed';
const FADE_CHOICES = [0.3, 0.5, 0.8, 1, 1.5, 2, 3];

const state = {
  shows: [],
  show: null,
  settings: { fadeMs: 800, showOnClick: false, newTransition: 'fade' },
  editing: false,
  // What the projector shows. A slide is copied when it goes live, so edits
  // to the list never change what is on screen.
  live: { key: 'start', type: 'home', slide: null },
  beforeBlack: null,
  nextId: null, // the slide GO will show; null means Home (end of the list)
  proj: { lastSeen: 0, full: false, needsClick: false, video: null, key: null },
  remotes: 0,
};

const bus = new EventTarget();
const changed = () => bus.dispatchEvent(new Event('change'));
const bc = new BroadcastChannel(CHANNEL);
let projWin = null;
let collapsed = new Set(store(COLLAPSE_KEY) || []);

// ---------------------------------------------------------------- helpers

const slides = () => (state.show ? state.show.slides : []);
const slideById = (id) => slides().find((s) => s.id === id) || null;
const indexOf = (id) => slides().findIndex((s) => s.id === id);
const numberOf = (id) => indexOf(id) + 1;
const projectorOpen = () => performance.now() - state.proj.lastSeen < 2000;

const thumbUrls = new Map();
const fullUrls = new Map();

async function mediaUrl(id, { full = false } = {}) {
  if (!id) return null;
  const cache = full ? fullUrls : thumbUrls;
  if (cache.has(id)) return cache.get(id);
  const p = (async () => {
    const row = await db.get('media', id);
    if (!row) return null;
    const blob = full || !row.thumb ? row.blob : row.thumb;
    return blob ? URL.createObjectURL(blob) : null;
  })();
  cache.set(id, p);
  return p;
}

let saveTimer = null;
let pendingSave = null;
function saveShow() {
  clearTimeout(saveTimer);
  const show = state.show;
  pendingSave = () => {
    pendingSave = null;
    show.updatedAt = Date.now();
    db.put('shows', show).catch((err) => banner(`Could not save: ${err.message || err}`));
  };
  saveTimer = setTimeout(pendingSave, 250);
}
// Don't lose the last quarter second of edits if the window closes.
window.addEventListener('pagehide', () => { clearTimeout(saveTimer); if (pendingSave) pendingSave(); });

function newShow(name) {
  return { id: uid(), name, sections: [], slides: [], homeMedia: null, updatedAt: Date.now() };
}

// ---------------------------------------------------------------- projector link

function itemFor(live) {
  if (live.type === 'black') return { key: live.key, kind: 'black' };
  if (live.type === 'home') return { key: live.key, kind: 'home', media: live.homeMedia || null };
  const s = live.slide;
  return { key: live.key, kind: s.kind, media: s.media, loop: !!s.loop, autoplay: s.autoplay !== false };
}

function transFor(live) {
  if (live.type === 'slide' && live.slide.transition === 'cut') return { kind: 'cut' };
  return { kind: 'fade', ms: state.settings.fadeMs };
}

function sendLive({ cut = false } = {}) {
  bc.postMessage({ t: 'show', item: itemFor(state.live), trans: cut ? { kind: 'cut' } : transFor(state.live) });
}

function setLive(live) {
  state.live = { key: uid(), ...live };
  state.proj.video = null;
  sendLive();
  renderLive();
  updateMarks();
  changed();
}

bc.addEventListener('message', (e) => {
  const m = e.data || {};
  if (m.t === 'hello') {
    state.proj.lastSeen = performance.now();
    sendLive({ cut: true });
    renderStatus();
  } else if (m.t === 'status') {
    const wasOpen = projectorOpen();
    state.proj.lastSeen = performance.now();
    state.proj.full = !!m.full;
    state.proj.needsClick = !!m.needsClick;
    state.proj.key = m.key;
    state.proj.video = m.key === state.live.key ? m.video : null;
    if (!wasOpen) renderStatus();
    syncVideo();
  } else if (m.t === 'bye') {
    state.proj.lastSeen = 0;
    renderStatus();
  } else if (m.t === 'key') {
    handleKey(m.key, { repeat: m.repeat });
  }
});

async function openProjector() {
  let features = 'popup,width=1280,height=720';
  let note = '';
  try {
    if ('getScreenDetails' in window) {
      const details = await window.getScreenDetails();
      const other = details.screens.find((s) => s !== details.currentScreen);
      if (other) features = `popup,left=${other.availLeft},top=${other.availTop},width=${other.availWidth},height=${other.availHeight}`;
      else note = 'Only one screen found. Plug in the projector, or drag the projector window onto it.';
    }
  } catch {
    note = 'Drag the projector window onto the projector screen, then click it to fill the screen.';
  }
  projWin = window.open('projector.html', 'cpwt-projector', features);
  if (!projWin) {
    tell('Chrome blocked the projector window. Click the pop-up icon at the right of the address bar, choose Always allow, then press Projector again.', 'Projector');
    return;
  }
  if (note) banner(note, true, 8000);
}

// ---------------------------------------------------------------- show control

let lastGo = 0;
function go() {
  const now = performance.now();
  if (now - lastGo < GO_GUARD_MS) return;
  lastGo = now;
  const s = slideById(state.nextId);
  if (s) showSlide(s);
  else if (state.live.type !== 'home') showHome();
}

function showSlide(s) {
  const i = indexOf(s.id);
  state.nextId = i >= 0 && i + 1 < slides().length ? slides()[i + 1].id : null;
  state.beforeBlack = null;
  setLive({ type: 'slide', slide: { ...s } });
  renderNext();
}

function back() {
  const now = performance.now();
  if (now - lastGo < GO_GUARD_MS) return;
  lastGo = now;
  const list = slides();
  let target;
  const liveIdx = state.live.type === 'slide' ? indexOf(state.live.slide.id) : -1;
  if (liveIdx >= 0) target = liveIdx - 1;
  else {
    // Home, Black, or the live slide was deleted: go to the slide before the
    // one that's cued, which is usually the one that was showing.
    const n = state.nextId ? indexOf(state.nextId) : list.length;
    target = n - 1;
    if (state.live.type === 'home' && target < 0) return;
  }
  if (target >= 0 && list[target]) showSlide(list[target]);
  else showHome();
}

function showHome() {
  state.beforeBlack = null;
  setLive({ type: 'home', slide: null, homeMedia: state.show && state.show.homeMedia });
  renderNext();
}

function toggleBlack() {
  if (state.live.type === 'black') {
    const prev = state.beforeBlack;
    state.beforeBlack = null;
    if (prev) setLive({ ...prev });
    else showHome();
    return;
  }
  state.beforeBlack = { type: state.live.type, slide: state.live.slide, homeMedia: state.live.homeMedia };
  setLive({ type: 'black', slide: null });
}

function cue(id) {
  state.nextId = id;
  updateMarks();
  renderNext();
  changed();
}

function jumpToSection(sectionId) {
  const s = slides().find((x) => x.section === sectionId);
  if (s) showSlide(s);
}

function videoCmd(cmd, pos) {
  bc.postMessage({ t: 'video', cmd, pos });
}

function isTyping(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function handleKey(key, { repeat = false } = {}) {
  if (document.querySelector('dialog[open]')) return false;
  if (repeat && key !== 'ArrowRight' && key !== 'ArrowLeft') return true;
  switch (key) {
    case ' ': case 'Enter': case 'PageDown': case 'ArrowRight': case 'ArrowDown': go(); return true;
    case 'PageUp': case 'ArrowLeft': case 'ArrowUp': case 'Backspace': back(); return true;
    case 'h': case 'H': case 'Home': showHome(); return true;
    case 'b': case 'B': case '.': toggleBlack(); return true;
    case 'p': case 'P': if (state.live.type === 'slide' && state.live.slide.kind === 'video') videoCmd('toggle'); return true;
    default: return false;
  }
}

// ---------------------------------------------------------------- UI shell

function buildShell() {
  document.title = 'CPWT Slides';
  const app = el('div', { class: 'app', id: 'app' },
    el('header', { class: 'topbar' },
      el('div', { class: 'brand' },
        el('img', { class: 'logo', src: 'assets/logo.svg', alt: 'Citipointe Church' }),
        el('div', { class: 'brand-text' },
          el('span', { class: 'church' }, 'Citipointe Church'),
          el('span', { class: 'app-name' }, 'CPWT Slides'))),
      el('button', { class: 'show-btn', id: 'showBtn', type: 'button', 'aria-haspopup': 'dialog', onclick: openShowsSheet },
        el('span', { id: 'showName' }, 'Show'), el('span', { class: 'caret', 'aria-hidden': 'true' }, '▾')),
      el('div', { class: 'status', id: 'status', 'aria-live': 'polite' }),
      el('div', { class: 'actions' },
        el('button', { class: 'btn ghost', id: 'addBtn', type: 'button', onclick: () => pickFiles(null) }, '+ Add'),
        el('button', { class: 'btn ghost', id: 'editBtn', type: 'button', 'aria-pressed': 'false', onclick: toggleEdit }, 'Edit'),
        el('button', { class: 'btn ghost', id: 'remoteBtn', type: 'button', onclick: () => openPairingSheet() }, 'Remote'),
        el('button', { class: 'btn primary', id: 'projBtn', type: 'button', onclick: openProjector }, 'Projector'),
        el('button', { class: 'btn ghost', id: 'settingsBtn', type: 'button', 'aria-label': 'Settings', title: 'Settings', onclick: openSettingsSheet }, '⚙︎'))),
    el('div', { class: 'banner', id: 'banner', role: 'status', hidden: true }),
    el('div', { class: 'main' },
      el('main', { class: 'list', id: 'list', 'aria-label': 'Slides' }),
      el('aside', { class: 'side', 'aria-label': 'Live and next' },
        el('div', {},
          el('div', { class: 'panel-label' }, el('span', { class: 'dot' }), 'Live', el('span', { class: 'what', id: 'liveName' })),
          el('div', { class: 'screen', id: 'liveScreen' })),
        el('div', { class: 'video-ctl', id: 'videoCtl', hidden: true },
          el('button', { class: 'btn small', type: 'button', id: 'vRestart', title: 'Play from the start', onclick: () => videoCmd('restart') }, '⏮'),
          el('button', { class: 'btn small', type: 'button', id: 'vToggle', title: 'Play or pause (P)', onclick: () => videoCmd('toggle') }, '▶'),
          el('span', { class: 'time', id: 'vPos' }, '0:00'),
          el('input', { type: 'range', id: 'vSlider', min: 0, max: 1, step: 0.1, value: 0, 'aria-label': 'Video position' }),
          el('span', { class: 'time', id: 'vLeft' }, '-0:00')),
        el('div', {},
          el('div', { class: 'panel-label' }, 'Notes'),
          el('div', { class: 'notes none', id: 'notes' }, 'No notes for this slide.')),
        el('div', {},
          el('div', { class: 'panel-label next' }, el('span', { class: 'dot' }), 'Next', el('span', { class: 'what', id: 'nextLabel' })),
          el('div', { class: 'screen next', id: 'nextScreen' })))),
    el('footer', { class: 'bottombar' },
      el('button', { class: 'btn', id: 'backBtn', type: 'button', title: 'Previous slide (← or Page Up)', onclick: back }, '◀ Back'),
      el('button', { class: 'btn go', id: 'goBtn', type: 'button', title: 'Show the next slide (Space, → or Page Down)', onclick: go }, 'GO ▶'),
      el('div', { class: 'next-box' }, el('span', { class: 'next-tag' }, 'Next'), el('span', { class: 'next-name', id: 'nextName' }, '–')),
      el('label', { class: 'click-show', title: 'When ticked, clicking a slide in the list puts it on the projector straight away' },
        el('input', { type: 'checkbox', id: 'showOnClick', onchange: (e) => setShowOnClick(e.target.checked) }),
        el('span', {}, 'Show on click')),
      el('button', { class: 'btn state', id: 'homeBtn', type: 'button', 'aria-pressed': 'false', title: 'Show the Home slide (H)', onclick: showHome }, 'Home'),
      el('button', { class: 'btn state', id: 'blackBtn', type: 'button', 'aria-pressed': 'false', title: 'Black screen on or off (B)', onclick: toggleBlack }, 'Black')));
  const sheet = el('dialog', { class: 'sheet', id: 'sheet' });
  const picker = el('input', { type: 'file', id: 'filePicker', accept: ACCEPT, multiple: true, hidden: true });
  const homePicker = el('input', { type: 'file', id: 'homePicker', accept: 'image/*', hidden: true });
  document.body.append(app, sheet, picker, homePicker);

  picker.addEventListener('change', () => {
    const files = [...picker.files];
    picker.value = '';
    addFiles(files, pickTarget);
  });
  homePicker.addEventListener('change', async () => {
    const files = [...homePicker.files];
    homePicker.value = '';
    const { rows, problems } = await importFiles(files);
    if (problems.length) tell(problems.join('\n'));
    if (rows[0]) { state.show.homeMedia = rows[0].id; saveShow(); renderHomePreview(); renderNext(); }
  });

  const slider = $('#vSlider');
  let dragging = false;
  slider.addEventListener('input', () => { dragging = true; });
  slider.addEventListener('change', () => { videoCmd('seek', Number(slider.value)); dragging = false; });
  slider.isDragging = () => dragging;

  setupDrop();
  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
    if (handleKey(e.key, { repeat: e.repeat })) e.preventDefault();
  });
}

let bannerTimer = null;
function banner(text, info = false, ms = 0) {
  const b = $('#banner');
  clearTimeout(bannerTimer);
  b.hidden = !text;
  b.textContent = text || '';
  b.classList.toggle('info', !!info);
  if (ms) bannerTimer = setTimeout(() => { b.hidden = true; }, ms);
}

function renderStatus() {
  const s = $('#status');
  s.textContent = '';
  const parts = [];
  if (!projectorOpen()) parts.push(el('span', { class: 'warn' }, 'Projector window not open'));
  else if (state.proj.needsClick) parts.push(el('span', { class: 'warn' }, 'Click the projector screen once to allow video sound'));
  else if (!state.proj.full) parts.push(el('span', { class: 'warn' }, 'Projector not full screen: click it once, or press ⌃⌘F there'));
  else parts.push('Projector on');
  if (state.remotes) parts.push(` · ${state.remotes} remote${state.remotes > 1 ? 's' : ''}`);
  s.append(...parts);
  $('#projBtn').classList.toggle('primary', !projectorOpen());
}

function setShowOnClick(on) {
  state.settings.showOnClick = !!on;
  db.setMeta('settings', state.settings);
  $('#showOnClick').checked = state.settings.showOnClick;
  $('#list').classList.toggle('show-on-click', state.settings.showOnClick);
}

function toggleEdit() {
  state.editing = !state.editing;
  $('#editBtn').setAttribute('aria-pressed', String(state.editing));
  $('#editBtn').textContent = state.editing ? 'Done' : 'Edit';
  renderList();
}

// ---------------------------------------------------------------- slide list

let pickTarget = null; // section new files go into

function pickFiles(sectionId) {
  pickTarget = sectionId;
  $('#filePicker').click();
}

async function addFiles(files, sectionId) {
  if (!files.length) return;
  const show = state.show;
  banner('Adding…', true);
  const { rows, problems, notes } = await importFiles(files, (msg) => banner(msg, true));
  banner('');
  const section = sectionId === null || sectionId === undefined ? lastSectionId(show) : sectionId;
  const added = rows.map((r) => {
    const s = { id: uid(), media: r.id, kind: r.kind, name: r.name, transition: state.settings.newTransition === 'cut' ? 'cut' : 'fade', notes: '' };
    if (section != null) s.section = section;
    return s;
  });
  show.slides.push(...added);
  normalize(show);
  if (!state.nextId && added.length && state.live.type !== 'slide') state.nextId = added[0].id;
  saveShow();
  renderList();
  renderNext();
  changed();
  if (rows.length) banner(`Added ${rows.length} slide${rows.length > 1 ? 's' : ''}.`, true, 3000);
  if (problems.length) await tell(problems.join('\n\n'), 'Some files were not added');
  if (notes.length) tell(notes.join('\n\n'), 'Check the PowerPoint slides');
}

function setupDrop() {
  const list = $('#list');
  let depth = 0;
  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  document.addEventListener('dragenter', (e) => { if (hasFiles(e)) { depth++; list.classList.add('drop-target'); } });
  document.addEventListener('dragleave', (e) => { if (hasFiles(e) && --depth <= 0) { depth = 0; list.classList.remove('drop-target'); } });
  document.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  document.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    list.classList.remove('drop-target');
    const host = e.target.closest && e.target.closest('[data-section]');
    const section = host ? (host.dataset.section || undefined) : null;
    addFiles([...e.dataTransfer.files], section === '' ? undefined : section);
  });
}

function setCollapsed(id, on) {
  if (on) collapsed.add(id); else collapsed.delete(id);
  store(COLLAPSE_KEY, [...collapsed]);
}

function renderList() {
  const list = $('#list');
  list.classList.toggle('editing', state.editing);
  list.textContent = '';
  const show = state.show;
  $('#showName').textContent = show.name;
  if (!show.slides.length && !sectionsOf(show).length) {
    list.append(el('div', { class: 'empty' },
      el('h2', {}, 'No slides yet'),
      el('p', {}, 'Drag pictures, PDFs or videos onto this window, or press + Add. Each PDF page becomes a slide.'),
      el('p', { class: 'muted' }, 'PowerPoint .pptx files can be added directly, but the look is approximate. For an exact copy, or for Keynote, export as PDF first (File › Export › PDF).'),
      el('div', { class: 'btn-row', style: { justifyContent: 'center' } },
        el('button', { class: 'btn primary', type: 'button', onclick: () => pickFiles(null) }, '+ Add slides'),
        el('button', { class: 'btn ghost', type: 'button', onclick: addSection }, '+ Section'))));
    return;
  }
  const groups = groupsOf(show);
  for (const g of groups) {
    const secId = g.section ? g.section.id : '';
    const wrap = el('section', { dataset: { section: secId } });
    const isCollapsed = g.section && collapsed.has(g.section.id) && !state.editing;
    if (g.section) wrap.append(sectionHead(g.section, g.slides.length, isCollapsed));
    if (!isCollapsed) {
      const cards = el('div', { class: 'cards' });
      for (const { slide, index } of g.slides) cards.append(card(slide, index));
      wrap.append(cards);
      if (state.editing) {
        wrap.append(el('div', { class: 'add-here' },
          el('button', { class: 'btn ghost small', type: 'button', onclick: () => pickFiles(g.section ? g.section.id : undefined) }, g.section ? `+ Add slides to ${g.section.name}` : '+ Add slides here')));
      }
    }
    list.append(wrap);
  }
  if (state.editing) {
    list.append(el('div', { class: 'btn-row', style: { marginTop: '18px' } },
      el('button', { class: 'btn ghost', type: 'button', onclick: addSection }, '+ New section')));
  }
  updateMarks();
}

function sectionHead(section, count, isCollapsed) {
  const head = el('div', { class: 'sec-head', dataset: { section: section.id } },
    el('button', {
      class: 'sec-toggle', type: 'button', 'aria-expanded': String(!isCollapsed),
      onclick: () => { if (!state.editing) { setCollapsed(section.id, !isCollapsed); renderList(); } },
    },
    el('span', { 'aria-hidden': 'true' }, state.editing ? '≡' : (isCollapsed ? '▸' : '▾')),
    el('span', { class: 'sec-name' }, section.name),
    el('span', { class: 'sec-count' }, `${count} slide${count === 1 ? '' : 's'}`)));
  const tools = el('div', { class: 'sec-tools' });
  if (state.editing) {
    const secs = sectionsOf(state.show);
    const i = secs.indexOf(section);
    tools.append(
      el('button', { class: 'btn ghost small', type: 'button', onclick: () => renameSection(section) }, 'Rename'),
      el('button', { class: 'btn ghost small', type: 'button', disabled: i === 0, 'aria-label': 'Move section up', onclick: () => moveSection(section, -1) }, '↑'),
      el('button', { class: 'btn ghost small', type: 'button', disabled: i === secs.length - 1, 'aria-label': 'Move section down', onclick: () => moveSection(section, 1) }, '↓'),
      el('button', { class: 'btn ghost small', type: 'button', onclick: () => removeSection(section) }, 'Remove'));
    head.addEventListener('dragover', (e) => { if (dragId) { e.preventDefault(); head.classList.add('drop'); } });
    head.addEventListener('dragleave', () => head.classList.remove('drop'));
    head.addEventListener('drop', (e) => {
      if (!dragId) return;
      e.preventDefault();
      e.stopPropagation();
      head.classList.remove('drop');
      if (moveSlideTo(state.show, dragId, { sectionId: section.id })) { saveShow(); renderList(); changed(); }
    });
  } else {
    tools.append(el('button', { class: 'btn ghost small', type: 'button', title: 'Show the first slide of this section', onclick: () => jumpToSection(section.id) }, 'Show section'));
  }
  head.append(tools);
  return head;
}

let dragId = null;

function card(slide, index) {
  const thumb = el('div', { class: 'thumb' });
  mediaUrl(slide.media).then((u) => { if (u) thumb.style.backgroundImage = `url("${u}")`; });
  const badges = el('div', { class: 'badges' });
  if (slide.kind === 'video') badges.append(el('span', { class: 'badge' }, '▶ Video'));
  if (slide.transition === 'cut') badges.append(el('span', { class: 'badge' }, 'Cut'));
  if (slide.notes) badges.append(el('span', { class: 'badge', title: 'Has notes' }, '✎'));
  badges.append(el('span', { class: 'badge live', hidden: true }, 'LIVE'), el('span', { class: 'badge next', hidden: true }, 'NEXT'));
  thumb.append(badges);
  const node = el('div', {
    class: 'card', tabindex: 0, role: 'button', dataset: { id: slide.id },
    'aria-label': `Slide ${index + 1}: ${slide.name}`,
    draggable: state.editing ? 'true' : 'false',
  },
  thumb,
  el('div', { class: 'meta' }, el('span', { class: 'num' }, String(index + 1)), el('span', { class: 'name' }, slide.name)),
  el('button', { class: 'btn small primary show-now', type: 'button', title: 'Show this slide now', onclick: (e) => { e.stopPropagation(); showSlide(slide); } }, 'Show'),
  el('span', { class: 'btn small edit-hint', 'aria-hidden': 'true' }, 'Edit'));
  node.addEventListener('click', () => {
    if (state.editing) openSlideSheet(slide.id);
    else if (state.settings.showOnClick) showSlide(slide);
    else cue(slide.id);
  });
  node.addEventListener('dblclick', () => { if (!state.editing && !state.settings.showOnClick) showSlide(slide); });
  node.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target === node) { e.stopPropagation(); e.preventDefault(); node.click(); }
  });
  if (state.editing) {
    node.addEventListener('dragstart', (e) => {
      dragId = slide.id;
      node.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', slide.id);
    });
    node.addEventListener('dragend', () => { dragId = null; node.classList.remove('dragging'); clearDropMarks(); });
    node.addEventListener('dragover', (e) => {
      if (!dragId || dragId === slide.id) return;
      e.preventDefault();
      const r = node.getBoundingClientRect();
      const after = e.clientX > r.left + r.width / 2;
      clearDropMarks();
      node.classList.add(after ? 'drop-after' : 'drop-before');
    });
    node.addEventListener('drop', (e) => {
      if (!dragId) return;
      e.preventDefault();
      e.stopPropagation();
      const after = node.classList.contains('drop-after');
      clearDropMarks();
      const moved = dragId;
      dragId = null;
      if (moved === slide.id) return;
      let ok;
      if (!after) ok = moveSlideTo(state.show, moved, { beforeId: slide.id });
      else {
        const list = slides().filter((s) => s.id !== moved);
        const i = list.findIndex((s) => s.id === slide.id);
        const nxt = list[i + 1];
        ok = nxt && (nxt.section ?? null) === (slide.section ?? null)
          ? moveSlideTo(state.show, moved, { beforeId: nxt.id })
          : moveSlideTo(state.show, moved, { sectionId: slide.section });
      }
      if (ok) { saveShow(); renderList(); renderNext(); changed(); }
    });
  }
  return node;
}

function clearDropMarks() {
  for (const n of $$('.card.drop-before, .card.drop-after')) n.classList.remove('drop-before', 'drop-after');
}

function updateMarks() {
  const liveId = state.live.type === 'slide' ? state.live.slide.id : null;
  for (const node of $$('#list .card')) {
    const id = node.dataset.id;
    node.classList.toggle('live', id === liveId);
    node.classList.toggle('next', id === state.nextId);
    node.querySelector('.badge.live').hidden = id !== liveId;
    node.querySelector('.badge.next').hidden = id !== state.nextId;
  }
}

// ---------------------------------------------------------------- sections

async function addSection() {
  const name = await ask({ title: 'New section', message: 'Name the section, for example Worship, Sermon or Announcements.', input: '', ok: 'Add' });
  if (!name) return;
  sectionsOf(state.show).push({ id: uid(), name });
  saveShow();
  renderList();
  changed();
}

async function renameSection(section) {
  const name = await ask({ title: 'Rename section', input: section.name, ok: 'Rename' });
  if (!name) return;
  section.name = name;
  saveShow();
  renderList();
  changed();
}

function moveSection(section, delta) {
  const secs = sectionsOf(state.show);
  const i = secs.indexOf(section);
  const j = i + delta;
  if (j < 0 || j >= secs.length) return;
  secs.splice(i, 1);
  secs.splice(j, 0, section);
  normalize(state.show);
  saveShow();
  renderList();
  renderNext();
  changed();
}

async function removeSection(section) {
  const secs = sectionsOf(state.show);
  const i = secs.indexOf(section);
  const count = slides().filter((s) => s.section === section.id).length;
  const above = secs[i - 1];
  const msg = count
    ? `Its ${count} slide${count > 1 ? 's' : ''} will move ${above ? `into ${above.name}` : 'to the top of the list'}. No slides are deleted.`
    : 'This section is empty.';
  if (!(await ask({ title: `Remove the heading "${section.name}"?`, message: msg, ok: 'Remove' }))) return;
  for (const s of slides()) {
    if (s.section !== section.id) continue;
    if (above) s.section = above.id; else delete s.section;
  }
  secs.splice(i, 1);
  normalize(state.show);
  saveShow();
  renderList();
  renderNext();
  changed();
}

// ---------------------------------------------------------------- live / next

let liveRenderedKey = null;
let mirror = null;

async function fillScreen(screen, { type, slide, homeMedia }, { full = true } = {}) {
  screen.textContent = '';
  screen.classList.toggle('home', type === 'home' && !homeMedia);
  if (type === 'black') return null;
  if (type === 'home') {
    if (homeMedia) {
      const u = await mediaUrl(homeMedia, { full });
      if (u) screen.append(el('img', { src: u, alt: 'Home picture' }));
    } else {
      screen.append(el('img', { class: 'home-logo', src: 'assets/logo.svg', alt: 'Citipointe Church' }));
    }
    return null;
  }
  if (slide.kind === 'video' && full) {
    const u = await mediaUrl(slide.media, { full: true });
    const v = el('video', { src: u, muted: true, playsInline: true, preload: 'auto' });
    v.muted = true;
    screen.append(v);
    return v;
  }
  const u = await mediaUrl(slide.media, { full });
  if (u) screen.append(el('img', { src: u, alt: slide.name }));
  return null;
}

async function renderLive() {
  const live = state.live;
  const key = live.key;
  if (liveRenderedKey === key) return;
  liveRenderedKey = key;
  const name = live.type === 'black' ? 'Black screen'
    : live.type === 'home' ? 'Home'
    : `${numberOf(live.slide.id) || '–'}. ${live.slide.name}`;
  $('#liveName').textContent = name;
  $('#homeBtn').setAttribute('aria-pressed', String(live.type === 'home'));
  $('#blackBtn').setAttribute('aria-pressed', String(live.type === 'black'));
  const notes = $('#notes');
  const text = live.type === 'slide' ? (live.slide.notes || '') : '';
  notes.textContent = text || 'No notes for this slide.';
  notes.classList.toggle('none', !text);
  const isVideo = live.type === 'slide' && live.slide.kind === 'video';
  $('#videoCtl').hidden = !isVideo;
  const v = await fillScreen($('#liveScreen'), live);
  if (liveRenderedKey !== key) return;
  mirror = v;
}

// Keep the muted copy in the Live view in step with the projector's video.
function syncVideo() {
  const st = state.proj.video;
  const isVideo = state.live.type === 'slide' && state.live.slide.kind === 'video';
  if (!isVideo) return;
  const slider = $('#vSlider');
  const pos = st ? st.pos : 0;
  const dur = st ? st.dur : 0;
  if (!slider.isDragging()) {
    slider.max = String(Math.max(0.1, dur));
    slider.value = String(pos);
  }
  $('#vPos').textContent = fmtTime(pos);
  $('#vLeft').textContent = `-${fmtTime(Math.max(0, dur - pos))}`;
  $('#vToggle').textContent = st && !st.paused ? '❚❚' : '▶';
  $('#vToggle').title = st && !st.paused ? 'Pause (P)' : 'Play (P)';
  if (mirror && st) {
    if (Math.abs((mirror.currentTime || 0) - pos) > 0.6) { try { mirror.currentTime = pos; } catch {} }
    if (st.paused && !mirror.paused) mirror.pause();
    if (!st.paused && mirror.paused) mirror.play().catch(() => {});
  }
}

let nextRenderedKey = null;
function renderNext() {
  const s = slideById(state.nextId);
  const text = s ? `${numberOf(s.id)}. ${s.name}` : (state.live.type === 'home' && !slides().length ? 'No slides' : 'Home (end of the list)');
  $('#nextName').textContent = text;
  $('#nextLabel').textContent = text;
  const goEnabled = !!s || state.live.type !== 'home';
  $('#goBtn').disabled = !goEnabled;
  const key = s ? `${s.id}:${s.media}` : `home:${state.show.homeMedia || ''}`;
  if (key === nextRenderedKey) return;
  nextRenderedKey = key;
  fillScreen($('#nextScreen'), s ? { type: 'slide', slide: s } : { type: 'home', homeMedia: state.show.homeMedia }, { full: false });
}

// ---------------------------------------------------------------- sheets

let sheetClose = null;
function openSheet(title, body, { onClose } = {}) {
  const d = $('#sheet');
  if (d.open) d.close();
  d.textContent = '';
  d.append(
    el('div', { class: 'sheet-head' }, el('h2', {}, title), el('button', { class: 'btn ghost small', type: 'button', onclick: () => d.close() }, 'Close')),
    el('div', { class: 'sheet-body' }, body));
  sheetClose = onClose || null;
  d.addEventListener('close', () => { const f = sheetClose; sheetClose = null; f && f(); }, { once: true });
  d.showModal();
}
const closeSheet = () => { const d = $('#sheet'); if (d.open) d.close(); };

function seg(options, value, onChange) {
  const box = el('div', { class: 'seg', role: 'group' });
  for (const [v, label] of options) {
    const b = el('button', { type: 'button', 'aria-pressed': String(v === value) }, label);
    b.addEventListener('click', () => {
      for (const x of box.children) x.setAttribute('aria-pressed', String(x === b));
      onChange(v);
    });
    box.append(b);
  }
  return box;
}

function openSlideSheet(id) {
  const s = slideById(id);
  if (!s) return;
  const commit = () => { saveShow(); renderList(); renderNext(); changed(); };
  const name = el('input', { class: 'text-input', type: 'text', value: s.name, maxLength: 80 });
  name.addEventListener('change', () => { s.name = name.value.trim() || s.name; commit(); });
  const notes = el('textarea', { placeholder: 'Shown only here and on the phone remote, never on the projector.' });
  notes.value = s.notes || '';
  notes.addEventListener('change', () => { s.notes = notes.value; commit(); });
  const secSelect = el('select', {});
  secSelect.append(el('option', { value: '' }, '(No section)'));
  for (const sec of sectionsOf(state.show)) secSelect.append(el('option', { value: sec.id, selected: s.section === sec.id }, sec.name));
  secSelect.addEventListener('change', () => {
    moveSlideTo(state.show, s.id, { sectionId: secSelect.value || undefined });
    commit();
  });
  const body = el('div', {},
    el('label', { class: 'field' }, el('span', {}, 'Name'), name),
    el('div', { class: 'field' }, el('span', {}, 'Transition onto this slide'),
      el('div', {}, seg([['fade', 'Fade'], ['cut', 'Cut']], s.transition === 'cut' ? 'cut' : 'fade', (v) => { s.transition = v; commit(); })),
      el('span', { class: 'muted' }, `Fade time is set in Settings (now ${state.settings.fadeMs / 1000} s).`)),
    sectionsOf(state.show).length ? el('label', { class: 'field' }, el('span', {}, 'Section'), secSelect) : null,
    el('label', { class: 'field' }, el('span', {}, 'Notes'), notes),
    s.kind === 'video' ? el('div', { class: 'field' }, el('span', {}, 'Video'),
      el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: s.autoplay !== false, onchange: (e) => { s.autoplay = e.target.checked; commit(); } }), 'Start playing when shown'),
      el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: !!s.loop, onchange: (e) => { s.loop = e.target.checked; commit(); } }), 'Loop')) : null,
    el('p', { class: 'muted' }, 'Changes here never touch the projector. If this slide is live, it stays as it was until you move on.'),
    el('div', { class: 'btn-row' },
      s.kind === 'image' ? el('button', { class: 'btn', type: 'button', onclick: () => { state.show.homeMedia = s.media; commit(); banner('Home picture set for this show.', true, 3000); } }, 'Use as Home picture') : null,
      el('button', { class: 'btn danger', type: 'button', onclick: () => deleteSlide(s.id) }, 'Delete slide')));
  openSheet(`Slide ${numberOf(s.id)}`, body, { onClose: () => { if (name.value.trim() && name.value.trim() !== s.name) { s.name = name.value.trim(); commit(); } if (notes.value !== (s.notes || '')) { s.notes = notes.value; commit(); } } });
}

async function deleteSlide(id) {
  const s = slideById(id);
  if (!s) return;
  if (!(await ask({ title: `Delete "${s.name}"?`, message: 'If it is on the projector now, it stays there until you move on.', ok: 'Delete', danger: true }))) return;
  const i = indexOf(id);
  if (state.nextId === id) state.nextId = slides()[i + 1] ? slides()[i + 1].id : null;
  state.show.slides.splice(i, 1);
  closeSheet();
  saveShow();
  renderList();
  renderNext();
  changed();
}

function openShowsSheet() {
  const list = el('div', { class: 'show-list' });
  const sorted = [...state.shows].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  for (const sh of sorted) {
    const current = sh.id === state.show.id;
    list.append(el('div', { class: `show-row${current ? ' current' : ''}` },
      el('span', { class: 'grow' }, sh.name),
      el('span', { class: 'muted' }, `${sh.slides.length} slide${sh.slides.length === 1 ? '' : 's'}`),
      current ? el('span', { class: 'muted' }, 'Open') : el('button', { class: 'btn small', type: 'button', onclick: () => { switchShow(sh.id); closeSheet(); } }, 'Open')));
  }
  const body = el('div', {}, list,
    el('div', { class: 'btn-row' },
      el('button', { class: 'btn primary', type: 'button', onclick: createShow }, '+ New show'),
      el('button', { class: 'btn', type: 'button', onclick: renameShow }, 'Rename this show'),
      el('button', { class: 'btn danger', type: 'button', onclick: deleteShow }, 'Delete this show')),
    el('p', { class: 'muted' }, 'Each show keeps its own slides, sections and Home picture. Switching shows doesn\'t change the projector.'));
  openSheet('Shows', body);
}

async function createShow() {
  const name = await ask({ title: 'New show', message: 'For example "Sunday 7 Dec" or "Christmas service".', input: '', ok: 'Create' });
  if (!name) return;
  const sh = newShow(name);
  state.shows.push(sh);
  await db.put('shows', sh);
  switchShow(sh.id);
  closeSheet();
}

async function renameShow() {
  const name = await ask({ title: 'Rename show', input: state.show.name, ok: 'Rename' });
  if (!name) return;
  state.show.name = name;
  saveShow();
  renderList();
  changed();
  openShowsSheet();
}

async function deleteShow() {
  const sh = state.show;
  if (!(await ask({ title: `Delete "${sh.name}"?`, message: `Its ${sh.slides.length} slides are removed from this laptop. This can't be undone.`, ok: 'Delete', danger: true }))) return;
  await db.del('shows', sh.id);
  state.shows = state.shows.filter((x) => x.id !== sh.id);
  if (!state.shows.length) {
    const fresh = newShow('My show');
    state.shows.push(fresh);
    await db.put('shows', fresh);
  }
  switchShow(state.shows[0].id);
  closeSheet();
}

function switchShow(id) {
  const sh = state.shows.find((x) => x.id === id);
  if (!sh) return;
  state.show = sh;
  normalize(sh);
  db.setMeta('currentShow', id);
  state.nextId = sh.slides[0] ? sh.slides[0].id : null;
  nextRenderedKey = null;
  renderList();
  renderNext();
  changed();
}

let renderHomePreview = () => {};

// Changes the list only: whatever is live stays as it is.
function setAllTransitions(kind, msgEl) {
  const list = slides();
  for (const s of list) s.transition = kind;
  saveShow();
  renderList();
  changed();
  if (msgEl) msgEl.textContent = `All ${list.length} slide${list.length === 1 ? '' : 's'} now ${kind === 'cut' ? 'cut' : 'fade'} in.`;
}

function openSettingsSheet() {
  const fade = el('select', {});
  for (const s of FADE_CHOICES) fade.append(el('option', { value: s * 1000, selected: Math.abs(s * 1000 - state.settings.fadeMs) < 1 }, `${s} s`));
  fade.addEventListener('change', () => { state.settings.fadeMs = Number(fade.value); db.setMeta('settings', state.settings); });
  const allMsg = el('span', { class: 'muted', role: 'status' });
  const preview = el('div', { class: 'home-preview' });
  renderHomePreview = async () => {
    preview.textContent = '';
    preview.style.backgroundImage = '';
    const id = state.show.homeMedia;
    if (id) {
      const u = await mediaUrl(id, { full: true });
      if (u) preview.style.backgroundImage = `url("${u}")`;
      preview.style.backgroundColor = '#000';
    } else {
      preview.style.backgroundColor = '';
      preview.append(el('img', { src: 'assets/logo.svg', alt: 'Citipointe Church logo' }));
    }
  };
  renderHomePreview();
  const body = el('div', {},
    el('label', { class: 'field' }, el('span', {}, 'Fade time'), fade,
      el('span', { class: 'muted' }, 'Used by every slide set to Fade, and by Home and Black.')),
    el('div', { class: 'field' }, el('span', {}, `Transition for every slide in "${state.show.name}"`),
      el('div', { class: 'btn-row' },
        el('button', { class: 'btn', type: 'button', onclick: () => setAllTransitions('fade', allMsg) }, 'Set all to Fade'),
        el('button', { class: 'btn', type: 'button', onclick: () => setAllTransitions('cut', allMsg) }, 'Set all to Cut')),
      allMsg,
      el('span', { class: 'muted' }, 'You can still change single slides afterwards in Edit.')),
    el('div', { class: 'field' }, el('span', {}, 'New slides start with'),
      el('div', {}, seg([['fade', 'Fade'], ['cut', 'Cut']], state.settings.newTransition === 'cut' ? 'cut' : 'fade', (v) => { state.settings.newTransition = v; db.setMeta('settings', state.settings); }))),
    el('div', { class: 'field' }, el('span', {}, `Home picture for "${state.show.name}"`), preview,
      el('span', { class: 'muted' }, 'Shown at start-up, after the last slide and when you press Home. Without a picture it shows the CPWT logo on the poster background.'),
      el('div', { class: 'btn-row' },
        el('button', { class: 'btn', type: 'button', onclick: () => $('#homePicker').click() }, 'Choose picture…'),
        el('button', { class: 'btn ghost', type: 'button', onclick: () => { state.show.homeMedia = null; saveShow(); renderHomePreview(); renderNext(); } }, 'Use the logo'))),
    el('div', { class: 'field' }, el('span', {}, 'Keys'),
      el('div', { class: 'muted' }, 'GO: Space, Enter, →, ↓ or Page Down. Back: ←, ↑ or Page Up. Home: H. Black on or off: B or full stop. Video play or pause: P. Most USB clickers and Bluetooth page-turner pedals send these keys, so they work too.')),
    el('p', { class: 'muted' }, `CPWT Slides ${APP_VERSION}. Everything is stored on this laptop and works without internet.`));
  openSheet('Settings', body, { onClose: () => { renderHomePreview = () => {}; } });
}

// ---------------------------------------------------------------- remote

function snapshot() {
  const show = state.show;
  const live = state.live;
  const next = slideById(state.nextId);
  const brief = (s) => ({ id: s.id, n: numberOf(s.id), name: s.name, media: s.media, kind: s.kind, section: s.section ?? null, notes: s.notes || '' });
  return {
    showName: show.name,
    sections: sectionsOf(show).map((s) => ({ id: s.id, name: s.name })),
    slides: show.slides.map((s, i) => ({ id: s.id, n: i + 1, name: s.name, media: s.media, kind: s.kind, section: s.section ?? null })),
    live: live.type === 'slide'
      ? { type: 'slide', key: live.key, ...brief(live.slide), n: numberOf(live.slide.id) || null }
      : { type: live.type, key: live.key, media: live.type === 'home' ? (live.homeMedia || null) : null },
    next: next ? brief(next) : { end: true, media: show.homeMedia || null },
    video: state.proj.video,
    projector: projectorOpen(),
  };
}

function remoteCommand(m) {
  if (m.t === 'go') go();
  else if (m.t === 'back') back();
  else if (m.t === 'home') showHome();
  else if (m.t === 'black') toggleBlack();
  else if (m.t === 'show') { const s = slideById(m.id); if (s) showSlide(s); }
  else if (m.t === 'section') jumpToSection(m.id);
  else if (m.t === 'video' && state.live.type === 'slide' && state.live.slide.kind === 'video') videoCmd(m.cmd, m.pos);
  else return false;
  return true;
}

async function thumbData(mediaId) {
  if (mediaId === null) return null;
  const row = await db.get('media', mediaId);
  if (!row || !(row.thumb || row.blob)) return null;
  const blob = row.thumb || row.blob;
  return new Promise((resolve) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => resolve(null);
    r.readAsDataURL(blob);
  });
}

// ---------------------------------------------------------------- start

export async function startPresenter() {
  buildShell();
  try { await db.removeUnusedMedia(); } catch {}
  state.settings = { ...state.settings, ...(await db.getMeta('settings', {})) };
  state.shows = await db.getAll('shows');
  if (!state.shows.length) {
    const sh = newShow('Sunday service');
    state.shows.push(sh);
    await db.put('shows', sh);
  }
  const currentId = await db.getMeta('currentShow');
  state.show = state.shows.find((s) => s.id === currentId) || state.shows[0];
  normalize(state.show);
  state.nextId = state.show.slides[0] ? state.show.slides[0].id : null;
  state.live = { key: uid(), type: 'home', slide: null, homeMedia: state.show.homeMedia };
  renderList();
  renderLive();
  renderNext();
  setShowOnClick(state.settings.showOnClick);
  renderStatus();
  setInterval(renderStatus, 1000);
  bc.postMessage({ t: 'ping' });
  // An already-open projector window picks up where this window starts.
  sendLive({ cut: true });

  setupRemoteHost({
    snapshot, command: remoteCommand, thumbData, bus, el, openSheet, closeSheet,
    onCount: (n) => { state.remotes = n; renderStatus(); },
  });

  db.requestPersistence();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  const wake = async () => { try { if ('wakeLock' in navigator && document.visibilityState === 'visible') await navigator.wakeLock.request('screen'); } catch {} };
  wake();
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('beforeunload', (e) => {
    if (projectorOpen()) { e.preventDefault(); e.returnValue = ''; }
  });

  // For automated tests.
  window.cpwt = { state, setAllTransitions, go, back, showHome, toggleBlack, cue, showSlide, addFiles, openProjector, setShowOnClick, snapshot, bus, version: APP_VERSION };
}
