// The sheets on the STK page: a file pressed into paper with no ink, lit by
// one low light. This script draws them, and it is also the file on them.
// The page fetches its own source, builds a height field from the glyphs
// and lights that field. Ink is a mask over the same glyphs. Nothing here
// is a picture: move the light and every line answers.

export const LINE_PITCH = 2.1; // line height, in character widths
export const GUTTER = 6; // four digits of line number and two spaces
export const TEXT_COLS = 78; // no line of this file is longer
const CELL_W = 40; // one glyph cell in the atlas, in texels
const CELL_H = 84;
const GRAD = 1.6; // how slopes are packed into eight bits

export const VERT = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

export const FRAG_HEAD = `#version 300 es
precision highp float;
uniform vec2 u_res;   // canvas size, px
uniform vec4 u_view;  // px per css px, atlas lod, sheet tooth, desk tooth
uniform vec4 u_light; // lamp x, y, height in px; w lifts it overhead
uniform vec4 u_sheet; // origin px, px per character width, presence
uniform vec2 u_rot;   // cos, sin of the turn of the sheets
uniform vec4 u_dim;   // one sheet: width, height, rows; lines in the file
uniform vec4 u_lay;   // margin x, margin y, sheet pitch, sheet count
uniform vec4 u_ink;   // read-back progress, wick span, 2nd strike, rule
uniform float u_rule; // how strongly the threshold rule shows
uniform vec2 u_grain; // desk paper offset, px
uniform int u_nLab;
uniform int u_nPan;
uniform vec4 u_lab[10];   // blind labels: rect on screen, px
uniform vec4 u_labUV[10]; // and where each sits in the relief atlas
uniform vec4 u_pan[8];    // debossed panels: rect on screen, px
uniform vec4 u_panP[8];   // ink fill, depth px, bevel px, unused
uniform sampler2D u_text;   // one byte per character, one row per line
uniform sampler2D u_line;   // per line: start, row, rows, outline end
uniform sampler2D u_atlas;  // glyphs: edge, bleed, slope x, slope y
uniform sampler2D u_paper;  // tooth slope x, y, fibre height, wick noise
uniform sampler2D u_relief; // labels drawn from the page's own headings
out vec4 o;

const float LP = ${LINE_PITCH.toFixed(1)};
const float DEPTH = 0.07;
const float GS = ${GRAD.toFixed(1)};
const vec3 DESK = vec3(0.898, 0.872, 0.822);
const vec3 SHEET = vec3(0.944, 0.928, 0.892);
const vec3 INK = vec3(0.098, 0.090, 0.086);
const vec3 WET = vec3(0.40, 0.36, 0.74);
float g_line;
float g_fy;

float box(vec2 p, vec2 b) {
  vec2 d = abs(p) - b;
  return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
}

// From window axes to the axes of the turned sheets.
vec2 turned(vec2 v) {
  return vec2(v.x * u_rot.x + v.y * u_rot.y, v.y * u_rot.x - v.x * u_rot.y);
}

// 1 on the floor of a pressed panel, 0 at its lip, over a bevel b wide.
float well(float d, float b) {
  return 1.0 - smoothstep(-b, 0.0, d);
}
`;

export const FRAG_GLYPH = `
vec2 cellUV(float x, float n, float fy) {
  ivec2 at = ivec2(int(x), int(n));
  float ch = floor(texelFetch(u_text, at, 0).r * 255.0 + 0.5);
  vec2 f = clamp(vec2(fract(x), fy), 0.02, 0.98);
  return (vec2(mod(ch, 16.0), floor(ch / 16.0)) + f) / vec2(16.0, 6.0);
}

// The glyph under a point of one sheet, with the record of its line.
vec4 glyph(vec2 lp, float page, out vec4 rec, out float lx) {
  rec = vec4(1.0, 0.0, 0.0, 0.0);
  lx = -1.0;
  g_line = -1.0;
  vec2 q = lp - u_lay.xy;
  float row = floor(q.y / LP);
  float n = page * u_dim.z + row;
  float wide = u_dim.x - 2.0 * u_lay.x;
  bool off = q.x < 0.0 || q.x >= wide || row < 0.0 || row >= u_dim.z;
  if (off || n >= u_dim.w) return vec4(0.0, 0.0, 0.5, 0.5);
  rec = texelFetch(u_line, ivec2(int(n), 0), 0);
  lx = q.x;
  g_line = n;
  g_fy = fract(q.y / LP);
  return textureLod(u_atlas, cellUV(q.x, n, g_fy), u_view.y);
}

// Height only, for the walk toward the light.
float bite(vec2 lp, float page) {
  vec2 q = lp - u_lay.xy;
  float row = floor(q.y / LP);
  float n = page * u_dim.z + row;
  float wide = u_dim.x - 2.0 * u_lay.x;
  bool off = q.x < 0.0 || q.x >= wide || row < 0.0 || row >= u_dim.z;
  if (off || n >= u_dim.w) return 0.0;
  return textureLod(u_atlas, cellUV(q.x, n, fract(q.y / LP)), u_view.y).r;
}
`;

