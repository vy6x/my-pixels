// Pure logic only: no screen, no network, no storage.

export const MAX_SIDE = 200;
export const MAX_COLORS = 64;

/* ---------- Color quantization ---------- */

function srgbToLinear(v) {
  v /= 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

export function rgbToLab(r, g, b) {
  const R = srgbToLinear(r), G = srgbToLinear(g), B = srgbToLinear(b);
  const f = t => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const x = f((R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047);
  const y = f(R * 0.2126 + G * 0.7152 + B * 0.0722);
  const z = f((R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

function dist2(a, i, b, j) {
  const d0 = a[i] - b[j], d1 = a[i + 1] - b[j + 1], d2 = a[i + 2] - b[j + 2];
  return d0 * d0 + d1 * d1 + d2 * d2;
}

// Median cut: repeatedly split the box whose colors vary the most.
function medianCut(lab, count) {
  const describe = ids => {
    const mean = [0, 0, 0], sq = [0, 0, 0];
    for (const id of ids) {
      for (let c = 0; c < 3; c++) {
        const v = lab[id * 3 + c];
        mean[c] += v;
        sq[c] += v * v;
      }
    }
    let error = 0, axis = 0, widest = -1;
    for (let c = 0; c < 3; c++) {
      mean[c] /= ids.length;
      const e = Math.max(0, sq[c] - ids.length * mean[c] * mean[c]);
      error += e;
      if (e > widest) { widest = e; axis = c; }
    }
    return { ids, mean, error, axis };
  };

  const boxes = [describe(Array.from({ length: lab.length / 3 }, (_, i) => i))];
  while (boxes.length < count) {
    let best = -1;
    for (let i = 0; i < boxes.length; i++) {
      if (boxes[i].ids.length > 1 && boxes[i].error > 1 && (best < 0 || boxes[i].error > boxes[best].error)) best = i;
    }
    if (best < 0) break;
    const { ids, axis, mean } = boxes[best];
    const low = [], high = [];
    for (const id of ids) (lab[id * 3 + axis] <= mean[axis] ? low : high).push(id);
    if (!low.length || !high.length) { boxes[best].error = 0; continue; }
    boxes.splice(best, 1, describe(low), describe(high));
  }
  return boxes.map(b => b.mean);
}

// rgb: array of r,g,b triples. Returns a palette (dark to light) and one palette index per pixel.
export function quantize(rgb, count) {
  const n = rgb.length / 3;
  const lab = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) lab.set(rgbToLab(rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]), i * 3);

  let centers = medianCut(lab, Math.min(count, MAX_COLORS));
  const assign = new Uint8Array(n);

  const reassign = () => {
    const flat = Float32Array.from(centers.flat());
    for (let i = 0; i < n; i++) {
      let best = 0, bestD = Infinity;
      for (let k = 0; k < centers.length; k++) {
        const d = dist2(lab, i * 3, flat, k * 3);
        if (d < bestD) { bestD = d; best = k; }
      }
      assign[i] = best;
    }
  };
  const recenter = () => {
    const sums = centers.map(() => [0, 0, 0, 0]);
    for (let i = 0; i < n; i++) {
      const s = sums[assign[i]];
      s[0] += lab[i * 3]; s[1] += lab[i * 3 + 1]; s[2] += lab[i * 3 + 2]; s[3]++;
    }
    centers = sums.filter(s => s[3] > 0).map(s => [s[0] / s[3], s[1] / s[3], s[2] / s[3]]);
  };

  for (let pass = 0; pass < 10; pass++) { reassign(); recenter(); }

  // Merge colors too similar to tell apart, so two numbers never look identical.
  for (;;) {
    let a = -1, b = -1, closest = 25; // squared distance in Lab
    for (let i = 0; i < centers.length; i++) {
      for (let j = i + 1; j < centers.length; j++) {
        const d = centers[i].reduce((sum, v, c) => sum + (v - centers[j][c]) ** 2, 0);
        if (d < closest) { closest = d; a = i; b = j; }
      }
    }
    if (a < 0) break;
    centers[a] = centers[a].map((v, c) => (v + centers[b][c]) / 2);
    centers.splice(b, 1);
  }
  reassign();

  const sums = centers.map(() => [0, 0, 0, 0]);
  for (let i = 0; i < n; i++) {
    const s = sums[assign[i]];
    s[0] += rgb[i * 3]; s[1] += rgb[i * 3 + 1]; s[2] += rgb[i * 3 + 2]; s[3]++;
  }
  const used = sums
    .map((s, old) => ({ old, size: s[3], color: [0, 1, 2].map(c => (s[3] ? Math.round(s[c] / s[3]) : 0)) }))
    .filter(e => e.size > 0)
    .sort((x, y) => luminance(x.color) - luminance(y.color));
  const remap = new Uint8Array(centers.length);
  used.forEach((e, i) => { remap[e.old] = i; });
  const cells = new Uint8Array(n);
  for (let i = 0; i < n; i++) cells[i] = remap[assign[i]];
  return { palette: used.map(e => e.color), cells };
}

export function luminance([r, g, b]) {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/* ---------- Coloring ---------- */

// The connected (up/down/left/right) area sharing the start cell's number, nearest first.
export function floodArea(cells, w, h, start) {
  const color = cells[start];
  const seen = new Uint8Array(w * h);
  const queue = [start];
  seen[start] = 1;
  const visit = i => {
    if (!seen[i] && cells[i] === color) { seen[i] = 1; queue.push(i); }
  };
  for (let q = 0; q < queue.length; q++) {
    const i = queue[q], x = i % w, y = (i - x) / w;
    if (x > 0) visit(i - 1);
    if (x < w - 1) visit(i + 1);
    if (y > 0) visit(i - w);
    if (y < h - 1) visit(i + w);
  }
  return queue;
}

// Which color was completed at which step of the history.
export function completionOrder(cells, history, colorCount) {
  const left = new Array(colorCount).fill(0);
  for (const c of cells) left[c]++;
  const order = [];
  for (let step = 0; step < history.length; step++) {
    const color = cells[history[step]];
    if (--left[color] === 0) order.push({ color, at: step + 1 });
  }
  return order;
}

/* ---------- Backup files ---------- */

function toBase64(bytes) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(text);
}

function fromBase64(text) {
  return Uint8Array.from(atob(text), c => c.charCodeAt(0));
}

export function serialize(art) {
  const h = art.history;
  return {
    id: art.id, created: art.created, updated: art.updated, w: art.w, h: art.h, palette: art.palette,
    cells: toBase64(art.cells),
    history: toBase64(new Uint8Array(h.buffer, h.byteOffset, h.byteLength)),
  };
}

// A backup file comes from outside the app, so every field is checked before use.
export function deserialize(o) {
  const check = ok => { if (!ok) throw new Error('Invalid backup file'); };
  const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  check(o && typeof o === 'object');
  check(typeof o.id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(o.id));
  check(Number.isFinite(o.created) && Number.isFinite(o.updated));
  check(isInt(o.w, 1, MAX_SIDE) && isInt(o.h, 1, MAX_SIDE));
  check(Array.isArray(o.palette) && isInt(o.palette.length, 1, MAX_COLORS));
  check(o.palette.every(c => Array.isArray(c) && c.length === 3 && c.every(v => isInt(v, 0, 255))));
  check(typeof o.cells === 'string' && typeof o.history === 'string');
  const size = o.w * o.h;
  const cells = fromBase64(o.cells);
  check(cells.length === size && cells.every(c => c < o.palette.length));
  const bytes = fromBase64(o.history);
  check(bytes.length % 4 === 0 && bytes.length / 4 <= size);
  const history = new Uint32Array(bytes.buffer);
  const seen = new Uint8Array(size);
  for (const i of history) { check(i < size && !seen[i]); seen[i] = 1; }
  return {
    id: o.id, created: o.created, updated: o.updated, w: o.w, h: o.h,
    palette: o.palette.map(c => c.slice()), cells, history,
  };
}
