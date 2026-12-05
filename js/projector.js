// Projector window: full screen on the HDMI screen, showing only the live
// slide. It takes orders from the presenter window over a BroadcastChannel and
// reads pictures and videos straight from this laptop's IndexedDB, so nothing
// large passes between the windows.
import { get } from './db.js';

const CHANNEL = 'cpwt-slides-projector';
const bc = new BroadcastChannel(CHANNEL);
const stage = document.getElementById('stage');
const hintText = document.getElementById('hintText');

let seq = 0; // newest show request; older ones still loading are dropped
let current = null; // { key, layer, video, url }
let needsClick = false;

function post(m) { try { bc.postMessage(m); } catch {} }

function makeHome(mediaUrl) {
  const layer = document.createElement('div');
  layer.className = 'layer home';
  if (mediaUrl) {
    layer.classList.add('picture');
    const img = document.createElement('img');
    img.src = mediaUrl;
    img.alt = '';
    layer.append(img);
  } else {
    const img = document.createElement('img');
    img.className = 'home-logo';
    img.src = 'assets/logo.svg';
    img.alt = 'Citipointe Church';
    layer.append(img);
  }
  return layer;
}

async function build(item) {
  const layer = document.createElement('div');
  layer.className = 'layer';
  let url = null;
  let video = null;
  if (item.kind === 'black') return { layer, url, video };
  let row = null;
  if (item.media) {
    try { row = await get('media', item.media); } catch {}
  }
  if (row && row.blob) url = URL.createObjectURL(row.blob);
  if (item.kind === 'home') {
    const home = makeHome(url);
    const img = home.querySelector('img');
    try { await img.decode(); } catch {}
    return { layer: home, url, video };
  }
  if (!url) return { layer, url, video }; // missing media: show black rather than stale content
  if (row.kind === 'video') {
    video = document.createElement('video');
    video.src = url;
    video.preload = 'auto';
    video.playsInline = true;
    video.loop = !!item.loop;
    layer.append(video);
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 2500);
      video.addEventListener('loadeddata', () => { clearTimeout(t); resolve(); }, { once: true });
      video.addEventListener('error', () => { clearTimeout(t); resolve(); }, { once: true });
    });
  } else {
    const img = document.createElement('img');
    img.src = url;
    img.alt = '';
    layer.append(img);
    try { await img.decode(); } catch {}
  }
  return { layer, url, video };
}

function retire(entry) {
  if (!entry) return;
  if (entry.video) { try { entry.video.pause(); entry.video.removeAttribute('src'); entry.video.load(); } catch {} }
  entry.layer.remove();
  if (entry.url) URL.revokeObjectURL(entry.url);
}

async function playVideo(video) {
  try {
    await video.play();
    needsClick = false;
  } catch (err) {
    // Chrome blocks sound until this window has been clicked once.
    needsClick = true;
    hintText.textContent = 'Click this screen once to allow video sound.';
    hint.hidden = false;
    document.body.classList.remove('full');
  }
}

async function show(item, trans) {
  const my = ++seq;
  const entry = await build(item);
  if (my !== seq) { retire(entry); return; }
  entry.key = item.key;
  const ms = trans && trans.kind === 'fade' ? Math.max(0, trans.ms | 0) : 0;
  entry.layer.style.transitionDuration = `${ms}ms`;
  stage.append(entry.layer);
  // Force a style pass so the fade starts from 0.
  entry.layer.getBoundingClientRect();
  entry.layer.classList.add('in');
  const old = current;
  current = entry;
  if (entry.video && item.autoplay !== false) playVideo(entry.video);
  if (old) {
    if (old.video) {
      // Fade the old video's sound out with its picture.
      const v = old.video;
      const start = performance.now();
      const step = () => {
        const k = ms ? Math.min(1, (performance.now() - start) / ms) : 1;
        v.volume = Math.max(0, 1 - k);
        if (k < 1 && v.isConnected) requestAnimationFrame(step);
      };
      step();
    }
    setTimeout(() => {
      retire(old);
      // Anything else left underneath (from quick presses) goes too.
      for (const el of [...stage.children]) if (el !== current.layer) el.remove();
    }, ms + 60);
  }
  status();
}

function videoCmd(m) {
  const v = current && current.video;
  if (!v) return;
  if (m.cmd === 'play') playVideo(v);
  else if (m.cmd === 'pause') v.pause();
  else if (m.cmd === 'toggle') (v.paused ? playVideo(v) : v.pause());
  else if (m.cmd === 'seek') { v.currentTime = Math.max(0, Math.min(v.duration || 0, Number(m.pos) || 0)); }
  else if (m.cmd === 'restart') { v.currentTime = 0; playVideo(v); }
  status();
}