export const FRAG_LIGHT = `
// How far the view has pulled back: 0 close, 1 when lines read as bars.
float farView() {
  return clamp((6.0 - u_sheet.z) / 3.5, 0.0, 1.0);
}

// Ink sits wider than the bite: ink gain. Far away it reads as a bar.
float inkEdge(vec4 g) {
  return smoothstep(0.1, 0.4, mix(g.r, g.g * 2.2, farView()));
}

// Paper lit from a low angle: level paper reads 1, a wall facing the lamp
// a little more.
float lamp(vec2 slope, vec3 L, float occ) {
  vec3 n = normalize(vec3(-slope, 1.0));
  float dif = min(max(dot(n, L), 0.0) / max(L.z, 0.05), 1.9);
  float shade = 1.0 - 0.75 * smoothstep(0.0, 0.7, occ);
  return min(0.56 + 0.44 * dif * shade, 1.09);
}
`;

export const FRAG_SHEET = `
vec3 sheetColor(vec2 lp, float page, vec2 ls, vec3 Lr, float sd, vec4 fib) {
  vec4 rec;
  float lx;
  vec4 g = glyph(lp, page, rec, lx);
  float line = g_line;
  float fy = g_fy;
  float far = farView();
  // With the lamp overhead the pressing gives no shadow: it disappears.
  float low = 1.0 - u_light.w;
  vec3 L = normalize(mix(Lr, vec3(0.0, 0.0, 1.0), u_light.w));
  vec3 Ls = vec3(turned(L.xy), L.z);

  // Slopes: the bite of the type, the tooth of the paper, the rolled edge.
  vec2 slope = -DEPTH * ${CELL_W}.0 * (g.ba - 0.5) / GS * low;
  slope += (fib.rg - 0.5) * 0.11 * (1.0 - 0.6 * g.r);
  vec2 c = lp - 0.5 * u_dim.xy;
  vec2 e = abs(c) - 0.5 * u_dim.xy;
  vec2 out2 = e.x > e.y ? vec2(sign(c.x), 0.0) : vec2(0.0, sign(c.y));
  float roll = smoothstep(-0.5, 0.0, sd);
  slope -= out2 * roll * roll * 1.3;

  // Soft self-shadow: walk toward the lamp and see what stands in the way.
  float occ = 0.0;
  if (u_sheet.z > 3.5 && low > 0.0) {
    float rise = Ls.z / max(length(Ls.xy), 0.0001);
    float h0 = -DEPTH * g.r;
    for (int i = 1; i <= 4; i++) {
      float d = float(i) * 0.075;
      occ = max(occ, -DEPTH * bite(lp + ls * d, page) - h0 - d * rise);
    }
    occ *= low / DEPTH;
  }

  // Ink. Outline lines carry it from the start. A fetched range takes it
  // as a front that wicks down and along the fibres, wet and uneven.
  float wick = texture(u_paper, lp * vec2(0.0065, 0.028)).a;
  float fray = texture(u_paper, lp * vec2(0.05, 0.11)).a;
  float edge = inkEdge(g);
  float mask = (rec.a > 0.0 && lx < rec.a * 255.0) ? 1.0 : 0.0;
  float wet = 0.0;
  if (rec.r < 0.999) {
    float rows = max(rec.b * 255.0, 1.0);
    float wide = u_dim.x - 2.0 * u_lay.x;
    float lag = (wick - 0.5) * 5.0 + (fray - 0.5) * 1.6 + 3.3;
    float m = (rec.g * 255.0 + fy + lx * 0.06 + lag)
      / (rows + wide * 0.06 + 6.6);
    float f = (u_ink.x - rec.r * 255.0 / 254.0) / u_ink.y * 1.25 - 0.1;
    mask = max(mask, 1.0 - smoothstep(f - 0.03, f, m));
    wet = smoothstep(f - 0.5, f - 0.02, m);
    wet *= 1.0 - smoothstep(f, f + 0.05, m);
    wet *= step(0.0, f) * (1.0 - smoothstep(1.0, 1.15, f));
  }
  // The edge of the print is ragged where the paper's fibres take the ink.
  float fray2 = (fib.b - 0.5) * 0.5 + (fib.r - 0.5) * 0.2;
  float ragged = smoothstep(0.1, 0.4, g.r + fray2);
  float cov = mask * mix(ragged, edge, far);
  if (u_ink.z > 0.0) {
    // The wasted retry: the same outline struck again, off register.
    vec4 rec2;
    float lx2;
    vec4 g2 = glyph(lp - vec2(0.74, 0.46), page, rec2, lx2);
    bool marked = rec2.a > 0.0 && lx2 < rec2.a * 255.0;
    cov = max(cov, (marked ? inkEdge(g2) : 0.0) * 0.8 * u_ink.z);
  }
  // Paper tooth breaks the ink where fibres stand proud.
  cov *= 1.0 - 0.5 * smoothstep(0.52, 0.78, fib.b) * (1.0 - far);
  cov *= 1.0 - 0.28 * smoothstep(0.56, 0.76, fib.r) * (1.0 - far);
  if (u_rule > 0.0 && line == u_ink.w && lx >= 0.0) {
    // A hairline where the first sixteen kibibytes of this file end.
    float dy = (1.0 - fy) * LP;
    float thick = max(0.09, 1.3 / u_sheet.z);
    cov = max(cov, (1.0 - smoothstep(thick * 0.4, thick, dy)) * u_rule);
  }
  // Wet ink stains the paper around the strokes it has just reached.
  float body = mix(g.g, min(1.0, g.g * 3.2), far);
  float halo = wet * smoothstep(0.02, 0.42, body) * (0.3 + 1.2 * wick);
  halo = clamp(halo + mask * smoothstep(0.1, 0.6, g.g) * 0.2, 0.0, 1.0);

  // Ink squeezed toward the rim of each stroke leaves the middle thinner.
  vec3 ink = INK * (0.8 + 0.5 * smoothstep(0.5, 0.95, g.r) * (1.0 - far));
  vec3 alb = SHEET * (1.0 + (fib.b - 0.5) * 0.05);
  alb *= mix(vec3(1.0), WET, halo * 0.62);
  alb = mix(alb, mix(ink, WET * 0.3, wet * 0.5), cov);
  // The lit wall of each bite catches the lamp through the ink.
  float lit = lamp(slope, Ls, occ);
  vec3 col = alb * lit + cov * max(lit - 1.0, 0.0) * 1.6;
  vec3 hv = normalize(Ls + vec3(0.0, 0.0, 1.0));
  vec3 n = normalize(vec3(-slope, 1.0));
  col += wet * cov * pow(max(dot(n, hv), 0.0), 22.0) * 0.3;
  return col;
}
`;

