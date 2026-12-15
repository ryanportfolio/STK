// Runs the scene on the page: where the sheets sit, what the scroll position
// means for light and ink, the lamp, frame pacing, pause and reduced motion.
//
// The page always scrolls natively, so find-in-page, anchors, focus and
// reload behave as in any document. Two modes:
// "full" (wide window, mouse): the canvas fills the window behind the
//   content and redraws the desk, the blind headings and the debossed panels
//   at their DOM positions for the current scroll position. Wheel input is
//   eased by a spring that sets the real scroll position from the same frame
//   that draws, so relief and inked text move together.
// "lite" (narrow or touch): the live canvas sits in the sticky sheet band.
//   Paper grain, blind headings and panels are stills, drawn once by the same
//   shader under a fixed lamp and placed in the document.
import {
  createScene, inkPlan, packRelief, sheetLayout, deskPeriod, buildPaper, GUTTER, LINE_PITCH,
} from './scene.js';

// Display type is DOM text. Its ink gets the paper's tooth from a small tile:
// ink colour, thinned where fibres stand proud (same rule as the sheet shader).
function inkTexture() {
  const size = 256;
  const paper = buildPaper(size, 7);
  const tile = document.createElement('canvas');
  tile.width = tile.height = size;
  const g = tile.getContext('2d');
  const image = g.createImageData(size, size);
  for (let i = 0; i < size * size; i++) {
    // The slope channel, not the height: fine tooth only, no broad bands.
    const tooth = (paper[i * 4] - 127.5) / 127.5;
    const t = Math.min(1, Math.max(0, (tooth - 0.16) / 0.4));
    image.data.set([25, 23, 21, 255 * (1 - 0.5 * t * t * (3 - 2 * t))], i * 4);
  }
  g.putImageData(image, 0, 0);
  document.documentElement.style.setProperty('--ink-tex', `url(${tile.toDataURL('image/png')})`);
  document.documentElement.classList.add('ink-tex');
}

