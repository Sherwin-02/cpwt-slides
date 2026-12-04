// End-to-end check of the presenter, projector window and phone remote in
// headless Chromium. Usage: NODE_PATH=$(npm root -g) node tests/smoke.mjs
// (needs playwright and ffmpeg). Screenshots go to tests/shots/.
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFile, mkdir, access } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = path.join(root, 'tests', 'fixtures');
const shots = path.join(root, 'tests', 'shots');
await mkdir(fixtures, { recursive: true });
await mkdir(shots, { recursive: true });

const exists = async (p) => { try { await access(p); return true; } catch { return false; } };
const picture = path.join(fixtures, 'Welcome.png');
const video = path.join(fixtures, 'Countdown.webm');
const pdf = path.join(fixtures, 'Sermon notes.pdf');
const keynote = path.join(fixtures, 'Old deck.key');
const pptx = path.join(root, 'tests', 'Church deck.pptx'); // made by tests/make_pptx.py
if (!(await exists(picture))) execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:duration=1', '-frames:v', '1', picture]);
if (!(await exists(video))) execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:v', 'libvpx-vp9', '-b:v', '300k', '-c:a', 'libopus', '-shortest', video]);
if (!(await exists(keynote))) execFileSync('sh', ['-c', `printf 'PK' > "${keynote}"`]);

const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const srv = await new Promise((resolve) => {
  const s = createServer(async (req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    try { const b = await readFile(path.join(root, p)); res.writeHead(200, { 'content-type': types[path.extname(p)] || 'application/octet-stream' }); res.end(b); }
    catch { res.writeHead(404); res.end(); }
  });
  s.listen(0, () => resolve(s));
});
const base = `http://localhost:${srv.address().port}/`;

let failures = 0;
const check = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) failures++; };