export const FRAG_DESK = `
vec3 deskColor(vec2 p, vec2 lp, vec2 ls, vec3 Lr, float sd) {
  float px = u_view.x;
  vec4 fib = texture(u_paper, (p + u_grain) * u_view.w);
  vec2 ld = normalize(Lr.xy + 0.00001);
  float rise = Lr.z / max(length(Lr.xy), 0.0001);
  vec2 slope = vec2(0.0);
  float occ = 0.0;
  float cov = 0.0;
  float press = 0.0;

  // Headings pressed up from behind: blind, read by their shadow.
  for (int i = 0; i < u_nLab; i++) {
    vec4 r = u_lab[i];
    vec2 q = (p - r.xy) / r.zw;
    if (q.x > 0.0 && q.x < 1.0 && q.y > 0.0 && q.y < 1.0) {
      vec4 uvr = u_labUV[i];
      vec2 size = vec2(textureSize(u_relief, 0));
      vec2 uv = uvr.xy + q * uvr.zw;
      vec2 tpp = uvr.zw * size / r.zw;
      vec4 t = texture(u_relief, uv);
      float up = 1.5 * px;
      slope += up * (t.ba - 0.5) / GS * tpp;
      press = t.r;
      for (int k = 1; k <= 4; k++) {
        float d = float(k) * 1.4 * px;
        vec2 uq = uv + ld * d * tpp / size;
        uq = clamp(uq, uvr.xy, uvr.xy + uvr.zw);
        float over = up * (texture(u_relief, uq).r - t.r) - d * rise;
        occ = max(occ, over / up);
      }
      break;
    }
  }

  // Panels pressed down: buttons, the bed of the forme. Ink floods the
  // floor of a hovered one and leaves its walls bare, so it stays a well.
  for (int i = 0; i < u_nPan; i++) {
    vec4 r = u_pan[i];
    vec4 P = u_panP[i];
    vec2 half2 = 0.5 * r.zw;
    vec2 c = p - r.xy - half2;
    float d = box(c, half2);
    if (d < 2.0 * px) {
      float h0 = -P.y * well(d, P.z);
      vec2 s = vec2(0.5, 0.0);
      float dx = well(box(c + s.xy, half2), P.z);
      float dy = well(box(c + s.yx, half2), P.z);
      dx -= well(box(c - s.xy, half2), P.z);
      dy -= well(box(c - s.yx, half2), P.z);
      slope += -P.y * vec2(dx, dy);
      for (int k = 1; k <= 4; k++) {
        float t = float(k) * P.y * 0.9;
        float h = -P.y * well(box(c + ld * t, half2), P.z);
        occ = max(occ, (h - h0 - t * rise) / P.y);
      }
      float blot = texture(u_paper, (p + u_grain) * u_view.w * 0.23).a;
      float v = 0.6 * (c.x / r.z + 0.5) + 0.4 * blot;
      float f = P.x * 1.25 - 0.12;
      float pool = 1.0 - smoothstep(-2.4 * P.z, -1.5 * P.z, d);
      cov = (1.0 - smoothstep(f - 0.05, f, v)) * pool;
      cov *= 1.0 - 0.16 * smoothstep(0.55, 0.8, fib.b);
      break;
    }
  }

  slope += (fib.rg - 0.5) * 0.07 * (1.0 - 0.5 * press);
  vec3 alb = DESK * (1.0 + (fib.b - 0.5) * 0.045 + press * 0.012);
  alb = mix(alb, INK * (1.0 + (fib.b - 0.5) * 0.5), cov);
  float lit = lamp(slope, Lr, occ * (1.0 - 0.6 * cov));

  // A sheet lies on the desk and throws a shadow away from the lamp.
  vec2 half3 = 0.5 * u_dim.xy;
  float away = box(lp + ls * 2.4 - half3, half3);
  float thrown = 1.0 - smoothstep(-1.5, 0.0, away);
  float seat = 1.0 - smoothstep(0.0, 0.9, sd);
  float flatten = 1.0 - 0.6 * u_light.w;
  float there = max(u_sheet.w, 0.0);
  lit *= 1.0 - there * (thrown * 0.34 * flatten + seat * 0.1);
  return alb * lit;
}
`;

