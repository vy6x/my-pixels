// Pure logic only: no screen, no network, no storage.

export const MAX_SIDE = 256;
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

/* ---------- Export: GIF ---------- */

// A looping GIF of a picture that changes cell by cell. `colors` holds up to 255 [r, g, b] entries
// and each cell is drawn as a scale × scale block. A frame stores only the area that changed.
export function createGif(w, h, scale, colors) {
  const width = w * scale, height = h * scale;
  const KEEP = 255; // transparent: leave what the previous frame drew
  const two = v => [v & 255, v >> 8];
  const palette = new Uint8Array(768);
  colors.forEach((c, i) => palette.set(c, i * 3));
  const parts = [
    Uint8Array.from([71, 73, 70, 56, 57, 97, ...two(width), ...two(height), 0xf7, 0, 0]), // "GIF89a"
    palette,
    // "NETSCAPE2.0": repeat forever
    Uint8Array.from([0x21, 0xff, 11, 78, 69, 84, 83, 67, 65, 80, 69, 50, 46, 48, 3, 1, 0, 0, 0]),
  ];
  const codes = new Int16Array(4096 * 256); // (code so far, next color) -> longer code
  const used = [];
  let previous = null;

  // LZW compression, as the GIF format requires it.
  function compress(rows, repeat) {
    const out = [];
    let buffer = 0, bits = 0, size = 9, next = 258, prefix = -1;
    const emit = code => {
      buffer |= code << bits;
      bits += size;
      while (bits >= 8) { out.push(buffer & 255); buffer >>>= 8; bits -= 8; }
    };
    const reset = () => {
      for (const key of used) codes[key] = 0;
      used.length = 0;
      size = 9;
      next = 258;
    };
    emit(256);
    for (const row of rows) {
      for (let r = 0; r < repeat; r++) {
        for (let x = 0; x < row.length; x++) {
          const color = row[x];
          if (prefix < 0) { prefix = color; continue; }
          const key = prefix << 8 | color;
          if (codes[key]) { prefix = codes[key]; continue; }
          emit(prefix);
          if (next === 4096) {
            emit(256);
            reset();
          } else {
            if (next >= 1 << size) size++;
            codes[key] = next++;
            used.push(key);
          }
          prefix = color;
        }
      }
    }
    emit(prefix);
    emit(257);
    if (bits) out.push(buffer & 255);
    reset();

    const blocks = new Uint8Array(1 + out.length + Math.ceil(out.length / 255) + 1);
    blocks[0] = 8;
    let at = 1;
    for (let i = 0; i < out.length; i += 255) {
      const chunk = out.slice(i, i + 255);
      blocks[at++] = chunk.length;
      blocks.set(chunk, at);
      at += chunk.length;
    }
    return blocks;
  }

  return {
    // `cells` holds one color index per cell; `delay` is in hundredths of a second.
    add(cells, delay) {
      let left = 0, top = 0, right = w - 1, bottom = h - 1;
      if (previous) {
        left = w; top = h; right = -1; bottom = -1;
        for (let i = 0; i < cells.length; i++) {
          if (cells[i] === previous[i]) continue;
          const x = i % w, y = (i - x) / w;
          if (x < left) left = x;
          if (x > right) right = x;
          if (y < top) top = y;
          if (y > bottom) bottom = y;
        }
        if (right < 0) left = top = right = bottom = 0;
      }
      const rows = [];
      for (let y = top; y <= bottom; y++) {
        const row = new Uint8Array((right - left + 1) * scale);
        for (let x = left; x <= right; x++) {
          const i = y * w + x;
          const color = previous && previous[i] === cells[i] ? KEEP : cells[i];
          row.fill(color, (x - left) * scale, (x - left + 1) * scale);
        }
        rows.push(row);
      }
      parts.push(
        Uint8Array.from([0x21, 0xf9, 4, 5, ...two(delay), KEEP, 0,
          0x2c, ...two(left * scale), ...two(top * scale),
          ...two((right - left + 1) * scale), ...two((bottom - top + 1) * scale), 0]),
        compress(rows, scale),
      );
      previous = cells.slice();
    },
    finish() {
      return [...parts, Uint8Array.of(0x3b)];
    },
  };
}