const browser = await chromium.launch({
  args: ['--autoplay-policy=no-user-gesture-required', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['camera'] });
const errors = [];
const watch = (name, p) => {
  p.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  p.on('console', (m) => { if (m.type() === 'error') errors.push(`${name} console: ${m.text()}`); });
};

// A two-page PDF, made by Chromium itself.
if (!(await exists(pdf))) {
  const p = await ctx.newPage();
  await p.setContent('<style>@page{size:1280px 720px;margin:0}body{margin:0;font:80px sans-serif}div{height:720px;display:flex;align-items:center;justify-content:center;page-break-after:always}</style><div style="background:#fde">Page one</div><div style="background:#dfe">Page two</div>');
  await p.pdf({ path: pdf, width: '1280px', height: '720px', printBackground: true });
  await p.close();
}

const host = await ctx.newPage();
watch('presenter', host);
await host.goto(base);
await host.waitForFunction(() => window.cpwt && window.cpwt.state.show);
check(await host.locator('.empty').isVisible(), 'empty show explains how to add slides');

// Add a picture, a 2-page PDF, a video and a PowerPoint file.
await host.setInputFiles('#filePicker', [picture, pdf, video, keynote]);
await host.waitForFunction(() => window.cpwt.state.show.slides.length === 4, null, { timeout: 30000 });
const kinds = await host.evaluate(() => window.cpwt.state.show.slides.map((s) => s.kind + ':' + s.name));
check(JSON.stringify(kinds) === JSON.stringify(['image:Welcome', 'image:Sermon notes 1', 'image:Sermon notes 2', 'video:Countdown']), `picture, 2 PDF pages and video became slides (${kinds.join(', ')})`);
await host.waitForSelector('dialog.ask[open]');
check((await host.locator('dialog.ask').textContent()).includes('Export › PDF'), 'Keynote file is refused with export-to-PDF advice');
await host.click('dialog.ask button[type=submit]');
await host.waitForFunction(() => [...document.querySelectorAll('.card .thumb')].every((t) => t.style.backgroundImage));
check(true, 'every slide card has a thumbnail');

// Open the projector window.
const [proj] = await Promise.all([host.waitForEvent('popup'), host.click('#projBtn')]);
watch('projector', proj);
await proj.waitForFunction(() => window.cpwtProjector && window.cpwtProjector.current);
await host.waitForFunction(() => document.querySelector('#status').textContent.includes('Projector'));
const projKey = () => proj.evaluate(() => window.cpwtProjector.current && window.cpwtProjector.current.key);
const liveKey = () => host.evaluate(() => window.cpwt.state.live.key);
await proj.waitForFunction(() => document.querySelector('.layer.home'));
check(true, 'projector starts on the Home slide (logo)');

// GO shows slide 1.
await host.click('#goBtn');
await proj.waitForFunction((k) => window.cpwtProjector.current.key === k, await liveKey());
await proj.waitForFunction(() => !document.querySelector('.layer.home'));
check(await proj.evaluate(() => !!document.querySelector('.layer.in img')), 'GO puts slide 1 on the projector');
check((await host.textContent('#nextName')).includes('2. Sermon notes 1'), 'Next shows slide 2');

// Editing the live slide doesn't touch the projector.
const before = await projKey();
await host.click('#editBtn');
await host.click('.card[data-id] >> nth=0');
await host.fill('dialog.sheet input.text-input', 'Welcome renamed');
await host.click('dialog.sheet .sheet-head button');
await host.waitForTimeout(400);
check(await projKey() === before, 'renaming the live slide leaves the projector alone');
// Delete the live slide: it stays on screen.
await host.click('.card[data-id] >> nth=0');
await host.click('dialog.sheet .btn.danger');
await host.click('dialog.ask button[type=submit]');
await host.waitForFunction(() => window.cpwt.state.show.slides.length === 3);
await host.waitForTimeout(300);
check(await projKey() === before, 'deleting the live slide leaves it on the projector');
await host.click('#editBtn');

// Hotkeys: Space goes on, B toggles black, H shows home.
await host.keyboard.press('Space');
await proj.waitForFunction((k) => window.cpwtProjector.current.key === k, await liveKey());
check(await host.evaluate(() => window.cpwt.state.live.slide.name === 'Sermon notes 1'), 'Space shows the next slide after the deleted live one');
await host.waitForTimeout(450);
await host.keyboard.press('b');
await proj.waitForFunction(() => window.cpwtProjector.current && !window.cpwtProjector.current.layer.querySelector('img'));
check(await host.evaluate(() => window.cpwt.state.live.type === 'black'), 'B blacks the screen');
await host.keyboard.press('b');
await host.waitForFunction(() => window.cpwt.state.live.type === 'slide');
check(await host.evaluate(() => window.cpwt.state.live.slide.name === 'Sermon notes 1'), 'B again brings the slide back');
await host.keyboard.press('h');
await proj.waitForFunction(() => document.querySelector('.layer.home.in'));
check(true, 'H shows Home');
await host.waitForTimeout(450);
await host.keyboard.press('ArrowRight');
await host.waitForFunction(() => window.cpwt.state.live.type === 'slide');
check(await host.evaluate(() => window.cpwt.state.live.slide.name === 'Sermon notes 2'), 'GO after Home carries on from where the show was');

// Cut transition: the new layer is fully in straight away.
await host.evaluate(() => { const s = window.cpwt.state.show.slides.find((x) => x.kind === 'video'); s.transition = 'cut'; });
await host.waitForTimeout(450);
await host.click('#goBtn');
await proj.waitForFunction(() => window.cpwtProjector.current && window.cpwtProjector.current.video);
check(await proj.evaluate(() => getComputedStyle(window.cpwtProjector.current.layer).transitionDuration === '0s'), 'Cut slide appears with no fade');
await proj.waitForFunction(() => window.cpwtProjector.current.video.currentTime > 0.3, null, { timeout: 10000 });
check(true, 'video plays on the projector');
await host.waitForSelector('#videoCtl:not([hidden])');
await host.waitForFunction(() => document.querySelector('#vPos').textContent !== '0:00' || Number(document.querySelector('#vSlider').value) > 0);
check(true, 'presenter shows the video position');
await host.click('#vToggle');
await proj.waitForFunction(() => window.cpwtProjector.current.video.paused);
check(true, 'presenter pauses the video');
await host.screenshot({ path: path.join(shots, 'presenter.png') });
await proj.screenshot({ path: path.join(shots, 'projector.png') });

// GO after the last slide shows Home.
await host.waitForTimeout(450);
await host.click('#goBtn');
await proj.waitForFunction(() => document.querySelector('.layer.home.in') && !window.cpwtProjector.current.video);
check(true, 'GO after the last slide shows Home');

// Sections: add one, slides added there.
await host.click('#editBtn');
await host.click('text=+ New section');
await host.fill('dialog.ask input', 'Announcements');
await host.click('dialog.ask button[type=submit]');
await host.waitForSelector('.sec-head');
await host.click('text=+ Add slides to Announcements');
await host.setInputFiles('#filePicker', [picture]);
await host.waitForFunction(() => window.cpwt.state.show.slides.length === 4);
check(await host.evaluate(() => { const s = window.cpwt.state.show; return s.slides[3].section === s.sections[0].id; }), 'slides added under a section heading belong to it');
await host.click('#editBtn');

// ---------------------------------------------------------------- remote
const ctxRemote = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
const remote = await ctxRemote.newPage();
watch('remote', remote);
const decodeQr = (page, selector) => page.evaluate(async (sel) => {
  if (!window.jsQR) await new Promise((r) => { const s = document.createElement('script'); s.src = 'vendor/jsQR.js'; s.onload = r; document.head.append(s); });
  const svg = document.querySelector(sel);
  const img = new Image();
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg.outerHTML);
  await img.decode();
  const c = document.createElement('canvas');
  c.width = 800; c.height = 800;
  const g = c.getContext('2d');
  g.imageSmoothingEnabled = false;
  g.drawImage(img, 0, 0, 800, 800);
  const d = g.getImageData(0, 0, 800, 800);
  const code = window.jsQR(d.data, 800, 800);
  return code ? code.data : null;
}, selector);