export const FRAG_MAIN = `
void main() {
  vec2 p = vec2(gl_FragCoord.x, u_res.y - gl_FragCoord.y);
  // Far from the lamp the light would graze to nothing: hold a floor.
  vec3 toLamp = vec3(u_light.xy - p, u_light.z);
  toLamp.z = max(toLamp.z, 0.2 * length(toLamp.xy));
  vec3 Lr = normalize(toLamp);
  vec2 ls = turned(normalize(Lr.xy + 0.00001));
  vec2 sp = turned((p - u_sheet.xy) / u_sheet.z);
  // The file runs over several sheets side by side. Find the nearest.
  float gap = u_lay.z - u_dim.x;
  float page = floor((sp.x + 0.5 * gap) / u_lay.z);
  page = clamp(page, 0.0, u_lay.w - 1.0);
  vec2 lp = vec2(sp.x - page * u_lay.z, sp.y);
  vec2 own = lp + page * vec2(31.7, 17.3);
  vec4 fib = texture(u_paper, own * u_view.z);
  float deckle = (texture(u_paper, own * 0.03).a - 0.5) * 0.2;
  float sd = box(lp - 0.5 * u_dim.xy, 0.5 * u_dim.xy) + deckle;
  float on = clamp(0.5 - sd * u_sheet.z, 0.0, 1.0) * max(u_sheet.w, 0.0);
  vec3 col = vec3(0.0);
  if (on < 1.0) col = deskColor(p, lp, ls, Lr, sd);
  if (on > 0.0) col = mix(col, sheetColor(lp, page, ls, Lr, sd, fib), on);
  // The lamp's pool falls off across the desk; dither hides the banding.
  float reach = length(u_light.xy - p) / (u_res.x + u_res.y);
  // Stills for the narrow layout have no pool: presence is below zero.
  if (u_sheet.w >= 0.0) col *= 1.035 - 0.11 * smoothstep(0.1, 1.3, reach);
  float dith = fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
  o = vec4(col + (dith - 0.5) / 255.0, 1.0);
}`;

