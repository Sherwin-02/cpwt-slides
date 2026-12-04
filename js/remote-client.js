// Phone remote: mirrors the presenter's Live and Next slides, and sends GO,
// Back, Home, Black, section jumps and slide taps to it. Adapted from Cue
// Pad's remote client; the pairing and reconnect logic is the same.
import { createRemoteAnswer, remoteIdentity, standbyAnswer, reconnectToStandby, qrSvg, PAIR_PREFIX } from './pairing.js';
import { el, $, $$, fmtTime } from './util.js';

let link = null;
let snap = null;
let snapAt = 0;
let lastMsgAt = 0;
let connected = false;
let identity = null;
let pairing = null; // { from: pairing code it was first paired with, offer: standby to reconnect to }
let retryTimer = null;
let attempt = 0;
let reconnecting = false;
const thumbs = new Map(); // media id -> data URL
const asked = new Set();
let sliderDragging = false;

const PAIRING_KEY = 'cpwt-slides.remote.pairing';

function loadPairing() {
  try { return JSON.parse(localStorage.getItem(PAIRING_KEY) || 'null'); } catch { return null; }
}
function savePairing() {
  try {
    if (pairing) localStorage.setItem(PAIRING_KEY, JSON.stringify(pairing));
    else localStorage.removeItem(PAIRING_KEY);
  } catch {}
}

function setStatus(text, warn = false) {
  const s = $('#status');
  s.textContent = '';
  s.append(el('span', { class: warn ? 'warn' : '' }, text));
}

function banner(text) {
  const b = $('#banner');
  b.hidden = !text;
  b.textContent = text || '';
}

// ---------------------------------------------------------------- shell

function buildShell() {
  document.body.classList.add('remote');
  document.head.append(el('link', { rel: 'stylesheet', href: 'css/remote.css' }));
  document.title = 'CPWT Remote';
  const app = el('div', { class: 'r-app' },
    el('header', { class: 'topbar' },
      el('div', { class: 'brand' },
        el('img', { class: 'logo', src: 'assets/logo.svg', alt: 'Citipointe Church' }),
        el('div', { class: 'brand-text' }, el('span', { class: 'app-name' }, 'CPWT Remote'), el('span', { class: 'church', id: 'showName' }, ''))),
      el('div', { class: 'status', id: 'status' })),
    el('div', { class: 'banner', id: 'banner', hidden: true }),
    el('main', { class: 'r-main', id: 'rmain' }),
    el('footer', { class: 'r-bar' },
      el('button', { class: 'btn', type: 'button', id: 'rBack' }, '◀ Back'),
      el('button', { class: 'btn go', type: 'button', id: 'rGo' }, 'GO ▶'),
      el('div', { class: 'pair2' },
        el('button', { class: 'btn state', type: 'button', id: 'rHome', 'aria-pressed': 'false' }, 'Home'),
        el('button', { class: 'btn state', type: 'button', id: 'rBlack', 'aria-pressed': 'false' }, 'Black'))));
  document.body.append(app);
  const tap = (id, msg) => $(id).addEventListener('pointerdown', (e) => { e.preventDefault(); sendCmd(msg, e.currentTarget); });
  tap('#rGo', { t: 'go' });
  tap('#rBack', { t: 'back' });
  tap('#rHome', { t: 'home' });
  tap('#rBlack', { t: 'black' });
}

function setPairingView(on) {
  document.body.classList.toggle('r-pairing', on);
  if (on) renderedKey = '';
}

function showMessage(title, text) {
  setPairingView(true);
  const main = $('#rmain');
  main.textContent = '';
  main.append(el('div', { class: 'r-pair' }, el('h2', {}, title), el('p', {}, text)));
}

function showPairing(svg, codeText) {
  setPairingView(true);
  const main = $('#rmain');
  main.textContent = '';
  const qr = el('div', { class: 'qr-box' });
  qr.innerHTML = svg;
  const ta = el('textarea', { class: 'pair-paste', readOnly: true, rows: 3, hidden: true });
  ta.value = codeText;
  const msg = el('p', { class: 'muted' });
  const btn = el('button', { class: 'btn', type: 'button' }, 'No camera there? Send code instead');
  btn.addEventListener('click', async () => {
    ta.hidden = false;
    msg.textContent = 'Send this code to the laptop, then paste it there under "No camera? Paste the code instead".';
    if (navigator.share) {
      try { await navigator.share({ text: codeText }); return; } catch (err) { if (err && err.name === 'AbortError') return; }
    }
    try {
      await navigator.clipboard.writeText(codeText);
      msg.textContent = 'Code copied. Send it to the laptop (AirDrop, Messages or email to yourself), then paste it there under "No camera? Paste the code instead".';
    } catch { ta.select(); }
  });
  main.append(el('div', { class: 'r-pair' },
    el('h2', {}, 'Show this to the laptop'),
    qr,
    el('p', {}, 'Hold this screen up to the laptop\'s camera until it says connected. Turn your brightness up if it doesn\'t read.'),
    el('p', { class: 'muted' }, 'You only need to do this once. After that, this phone reconnects by itself.'),
    btn, msg, ta));
}