await host.click('#remoteBtn');
await host.waitForSelector('.qr-box svg', { timeout: 15000 });
const offerUrl = await decodeQr(host, '.qr-box svg');
check(!!offerUrl && offerUrl.startsWith(base + '#pair='), 'presenter QR decodes to a pairing link');
await remote.goto(offerUrl);
await remote.waitForSelector('.r-pair .qr-box svg', { timeout: 15000 });
const answer = await decodeQr(remote, '.r-pair .qr-box svg');
check(!!answer && answer.startsWith('CPA1:'), 'phone QR decodes to an answer code');
await host.evaluate((a) => window.cpwt.pairWithCode(a), answer);
await remote.waitForFunction(() => window.cpwtRemote.snap && document.querySelectorAll('.r-card').length === 4, null, { timeout: 15000 });
check(true, 'phone shows all 4 slides');
await remote.waitForFunction(() => window.cpwtRemote.thumbs.size >= 3, null, { timeout: 15000 });
check(true, 'phone received slide thumbnails');
await remote.waitForSelector('.r-chips .btn');
check(await remote.locator('.r-chips .btn').count() === 1, 'phone lists the section to jump to');

await remote.locator('.r-card').nth(1).tap();
await host.waitForFunction(() => window.cpwt.state.live.type === 'slide' && window.cpwt.state.live.slide.name === 'Sermon notes 2');
check(true, 'tapping a slide on the phone sends it live');
await remote.waitForTimeout(450);
await remote.locator('#rGo').tap();
await host.waitForFunction(() => window.cpwt.state.live.slide && window.cpwt.state.live.slide.kind === 'video');
check(true, 'GO on the phone moves on');
await remote.waitForSelector('#rVideo:not([hidden])');
check(true, 'phone shows video controls for a live video');
await remote.locator('#rBlack').tap();
await host.waitForFunction(() => window.cpwt.state.live.type === 'black');
check(true, 'Black on the phone');
await remote.locator('#rHome').tap();
await host.waitForFunction(() => window.cpwt.state.live.type === 'home');
check(true, 'Home on the phone');
await remote.locator('.r-chips .btn').tap();
await host.waitForFunction(() => window.cpwt.state.live.type === 'slide' && window.cpwt.state.live.slide.section);
check(true, 'section jump on the phone shows its first slide');
await remote.waitForFunction(() => document.querySelector('#rLiveName').textContent.startsWith('4.'));
await remote.waitForTimeout(300);
await remote.screenshot({ path: path.join(shots, 'remote.png') });

// Keys pressed in the projector window still drive the show.
await host.evaluate(() => { window.cpwt.showHome(); window.cpwt.cue(window.cpwt.state.show.slides[0].id); });
await proj.bringToFront();
await proj.keyboard.press('ArrowRight');
await host.waitForFunction(() => window.cpwt.state.live.type === 'slide');
check(true, 'keys pressed on the projector window reach the presenter');