export const FRAG = [
  FRAG_HEAD, FRAG_GLYPH, FRAG_LIGHT, FRAG_SHEET, FRAG_DESK, FRAG_MAIN,
].join('');

function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Box blur in place, one pass each way. wrap makes the field tile.
function boxBlur(a, w, h, r, wrap) {
  if (r < 1) return a;
  const pass = (len, count, at) => {
    const line = new Float32Array(len);
    const get = wrap
      ? i => line[((i % len) + len) % len]
      : i => (i < 0 || i >= len ? 0 : line[i]);
    for (let j = 0; j < count; j++) {
      for (let i = 0; i < len; i++) line[i] = a[at(i, j)];
      let sum = 0;
      for (let k = -r; k <= r; k++) sum += get(k);
      for (let i = 0; i < len; i++) {
        a[at(i, j)] = sum / (2 * r + 1);
        sum += get(i + r + 1) - get(i - r);
      }
    }
  };
  pass(w, h, (i, j) => j * w + i);
  pass(h, w, (i, j) => i * w + j);
  return a;
}

// Coverage in, relief texels out: edge, wide bleed, slope of the edge.
export function packRelief(alpha, w, h, tightR, wideR) {
  const tight = Float32Array.from(alpha);
  boxBlur(boxBlur(tight, w, h, tightR), w, h, tightR);
  const wide = Float32Array.from(alpha);
  for (let i = 0; i < 3 && wideR > 0; i++) boxBlur(wide, w, h, wideR);
  const out = new Uint8Array(w * h * 4);
  const at = (x, y) => {
    return x < 0 || y < 0 || x >= w || y >= h ? 0 : tight[y * w + x];
  };
  const k = 0.5 * GRAD * 255;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      out[o] = tight[y * w + x] * 255;
      out[o + 1] = wide[y * w + x] * 255;
      out[o + 2] = 127.5 + (at(x + 1, y) - at(x - 1, y)) * k;
      out[o + 3] = 127.5 + (at(x, y + 1) - at(x, y - 1)) * k;
    }
  }
  return out;
}