/* ---------- Export: MP4 ---------- */

const join = items => {
  const out = new Uint8Array(items.reduce((n, item) => n + item.length, 0));
  let at = 0;
  for (const item of items) { out.set(item, at); at += item.length; }
  return out;
};
const u16 = (...values) => Uint8Array.from(values.flatMap(v => [v >> 8 & 255, v & 255]));
const u32 = (...values) => Uint8Array.from(values.flatMap(v => [v >>> 24 & 255, v >>> 16 & 255, v >>> 8 & 255, v & 255]));
const ascii = text => Uint8Array.from(text, ch => ch.charCodeAt(0));
const box = (type, ...items) => {
  const body = join(items);
  return join([u32(body.length + 8), ascii(type), body]);
};
const fullBox = (type, version, flags, ...items) => box(type, u32(version * 0x1000000 + flags), ...items);

// Color description codes from the video standards.
const PRIMARIES = { bt709: 1, bt470bg: 5, smpte170m: 6 };
const TRANSFER = { bt709: 1, smpte170m: 6, 'iec61966-2-1': 13 };
const MATRIX = { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6 };

// Wraps H.264 frames from the phone's video encoder in an MP4 file.
// `samples` are in the order the encoder produced them: { data, key, frame }.
export function buildMp4({ width, height, fps, config, colorSpace, samples }) {
  const scale = fps * 1000; // time units per second; every frame lasts 1000 units
  const duration = samples.length * 1000;
  const identity = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);
  const offsets = samples.map((s, i) => (s.frame - i) * 1000); // display time minus decode time
  const keys = samples.flatMap((s, i) => (s.key ? [i + 1] : []));

  let color = [];
  const c = colorSpace || {};
  if (c.primaries in PRIMARIES && c.transfer in TRANSFER && c.matrix in MATRIX) {
    color = [box('colr', ascii('nclx'), u16(PRIMARIES[c.primaries], TRANSFER[c.transfer], MATRIX[c.matrix]),
      Uint8Array.of(c.fullRange ? 0x80 : 0))];
  }
  const entry = box('avc1',
    new Uint8Array(6), u16(1), new Uint8Array(16), u16(width, height), u32(0x480000, 0x480000, 0),
    u16(1), new Uint8Array(32), u16(24, 0xffff), box('avcC', config), ...color);

  const movie = start => box('moov',
    fullBox('mvhd', 0, 0, u32(0, 0, scale, duration, 0x10000), u16(0x100, 0), u32(0, 0), identity, new Uint8Array(24), u32(2)),
    box('trak',
      fullBox('tkhd', 0, 3, u32(0, 0, 1, 0, duration, 0, 0), u16(0, 0, 0, 0), identity, u32(width * 0x10000, height * 0x10000)),
      box('mdia',
        fullBox('mdhd', 0, 0, u32(0, 0, scale, duration), u16(0x55c4, 0)),
        fullBox('hdlr', 0, 0, u32(0), ascii('vide'), u32(0, 0, 0), ascii('VideoHandler\0')),
        box('minf',
          fullBox('vmhd', 0, 1, u16(0, 0, 0, 0)),
          box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1))),
          box('stbl',
            fullBox('stsd', 0, 0, u32(1), entry),
            fullBox('stts', 0, 0, u32(1, samples.length, 1000)),
            ...(offsets.some(o => o) ? [fullBox('ctts', 1, 0, u32(samples.length), u32(...offsets.flatMap(o => [1, o])))] : []),
            fullBox('stss', 0, 0, u32(keys.length), u32(...keys)),
            fullBox('stsc', 0, 0, u32(1, 1, samples.length, 1)),
            fullBox('stsz', 0, 0, u32(0, samples.length), u32(...samples.map(s => s.data.length))),
            fullBox('stco', 0, 0, u32(1, start)))))));

  const type = box('ftyp', ascii('isom'), u32(512), ascii('isomiso2avc1mp41'));
  // the frame data comes after the index, so build the index once just to measure it
  const start = type.length + movie(0).length + 8;
  const bytes = samples.reduce((n, s) => n + s.data.length, 0);
  return [type, movie(start), u32(bytes + 8), ascii('mdat'), ...samples.map(s => s.data)];
}