// ---------------------------------------------------------------- render

function thumbStyle(node, media, { home = false } = {}) {
  node.classList.toggle('home-logo', home && !media);
  const u = media ? thumbs.get(media) : null;
  node.style.backgroundImage = u ? `url("${u}")` : '';
}

function requestThumbs() {
  if (!snap) return;
  const want = new Set();
  for (const s of snap.slides) want.add(s.media);
  if (snap.live && snap.live.media) want.add(snap.live.media);
  if (snap.next && snap.next.media) want.add(snap.next.media);
  const ids = [...want].filter((id) => id && !asked.has(id));
  if (!ids.length || !link) return;
  ids.forEach((id) => asked.add(id));
  link.send({ t: 'thumbs', ids });
}

let renderedKey = '';
function render() {
  if (!snap) return;
  $('#showName').textContent = snap.showName || '';
  const key = JSON.stringify([snap.slides.map((s) => [s.id, s.name, s.section, s.media]), snap.sections]);
  if (key !== renderedKey) {
    renderedKey = key;
    setPairingView(false);
    const main = $('#rmain');
    main.textContent = '';
    const video = el('div', { class: 'r-video', id: 'rVideo', hidden: true },
      el('button', { class: 'btn small', type: 'button', onclick: () => sendCmd({ t: 'video', cmd: 'restart' }) }, '⏮'),
      el('button', { class: 'btn small', type: 'button', id: 'rvToggle', onclick: () => sendCmd({ t: 'video', cmd: 'toggle' }) }, '▶'),
      el('input', { type: 'range', id: 'rvSlider', min: 0, max: 1, step: 0.1, value: 0, 'aria-label': 'Video position' }),
      el('span', { class: 'time', id: 'rvTime' }, '0:00'));
    main.append(
      el('div', { class: 'r-previews' },
        el('div', { class: 'r-prev' },
          el('div', { class: 'panel-label' }, el('span', { class: 'dot' }), 'Live'),
          el('div', { class: 'r-screen', id: 'rLive' }),
          el('div', { class: 'r-name', id: 'rLiveName' })),
        el('div', { class: 'r-prev' },
          el('div', { class: 'panel-label next' }, el('span', { class: 'dot' }), 'Next'),
          el('div', { class: 'r-screen next', id: 'rNext' }),
          el('div', { class: 'r-name', id: 'rNextName' }))),
      el('div', { class: 'r-notes', id: 'rNotes', hidden: true }),
      video);
    const slider = $('#rvSlider');
    slider.addEventListener('input', () => { sliderDragging = true; });
    slider.addEventListener('change', () => { sendCmd({ t: 'video', cmd: 'seek', pos: Number(slider.value) }); sliderDragging = false; });
    if (snap.sections.length) {
      main.append(el('div', { class: 'r-h' }, 'Jump to section'),
        el('div', { class: 'r-chips' }, snap.sections.map((s) => el('button', {
          class: 'btn ghost small', type: 'button', onclick: (e) => sendCmd({ t: 'section', id: s.id }, e.currentTarget),
        }, s.name))));
    }
    main.append(el('div', { class: 'r-h' }, 'All slides · tap to show'));
    const grid = el('div', { class: 'r-grid', id: 'rGrid' });
    const names = new Map(snap.sections.map((s) => [s.id, s.name]));
    let lastSec;
    for (const s of snap.slides) {
      if (s.section !== lastSec && names.has(s.section)) grid.append(el('div', { class: 'r-sec' }, names.get(s.section)));
      lastSec = s.section;
      const t = el('div', { class: 't' });
      thumbStyle(t, s.media);
      grid.append(el('button', { class: 'r-card', type: 'button', dataset: { id: s.id, media: s.media } }, t, el('span', { class: 'n' }, `${s.n}. ${s.kind === 'video' ? '▶ ' : ''}${s.name}`)));
    }
    if (!snap.slides.length) grid.append(el('p', { class: 'muted' }, 'No slides yet. Add them on the laptop.'));
    main.append(grid);
    setupGrid(grid);
    requestThumbs();
  }
  renderLive();
}