// Ninety-five printable glyphs, each softened inside its own cell.
export function buildAtlas(family) {
  const cols = 16;
  const rows = 6;
  const canvas = document.createElement('canvas');
  canvas.width = CELL_W * cols;
  canvas.height = CELL_H * rows;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  g.font = `500 ${CELL_W / 0.6}px ${family}`;
  g.textBaseline = 'alphabetic';
  g.textAlign = 'center';
  for (let i = 0; i < 95; i++) {
    const x = (i % cols) * CELL_W + CELL_W / 2;
    const y = Math.floor(i / cols) * CELL_H + CELL_H * 0.7;
    g.fillText(String.fromCharCode(32 + i), x, y);
  }
  const src = g.getImageData(0, 0, canvas.width, canvas.height).data;
  const data = new Uint8Array(canvas.width * canvas.height * 4);
  const cell = new Float32Array(CELL_W * CELL_H);
  for (let i = 0; i < 96; i++) {
    const cx = (i % cols) * CELL_W;
    const cy = Math.floor(i / cols) * CELL_H;
    for (let y = 0; y < CELL_H; y++) {
      for (let x = 0; x < CELL_W; x++) {
        const at = ((cy + y) * canvas.width + cx + x) * 4 + 3;
        cell[y * CELL_W + x] = src[at] / 255;
      }
    }
    const packed = packRelief(cell, CELL_W, CELL_H, 1, 5);
    for (let y = 0; y < CELL_H; y++) {
      const row = packed.subarray(y * CELL_W * 4, (y + 1) * CELL_W * 4);
      data.set(row, ((cy + y) * canvas.width + cx) * 4);
    }
  }
  return { data, width: canvas.width, height: canvas.height };
}

// Cotton paper: tooth at three sizes, loose fibres, a slow noise for wicking.
export function buildPaper(size, seed) {
  const n = size * size;
  const rnd = mulberry(seed);
  const field = (r, passes) => {
    const a = new Float32Array(n);
    for (let i = 0; i < n; i++) a[i] = rnd();
    for (let i = 0; i < passes; i++) boxBlur(a, size, size, r, true);
    let mean = 0;
    let dev = 0;
    for (let i = 0; i < n; i++) mean += a[i] / n;
    for (let i = 0; i < n; i++) dev += (a[i] - mean) ** 2 / n;
    const k = 0.2 / Math.sqrt(dev);
    for (let i = 0; i < n; i++) {
      a[i] = Math.min(1, Math.max(0, 0.5 + (a[i] - mean) * k));
    }
    return a;
  };
  const tooth = field(1, 1);
  const felt = field(2, 2);
  const cloud = field(18, 2);
  const wick = field(8, 2);
  const h = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    h[i] = tooth[i] * 0.55 + felt[i] * 0.27 + cloud[i] * 0.18;
  }
  const wrap = v => Math.floor(v + size) % size;
  for (let k = 0; k < 1500; k++) {
    let x = rnd() * size;
    let y = rnd() * size;
    let angle = (rnd() - 0.5) * 2.4;
    const lift = (rnd() - 0.3) * 0.16;
    for (let s = 10 + rnd() * 44; s > 0; s--) {
      h[wrap(y) * size + wrap(x)] += lift;
      x += Math.cos(angle);
      y += Math.sin(angle);
      angle += (rnd() - 0.5) * 0.3;
    }
  }
  boxBlur(h, size, size, 1, true);
  const data = new Uint8Array(n * 4);
  const at = (x, y) => h[wrap(y) * size + wrap(x)];
  const byte = v => Math.min(255, Math.max(0, v));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = (y * size + x) * 4;
      data[o] = byte(127.5 + (at(x + 1, y) - at(x - 1, y)) * 300);
      data[o + 1] = byte(127.5 + (at(x, y + 1) - at(x, y - 1)) * 300);
      data[o + 2] = byte(at(x, y) * 255);
      data[o + 3] = wick[y * size + x] * 255;
    }
  }
  return data;
}

// The file is set on a number of sheets, each one column of lines with its
// own margins. Lengths are in character widths.
export function sheetLayout(lines, pages) {
  const rows = Math.ceil(lines / pages);
  const marginX = 4;
  const marginY = 5;
  const width = marginX * 2 + GUTTER + TEXT_COLS;
  const height = marginY * 2 + rows * LINE_PITCH;
  return { pages, rows, lines, marginX, marginY, width, height };
}

// The desk's tooth repeats every this many canvas pixels.
export function deskPeriod(px) {
  return Math.round(512 * Math.max(1, px * 0.75));
}