function status() {
  const v = current && current.video;
  post({
    t: 'status',
    key: current ? current.key : null,
    full: !!document.fullscreenElement || windowFull(),
    needsClick,
    video: v ? { pos: v.currentTime || 0, dur: isFinite(v.duration) ? v.duration : 0, paused: v.paused, ended: v.ended } : null,
  });
}

bc.addEventListener('message', (e) => {
  const m = e.data || {};
  if (m.t === 'show') show(m.item, m.trans);
  else if (m.t === 'video') videoCmd(m);
  else if (m.t === 'ping') status();
  else if (m.t === 'close') window.close();
});

// ---------------------------------------------------------------- full screen
//
// On a Mac, Chrome can drop page full screen when you click the other
// display. So that the audience never sees a small window, the window then
// stretches itself over the whole projector screen straight away, and goes
// back to full screen at the next click or key press on it (a clicker or
// pedal counts). Window-level full screen (⌃⌘F or the green button) isn't
// affected by clicks elsewhere, so the hint suggests it too.

let wantFull = false; // the operator asked for full screen and hasn't left it with F
let screenDetails = null;

async function goFull() {
  wantFull = true;
  try { if (!document.fullscreenElement) await document.documentElement.requestFullscreen({ navigationUI: 'hide' }); } catch {}
}

async function coverScreen() {
  try {
    if (!screenDetails && 'getScreenDetails' in window) {
      const state = await navigator.permissions.query({ name: 'window-management' }).catch(() => null);
      if (state && state.state === 'granted') screenDetails = await window.getScreenDetails();
    }
  } catch {}
  const s = screenDetails ? screenDetails.currentScreen : window.screen;
  const left = s.left ?? s.availLeft ?? 0;
  const top = s.top ?? s.availTop ?? 0;
  try {
    window.moveTo(left, top);
    window.resizeTo(s.width, s.height);
  } catch {}
}

document.addEventListener('fullscreenchange', () => {
  const full = !!document.fullscreenElement;
  document.body.classList.toggle('full', full && !needsClick);
  if (!full && wantFull) {
    coverScreen();
    hintText.textContent = 'Full screen was interrupted. Click here or press any key to fill the screen again. For full screen that stays put, press ⌃⌘F.';
    hint.hidden = false;
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => { if (!needsClick) hint.hidden = true; }, 4000);
  }
  status();
});

document.addEventListener('pointerdown', () => {
  if (needsClick && current && current.video) {
    needsClick = false;
    hintText.textContent = 'Click anywhere on this screen to fill it. For full screen that stays put when you click the laptop screen, press ⌃⌘F instead.';
    playVideo(current.video);
  }
  goFull();
});

// Keys pressed while this window has focus still drive the show.
document.addEventListener('keydown', (e) => {
  if (e.key === 'f' || e.key === 'F') {
    e.preventDefault();
    if (document.fullscreenElement) { wantFull = false; document.exitFullscreen(); } else goFull();
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'Escape') { wantFull = false; return; }
  // A key press here (a clicker or pedal) also restores full screen.
  if (wantFull && !document.fullscreenElement) goFull();
  e.preventDefault();
  post({ t: 'key', key: e.key, repeat: e.repeat });
});

// Hide the mouse pointer when it stops moving, and the setup hint a little
// later, so neither sits over the slides if full screen isn't used.
let idleTimer = null;
let hintTimer = null;
const hint = document.getElementById('hint');
function wake() {
  document.body.classList.remove('idle');
  hint.hidden = false;
  clearTimeout(idleTimer);
  clearTimeout(hintTimer);
  idleTimer = setTimeout(() => document.body.classList.add('idle'), 1500);
  hintTimer = setTimeout(() => { if (!needsClick) hint.hidden = true; }, 8000);
}
// Window-level full screen (⌃⌘F) also fills the screen, so report it as full.
const windowFull = () => window.innerWidth >= screen.width - 2 && window.innerHeight >= screen.height - 2;
document.addEventListener('pointermove', wake);
wake();

setInterval(status, 250);
window.addEventListener('pagehide', () => post({ t: 'bye' }));
// Start on the Home slide until the presenter says otherwise.
show({ key: 'start', kind: 'home', media: null }, { kind: 'cut' });
post({ t: 'hello' });
window.cpwtProjector = { get current() { return current; }, show };