const root = document.documentElement;
const $ = (selector, from = document) => from.querySelector(selector);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const mix = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, v) => {
  if (a === b) return v >= b ? 1 : 0;
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

// Overdamped spring (stiffness 55, damping 15, mass 0.27), solved exactly so a
// long frame is safe. No overshoot.
const SPRING_A = 15 / 0.27;
const SPRING_B = 55 / 0.27;
const SPREAD = Math.sqrt(SPRING_A * SPRING_A / 4 - SPRING_B);
const SLOW = -SPRING_A / 2 + SPREAD;
const FAST = -SPRING_A / 2 - SPREAD;
function advance(x, v, dt) {
  const cFast = (v - SLOW * x) / (FAST - SLOW);
  const cSlow = x - cFast;
  const eSlow = Math.exp(SLOW * dt);
  const eFast = Math.exp(FAST * dt);
  return [cSlow * eSlow + cFast * eFast, SLOW * cSlow * eSlow + FAST * cFast * eFast];
}

const QUALITY = [1, 0.85, 0.7, 0.55];
const MAX_LABELS = 10;
const MAX_PANELS = 8;
const GAP = 6; // between sheets when they lie together, in character widths

// Set by start(): turns a half-started scene off again (app.js calls it when
// start() rejects, so the page falls back to its plain state).
let stop = null;
export function abort() {
  if (stop) stop();
}

export async function start(gain) {
  const canvas = $('[data-scene]');
  const slot = $('[data-sheet-slot]');
  const story = $('[data-story]');
  const layer = $('[data-scroll-layer]');
  const skip = $('.skip');
  const pauseButton = $('[data-scene-pause]');
  if (!canvas || !slot || !story || !layer) return;
  const scene = createScene(canvas);
  if (!scene) {
    root.dataset.sceneState = 'off';
    return;
  }

  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  // The same breakpoint as the two-column layout in styles.css, and nothing
  // else: a wide touch screen gets the wide layout, so it gets full mode.
  const roomy = matchMedia('(min-width: 1000px)');
  const S = {
    mode: '', state: 'off', live: false, raf: 0, frame: 0, stride: 1, base: 16.67,
    lastRaf: 0, lastStep: 0, lastDraw: 0, time: 0,
    y: 0, vel: 0, target: 0, gliding: false, lastSet: 0, shown: -1,
    stale: true, dirty: true, slotSeen: true,
    light: null, pointer: { x: 0, y: 0, at: -1e9 },
    q: 0, lastQ: 0, upWait: 8000, raisedAt: -1e9,
    geo: null, layout: null, plan: null, lines: 0, rule: -1, strikeLine: -1,
    reliefKey: '', reliefBuild: 0, labelBoxes: null, reliefReady: null,
    stillKey: '', stillTimer: 0, gaugeText: '', view: null, goal: [0, 0, 0], tagW: {},
  };
  stop = halt;
  const deltas = [];
  const drawDeltas = [];
  window.__sceneFrames = 0;

  canvas.addEventListener('webglcontextlost', event => {
    event.preventDefault();
    halt();
  });

  // Display rate first, so the very first drawn frames are already paced.
  S.raf = requestAnimationFrame(tick);

  const text = url => fetch(url).then(response => {
    if (!response.ok) throw new Error(`${url}: ${response.status}`);
    return response.text();
  });
  const [source, sheetText] = await Promise.all([
    text('scene.js'),
    text('sheet.json'),
    document.fonts.load('500 40px "IBM Plex Mono"'),
    document.fonts.load('600 60px "Newsreader"'),
    document.fonts.load('700 60px "Newsreader"'),
  ]).catch(error => {
    // No sheet, no scene: stop the frame loop that is already running.
    halt();
    throw error;
  });
  const sheet = JSON.parse(sheetText.replace(/^﻿/, ''));
  while (!scene.ready()) {
    if (S.dead) throw new Error('scene context lost');
    await new Promise(resolve => setTimeout(resolve, 16));
  }

  const lines = source.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const marks = (sheet.outline || [])
    .filter(entry => (lines[entry.line - 1] || '').startsWith(entry.text))
    .map(entry => ({ line: entry.line, end: GUTTER + entry.text.length }));
  // The textures take a few hundred ms of script between them. Build them in
  // separate tasks so scrolling and input are never held for long.
  const breathe = () => new Promise(resolve => setTimeout(resolve, 0));
  scene.setGlyphs('"IBM Plex Mono", ui-monospace, Consolas, monospace');
  await breathe();
  scene.setPaper();
  await breathe();
  scene.setSheet(lines);
  S.lines = lines.length;

  // The line where the first 16 KiB of the file end.
  const encoder = new TextEncoder();
  let bytes = 0;
  for (let i = 0; i < lines.length && S.rule < 0; i++) {
    bytes += encoder.encode(lines[i]).length + 1;
    if (bytes > 16384) S.rule = i - 1;
  }
  // The second-strike tag sits on an outline line a little way down the sheet.
  const struck = marks.map(mark => mark.line - 1).filter(index => index >= 10 && index < 40);
  S.strikeLine = struck.length ? struck[0] : -1;

  const setPlan = keptOut => {
    S.plan = inkPlan(marks, lines.length, 1 - clamp(keptOut, 0, 1), 30);
    scene.setPlan(S.plan);
    S.dirty = true;
  };
  setPlan(gain.keptOut);
  gain.ready.then(setPlan);

  // ---- mode ----
  function setMode() {
    if (S.dead) return;
    const mode = roomy.matches ? 'full' : 'lite';
    if (mode === S.mode) return;
    S.mode = mode;
    root.classList.toggle('scene-full', mode === 'full');
    root.classList.toggle('scene-lite', mode === 'lite');
    if (mode === 'full') {
      document.body.prepend(canvas);
      clearStills();
    } else {
      slot.prepend(canvas);
    }
    // The pause control stays with the scene, and early in the tab order.
    if (pauseButton) {
      if (mode === 'full' && skip) skip.after(pauseButton);
      else slot.append(pauseButton);
    }
    S.gliding = false;
    S.shown = -1;
    S.stale = true;
  }

  // ---- geometry: read on resize only, never per frame ----
  function measure() {
    S.stale = false;
    const full = S.mode === 'full';
    const sy = window.scrollY;
    const box = element => {
      const r = element.getBoundingClientRect();
      return { x: r.left, y: r.top + sy, w: r.width, h: r.height };
    };
    const section = name => box($(`[data-section="${name}"]`));
    const storyBox = box(story);
    const slotRect = slot.getBoundingClientRect();
    const geo = {
      pinned: getComputedStyle(slot).position === 'sticky',
      vw: root.clientWidth, vh: window.innerHeight, story: storyBox,
      // The slot is sticky: its place in the document is the top of the story.
      slot: { x: slotRect.left, y: storyBox.y, w: slotRect.width, h: slotRect.height },
      outline: section('outline'), back: section('read-back'), limits: section('limits'),
      short: box($('[data-limit="short"]')), labels: [], panels: [],
      max: Math.max(0, root.scrollHeight - window.innerHeight),
    };
    geo.cw = full ? geo.vw : geo.slot.w;
    geo.ch = full ? geo.vh : geo.slot.h;
    for (const element of document.querySelectorAll('[data-emboss]')) {
      const b = box(element);
      if (!b.w || !b.h) continue;
      const size = parseFloat(getComputedStyle(element).fontSize);
      geo.labels.push({ element, ...b, pad: Math.max(8, size * 0.26), size });
    }
    const old = S.geo ? S.geo.panels : [];
    for (const element of document.querySelectorAll('[data-deboss]')) {
      const b = box(element);
      if (element.hidden || !b.w) continue;
      const before = old.find(panel => panel.element === element);
      const bed = element.dataset.deboss === 'bed';
      geo.panels.push({
        element, ...b, bed, pad: 6, ink: before ? before.ink : 0,
        depth: bed ? 1.5 : 2.6, bevel: bed ? 2.6 : 3.2,
      });
    }
    S.geo = geo;
    for (const tag of document.querySelectorAll('[data-callout]')) S.tagW[tag.dataset.callout] = tag.offsetWidth;
    S.tagW.pause = pauseButton ? pauseButton.offsetWidth : 0;
    fitLayout(geo.slot.w, geo.slot.h);
    const key = geo.labels.map(l => `${l.element.textContent}|${l.w}|${l.h}|${l.size}`).join(';');
    if (key !== S.reliefKey) {
      S.reliefKey = key;
      S.labelBoxes = null;
      S.reliefReady = buildRelief();
    } else if (S.labelBoxes) {
      geo.labels.forEach((label, i) => Object.assign(label, S.labelBoxes[i]));
      queueStills();
    }
    S.dirty = true;
  }

  // How many sheets the file is set on: the count that shows them largest
  // when they all lie in the slot together.
  function fitLayout(w, h) {
    let best = null;
    for (let pages = 1; pages <= 6; pages++) {
      const l = sheetLayout(S.lines, pages);
      l.spread = pages * l.width + (pages - 1) * GAP;
      l.whole = Math.min((0.9 * h) / l.height, (0.9 * w) / l.spread);
      if (!best || l.whole > best.whole * 1.03) best = l;
    }
    S.layout = best;
    scene.setLayout(best);
  }

  // The blind headings: the page's own DOM text, drawn once into a relief atlas
  // word by word at the positions the browser laid them out.
  async function buildRelief() {
    const build = ++S.reliefBuild;
    const labels = S.geo.labels;
    let k = Math.min(window.devicePixelRatio || 1, 2);
    const extent = scale => {
      let w = 1;
      let h = 0;
      for (const label of labels) {
        label.aw = Math.ceil((label.w + 2 * label.pad) * scale);
        label.ah = Math.ceil((label.h + 2 * label.pad) * scale);
        label.ay = h;
        w = Math.max(w, label.aw);
        h += label.ah;
      }
      return { w, h: Math.max(1, h) };
    };
    let size = extent(k);
    const fit = Math.min(1, 2048 / size.w, 4096 / size.h);
    if (fit < 1) {
      k *= fit;
      size = extent(k);
    }
    const sketch = document.createElement('canvas');
    sketch.width = size.w;
    sketch.height = size.h;
    const g = sketch.getContext('2d', { willReadFrequently: true });
    g.textBaseline = 'alphabetic';
    const range = document.createRange();
    for (const label of labels) {
      const element = label.element;
      const style = getComputedStyle(element);
      const probe = document.createElement('span');
      probe.style.cssText = 'display:inline-block;width:0;height:0';
      element.prepend(probe);
      const outer = element.getBoundingClientRect();
      const baseline = probe.getBoundingClientRect().bottom - outer.top;
      probe.remove();
      // Set at the DOM's own size and scaled by the transform, so the variable
      // font picks the same optical size, and the same widths, as the page.
      g.setTransform(k, 0, 0, k, 0, label.ay);
      g.font = `${style.fontStyle} ${style.fontWeight} ${label.size}px ${style.fontFamily}`;
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let first = null;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        for (const word of node.data.matchAll(/\S+/g)) {
          range.setStart(node, word.index);
          range.setEnd(node, word.index + word[0].length);
          const r = range.getClientRects()[0];
          if (!r) continue;
          if (first === null) first = r.top;
          const x = r.left - outer.left + label.pad;
          const y = baseline + r.top - first + label.pad;
          g.fillText(word[0], x, y);
        }
      }
    }
    g.setTransform(1, 0, 0, 1, 0, 0);
    // Unwritten texels must read as level paper (slope bytes at mid-scale), or a
    // neighbour's empty margin bleeds in as a faint ridge along a label's edge.
    const data = new Uint8Array(size.w * size.h * 4);
    for (let i = 2; i < data.length; i += 4) data[i] = data[i + 1] = 127;
    // Soften and take slopes one label at a time, with a pause between. Big
    // letters get a wider shoulder, so their shadow does not break into spikes.
    for (const label of labels) {
      const blur = clamp(Math.round((k * label.size) / 110), 1, 6);
      const pixels = g.getImageData(0, label.ay, label.aw, label.ah).data;
      const alpha = new Float32Array(label.aw * label.ah);
      for (let i = 0; i < alpha.length; i++) alpha[i] = pixels[i * 4 + 3] / 255;
      const packed = packRelief(alpha, label.aw, label.ah, blur, 0);
      for (let row = 0; row < label.ah; row++) {
        data.set(
          packed.subarray(row * label.aw * 4, (row + 1) * label.aw * 4),
          (label.ay + row) * size.w * 4,
        );
      }
      await new Promise(resolve => setTimeout(resolve, 0));
      if (build !== S.reliefBuild) return;
    }
    scene.setRelief(data, size.w, size.h);
    S.labelBoxes = labels.map(label => (
      { aw: label.aw, ah: label.ah, ay: label.ay, uv: [0, label.ay / size.h, label.aw / size.w, label.ah / size.h] }
    ));
    S.geo.labels.forEach((label, i) => Object.assign(label, S.labelBoxes[i] || {}));
    S.dirty = true;
    queueStills();
  }

  // ---- stills: the paper ground in both modes; in lite mode also the
  // headings and panels. The ground is the page's own background, so a strip
  // the canvas has not reached yet during a fast scroll is still paper. ----
  function queueStills() {
    if (S.dead || !S.labelBoxes) return;
    const g = S.geo;
    const items = S.mode === 'lite' ? [...g.labels, ...g.panels] : [];
    const key = [S.mode, window.devicePixelRatio, ...items]
      .map(item => (item.element ? [item.x, item.y, item.w, item.h].map(Math.round).join(',') : item)).join(';');
    if (key === S.stillKey) return;
    S.stillKey = key;
    clearTimeout(S.stillTimer);
    S.stillTimer = setTimeout(renderStills, 0);
  }

  function renderStills() {
    if (S.dead || !S.labelBoxes) return;
    const lite = S.mode === 'lite';
    const g = S.geo;
    const px = Math.min(window.devicePixelRatio || 1, 2);
    const period = deskPeriod(px);
    const keep = [canvas.width, canvas.height];
    // One fixed lamp, far up and to the left: the same raking angle everywhere,
    // so the grain tiles and every still sits in it without a seam.
    const state = {
      px, tooth: 1, light: [-7e5, -7e5, 0], flat: 0, gap: 0,
      sheet: { x: 0, y: 0, scale: 10, turn: 0, on: -1 }, // -1: no sheet, no lamp pool
      ink: 0, span: S.plan.span, strike: 0, rule: -1, ruleShown: 0,
      grain: [0, 0], nLab: 0, nPan: 0, lab: labBuf, labUV: labUVBuf, pan: panBuf, panP: panPBuf,
    };
    const shoot = (w, h) => {
      canvas.width = w;
      canvas.height = h;
      scene.draw(state);
    };
    shoot(period, period);
    root.style.setProperty('--grain', `url(${canvas.toDataURL('image/png')})`);
    root.style.setProperty('--grain-size', `${period / px}px ${period / px}px`);
    for (const item of lite ? [...g.labels, ...g.panels] : []) {
      const x0 = Math.round((item.x - item.pad) * px);
      const y0 = Math.round((item.y - item.pad) * px);
      const w = Math.ceil((item.w + 2 * item.pad) * px);
      const h = Math.ceil((item.h + 2 * item.pad) * px);
      state.grain = [x0 % period, y0 % period];
      state.nLab = 0;
      state.nPan = 0;
      if (item.uv) {
        state.nLab = 1;
        labBuf.set([(item.x - item.pad) * px - x0, (item.y - item.pad) * px - y0, (item.w + 2 * item.pad) * px, (item.h + 2 * item.pad) * px]);
        labUVBuf.set(item.uv);
      } else if (item.depth) {
        state.nPan = 1;
        panBuf.set([item.x * px - x0, item.y * px - y0, item.w * px, item.h * px]);
        panPBuf.set([0, item.depth * px, item.bevel * px, 0]);
      } else continue;
      shoot(w, h);
      const host = item.element;
      let still = host.querySelector(':scope > canvas.still');
      if (!still) {
        still = document.createElement('canvas');
        still.className = 'still';
        still.setAttribute('aria-hidden', 'true');
        host.prepend(still);
      }
      still.width = w;
      still.height = h;
      Object.assign(still.style, {
        left: `${x0 / px - item.x - host.clientLeft}px`, top: `${y0 / px - item.y - host.clientTop}px`,
        width: `${w / px}px`, height: `${h / px}px`,
      });
      still.getContext('2d').drawImage(canvas, 0, 0);
    }
    root.classList.toggle('stills', lite);
    [canvas.width, canvas.height] = keep;
    S.dirty = true;
    if (S.live) step(performance.now());
  }

  function clearStills() {
    clearTimeout(S.stillTimer);
    S.stillKey = '';
    root.classList.remove('stills');
  }

  // ---- the slot's place on screen for a scroll position ----
  function slotOnScreen(y) {
    const g = S.geo;
    if (S.mode !== 'full') return { x: 0, y: 0, w: g.cw, h: g.ch };
    const top = Math.min(Math.max(g.slot.y - y, 0), g.story.y + g.story.h - g.slot.h - y);
    return { x: g.slot.x, y: top, w: g.slot.w, h: g.slot.h };
  }

  function camera(y, box) {
    const g = S.geo;
    const L = S.layout;
    const vh = g.vh;
    const full = S.mode === 'full';
    // at(top, f): the scroll position that puts a section's top f of the way down
    // the part of the window where text shows (below the sheet band in lite mode).
    const band = full || !g.pinned ? 0 : Math.min(0.8, box.h / vh);
    const at = (top, f) => top - (band + f * (1 - band)) * vh;
    // The stops. Hero: the head of the first sheet, close. Outline: the lamp
    // goes overhead. Read-back: ink wicks, the view pulls back to every sheet.
    // Limits: those sheets leave upward and a fresh print of the same file
    // comes up, struck twice; then it too pulls back, for the threshold rule.
    const toFlat = smooth(at(g.outline.y, 0.9), at(g.outline.y, 0.25), y);
    const fromFlat = smooth(at(g.back.y, 0.75), at(g.back.y, 0.2), y);
    // Light and ink follow the scroll position. The three changes of view do
    // not: each has a stop, and crossing it plays the change over about a
    // second (step() eases S.view), so wherever the page comes to rest the
    // scene is in a finished state, with sheets on the desk.
    S.goal = [
      y >= at(g.back.y, -0.12) ? 1 : 0,
      y >= at(g.limits.y, 0.45) ? 1 : 0,
      y >= at(g.short.y, full ? 0.6 : 0.5) ? 1 : 0,
    ];
    if (!S.view) S.view = [...S.goal];
    const toWhole = smooth(0, 1, S.view[0]);
    const toSwap = smooth(0, 1, S.view[1]);
    const toShort = smooth(0, 1, S.view[2]);
    const fresh = toSwap >= 0.5;
    const lift = fresh ? (1 - smooth(0.5, 1, toSwap)) * 1.2 * box.h : -smooth(0, 0.5, toSwap) * 1.2 * box.h;

    // In the wide layout one whole sheet width fits the slot, with desk on both
    // sides. In the narrow band that would leave type too small to press, so the
    // band shows the head of the sheet closer and the sheet runs off its edge.
    const fits = full || box.w >= 600;
    const close = fits ? Math.min(12.5, (0.9 * box.w) / L.width) : clamp(box.w / 60, 6.4, 12.5);
    const fx = box.x + box.w / 2;
    const fy = box.y + box.h / 2;
    const left = fits ? box.x + (box.w - L.width * close) * 0.45 : box.x + box.w * 0.045;
    const top = box.y + (full ? 24 : 14);
    // Each view: the point of the sheets under the slot's centre, the scale, the
    // turn, and the gap between sheets (wide when close, so only one is in view).
    const head = [(fx - left) / close, (fy - top) / close, close, 0, (1.3 * box.w) / close];
    const all = [L.spread / 2, L.height / 2, L.whole, -0.014, GAP];
    // Pulling back: the first sheet goes to its place in the row, then the
    // others are dealt in beside it from the right.
    const t = fresh ? toShort : toWhole;
    const ta = smooth(0, 0.5, t);
    const v = [
      mix(head[0], all[0], ta), mix(head[1], all[1], ta),
      Math.exp(mix(Math.log(head[2]), Math.log(all[2]), ta)), mix(head[3], all[3], ta), 0,
    ];
    v[4] = mix((1.3 * box.w) / v[2], GAP, smooth(0.4, 0.9, t));
    const cos = Math.cos(v[3]);
    const sin = Math.sin(v[3]);
    const pitch = L.width + v[4];
    // A point on a sheet (page, x, y in character widths) to slot-relative css px.
    const place = (page, sx, sy) => {
      const dx = page * pitch + sx - v[0];
      const dy = sy - v[1];
      return [fx + v[2] * (dx * cos - dy * sin) - box.x, fy + v[2] * (dx * sin + dy * cos) - box.y + lift];
    };
    const origin = place(0, 0, 0);
    const lineAt = (index, sx) => place(Math.floor(index / L.rows), sx, L.marginY + ((index % L.rows) + 1) * LINE_PITCH);
    const inkFrom = at(g.back.y, 0.25);
    const inkTo = Math.max(at(g.limits.y, 1.3), inkFrom + 0.5 * vh);
    return {
      x: origin[0] + box.x, y: origin[1] + box.y, scale: v[2], turn: v[3], gap: v[4], close,
      flat: toFlat * (1 - fromFlat),
      ink: fresh ? 0 : clamp((y - inkFrom) / (inkTo - inkFrom), 0, 1),
      strike: fresh ? 1 : 0,
      struckIn: fresh ? smooth(0.8, 1, toSwap) * (1 - toShort) : 0,
      rule: fresh ? toShort : 0,
      // The reading hides while the view is changing: it shows with the picture.
      gauge: smooth(at(g.back.y, 0.6), at(g.back.y, 0.25), y) * (1 - smooth(0, 0.3, toSwap))
        * (1 - smooth(0.02, 0.2, S.view[0]) * (1 - smooth(0.8, 0.98, S.view[0]))),
      ruleAt: lineAt(S.rule, L.marginX + GUTTER),
      endAt: lineAt(S.lines - 1, L.marginX + GUTTER),
      // The tag: in the sheet's head margin when wide, under the struck line
      // in the narrow band.
      strikeY: S.strikeLine < 0 ? -1
        : full ? place(0, 0, 0.9)[1] : lineAt(S.strikeLine, 0)[1] + 0.9 * LINE_PITCH * v[2],
    };
  }

  // ---- lamp ----
  function lampTarget(now, box) {
    // With no pointer the lamp wanders an arc up and to the left of the sheet.
    // The arc stays with the window, so later sections are lit the same way.
    const t = S.time;
    const full = S.mode === 'full';
    const midY = full ? S.geo.vh / 2 : box.h / 2;
    const reach = 0.95 * Math.max(box.w, full ? S.geo.vh : box.h);
    const angle = -2.25 + 0.42 * Math.sin(t * 0.31) + 0.16 * Math.sin(t * 0.13 + 1.3)
      + 0.05 * Math.sin(t * 1.1);
    const drift = [
      box.x + box.w / 2 + reach * Math.cos(angle),
      midY + reach * 0.8 * Math.sin(angle),
    ];
    const held = 1 - smooth(7000, 9500, now - S.pointer.at);
    return [mix(drift[0], S.pointer.x, held), mix(drift[1], S.pointer.y, held)];
  }

  window.addEventListener('pointermove', event => {
    if (event.pointerType === 'touch') return;
    let x = event.clientX;
    let y = event.clientY;
    if (S.mode !== 'full') {
      const r = slot.getBoundingClientRect();
      x -= r.left;
      y -= r.top;
    }
    S.pointer = { x, y, at: performance.now() };
  }, { passive: true });

  // ---- wheel: eased, but it is the real scroll position that moves ----
  const easing = () => S.live && S.mode === 'full' && !reduce.matches;
  function glideTo(top) {
    if (!S.gliding) {
      S.y = window.scrollY;
      S.vel = 0;
    }
    S.target = clamp(top, 0, S.geo ? S.geo.max : top);
    S.gliding = true;
  }
  window.addEventListener('wheel', event => {
    if (!easing() || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
    if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    event.preventDefault();
    const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? window.innerHeight : 1;
    glideTo((S.gliding ? S.target : window.scrollY) + event.deltaY * unit);
  }, { passive: false });
  // Anything else that scrolls (keys, scrollbar, find-in-page, focus, a script)
  // wins at once: the glide stops and the page is where the browser put it.
  window.addEventListener('scroll', () => {
    if (S.gliding && Math.abs(window.scrollY - S.lastSet) > 2) {
      S.gliding = false;
      S.vel = 0;
    }
  }, { passive: true });
  const letGo = () => { S.gliding = false; S.vel = 0; };
  window.addEventListener('keydown', letGo, { capture: true, passive: true });
  window.addEventListener('pointerdown', letGo, { capture: true, passive: true });
  document.addEventListener('click', event => {
    if (!easing() || event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest('a[href^="#"]');
    const goal = link && document.getElementById(link.getAttribute('href').slice(1));
    if (!goal) return;
    event.preventDefault();
    history.pushState(null, '', link.getAttribute('href'));
    if (!goal.hasAttribute('tabindex')) goal.setAttribute('tabindex', '-1');
    goal.focus({ preventScroll: true });
    const margin = parseFloat(getComputedStyle(goal).scrollMarginTop) || 0;
    glideTo(goal.getBoundingClientRect().top + window.scrollY - margin);
  });

  // ---- panels take ink on hover and focus ----
  const wants = element =>
    element.matches(':hover') || element.matches(':focus-visible') || element.classList.contains('copied');

  // ---- frame loop ----
  function tick(now) {
    if (S.dead) return;
    S.raf = requestAnimationFrame(tick);
    if (S.lastRaf) {
      const d = now - S.lastRaf;
      // Coarse clocks repeat a timestamp: a gap of zero is not a frame.
      if (d > 1 && d < 250) deltas.push(d);
      if (deltas.length > 50) deltas.shift();
    }
    S.lastRaf = now;
    if (deltas.length >= 8 && S.frame % 20 === 0) {
      const sorted = [...deltas].sort((a, b) => a - b);
      S.base = clamp(sorted[Math.floor(sorted.length * 0.25)], 4, 50);
      const hz = 1000 / S.base;
      // Never faster than 60: on a faster display draw every 2nd or 3rd frame.
      S.stride = hz < 63 ? 1 : Math.ceil(hz / 60 - 0.03);
    }
    S.frame++;
    if (!S.live || S.frame % S.stride) return;
    if (now - S.lastDraw < 15.5) return;
    step(now);
  }

  const labBuf = new Float32Array(MAX_LABELS * 4);
  const labUVBuf = new Float32Array(MAX_LABELS * 4);
  const panBuf = new Float32Array(MAX_PANELS * 4);
  const panPBuf = new Float32Array(MAX_PANELS * 4);

  function step(now) {
    const dt = clamp((now - S.lastStep) / 1000, 0, 0.1);
    S.lastStep = now;
    if (S.stale) measure();
    const g = S.geo;
    const full = S.mode === 'full';
    const running = S.state === 'running';

    if (S.gliding) {
      let offset;
      [offset, S.vel] = advance(S.y - S.target, S.vel, dt);
      if (Math.abs(offset) < 0.4 && Math.abs(S.vel) < 4) {
        offset = 0;
        S.vel = 0;
        S.gliding = false;
      }
      S.y = S.target + offset;
      window.scrollTo({ top: S.y, behavior: 'instant' });
      S.lastSet = window.scrollY;
    }
    const y = window.scrollY;
    const moved = y !== S.shown;
    S.shown = y;

    let inking = false;
    if (full) {
      for (const panel of g.panels) {
        const want = !panel.bed && wants(panel.element) ? 1 : 0;
        if (panel.ink !== want) {
          panel.ink = clamp(panel.ink + Math.sign(want - panel.ink) * dt / 0.32, 0, 1);
          inking = true;
        }
      }
    }

    // Ease the views toward their stops. Paused or still: they change at once.
    let easing = false;
    if (S.view) {
      S.view = S.view.map((v, i) => {
        if (v === S.goal[i]) return v;
        if (!running) return S.goal[i];
        easing = true;
        return clamp(v + Math.sign(S.goal[i] - v) * dt / (i === 1 ? 1.1 : 0.8), 0, 1);
      });
    }
    if (!(running || moved || inking || easing || S.dirty)) return;
    if (!full && !S.slotSeen) return;
    S.dirty = false;
    if (running) S.time += dt;

    // Canvas size, with the internal resolution stepped down when frames run long.
    const px = Math.min(window.devicePixelRatio || 1, 2) * QUALITY[S.q];
    const w = Math.max(1, Math.round(g.cw * px));
    const h = Math.max(1, Math.round(g.ch * px));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }

    const box = slotOnScreen(y);
    const cam = camera(y, box);
    const aim = lampTarget(now, box);
    if (!S.light) S.light = aim;
    // A stop may have been crossed by this very frame's camera(): draw again.
    if (S.view.some((v, i) => v !== S.goal[i])) S.dirty = true;
    if (running) {
      const follow = 1 - Math.exp(-dt / 0.14);
      S.light = [mix(S.light[0], aim[0], follow), mix(S.light[1], aim[1], follow)];
    }
    const intro = running ? 1 - smooth(0.1, 1.5, S.time) : 0;

    // The sheet's tooth is fixed to the sheet (one paper texel per canvas pixel
    // at the close view), so it scales with it. The desk's tooth is fixed to the
    // page and scrolls with it.
    const period = deskPeriod(px);
    const state = {
      px,
      tooth: (cam.close * px) / 512,
      light: [S.light[0] * px, S.light[1] * px, 0.16 * g.vh * px],
      flat: Math.max(cam.flat, intro),
      gap: cam.gap,
      sheet: {
        x: cam.x * px, y: cam.y * px, scale: cam.scale * px, turn: cam.turn,
        on: box.y + box.h > 0 ? 1 : 0,
      },
      ink: cam.ink, span: S.plan.span, strike: cam.strike, rule: S.rule, ruleShown: cam.rule,
      grain: [0, full ? (y * px) % period : 0],
      nLab: 0, nPan: 0, lab: labBuf, labUV: labUVBuf, pan: panBuf, panP: panPBuf,
    };
    if (full) {
      for (const label of g.labels) {
        const top = label.y - label.pad - y;
        if (!label.uv) continue;
        if (state.nLab >= MAX_LABELS || top > g.vh || top + label.h + 2 * label.pad < 0) continue;
        const o = state.nLab++ * 4;
        labBuf.set([(label.x - label.pad) * px, top * px, (label.w + 2 * label.pad) * px, (label.h + 2 * label.pad) * px], o);
        labUVBuf.set(label.uv, o);
      }
      for (const panel of g.panels) {
        const top = panel.y - y;
        if (state.nPan >= MAX_PANELS || top > g.vh || top + panel.h < 0) continue;
        const o = state.nPan++ * 4;
        panBuf.set([panel.x * px, top * px, panel.w * px, panel.h * px], o);
        panPBuf.set([panel.ink, panel.depth * px, panel.bevel * px, 0], o);
      }
    }
    scene.draw(state);
    window.__sceneFrames++;
    annotate(cam, box);
    pace(now);
  }

  // Lower the internal resolution after a run of long frames; raise it again
  // only after sustained headroom, and wait longer each time a raise fails.
  function pace(now) {
    const d = now - S.lastDraw;
    S.lastDraw = now;
    if (d > 250 || S.state !== 'running') {
      drawDeltas.length = 0;
      return;
    }
    drawDeltas.push(d);
    if (drawDeltas.length < 30) return;
    const mean = drawDeltas.reduce((a, b) => a + b, 0) / drawDeltas.length;
    drawDeltas.length = 0;
    const want = S.base * S.stride;
    if (mean > want * 1.3 && S.q < QUALITY.length - 1 && now - S.lastQ > 1200) {
      if (now - S.raisedAt < 5000) S.upWait = Math.min(S.upWait * 2, 120000);
      S.q++;
      S.lastQ = now;
    } else if (mean < want * 1.08 && S.q > 0 && now - S.lastQ > S.upWait) {
      S.q--;
      S.lastQ = now;
      S.raisedAt = now;
    }
  }

  // ---- the tags on the sheets: live inked share, and the limit marks ----
  const gauge = $('[data-gauge]');
  const gaugeN = $('[data-gauge-n]');
  const strikeTag = $('[data-callout="strike"]');
  const ruleTag = $('[data-callout="rule"]');
  const endTag = $('[data-callout="end"]');
  function annotate(cam, box) {
    const percent = `${Math.round((100 * S.plan.inked(cam.ink)) / S.lines)}%`;
    if (percent !== S.gaugeText) {
      S.gaugeText = percent;
      gaugeN.textContent = percent;
    }
    const leaving = S.mode === 'full' ? smooth(0.55, 0.8, (box.y + box.h) / S.geo.vh) : 1;
    gauge.style.opacity = (cam.gauge * leaving).toFixed(3);
    const tagged = (tag, amount, x, yTop) => {
      if (!tag) return;
      const on = amount > 0.5 && yTop > 4 && yTop < box.h - 30;
      tag.style.opacity = on ? (smooth(0.5, 0.95, amount) * leaving).toFixed(3) : '0';
      if (!on) return;
      // Left-anchored tags are kept inside the slot, and out of the corner the
      // pause control holds (bottom right when wide, top right in the band).
      const w = S.tagW[tag.dataset.callout] || 0;
      const pause = S.tagW.pause || 0;
      const nearPause = S.mode === 'full' ? yTop + 34 > box.h - 60 : yTop < 54;
      const maxX = box.w - w - 10 - (nearPause ? pause + 22 : 0);
      if (w && tag !== strikeTag) x = clamp(x, 8, Math.max(8, maxX));
      tag.style.transform = `translate3d(${Math.round(x)}px,${Math.round(yTop)}px,0)`;
    };
    tagged(ruleTag, cam.rule, cam.ruleAt[0], cam.ruleAt[1] - 32);
    tagged(endTag, cam.rule, cam.endAt[0], cam.endAt[1] + 6);
    tagged(strikeTag, cam.strikeY < 0 ? 0 : cam.struckIn, 0, cam.strikeY);
  }

  // ---- state: running, paused, still, off ----
  function setState(state) {
    if (S.dead) return;
    S.state = state;
    root.dataset.sceneState = state;
    S.dirty = true;
    if (state === 'still') S.gliding = false;
    if (pauseButton) {
      pauseButton.hidden = false;
      pauseButton.disabled = state === 'still';
      pauseButton.setAttribute('aria-pressed', String(state === 'paused'));
      pauseButton.textContent = state === 'still' ? 'Light held still'
        : state === 'paused' ? 'Resume light' : 'Pause light';
    }
  }
  // Off for good: nothing below may start the loop or restyle the page again.
  function halt() {
    S.dead = true;
    S.state = 'off';
    S.reliefBuild++;
    S.live = false;
    S.gliding = false;
    cancelAnimationFrame(S.raf);
    clearStills();
    root.style.removeProperty('--grain');
    root.classList.remove('scene-on', 'scene-full', 'scene-lite', 'sheet-gone');
    root.dataset.sceneState = 'off';
    if (pauseButton) pauseButton.hidden = true;
  }
  if (pauseButton) {
    pauseButton.addEventListener('click', () => {
      if (S.state === 'running') setState('paused');
      else if (S.state === 'paused') setState('running');
    });
  }
  reduce.addEventListener('change', () => setState(reduce.matches ? 'still' : 'running'));
  roomy.addEventListener('change', setMode);
  document.addEventListener('visibilitychange', () => {
    cancelAnimationFrame(S.raf);
    S.lastRaf = 0;
    if (!document.hidden && S.state !== 'off') {
      S.lastStep = performance.now();
      S.raf = requestAnimationFrame(tick);
    }
  });
  let lastWidth = root.clientWidth;
  window.addEventListener('resize', () => {
    // A phone's toolbar sliding away changes the height only: nothing to redo.
    if (S.mode === 'lite' && root.clientWidth === lastWidth) return;
    lastWidth = root.clientWidth;
    S.stale = true;
  }, { passive: true });
  new ResizeObserver(() => { S.stale = true; }).observe(layer);
  new IntersectionObserver(entries => {
    S.slotSeen = entries[entries.length - 1].isIntersecting;
    S.dirty = true;
  }).observe(slot);

  // ---- go ----
  setMode();
  measure();
  await S.reliefReady;
  if (S.dead) throw new Error('scene context lost');
  S.lastStep = performance.now();
  S.live = true;
  root.classList.add('scene-on');
  // Scene-only sentences have just appeared and moved what lies below them.
  S.stale = true;
  if (gain.settle) gain.settle();
  setState(reduce.matches ? 'still' : 'running');
  queueStills();
  setTimeout(() => { if (S.live) root.classList.add('sheet-gone'); }, 900);
  setTimeout(inkTexture, 1200);
  window.__scene = {
    gpu: scene.gpu(),
    info: () => ({
      mode: S.mode, hz: 1000 / S.base, stride: S.stride, quality: QUALITY[S.q],
      pages: S.layout.pages, gliding: S.gliding,
    }),
  };
}