// The file as a texture: a line number, two spaces, then the text.
export function buildTextMap(lines) {
  const width = GUTTER + TEXT_COLS;
  const data = new Uint8Array(width * lines.length);
  lines.forEach((text, row) => {
    const number = String(row + 1).padStart(4, ' ');
    const shown = number + '  ' + text.replace(/\t/g, '  ');
    for (let i = 0; i < Math.min(width, shown.length); i++) {
      const code = shown.charCodeAt(i);
      data[row * width + i] = code >= 32 && code < 127 ? code - 32 : 31;
    }
  });
  return { data, width, height: lines.length };
}

// Which lines take ink, and when. marks are the outline entries: they are
// inked from the start. The rest of the share comes from ranges between
// them, taken in a fixed shuffled order until the inked share is met.
export function inkPlan(marks, lineCount, share, firstNear) {
  const rnd = mulberry(lineCount * 7919 + marks.length);
  const isMark = new Set(marks.map(m => m.line));
  const cuts = [...new Set([1, ...isMark, lineCount + 1])];
  cuts.sort((a, b) => a - b);
  const spans = [];
  for (let i = 0; i + 1 < cuts.length; i++) {
    for (let from = cuts[i]; from < cuts[i + 1]; from += 40) {
      spans.push({ from, to: Math.min(from + 40, cuts[i + 1]) });
    }
  }
  for (let i = spans.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [spans[i], spans[j]] = [spans[j], spans[i]];
  }
  const lead = spans.findIndex(s => s.from <= firstNear && firstNear < s.to);
  if (lead > 0) spans.unshift(...spans.splice(lead, 1));
  let need = Math.round(share * lineCount) - isMark.size;
  const ranges = [];
  for (const span of spans) {
    if (need <= 0) break;
    let to = span.from;
    let taken = 0;
    while (to < span.to && taken < need) {
      if (!isMark.has(to)) taken++;
      to++;
    }
    if (taken) ranges.push({ from: span.from, to, taken });
    need -= taken;
  }
  const span = 0.12;
  const rec = new Uint8Array(lineCount * 4);
  for (let i = 0; i < lineCount; i++) rec[i * 4] = 255;
  ranges.forEach((range, j) => {
    const step = (1 - 2 * span) / Math.max(1, ranges.length - 2);
    range.start = j ? span + step * (j - 1) : 0;
    for (let line = range.from; line < range.to; line++) {
      const o = (line - 1) * 4;
      rec[o] = Math.round(range.start * 254);
      rec[o + 1] = line - range.from;
      rec[o + 2] = range.to - range.from;
    }
  });
  for (const mark of marks) {
    rec[(mark.line - 1) * 4 + 3] = Math.min(255, mark.end);
  }
  // How many lines carry ink at a given progress: the reading on the page.
  const inked = progress => {
    let count = isMark.size;
    for (const range of ranges) {
      const front = ((progress - range.start) / span) * 1.25 - 0.1;
      count += range.taken * Math.min(1, Math.max(0, front));
    }
    return count;
  };
  return { rec, ranges, span, inked };
}

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  return shader;
}

function texture(gl, unit, format, size, data, filter, wrap) {
  const tex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  const internal = format === gl.RED ? gl.R8 : gl.RGBA8;
  const bytes = gl.UNSIGNED_BYTE;
  const [w, h] = size;
  gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, bytes, data);
  const mag = filter === gl.NEAREST ? filter : gl.LINEAR;
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, mag);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
  if (filter === gl.LINEAR_MIPMAP_LINEAR) gl.generateMipmap(gl.TEXTURE_2D);
  return tex;
}

