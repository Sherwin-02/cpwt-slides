// Rough PowerPoint (.pptx) import, done entirely in the browser and offline.
//
// Each slide is redrawn onto a canvas from the file's XML and saved as a
// picture, like a PDF page. It handles what church decks mostly use:
// backgrounds (colour, gradient, picture), pictures, text boxes and
// placeholders with the theme's fonts and colours, bullets, simple shapes,
// groups and lines. It leaves out charts, SmartArt, tables, animations,
// embedded videos and fonts the Mac doesn't have, so it is never an exact
// copy: exporting as PDF from PowerPoint or Keynote stays the faithful route.

const EMU_PER_PT = 12700;
const FALLBACK_FONTS = '-apple-system, "Helvetica Neue", "Tamil Sangam MN", "Noto Sans Tamil", Arial, sans-serif';
const OUT_W = 1920;

// ---------------------------------------------------------------- zip

async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function openZip(buffer) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  let eocd = -1;
  for (let i = buffer.byteLength - 22; i >= Math.max(0, buffer.byteLength - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a PowerPoint file');
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const entries = new Map();
  const dec = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (view.getUint32(p, true) !== 0x02014b50) break;
    const method = view.getUint16(p + 10, true);
    const compSize = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const offset = view.getUint32(p + 42, true);
    const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    entries.set(name, { method, compSize, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  const cache = new Map();
  return {
    has: (name) => entries.has(name),
    async bytes(name) {
      if (cache.has(name)) return cache.get(name);
      const e = entries.get(name);
      if (!e) return null;
      const start = e.offset + 30 + view.getUint16(e.offset + 26, true) + view.getUint16(e.offset + 28, true);
      const raw = bytes.subarray(start, start + e.compSize);
      const out = e.method === 0 ? raw : await inflateRaw(raw);
      cache.set(name, out);
      return out;
    },
  };
}

// ---------------------------------------------------------------- XML helpers

const kids = (node, name) => (node ? [...node.children].filter((c) => c.localName === name) : []);
const kid = (node, name) => (node ? [...node.children].find((c) => c.localName === name) || null : null);
const path = (node, ...names) => names.reduce((n, name) => kid(n, name), node);
const num = (v, d = 0) => (v == null || v === '' ? d : Number(v));
const attr = (node, name) => (node ? node.getAttribute(name) : null);

function resolve(from, target) {
  if (target.startsWith('/')) return target.slice(1);
  const parts = from.split('/');
  parts.pop();
  for (const seg of target.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg && seg !== '.') parts.push(seg);
  }
  return parts.join('/');
}

// ---------------------------------------------------------------- colours

function hexToRgb(hex) {
  const v = parseInt(hex, 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

function rgbToHsl([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h / 6, s, l];
}

function hslToRgb([h, s, l]) {
  if (s === 0) return [l * 255, l * 255, l * 255];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [f(h + 1 / 3) * 255, f(h) * 255, f(h - 1 / 3) * 255];
}

const PRESET_COLORS = { black: '000000', white: 'FFFFFF', red: 'FF0000', green: '008000', blue: '0000FF', yellow: 'FFFF00', gray: '808080', grey: '808080', orange: 'FFA500' };

// ---------------------------------------------------------------- deck

class Deck {
  constructor(zip) {
    this.zip = zip;
    this.xmlCache = new Map();
    this.relCache = new Map();
    this.imgCache = new Map();
    this.skipped = { chart: 0, smartart: 0, table: 0, video: 0, other: 0 };
  }

  async xml(name) {
    if (this.xmlCache.has(name)) return this.xmlCache.get(name);
    const b = await this.zip.bytes(name);
    const doc = b ? new DOMParser().parseFromString(new TextDecoder().decode(b), 'application/xml') : null;
    this.xmlCache.set(name, doc);
    return doc;
  }

  async rels(part) {
    if (this.relCache.has(part)) return this.relCache.get(part);
    const i = part.lastIndexOf('/');
    const relPath = `${part.slice(0, i)}/_rels/${part.slice(i + 1)}.rels`;
    const doc = await this.xml(relPath);
    const map = new Map();
    if (doc) {
      for (const r of doc.documentElement.children) {
        const mode = r.getAttribute('TargetMode');
        map.set(r.getAttribute('Id'), {
          type: (r.getAttribute('Type') || '').split('/').pop(),
          target: mode === 'External' ? null : resolve(part, r.getAttribute('Target')),
        });
      }
    }
    this.relCache.set(part, map);
    return map;
  }

  async relOfType(part, type) {
    for (const r of (await this.rels(part)).values()) if (r.type === type) return r.target;
    return null;
  }

  async image(part, rid) {
    const rel = (await this.rels(part)).get(rid);
    if (!rel || !rel.target) return null;
    if (this.imgCache.has(rel.target)) return this.imgCache.get(rel.target);
    const p = (async () => {
      const b = await this.zip.bytes(rel.target);
      if (!b) return null;
      try { return await createImageBitmap(new Blob([b])); } catch { return null; }
    })();
    this.imgCache.set(rel.target, p);
    return p;
  }

  async load() {
    const pres = await this.xml('ppt/presentation.xml');
    if (!pres) throw new Error('not a PowerPoint (.pptx) file');
    const root = pres.documentElement;
    const sz = kid(root, 'sldSz');
    this.cx = num(attr(sz, 'cx'), 12192000);
    this.cy = num(attr(sz, 'cy'), 6858000);
    const rels = await this.rels('ppt/presentation.xml');
    this.slides = [];
    for (const id of kids(kid(root, 'sldIdLst'), 'sldId')) {
      if (attr(id, 'show') === '0') continue;
      const rid = id.getAttribute('r:id') || [...id.attributes].find((a) => a.localName === 'id' && a.prefix === 'r')?.value;
      const rel = rels.get(rid);
      if (rel && rel.target) this.slides.push(rel.target);
    }
  }

  async theme(masterPart) {
    const themePart = await this.relOfType(masterPart, 'theme');
    const doc = themePart ? await this.xml(themePart) : null;
    const colors = {};
    const fonts = { major: 'Calibri Light', minor: 'Calibri' };
    if (doc) {
      const scheme = doc.getElementsByTagNameNS('*', 'clrScheme')[0];
      if (scheme) {
        for (const c of scheme.children) {
          const v = c.children[0];
          if (!v) continue;
          colors[c.localName] = v.localName === 'sysClr' ? (attr(v, 'lastClr') || '000000') : attr(v, 'val');
        }
      }
      const fs = doc.getElementsByTagNameNS('*', 'fontScheme')[0];
      if (fs) {
        const maj = path(fs, 'majorFont', 'latin');
        const min = path(fs, 'minorFont', 'latin');
        if (maj) fonts.major = attr(maj, 'typeface') || fonts.major;
        if (min) fonts.minor = attr(min, 'typeface') || fonts.minor;
      }
    }
    return { colors, fonts };
  }
}

// ---------------------------------------------------------------- slide context

// Everything a slide needs to resolve colours, fonts and inherited
// placeholder settings.
async function slideContext(deck, slidePart) {
  const slide = await deck.xml(slidePart);
  const layoutPart = await deck.relOfType(slidePart, 'slideLayout');
  const layout = layoutPart ? await deck.xml(layoutPart) : null;
  const masterPart = layoutPart ? await deck.relOfType(layoutPart, 'slideMaster') : null;
  const master = masterPart ? await deck.xml(masterPart) : null;
  const theme = masterPart ? await deck.theme(masterPart) : { colors: {}, fonts: { major: 'Calibri Light', minor: 'Calibri' } };
  const clrMap = {};
  const cm = master && kid(master.documentElement, 'clrMap');
  for (const a of cm ? cm.attributes : []) clrMap[a.localName] = a.value;
  return {
    deck, theme, clrMap,
    slide: { part: slidePart, doc: slide },
    layout: layout ? { part: layoutPart, doc: layout } : null,
    master: master ? { part: masterPart, doc: master } : null,
  };
}

function colorOf(ctx, node, phColor = null) {
  if (!node) return null;
  const c = [...node.children].find((x) => /Clr$/.test(x.localName)) || (/Clr$/.test(node.localName) ? node : null);
  if (!c) return null;
  let rgb;
  let alpha = 1;
  switch (c.localName) {
    case 'srgbClr': rgb = hexToRgb(attr(c, 'val') || '000000'); break;
    case 'sysClr': rgb = hexToRgb(attr(c, 'lastClr') || (attr(c, 'val') === 'window' ? 'FFFFFF' : '000000')); break;
    case 'prstClr': rgb = hexToRgb(PRESET_COLORS[attr(c, 'val')] || '000000'); break;
    case 'scrgbClr': rgb = ['r', 'g', 'b'].map((k) => Math.round((num(attr(c, k)) / 100000) * 255)); break;
    case 'schemeClr': {
      let key = attr(c, 'val');
      if (key === 'phClr') { if (!phColor) return null; rgb = phColor.rgb; alpha = phColor.a; break; }
      key = ctx.clrMap[key] || { bg1: 'lt1', tx1: 'dk1', bg2: 'lt2', tx2: 'dk2' }[key] || key;
      rgb = hexToRgb(ctx.theme.colors[key] || '000000');
      break;
    }
    default: return null;
  }
  for (const m of c.children) {
    const v = num(attr(m, 'val')) / 100000;
    if (m.localName === 'alpha') alpha = v;
    else if (m.localName === 'lumMod' || m.localName === 'lumOff') {
      const hsl = rgbToHsl(rgb);
      hsl[2] = m.localName === 'lumMod' ? hsl[2] * v : Math.min(1, hsl[2] + v);
      rgb = hslToRgb(hsl);
    } else if (m.localName === 'tint') rgb = rgb.map((x) => x + (255 - x) * (1 - v));
    else if (m.localName === 'shade') rgb = rgb.map((x) => x * v);
  }
  return { rgb: rgb.map((x) => Math.max(0, Math.min(255, Math.round(x)))), a: alpha };
}

const css = (c) => (c ? `rgba(${c.rgb[0]},${c.rgb[1]},${c.rgb[2]},${c.a})` : null);

// ---------------------------------------------------------------- placeholders

function phOf(sp) {
  const nv = kid(sp, 'nvSpPr') || kid(sp, 'nvPicPr') || kid(sp, 'nvGrpSpPr') || kid(sp, 'nvGraphicFramePr') || kid(sp, 'nvCxnSpPr');
  const ph = path(nv, 'nvPr', 'ph');
  if (!ph) return null;
  return { type: attr(ph, 'type') || 'body', idx: attr(ph, 'idx') };
}

const sameKind = (t) => ({ ctrTitle: 'title', subTitle: 'body', obj: 'body' }[t] || t);

function findPh(doc, ph) {
  if (!doc || !ph) return null;
  const tree = path(doc.documentElement, 'cSld', 'spTree');
  const all = [];
  const walk = (n) => { for (const c of n ? n.children : []) { if (c.localName === 'grpSp') walk(c); else all.push(c); } };
  walk(tree);
  const withPh = all.map((sp) => [sp, phOf(sp)]).filter(([, p]) => p);
  if (ph.idx != null) { const hit = withPh.find(([, p]) => p.idx === ph.idx); if (hit) return hit[0]; }
  const t = sameKind(ph.type);
  const hit = withPh.find(([, p]) => p.type === ph.type) || withPh.find(([, p]) => sameKind(p.type) === t);
  return hit ? hit[0] : null;
}

// The chain of inherited shapes for a placeholder: [layout shape, master shape].
function inherited(ctx, sp, level) {
  const ph = phOf(sp);
  if (!ph) return [];
  const out = [];
  if (level === 'slide' && ctx.layout) { const l = findPh(ctx.layout.doc, ph); if (l) out.push(l); }
  if (level !== 'master' && ctx.master) { const m = findPh(ctx.master.doc, ph); if (m) out.push(m); }
  return out;
}

function xfrmOf(node) {
  const x = path(node, 'spPr', 'xfrm') || path(node, 'grpSpPr', 'xfrm') || kid(node, 'xfrm');
  if (!x) return null;
  const off = kid(x, 'off');
  const ext = kid(x, 'ext');
  if (!off || !ext) return null;
  return {
    x: num(attr(off, 'x')), y: num(attr(off, 'y')), w: num(attr(ext, 'cx')), h: num(attr(ext, 'cy')),
    rot: num(attr(x, 'rot')) / 60000, flipH: attr(x, 'flipH') === '1', flipV: attr(x, 'flipV') === '1',
    chOff: kid(x, 'chOff'), chExt: kid(x, 'chExt'),
  };
}

// ---------------------------------------------------------------- drawing

function withShapeTransform(g, box, fn) {
  g.save();
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  g.translate(cx, cy);
  if (box.rot) g.rotate((box.rot * Math.PI) / 180);
  g.scale(box.flipH ? -1 : 1, box.flipV ? -1 : 1);
  g.translate(-cx, -cy);
  try { fn(); } finally { g.restore(); }
}

function geometryPath(g, spPr, box, scale) {
  const { x, y, w, h } = box;
  const prst = attr(path(spPr, 'prstGeom'), 'prst');
  const cust = path(spPr, 'custGeom', 'pathLst');
  g.beginPath();
  if (cust) {
    for (const p of kids(cust, 'path')) {
      const pw = num(attr(p, 'w'), w / scale) || 1;
      const ph = num(attr(p, 'h'), h / scale) || 1;
      const X = (v) => x + (num(v) / pw) * w;
      const Y = (v) => y + (num(v) / ph) * h;
      for (const c of p.children) {
        const pts = kids(c, 'pt');
        if (c.localName === 'moveTo') g.moveTo(X(attr(pts[0], 'x')), Y(attr(pts[0], 'y')));
        else if (c.localName === 'lnTo') g.lineTo(X(attr(pts[0], 'x')), Y(attr(pts[0], 'y')));
        else if (c.localName === 'cubicBezTo' && pts.length === 3) g.bezierCurveTo(X(attr(pts[0], 'x')), Y(attr(pts[0], 'y')), X(attr(pts[1], 'x')), Y(attr(pts[1], 'y')), X(attr(pts[2], 'x')), Y(attr(pts[2], 'y')));
        else if (c.localName === 'quadBezTo' && pts.length === 2) g.quadraticCurveTo(X(attr(pts[0], 'x')), Y(attr(pts[0], 'y')), X(attr(pts[1], 'x')), Y(attr(pts[1], 'y')));
        else if (c.localName === 'close') g.closePath();
      }
    }
    return true;
  }
  switch (prst) {
    case 'ellipse': g.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2); break;
    case 'roundRect': {
      const adj = num(attr(path(spPr, 'prstGeom', 'avLst', 'gd'), 'fmla')?.replace('val ', ''), 16667);
      g.roundRect(x, y, w, h, (Math.min(w, h) * adj) / 100000);
      break;
    }
    case 'triangle': g.moveTo(x + w / 2, y); g.lineTo(x + w, y + h); g.lineTo(x, y + h); g.closePath(); break;
    case 'rtTriangle': g.moveTo(x, y); g.lineTo(x + w, y + h); g.lineTo(x, y + h); g.closePath(); break;
    case 'diamond': g.moveTo(x + w / 2, y); g.lineTo(x + w, y + h / 2); g.lineTo(x + w / 2, y + h); g.lineTo(x, y + h / 2); g.closePath(); break;
    case 'line': case 'straightConnector1': case 'bentConnector3': g.moveTo(x, y); g.lineTo(x + w, y + h); return false;
    default: g.rect(x, y, w, h);
  }
  return true;
}

async function fillStyle(ctx, g, fillParent, box, part) {
  const solid = kid(fillParent, 'solidFill');
  if (solid) return css(colorOf(ctx, solid));
  const grad = kid(fillParent, 'gradFill');
  if (grad) {
    const stops = kids(kid(grad, 'gsLst'), 'gs').map((s) => [num(attr(s, 'pos')) / 100000, css(colorOf(ctx, s))]).filter(([, c]) => c);
    if (!stops.length) return null;
    const ang = (num(attr(kid(grad, 'lin'), 'ang'), 5400000) / 60000) * (Math.PI / 180);
    const cx = box.x + box.w / 2;
    const cy = box.y + box.h / 2;
    const r = (Math.abs(box.w * Math.cos(ang)) + Math.abs(box.h * Math.sin(ang))) / 2;
    const lg = g.createLinearGradient(cx - Math.cos(ang) * r, cy - Math.sin(ang) * r, cx + Math.cos(ang) * r, cy + Math.sin(ang) * r);
    for (const [pos, c] of stops) lg.addColorStop(Math.max(0, Math.min(1, pos)), c);
    return lg;
  }
  const blip = path(fillParent, 'blipFill', 'blip');
  if (blip) {
    const rid = blip.getAttribute('r:embed');
    const img = rid ? await ctx.deck.image(part, rid) : null;
    if (img) return { image: img };
  }
  return null;
}

async function drawBackground(ctx, g, W, H) {
  for (const level of [ctx.slide, ctx.layout, ctx.master]) {
    if (!level || !level.doc) continue;
    const bg = path(level.doc.documentElement, 'cSld', 'bg');
    if (!bg) continue;
    const box = { x: 0, y: 0, w: W, h: H };
    const bgPr = kid(bg, 'bgPr');
    if (bgPr) {
      const f = await fillStyle(ctx, g, bgPr, box, level.part);
      if (f && f.image) { drawImageCover(g, f.image, box, null); return; }
      if (f) { g.fillStyle = f; g.fillRect(0, 0, W, H); return; }
    }
    const ref = kid(bg, 'bgRef');
    if (ref) {
      const c = css(colorOf(ctx, ref));
      if (c) { g.fillStyle = c; g.fillRect(0, 0, W, H); return; }
    }
  }
  const bg1 = ctx.theme.colors[ctx.clrMap.bg1 || 'lt1'];
  g.fillStyle = bg1 ? `#${bg1}` : '#fff';
  g.fillRect(0, 0, W, H);
}

function drawImageCover(g, img, box, srcRect) {
  let sx = 0; let sy = 0; let sw = img.width; let sh = img.height;
  if (srcRect) {
    const l = num(attr(srcRect, 'l')) / 100000; const t = num(attr(srcRect, 't')) / 100000;
    const r = num(attr(srcRect, 'r')) / 100000; const b = num(attr(srcRect, 'b')) / 100000;
    sx = img.width * l; sy = img.height * t;
    sw = img.width * (1 - l - r); sh = img.height * (1 - t - b);
  }
  if (sw > 0 && sh > 0) g.drawImage(img, sx, sy, sw, sh, box.x, box.y, box.w, box.h);
}

// ---------------------------------------------------------------- text

const STYLE_FOR = { title: 'titleStyle', ctrTitle: 'titleStyle', body: 'bodyStyle', subTitle: 'bodyStyle', obj: 'bodyStyle' };

// Ordered list (most specific first) of lstStyle-like nodes to read a level's
// paragraph properties from.
function styleChain(ctx, sp, chainShapes) {
  const ph = phOf(sp);
  const lists = [];
  const own = path(sp, 'txBody', 'lstStyle');
  if (own) lists.push(own);
  for (const s of chainShapes) { const l = path(s, 'txBody', 'lstStyle'); if (l) lists.push(l); }
  if (ph && ctx.master) {
    const st = path(ctx.master.doc.documentElement, 'txStyles', STYLE_FOR[ph.type] || 'otherStyle');
    if (st) lists.push(st);
  } else if (ctx.master) {
    const st = path(ctx.master.doc.documentElement, 'txStyles', 'otherStyle');
    if (st) lists.push(st);
  }
  return lists;
}

function levelProps(lists, lvl) {
  return lists.map((l) => kid(l, `lvl${lvl + 1}pPr`)).filter(Boolean);
}

function pick(nodes, fn) {
  for (const n of nodes) { const v = fn(n); if (v != null) return v; }
  return null;
}

function bodyPrOf(sp, chainShapes) {
  const list = [path(sp, 'txBody', 'bodyPr'), ...chainShapes.map((s) => path(s, 'txBody', 'bodyPr'))].filter(Boolean);
  const get = (name) => pick(list, (b) => attr(b, name));
  const autofit = pick(list, (b) => kid(b, 'normAutofit'));
  return {
    anchor: get('anchor') || 't',
    wrap: get('wrap') !== 'none',
    l: num(get('lIns'), 91440), r: num(get('rIns'), 91440), t: num(get('tIns'), 45720), b: num(get('bIns'), 45720),
    fontScale: autofit ? num(attr(autofit, 'fontScale'), 100000) / 100000 : 1,
    lnReduce: autofit ? num(attr(autofit, 'lnSpcReduction'), 0) / 100000 : 0,
    shrink: !!autofit,
    vert: get('vert'),
  };
}

function runFont(ctx, rPrs, scale, fontScale, isTitle) {
  const sz = pick(rPrs, (r) => attr(r, 'sz'));
  const pt = (sz ? num(sz) / 100 : 18) * fontScale;
  const bold = pick(rPrs, (r) => attr(r, 'b')) === '1';
  const italic = pick(rPrs, (r) => attr(r, 'i')) === '1';
  let face = pick(rPrs, (r) => attr(kid(r, 'latin'), 'typeface')) || (isTitle ? '+mj-lt' : '+mn-lt');
  const ea = pick(rPrs, (r) => attr(kid(r, 'cs'), 'typeface'));
  if (face === '+mj-lt') face = ctx.theme.fonts.major;
  else if (face === '+mn-lt') face = ctx.theme.fonts.minor;
  const px = pt * EMU_PER_PT * scale;
  const fam = [face, ea && !ea.startsWith('+') ? ea : null].filter(Boolean).map((f) => `"${f}"`).join(', ');
  return { px, font: `${italic ? 'italic ' : ''}${bold ? '700 ' : ''}${px}px ${fam}, ${FALLBACK_FONTS}` };
}

function layoutText(ctx, g, sp, chainShapes, box, scale, fontScale, styleColor) {
  const txBody = kid(sp, 'txBody');
  const ph = phOf(sp);
  const isTitle = ph && (ph.type === 'title' || ph.type === 'ctrTitle');
  const lists = styleChain(ctx, sp, chainShapes);
  const bp = bodyPrOf(sp, chainShapes);
  const innerW = Math.max(1, box.w - (bp.l + bp.r) * scale);
  const lines = [];
  let first = true;
  for (const p of kids(txBody, 'p')) {
    const pPr = kid(p, 'pPr');
    const lvl = num(attr(pPr, 'lvl'), 0);
    const lp = levelProps(lists, lvl);
    const pChain = [pPr, ...lp].filter(Boolean);
    const algn = pick(pChain, (n) => attr(n, 'algn')) || 'l';
    const marL = num(pick(pChain, (n) => attr(n, 'marL')), 0) * scale;
    const indent = num(pick(pChain, (n) => attr(n, 'indent')), 0) * scale;
    const lnSpcPct = pick(pChain, (n) => attr(path(n, 'lnSpc', 'spcPct'), 'val'));
    const lnSpc = (lnSpcPct ? num(lnSpcPct) / 100000 : 1) * (1 - bp.lnReduce);
    const spcBef = num(pick(pChain, (n) => attr(path(n, 'spcBef', 'spcPts'), 'val')), 0) / 100;
    const buNode = pick(pChain, (n) => kid(n, 'buNone') || kid(n, 'buChar') || kid(n, 'buAutoNum'));
    const defR = lp.map((n) => kid(n, 'defRPr')).filter(Boolean);
    const endR = kid(p, 'endParaRPr');
    // Runs, with their fonts and colours.
    const runs = [];
    for (const r of p.children) {
      if (r.localName === 'br') { runs.push({ br: true }); continue; }
      if (r.localName !== 'r' && r.localName !== 'fld') continue;
      const rPr = kid(r, 'rPr');
      const rPrs = [rPr, ...defR].filter(Boolean);
      const f = runFont(ctx, rPrs, scale, fontScale, isTitle);
      let text = kid(r, 't') ? kid(r, 't').textContent : '';
      const cap = pick(rPrs, (n) => attr(n, 'cap'));
      if (cap === 'all') text = text.toUpperCase();
      // A shape's own style colour beats the master's general text colour.
      const own = css(colorOf(ctx, kid(rPr, 'solidFill')));
      const color = own || (!ph && styleColor) || css(pick(rPrs, (n) => colorOf(ctx, kid(n, 'solidFill'))));
      runs.push({ text, ...f, color, underline: pick(rPrs, (n) => attr(n, 'u')) === 'sng' });
    }
    const baseFont = runFont(ctx, [endR, ...defR].filter(Boolean), scale, fontScale, isTitle);
    const hasText = runs.some((r) => r.text && r.text.trim());
    let bullet = null;
    if (buNode && buNode.localName === 'buChar' && hasText) bullet = attr(buNode, 'char') || '•';
    else if (buNode && buNode.localName === 'buAutoNum' && hasText) bullet = '•';
    // Break runs into words and wrap them.
    const lineH = (px) => px * 1.2 * lnSpc;
    let cur = { segs: [], w: 0, h: baseFont.px, algn, x0: marL, bullet: bullet ? { ch: bullet, x: marL + indent, font: (runs.find((r) => r.font) || baseFont).font } : null, spcBef: first ? 0 : spcBef * EMU_PER_PT * scale };
    first = false;
    const avail = () => innerW - cur.x0;
    const push = () => { lines.push(cur); cur = { segs: [], w: 0, h: baseFont.px, algn, x0: marL, bullet: null, spcBef: 0 }; };
    for (const run of runs) {
      if (run.br) { push(); continue; }
      g.font = run.font;
      const pieces = run.text.split(/(\s+)/).filter((s) => s.length);
      for (const piece of pieces) {
        const w = g.measureText(piece).width;
        if (bp.wrap && cur.w + w > avail() && cur.segs.length && piece.trim()) push();
        if (!cur.segs.length && !piece.trim()) continue;
        // A single word wider than the box is split by characters.
        if (bp.wrap && w > avail() && piece.trim()) {
          let chunk = '';
          for (const ch of piece) {
            if (g.measureText(chunk + ch).width > avail() && chunk) {
              cur.segs.push({ text: chunk, font: run.font, color: run.color, w: g.measureText(chunk).width, underline: run.underline });
              cur.w += g.measureText(chunk).width;
              cur.h = Math.max(cur.h, run.px);
              push();
              chunk = '';
            }
            chunk += ch;
          }
          if (chunk) { const cw = g.measureText(chunk).width; cur.segs.push({ text: chunk, font: run.font, color: run.color, w: cw, underline: run.underline }); cur.w += cw; cur.h = Math.max(cur.h, run.px); }
          continue;
        }
        cur.segs.push({ text: piece, font: run.font, color: run.color, w, underline: run.underline });
        cur.w += w;
        cur.h = Math.max(cur.h, run.px);
      }
    }
    push();
    for (const l of lines) if (l.lh == null) l.lh = lineH(l.h);
  }
  // Trailing spaces don't count for alignment.
  for (const l of lines) {
    while (l.segs.length && !l.segs[l.segs.length - 1].text.trim()) l.w -= l.segs.pop().w;
  }
  const total = lines.reduce((s, l) => s + l.lh + l.spcBef, 0);
  return { lines, total, bp, innerW };
}

function defaultTextColor(ctx, sp) {
  const ph = phOf(sp);
  if (ctx.master) {
    const st = path(ctx.master.doc.documentElement, 'txStyles', ph ? (STYLE_FOR[ph.type] || 'otherStyle') : 'otherStyle');
    const c = colorOf(ctx, path(st, 'lvl1pPr', 'defRPr', 'solidFill'));
    if (c) return css(c);
  }
  const tx1 = ctx.theme.colors[ctx.clrMap.tx1 || 'dk1'];
  return tx1 ? `#${tx1}` : '#000';
}

function drawText(ctx, g, sp, chainShapes, box, scale, styleColor) {
  const txBody = kid(sp, 'txBody');
  if (!txBody) return;
  const bp0 = bodyPrOf(sp, chainShapes);
  if (bp0.vert && bp0.vert !== 'horz') return;
  let fontScale = bp0.fontScale;
  let laid = layoutText(ctx, g, sp, chainShapes, box, scale, fontScale, styleColor);
  const innerH = box.h - (laid.bp.t + laid.bp.b) * scale;
  // "Shrink text on overflow": keep shrinking until it fits.
  if (laid.bp.shrink) {
    let guard = 0;
    while (laid.total > innerH && guard++ < 12) {
      fontScale *= 0.9;
      laid = layoutText(ctx, g, sp, chainShapes, box, scale, fontScale, styleColor);
    }
  }
  const { lines, total, bp, innerW } = laid;
  const fallbackColor = styleColor || defaultTextColor(ctx, sp);
  let y = box.y + bp.t * scale;
  if (bp.anchor === 'ctr') y += (innerH - total) / 2;
  else if (bp.anchor === 'b') y += innerH - total;
  const left = box.x + bp.l * scale;
  g.textBaseline = 'alphabetic';
  for (const l of lines) {
    y += l.spcBef;
    const base = y + l.lh * 0.8;
    let x = left + l.x0;
    const room = innerW - l.x0;
    if (l.algn === 'ctr') x += (room - l.w) / 2;
    else if (l.algn === 'r') x += room - l.w;
    if (l.bullet) {
      g.font = l.bullet.font;
      g.fillStyle = (l.segs[0] && l.segs[0].color) || fallbackColor;
      g.fillText(l.bullet.ch, left + l.bullet.x, base);
    }
    for (const s of l.segs) {
      g.font = s.font;
      g.fillStyle = s.color || fallbackColor;
      g.fillText(s.text, x, base);
      if (s.underline) g.fillRect(x, base + 2, s.w, Math.max(1, l.h / 18));
      x += s.w;
    }
    y += l.lh;
  }
}

// ---------------------------------------------------------------- shapes

async function drawShapeTree(ctx, g, tree, level, scale, map) {
  for (const node of tree ? tree.children : []) {
    try {
      await drawNode(ctx, g, node, level, scale, map);
    } catch (err) {
      console.warn('Skipped a shape', err);
      ctx.deck.skipped.other++;
    }
  }
}

async function drawNode(ctx, g, node, level, scale, map) {
  const name = node.localName;
  const part = (level === 'slide' ? ctx.slide : level === 'layout' ? ctx.layout : ctx.master).part;
  const ph = phOf(node);
  // On layouts and masters, placeholders are only templates.
  if (ph && level !== 'slide') return;
  if (ph && level === 'slide' && ['dt', 'ftr', 'sldNum'].includes(ph.type) && !hasText(node)) return;
  const chain = ph ? inherited(ctx, node, level) : [];
  const xf = xfrmOf(node) || chain.map(xfrmOf).find(Boolean);

  if (name === 'grpSp') {
    if (!xf) return drawShapeTree(ctx, g, node, level, scale, map);
    const chOff = xf.chOff; const chExt = xf.chExt;
    const ox = num(attr(chOff, 'x')); const oy = num(attr(chOff, 'y'));
    const sx = chExt && num(attr(chExt, 'cx')) ? xf.w / num(attr(chExt, 'cx')) : 1;
    const sy = chExt && num(attr(chExt, 'cy')) ? xf.h / num(attr(chExt, 'cy')) : 1;
    const inner = (b) => map({ ...b, x: xf.x + (b.x - ox) * sx, y: xf.y + (b.y - oy) * sy, w: b.w * sx, h: b.h * sy });
    return drawShapeTree(ctx, g, node, level, scale, inner);
  }
  if (name === 'graphicFrame') {
    const uri = attr(path(node, 'graphic', 'graphicData'), 'uri') || '';
    if (uri.includes('chart')) ctx.deck.skipped.chart++;
    else if (uri.includes('diagram')) ctx.deck.skipped.smartart++;
    else if (uri.includes('table')) ctx.deck.skipped.table++;
    else ctx.deck.skipped.other++;
    return;
  }
  if (name === 'AlternateContent') {
    const fallback = kid(node, 'Fallback');
    if (fallback) return drawShapeTree(ctx, g, fallback, level, scale, map);
    return;
  }
  if (!xf || !['sp', 'pic', 'cxnSp'].includes(name)) return;
  const box = map({ x: xf.x, y: xf.y, w: xf.w, h: xf.h });
  const pbox = { x: box.x * scale, y: box.y * scale, w: box.w * scale, h: box.h * scale, rot: xf.rot, flipH: xf.flipH, flipV: xf.flipV };
  const spPr = kid(node, 'spPr');
  const style = kid(node, 'style');

  if (name === 'pic') {
    if (path(node, 'nvPicPr', 'nvPr', 'videoFile') || path(node, 'nvPicPr', 'nvPr', 'audioFile')) ctx.deck.skipped.video++;
    const blipFill = kid(node, 'blipFill');
    const blip = kid(blipFill, 'blip');
    const rid = blip && blip.getAttribute('r:embed');
    const img = rid ? await ctx.deck.image(part, rid) : null;
    if (!img) return;
    withShapeTransform(g, pbox, () => {
      g.save();
      if (geometryPath(g, spPr, pbox, scale) && attr(path(spPr, 'prstGeom'), 'prst') && attr(path(spPr, 'prstGeom'), 'prst') !== 'rect') g.clip();
      const alpha = path(blip, 'alphaModFix');
      if (alpha) g.globalAlpha = num(attr(alpha, 'amt'), 100000) / 100000;
      drawImageCover(g, img, pbox, kid(blipFill, 'srcRect'));
      g.restore();
    });
    return;
  }

  // Fill and outline.
  let fill = null;
  if (spPr && kid(spPr, 'noFill')) fill = null;
  else if (spPr && (kid(spPr, 'solidFill') || kid(spPr, 'gradFill') || kid(spPr, 'blipFill'))) fill = await fillStyle(ctx, g, spPr, pbox, part);
  else if (style && num(attr(kid(style, 'fillRef'), 'idx')) > 0 && name !== 'cxnSp') fill = css(colorOf(ctx, kid(style, 'fillRef')));
  else {
    for (const s of chain) {
      const sp2 = kid(s, 'spPr');
      if (sp2 && (kid(sp2, 'solidFill') || kid(sp2, 'gradFill'))) { fill = await fillStyle(ctx, g, sp2, pbox, part); break; }
    }
  }
  const ln = kid(spPr, 'ln');
  let stroke = null;
  let strokeW = 0;
  if (ln && !kid(ln, 'noFill')) {
    stroke = css(colorOf(ctx, kid(ln, 'solidFill')));
    strokeW = num(attr(ln, 'w'), 12700) * scale;
  }
  if (!stroke && !(ln && kid(ln, 'noFill')) && style && num(attr(kid(style, 'lnRef'), 'idx')) > 0) {
    stroke = css(colorOf(ctx, kid(style, 'lnRef')));
    strokeW = 12700 * scale;
  }
  withShapeTransform(g, pbox, () => {
    const closed = geometryPath(g, spPr, pbox, scale);
    if (fill && closed) {
      if (fill.image) { g.save(); g.clip(); drawImageCover(g, fill.image, pbox, null); g.restore(); }
      else { g.fillStyle = fill; g.fill(); }
    }
    if (stroke && strokeW) { g.strokeStyle = stroke; g.lineWidth = Math.max(1, strokeW); g.stroke(); }
  });
  if (name === 'sp') {
    const fontRef = style && kid(style, 'fontRef');
    const styleColor = fontRef ? css(colorOf(ctx, fontRef)) : null;
    withShapeTransform(g, { ...pbox, flipH: false, flipV: false }, () => drawText(ctx, g, node, chain, pbox, scale, styleColor));
  }
}

function hasText(node) {
  return [...node.getElementsByTagNameNS('*', 't')].some((t) => t.textContent.trim());
}

// ---------------------------------------------------------------- public

// Returns { slides: [{ canvas, name }], notes: [text] }
export async function renderPptx(file, onProgress) {
  const zip = await openZip(await file.arrayBuffer());
  const deck = new Deck(zip);
  await deck.load();
  if (!deck.slides.length) throw new Error('this PowerPoint file has no slides');
  const W = OUT_W;
  const H = Math.round((OUT_W * deck.cy) / deck.cx);
  const scale = W / deck.cx;
  const out = [];
  for (let i = 0; i < deck.slides.length; i++) {
    onProgress && onProgress(i + 1, deck.slides.length);
    const ctx = await slideContext(deck, deck.slides[i]);
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const g = canvas.getContext('2d');
    await drawBackground(ctx, g, W, H);
    const id = (b) => b;
    const showMaster = !ctx.layout || attr(ctx.layout.doc.documentElement, 'showMasterSp') !== '0';
    const slideShowsMaster = attr(ctx.slide.doc.documentElement, 'showMasterSp') !== '0';
    if (ctx.master && showMaster && slideShowsMaster) await drawShapeTree(ctx, g, path(ctx.master.doc.documentElement, 'cSld', 'spTree'), 'master', scale, id);
    if (ctx.layout && slideShowsMaster) await drawShapeTree(ctx, g, path(ctx.layout.doc.documentElement, 'cSld', 'spTree'), 'layout', scale, id);
    await drawShapeTree(ctx, g, path(ctx.slide.doc.documentElement, 'cSld', 'spTree'), 'slide', scale, id);
    out.push({ canvas });
  }
  const s = deck.skipped;
  const left = [];
  if (s.chart) left.push(`${s.chart} chart${s.chart > 1 ? 's' : ''}`);
  if (s.smartart) left.push(`${s.smartart} SmartArt graphic${s.smartart > 1 ? 's' : ''}`);
  if (s.table) left.push(`${s.table} table${s.table > 1 ? 's' : ''}`);
  if (s.video) left.push(`${s.video} video or sound clip${s.video > 1 ? 's' : ''} (only its still picture came in)`);
  if (s.other) left.push(`${s.other} other item${s.other > 1 ? 's' : ''}`);
  return { slides: out, skipped: left };
}
