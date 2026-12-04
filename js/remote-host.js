// Presenter side of the phone remote: pairing sheet, state broadcast, commands
// and slide thumbnails. Adapted from Cue Pad's remote host.
import { createHostOffer, createStandby, qrSvg, startScanner, PAIR_PREFIX, ANSWER_PREFIX } from './pairing.js';

const links = new Set();
// Paired remotes by their id: { link (the live one), standby } so a remote that
// drops can reconnect on its own. Kept for as long as this page stays open.
const paired = new Map();
let api = null; // { snapshot, command, thumbData, bus, el, openSheet, closeSheet, onCount }
let broadcastTimer = null;
let lastSent = '';

export function remoteCount() {
  let n = 0;
  for (const l of links) if (l.state === 'open' || l.state === 'reconnecting') n++;
  return n;
}

function updateCount() { api.onCount(remoteCount()); }

function send(link, snap) { link.send({ t: 'state', ...snap }); }

function broadcast(force = false) {
  if (!links.size) return;
  const snap = api.snapshot();
  const json = JSON.stringify(snap);
  if (!force && json === lastSent) return;
  lastSent = json;
  for (const l of links) if (l.state === 'open') send(l, snap);
}

function ensureTimer() {
  if (broadcastTimer) return;
  broadcastTimer = setInterval(() => {
    if (!links.size) { clearInterval(broadcastTimer); broadcastTimer = null; return; }
    broadcast();
    for (const l of links) if (l.state === 'open') l.send({ t: 'ping' });
  }, 250);
}

// Thumbnails go one at a time so a big show doesn't flood the channel.
async function sendThumbs(link, ids) {
  for (const id of ids.slice(0, 500)) {
    if (link.state !== 'open') return;
    try {
      const data = await api.thumbData(id);
      await link.drain(128 * 1024);
      link.send({ t: 'thumb', id, data });
    } catch {}
  }
}

function addLink(link) {
  links.add(link);
  link.addEventListener('message', (e) => {
    const m = e.detail;
    if (m.t === 'hello') {
      send(link, api.snapshot());
      if (typeof m.rid === 'string' && m.rid) adopt(m.rid, link, m.reconnect !== false);
      return;
    }
    if (m.t === 'standbyAnswer') { armStandby(link, m); return; }
    if (m.t === 'thumbs' && Array.isArray(m.ids)) { sendThumbs(link, m.ids.filter((x) => typeof x === 'string')); return; }
    if (api.command(m)) setTimeout(() => broadcast(true), 30);
  });
  link.addEventListener('state', (e) => {
    if (e.detail === 'open') send(link, api.snapshot());
    if (e.detail === 'closed') links.delete(link);
    updateCount();
  });
  ensureTimer();
}

// A remote said who it is. This link becomes its live link (closing any older
// one that hasn't noticed it's dead yet), and a fresh standby is prepared.
async function adopt(rid, link, canReconnect) {
  let entry = paired.get(rid);
  if (!entry) { entry = { link: null, standby: null }; paired.set(rid, entry); }
  if (entry.link && entry.link !== link) entry.link.close();
  entry.link = link;
  link.rid = rid;
  if (!canReconnect) return;
  try {
    const sb = await createStandby();
    if (entry.link !== link || link.state === 'closed') { sb.link.close(); return; }
    if (entry.standby) entry.standby.link.close();
    entry.standby = sb;
    sb.link.addEventListener('state', (e) => {
      if (e.detail !== 'open') return;
      if (entry.standby === sb) entry.standby = null;
      addLink(sb.link);
      updateCount();
    });
    link.send({ t: 'standby', sdp: sb.offer });
  } catch (err) {
    console.warn('Could not prepare a standby link', err);
  }
}

async function armStandby(link, m) {
  const entry = link.rid && paired.get(link.rid);
  if (!entry || !entry.standby || entry.standby.offer !== m.offer) return;
  try {
    await entry.standby.arm(m.sdp);
    link.send({ t: 'armed', offer: m.offer });
  } catch (err) {
    console.warn('Standby answer rejected', err);
    link.send({ t: 'armFailed' });
  }
}

export function setupRemoteHost(options) {
  api = options;
  api.bus.addEventListener('change', () => broadcast());
}

export function disconnectAll() {
  for (const l of [...links]) l.send({ t: 'forget' });
  setTimeout(() => {
    for (const l of [...links]) l.close();
    links.clear();
    updateCount();
  }, 150);
  for (const entry of paired.values()) if (entry.standby) entry.standby.link.close();
  paired.clear();
}