// One program, one triangle, five textures. Returns null without WebGL2.
export function createScene(canvas) {
  const gl = canvas.getContext('webgl2', {
    alpha: false, antialias: false, depth: false, stencil: false,
    // Kept, so a still or paused sheet can be read back and is never blank.
    preserveDrawingBuffer: true,
    powerPreference: 'high-performance',
  });
  if (!gl) return null;
  const program = gl.createProgram();
  const shaders = [
    compile(gl, gl.VERTEX_SHADER, VERT),
    compile(gl, gl.FRAGMENT_SHADER, FRAG),
  ];
  shaders.forEach(shader => gl.attachShader(program, shader));
  gl.linkProgram(program);
  // Firefox stops the page on the first question about a link: ask a fence.
  const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  gl.flush();
  const at = {};
  const edge = gl.CLAMP_TO_EDGE;
  let relief = null;
  let layout = null;
  let linked = false;

  function ready() {
    if (linked) return true;
    if (!fence || gl.isContextLost()) throw new Error('scene context lost');
    const status = gl.getSyncParameter(fence, gl.SYNC_STATUS);
    if (status !== gl.SIGNALED) return false;
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = shaders.map(shader => gl.getShaderInfoLog(shader));
      const why = gl.getProgramInfoLog(program);
      throw new Error(`scene shader: ${why}\n${log.join('\n')}`);
    }
    gl.useProgram(program);
    gl.bindVertexArray(gl.createVertexArray());
    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < count; i++) {
      const name = gl.getActiveUniform(program, i).name.replace('[0]', '');
      at[name] = gl.getUniformLocation(program, name);
    }
    const samplers = ['u_text', 'u_line', 'u_atlas', 'u_paper', 'u_relief'];
    samplers.forEach((name, unit) => gl.uniform1i(at[name], unit));
    const blank = new Uint8Array(4);
    relief = texture(gl, 4, gl.RGBA, [1, 1], blank, gl.LINEAR, edge);
    linked = true;
    return true;
  }

  // Two separate calls, so the page can breathe between them.
  function setGlyphs(family) {
    const atlas = buildAtlas(family);
    const size = [atlas.width, atlas.height];
    const mip = gl.LINEAR_MIPMAP_LINEAR;
    texture(gl, 2, gl.RGBA, size, atlas.data, mip, edge);
  }

  function setPaper() {
    const mip = gl.LINEAR_MIPMAP_LINEAR;
    const paper = buildPaper(512, 1851);
    texture(gl, 3, gl.RGBA, [512, 512], paper, mip, gl.REPEAT);
  }

  function setSheet(lines) {
    const map = buildTextMap(lines);
    const size = [map.width, map.height];
    texture(gl, 0, gl.RED, size, map.data, gl.NEAREST, edge);
  }

  function setLayout(l) {
    layout = l;
    gl.uniform4f(at.u_dim, l.width, l.height, l.rows, l.lines);
  }

  function setPlan(plan) {
    const size = [plan.rec.length / 4, 1];
    texture(gl, 1, gl.RGBA, size, plan.rec, gl.NEAREST, edge);
  }

  function setRelief(data, width, height) {
    gl.deleteTexture(relief);
    relief = texture(gl, 4, gl.RGBA, [width, height], data, gl.LINEAR, edge);
  }

  function draw(s) {
    const w = canvas.width;
    const h = canvas.height;
    const l = layout;
    gl.viewport(0, 0, w, h);
    gl.uniform2f(at.u_res, w, h);
    const scale = Math.max(0.01, s.sheet.scale);
    const lod = Math.max(0, Math.log2(CELL_W / scale));
    gl.uniform4f(at.u_view, s.px, lod, s.tooth, 1 / deskPeriod(s.px));
    gl.uniform4f(at.u_light, s.light[0], s.light[1], s.light[2], s.flat);
    gl.uniform4f(at.u_sheet, s.sheet.x, s.sheet.y, scale, s.sheet.on);
    gl.uniform2f(at.u_rot, Math.cos(s.sheet.turn), Math.sin(s.sheet.turn));
    gl.uniform4f(at.u_lay, l.marginX, l.marginY, l.width + s.gap, l.pages);
    gl.uniform4f(at.u_ink, s.ink, s.span, s.strike, s.rule);
    gl.uniform1f(at.u_rule, s.ruleShown);
    gl.uniform2f(at.u_grain, s.grain[0], s.grain[1]);
    gl.uniform1i(at.u_nLab, s.nLab);
    gl.uniform1i(at.u_nPan, s.nPan);
    if (s.nLab) {
      gl.uniform4fv(at.u_lab, s.lab);
      gl.uniform4fv(at.u_labUV, s.labUV);
    }
    if (s.nPan) {
      gl.uniform4fv(at.u_pan, s.pan);
      gl.uniform4fv(at.u_panP, s.panP);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function gpu() {
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    return gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
  }

  return {
    gl, ready, setGlyphs, setPaper, setSheet, setLayout, setPlan, setRelief,
    draw, gpu,
  };
}