function renderLive() {
  const live = snap.live || { type: 'home' };
  const next = snap.next || { end: true };
  const liveBox = $('#rLive');
  if (!liveBox) return;
  liveBox.style.background = live.type === 'black' ? '#000' : '';
  thumbStyle(liveBox, live.type === 'black' ? null : live.media, { home: live.type === 'home' });
  $('#rLiveName').textContent = live.type === 'slide' ? `${live.n || '–'}. ${live.name}` : live.type === 'home' ? 'Home' : 'Black screen';
  thumbStyle($('#rNext'), next.media, { home: !!next.end });
  $('#rNextName').textContent = next.end ? 'Home (end)' : `${next.n}. ${next.name}`;
  const notes = $('#rNotes');
  notes.hidden = !(live.type === 'slide' && live.notes);
  notes.textContent = live.notes || '';
  $('#rHome').setAttribute('aria-pressed', String(live.type === 'home'));
  $('#rBlack').setAttribute('aria-pressed', String(live.type === 'black'));
  const liveId = live.type === 'slide' ? live.id : null;
  const nextId = next.end ? null : next.id;
  for (const c of $$('.r-card')) {
    c.classList.toggle('live', c.dataset.id === liveId);
    c.classList.toggle('next', c.dataset.id === nextId);
  }
  const isVideo = live.type === 'slide' && live.kind === 'video';
  $('#rVideo').hidden = !isVideo;
  if (isVideo) tickVideo();
  if (!snap.projector) setStatus('Projector window closed on the laptop', true);
}

function tickVideo() {
  const v = snap && snap.video;
  const box = $('#rVideo');
  if (!box || box.hidden) return;
  const elapsed = (performance.now() - snapAt) / 1000;
  const pos = v ? Math.min(v.dur || 0, v.pos + (v.paused ? 0 : elapsed)) : 0;
  const dur = v ? v.dur : 0;
  const slider = $('#rvSlider');
  if (!sliderDragging) { slider.max = String(Math.max(0.1, dur)); slider.value = String(pos); }
  $('#rvTime').textContent = `${fmtTime(pos)} / ${fmtTime(dur)}`;
  $('#rvToggle').textContent = v && !v.paused ? '❚❚' : '▶';
}

function refreshThumbs() {
  for (const c of $$('.r-card')) thumbStyle(c.querySelector('.t'), c.dataset.media);
  if (snap) renderLive();
}

function setupGrid(grid) {
  // Fire on lift only when the finger didn't move, so scrolling is safe.
  let down = null;
  grid.addEventListener('pointerdown', (e) => {
    const c = e.target.closest('.r-card');
    down = c ? { c, x: e.clientX, y: e.clientY } : null;
  });
  grid.addEventListener('pointerup', (e) => {
    if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 12) sendCmd({ t: 'show', id: down.c.dataset.id }, down.c);
    down = null;
  });
  grid.addEventListener('pointercancel', () => { down = null; });
  grid.addEventListener('contextmenu', (e) => e.preventDefault());
}

function frame() {
  tickVideo();
  const quiet = performance.now() - lastMsgAt;
  if (connected && quiet > 4000) {
    setStatus('No signal from the laptop', true);
    banner('Lost contact with the laptop. The show carries on there. Reconnecting…');
    if (quiet > 6000 && !reconnecting) reconnect();
  }
  requestAnimationFrame(frame);
}

function sendCmd(obj, node) {
  if (!link || !link.send(obj)) {
    banner('Not connected to the laptop. Reconnecting…');
    if (!reconnecting) reconnect();
    return;
  }
  if (navigator.vibrate) { try { navigator.vibrate(10); } catch {} }
  if (node) {
    node.classList.add('pressed');
    setTimeout(() => node.classList.remove('pressed'), 150);
  }
}

// ---------------------------------------------------------------- link handling

function useLink(l) {
  const old = link;
  link = l;
  if (old && old !== l) old.close();
  l.addEventListener('message', (e) => {
    if (l !== link) return;
    const m = e.detail;
    lastMsgAt = performance.now();
    if (m.t === 'state') {
      snap = m;
      snapAt = performance.now();
      render();
      if (connected) { setStatus(snap.projector ? 'Connected' : 'Connected · projector closed', !snap.projector); banner(''); }
    } else if (m.t === 'thumb') {
      if (m.data) thumbs.set(m.id, m.data);
      clearTimeout(refreshThumbs.t);
      refreshThumbs.t = setTimeout(refreshThumbs, 60);
    } else if (m.t === 'standby') {
      prepareStandby(l, m.sdp);
    } else if (m.t === 'armed' && pairing) {
      pairing.offer = m.offer;
      savePairing();
    } else if (m.t === 'forget') {
      forget('The laptop disconnected this remote. To use it again, press Remote on the laptop and scan its code.');
    }
  });
  l.addEventListener('state', (e) => {
    if (l !== link) return;
    const s = e.detail;
    if (s === 'open') {
      connected = true;
      reconnecting = false;
      attempt = 0;
      clearTimeout(retryTimer);
      lastMsgAt = performance.now();
      setStatus('Connected');
      banner('');
      asked.clear();
      for (const id of thumbs.keys()) asked.add(id);
      l.send({ t: 'hello', rid: identity && identity.id, reconnect: !!(identity && identity.cert) });
      setTimeout(requestThumbs, 300);
    } else if (s === 'reconnecting') {
      setStatus('Reconnecting…', true);
      banner('Lost contact with the laptop. The show carries on there. Reconnecting…');
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => { if (l === link && l.state !== 'open') reconnect(); }, 4000);
    } else if (s === 'closed') {
      connected = false;
      if (!reconnecting) reconnect();
    }
  });
}