export async function openPairingSheet() {
  const { el } = api;
  const qrBox = el('div', { class: 'qr-box' }, el('div', { class: 'muted', style: { color: '#000' } }, 'Preparing…'));
  const video = el('video', { class: 'scan-video', playsInline: true, muted: true, autoplay: true });
  const step = el('div', { class: 'pair-step' });
  const switchBtn = el('button', { class: 'btn', type: 'button', hidden: true }, 'Switch camera');
  const pasteBox = el('textarea', { class: 'pair-paste', rows: 3, placeholder: 'Paste the code here (it starts with CPA1:)', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
  const pasteBtn = el('button', { class: 'btn primary', type: 'button' }, 'Connect');
  const pasteMsg = el('div', { class: 'muted' }, '');
  const msg = el('div', { class: 'pair-msg', role: 'status' }, '');
  const body = el('div', { class: 'pair' },
    el('div', { class: 'pair-cols' },
      el('div', {},
        el('div', { class: 'pair-num' }, '1'),
        el('p', {}, 'On the phone, open the Camera app and scan this code. Tap the link that appears.'),
        qrBox),
      el('div', {},
        el('div', { class: 'pair-num' }, '2'),
        el('p', {}, 'The phone then shows its own code. Hold it up to this laptop\'s camera.'),
        video, step,
        el('div', { class: 'btn-row' }, switchBtn),
        el('details', { class: 'pair-nocam' },
          el('summary', {}, 'No camera? Paste the code instead'),
          el('p', {}, 'On the phone, tap Send code instead and send it to this laptop (AirDrop, Messages, WhatsApp or email to yourself). Then paste it here.'),
          pasteBox,
          el('div', { class: 'btn-row' }, pasteBtn),
          pasteMsg))),
    msg,
    el('p', { class: 'muted' }, 'Both devices need to be on the same wifi. Each phone only needs this once: if its wifi drops or its screen locks, it reconnects by itself as long as this window stays open.'),
    el('div', { class: 'btn-row' },
      el('button', { class: 'btn', type: 'button', onclick: () => { disconnectAll(); msg.textContent = 'All remotes disconnected.'; } }, 'Disconnect and forget all remotes')));

  let stopScan = null;
  let facing = 'user';
  try { facing = localStorage.getItem('cpwt-slides.scanFacing') || 'user'; } catch {}
  let pending = null;
  let done = false;
  api.openSheet('Connect a phone remote', body, {
    onClose: () => {
      if (stopScan) stopScan();
      if (pending && pending.link.state !== 'open') pending.link.close();
    },
  });

  const onCode = async (text) => {
    if (done || !text.startsWith(ANSWER_PREFIX) || !pending) return false;
    done = true;
    step.textContent = 'Code read. Connecting…';
    try {
      await pending.accept(text.slice(ANSWER_PREFIX.length));
    } catch {
      done = false;
      step.textContent = 'That code didn\'t work. Scan the phone again.';
      return false;
    }
    return true;
  };
  // Used by automated tests (no camera there).
  if (window.cpwt) window.cpwt.pairWithCode = onCode;

  switchBtn.addEventListener('click', async () => {
    if (done) return;
    facing = facing === 'user' ? 'environment' : 'user';
    try { localStorage.setItem('cpwt-slides.scanFacing', facing); } catch {}
    if (stopScan) stopScan();
    stopScan = null;
    step.textContent = 'Switching camera…';
    try {
      stopScan = await startScanner(video, onCode, { facingMode: facing });
      video.classList.toggle('rear', facing === 'environment');
      step.textContent = 'Looking for the phone\'s code…';
    } catch {
      step.textContent = 'That camera isn\'t available.';
    }
  });

  pasteBtn.addEventListener('click', async () => {
    const text = pasteBox.value.replace(/\s+/g, '');
    const at = text.indexOf(ANSWER_PREFIX);
    if (at < 0) { pasteMsg.textContent = 'That isn\'t a remote code. It should start with CPA1:'; return; }
    if (!pending) { pasteMsg.textContent = 'Still getting ready. Try again in a moment.'; return; }
    pasteMsg.textContent = 'Connecting…';
    const ok = await onCode(text.slice(at));
    pasteMsg.textContent = ok ? 'Code accepted. Connecting…' : 'That code didn\'t work. Make sure it\'s from the phone that scanned this laptop\'s current code.';
  });

  try {
    step.textContent = 'Starting camera…';
    try {
      stopScan = await startScanner(video, onCode, { facingMode: facing });
      video.classList.toggle('rear', facing === 'environment');
      step.textContent = 'Looking for the phone\'s code…';
      try {
        const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
        switchBtn.hidden = cams.length < 2;
      } catch {}
    } catch {
      step.textContent = 'Camera unavailable. Allow camera access for this site in Chrome (the icon at the right of the address bar), or paste the code instead.';
    }
    pending = await createHostOffer();
    const url = location.href.split('#')[0] + PAIR_PREFIX + pending.offerText;
    qrBox.innerHTML = await qrSvg(url);
    addLink(pending.link);
    pending.link.addEventListener('state', (e) => {
      if (e.detail === 'open') {
        msg.textContent = 'Phone connected.';
        step.textContent = 'Connected ✓';
        setTimeout(() => api.closeSheet(), 900);
      } else if (e.detail === 'closed' && done) {
        msg.textContent = 'Could not connect. Check both devices are on the same wifi, then try again.';
      }
    });
  } catch (err) {
    console.error(err);
    msg.textContent = 'Could not start pairing: ' + (err.message || err);
  }
}