// Show on click: a single click in the list goes straight to the projector.
await host.bringToFront();
await host.evaluate(() => window.cpwt.showHome());
await host.check('#showOnClick');
await host.click('.card[data-id] >> nth=1');
await proj.waitForFunction((k) => window.cpwtProjector.current.key === k, await liveKey());
check(await host.evaluate(() => window.cpwt.state.live.type === 'slide' && window.cpwt.state.live.slide.id === window.cpwt.state.show.slides[1].id), 'with Show on click ticked, clicking a slide shows it');
await host.uncheck('#showOnClick');
await host.click('.card[data-id] >> nth=0');
await host.waitForTimeout(300);
check(await host.evaluate(() => window.cpwt.state.live.slide.id === window.cpwt.state.show.slides[1].id && window.cpwt.state.nextId === window.cpwt.state.show.slides[0].id), 'with it unticked, clicking only cues the slide');

// Losing page full screen: the projector stretches over its screen and asks for a click.
await proj.bringToFront();
await proj.mouse.click(300, 200);
const gotFull = await proj.waitForFunction(() => !!document.fullscreenElement, null, { timeout: 3000 }).then(() => true, () => false);
if (gotFull) {
  await proj.evaluate(() => document.exitFullscreen());
  await proj.waitForFunction(() => !document.fullscreenElement && document.getElementById('hintText').textContent.includes('interrupted'));
  check(true, 'projector notices full screen was lost and offers to restore it');
  await proj.keyboard.press('ArrowRight');
  await proj.waitForFunction(() => !!document.fullscreenElement, null, { timeout: 3000 }).then(() => check(true, 'a key press on the projector restores full screen'), () => check(false, 'a key press on the projector restores full screen'));
} else {
  console.log('SKIP  headless Chromium gave no page full screen');
}

// PowerPoint: each slide becomes a picture, with a note to check them.
await host.bringToFront();
const before4 = await host.evaluate(() => window.cpwt.state.show.slides.length);
await host.setInputFiles('#filePicker', [pptx]);
await host.waitForSelector('dialog.ask[open]', { timeout: 60000 });
const pptxNote = await host.locator('dialog.ask').textContent();
check(pptxNote.includes('added 5 slides') && pptxNote.includes('1 chart'), 'PowerPoint deck adds 5 slides and says the chart was left out');
await host.click('dialog.ask button[type=submit]');
check(await host.evaluate((n) => window.cpwt.state.show.slides.length === n + 5, before4), 'PowerPoint slides are in the list');
const lyric = await host.evaluate(async () => {
  const { get } = await import('./js/db.js');
  const s = window.cpwt.state.show.slides.find((x) => x.name === 'Church deck 2');
  const row = await get('media', s.media);
  const bmp = await createImageBitmap(row.blob);
  const c = new OffscreenCanvas(bmp.width, bmp.height);
  const g = c.getContext('2d');
  g.drawImage(bmp, 0, 0);
  const corner = [...g.getImageData(20, 20, 1, 1).data];
  let light = 0;
  const d = g.getImageData(0, Math.round(bmp.height * 0.4), bmp.width, Math.round(bmp.height * 0.2)).data;
  for (let i = 0; i < d.length; i += 4) if (d[i] > 240 && d[i + 1] > 240 && d[i + 2] > 240) light++;
  return { w: bmp.width, corner, light };
});
check(lyric.w === 1920 && lyric.corner[2] > lyric.corner[1] && lyric.light > 2000, `lyrics slide has its picture background and white words (${JSON.stringify(lyric)})`);

// Set every slide to Cut, then Fade, from Settings.
await host.click('#settingsBtn');
await host.click('text=Set all to Cut');
check(await host.evaluate(() => window.cpwt.state.show.slides.every((s) => s.transition === 'cut')), 'Set all to Cut changes every slide');
await host.click('text=Set all to Fade');
check(await host.evaluate(() => window.cpwt.state.show.slides.every((s) => s.transition === 'fade')), 'Set all to Fade changes every slide');
await host.click('dialog.sheet .sheet-head button');
await host.waitForTimeout(500);

// Reload keeps the show.
await host.reload();
await host.waitForFunction(() => window.cpwt && window.cpwt.state.show && window.cpwt.state.show.slides.length === 9);
check(true, 'slides are still there after a reload');

check(errors.length === 0, `no page errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
await browser.close();
srv.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