async function prepareStandby(l, offerSdp) {
  if (!identity || !identity.cert || !pairing) return;
  try {
    const sdp = await standbyAnswer(offerSdp, identity);
    l.send({ t: 'standbyAnswer', offer: offerSdp, sdp });
  } catch (err) {
    console.warn('Could not prepare reconnect', err);
  }
}

function forget(text) {
  pairing = null;
  savePairing();
  clearTimeout(retryTimer);
  reconnecting = false;
  connected = false;
  if (link) { const l = link; link = null; l.close(); }
  snap = null;
  setStatus('Not paired', true);
  banner('');
  showMessage('Not connected', text);
}

async function reconnect() {
  clearTimeout(retryTimer);
  if (!pairing || !pairing.offer || !identity || !identity.cert) {
    connected = false;
    if (link) { const l = link; link = null; l.close(); }
    setStatus('Disconnected', true);
    banner('');
    showMessage('Disconnected', 'This phone can\'t reconnect by itself. On the laptop, press Remote and scan its code to pair again.');
    return;
  }
  if (document.visibilityState === 'hidden') { reconnecting = false; return; }
  reconnecting = true;
  connected = false;
  attempt++;
  setStatus('Reconnecting…', true);
  banner(attempt > 3
    ? 'Still trying to reach the laptop. Check this phone is on the same wifi. If the slides window was reloaded on the laptop, press Remote there and scan again.'
    : 'Lost contact with the laptop. The show carries on there. Reconnecting…');
  if (!snap) showMessage('Reconnecting…', 'Finding the laptop. You don\'t need to scan anything.');
  let l = null;
  try {
    l = await reconnectToStandby(pairing.offer, identity);
    useLink(l);
  } catch (err) {
    console.warn('Reconnect failed', err);
  }
  const started = performance.now();
  const check = () => {
    if (!l || l !== link) { if (!l) reconnect(); return; }
    if (l.state === 'open') return;
    const busy = l.pc && (l.pc.connectionState === 'connecting' || l.pc.connectionState === 'connected');
    if (busy && performance.now() - started < 15000) { retryTimer = setTimeout(check, 1000); return; }
    reconnect();
  };
  retryTimer = setTimeout(check, attempt > 3 ? 5000 : 3000);
}

async function pairFresh(code) {
  setStatus('Pairing…');
  showMessage('Getting ready…', 'Creating a pairing code.');
  try {
    const res = await createRemoteAnswer(code, identity);
    pairing = { from: code, offer: null };
    savePairing();
    useLink(res.link);
    showPairing(await qrSvg(res.answerText), res.answerText);
  } catch (err) {
    console.error(err);
    setStatus('Not paired', true);
    showMessage('This pairing code has expired', 'On the laptop, press Remote, then scan the new code with this phone\'s camera.');
  }
}

export async function startRemote() {
  buildShell();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  try { if ('wakeLock' in navigator) await navigator.wakeLock.request('screen'); } catch {}
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible') return;
    try { if ('wakeLock' in navigator) await navigator.wakeLock.request('screen'); } catch {}
    if (pairing && pairing.offer && (!link || link.state !== 'open' || performance.now() - lastMsgAt > 2500)) {
      attempt = 0;
      reconnect();
    }
  });
  requestAnimationFrame(frame);
  // Used by automated tests.
  window.cpwtRemote = { get link() { return link; }, get snap() { return snap; }, get thumbs() { return thumbs; }, sendCmd };

  showMessage('Getting ready…', 'Starting the remote.');
  try { identity = await remoteIdentity(); } catch { identity = null; }
  const code = location.hash.slice(PAIR_PREFIX.length);
  const saved = loadPairing();
  if (saved && saved.from === code && saved.offer) {
    pairing = saved;
    reconnect();
  } else {
    await pairFresh(code);
  }
}
