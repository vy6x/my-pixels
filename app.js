import { quantize, luminance, floodArea, completionOrder, serialize, deserialize, createGif, buildMp4 } from './core.js';

const $ = selector => document.querySelector(selector);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const rgb = c => `rgb(${c[0]}, ${c[1]}, ${c[2]})`;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function show(screenId) {
  for (const s of document.querySelectorAll('.screen')) s.classList.toggle('hidden', s.id !== screenId);
}

/* ================= Settings: theme and vibration ================= */

// Colors used on the drawing canvases; the rest of the interface is styled in style.css.
const THEMES = {
  dark: {
    bar: '#121214', greyLow: 30, greyRange: 52, cell: '#1a1a1e', number: '#8b8a93',
    mineCell: '#4a4470', mineFar: [110, 102, 160], mineNumber: '#f0eefb', line: 'rgba(255, 255, 255, 0.1)', blank: '#18181b',
  },
  light: {
    bar: '#f6f5f2', greyLow: 205, greyRange: 45, cell: '#fdfdfc', number: '#77767e',
    mineCell: '#bdb6dd', mineFar: [138, 128, 189], mineNumber: '#111111', line: 'rgba(0, 0, 0, 0.14)', blank: '#f4f3ef',
  },
};

// Small preferences and the gallery order use localStorage; pictures are in IndexedDB.
function readSetting(key, fallback) {
  try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
}
function writeSetting(key, value) {
  try { localStorage.setItem(key, value); } catch { /* keep it for this session only */ }
}

let themeName = readSetting('my-pixels-theme', 'dark') === 'light' ? 'light' : 'dark';
let theme = THEMES[themeName];
let hapticsOn = readSetting('my-pixels-haptics', 'on') !== 'off';
const BRUSH_SIZES = [1, 3, 5]; // odd sizes only, so the brush is always centered on the finger
let brushSize = Number(readSetting('my-pixels-brush', '1'));
if (!BRUSH_SIZES.includes(brushSize)) brushSize = 1;

const HIGHLIGHT_NAMES = { purple: 'Purple', red: 'Red', green: 'Green' };
let highlightName = readSetting('my-pixels-highlight', 'purple');
if (!Object.hasOwn(HIGHLIGHT_NAMES, highlightName)) highlightName = 'purple';

// The colors that mark empty squares of the selected number.
function highlightColors(name = highlightName) {
  if (name === 'red') return { near: '#ff2d2d', far: [255, 45, 45], number: '#ffffff' };
  if (name === 'green') return { near: '#28ff6e', far: [40, 255, 110], number: '#000000' };
  return { near: theme.mineCell, far: theme.mineFar, number: theme.mineNumber };
}

function applyTheme() {
  theme = THEMES[themeName];
  document.documentElement.classList.toggle('light', themeName === 'light');
  $('meta[name="theme-color"]').content = theme.bar;
  $('#btn-theme').textContent = `Theme: ${themeName === 'light' ? 'Light' : 'Dark'}`;
}

// iOS has no vibration function for web pages. On iOS 18 to 26.4, toggling a hidden
// system switch during a tap gives a small tick. Elsewhere this silently does nothing.
const hapticSwitch = el('label', 'haptic');
const hapticInput = el('input');
hapticInput.type = 'checkbox';
hapticInput.setAttribute('switch', '');
hapticSwitch.setAttribute('aria-hidden', 'true');
hapticSwitch.append(hapticInput);
document.body.append(hapticSwitch);

function buzz(times = 1) {
  if (!hapticsOn) return;
  hapticSwitch.click();
  for (let n = 1; n < times; n++) setTimeout(() => hapticSwitch.click(), n * 130);
}

let pendingBuzz = 0; // ticks waiting for the finger to lift

/* ================= Storage (IndexedDB, on this device only) ================= */

const DB_NAME = 'my-pixels';
const STORE = 'artworks';
let dbPromise = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' });
      request.onsuccess = () => {
        const db = request.result;
        db.onclose = () => { dbPromise = null; };
        db.onversionchange = () => { db.close(); dbPromise = null; };
        resolve(db);
      };
      request.onerror = () => reject(request.error);
    });
    dbPromise.catch(() => { dbPromise = null; });
  }
  return dbPromise;
}

// Retries once, because iOS can drop the database connection while the app is in the background.
async function transact(mode, action, retry = true) {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = action(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } catch (error) {
    if (!retry) throw error;
    dbPromise = null;
    return transact(mode, action, false);
  }
}
const dbAll = () => transact('readonly', s => s.getAll());
const dbPut = art => transact('readwrite', s => s.put(art));
const dbDelete = id => transact('readwrite', s => s.delete(id));

/* ================= Shared drawing ================= */

// One canvas pixel per cell. Unpainted cells show a faint grey version of the picture,
// except those with the highlighted number.
function pictureCanvas(art, painted, highlight = -1) {
  const canvas = el('canvas');
  canvas.width = art.w;
  canvas.height = art.h;
  const ctx = canvas.getContext('2d');
  const image = ctx.createImageData(art.w, art.h);
  for (let i = 0; i < art.cells.length; i++) {
    const color = art.palette[art.cells[i]];
    const grey = theme.greyLow + Math.round(luminance(color) * theme.greyRange / 255);
    const shown = painted[i] ? color : art.cells[i] === highlight ? highlightColors().far : [grey, grey, grey];
    image.data.set([shown[0], shown[1], shown[2], 255], i * 4);
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}

function paintedFlags(art) {
  const flags = new Uint8Array(art.cells.length);
  for (const i of art.history) flags[i] = 1;
  return flags;
}

function sizeCanvas(canvas) {
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { width: rect.width, height: rect.height, ctx };
}

function swatch(art, color, tag = 'button') {
  const c = art.palette[color];
  const node = el(tag, 'swatch' + (luminance(c) < 135 ? ' light-text' : ''));
  node.style.backgroundColor = rgb(c);
  node.append(el('span', '', String(color + 1)));
  return node;
}

/* ================= Gallery ================= */

async function openGallery() {
  stopReplay();
  endDrag();
  game = null;
  backupFile = null;
  $('#btn-save-backup').classList.add('hidden');
  show('gallery');
  let list = [];
  try {
    list = arrange(await dbAll());
  } catch {
    alert('Could not open on-device storage. Private Browsing may be blocking it.');
  }
  $('#empty').classList.toggle('hidden', list.length > 0);

  $('#cards').replaceChildren(...list.map(art => {
    const total = art.w * art.h;
    const complete = art.history.length === total;
    const card = el('div', 'card');
    const thumb = pictureCanvas(art, paintedFlags(art));
    const status = complete ? 'Completed' : `${Math.floor(art.history.length * 100 / total)}% done`;
    const open = el('button', 'primary', complete ? 'Time-lapse' : 'Resume');
    const remove = el('button', 'danger', 'Delete');
    open.onclick = thumb.onclick = () => (complete ? openReplay(art) : openGame(art));
    remove.onclick = async () => {
      if (!confirm('Delete this picture and its time-lapse? This cannot be undone.')) return;
      await dbDelete(art.id);
      openGallery();
    };
    card.append(thumb, el('p', 'small', `${status} · ${art.w}×${art.h}`), open, remove);
    card.dataset.id = art.id;
    return card;
  }));
}

/* ----- your own order: hold a picture, then drag it ----- */

// The order is a list of picture ids kept beside the other preferences. The pictures are not touched.
const isId = id => typeof id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(id);
function savedOrder() {
  try {
    const ids = JSON.parse(readSetting('my-pixels-order', '[]'));
    return Array.isArray(ids) ? ids.filter(isId) : [];
  } catch { return []; }
}
const saveOrder = ids => writeSetting('my-pixels-order', JSON.stringify(ids));

// Until you move a picture, the most recently used comes first. After that your order stays,
// and new pictures go on top.
function arrange(list) {
  const order = savedOrder();
  if (!order.length) return list.sort((a, b) => b.updated - a.updated);
  const place = new Map(order.map((id, i) => [id, i]));
  list.sort((a, b) => (place.get(a.id) ?? -1) - (place.get(b.id) ?? -1) || b.created - a.created);
  saveOrder(list.map(a => a.id));
  return list;
}

const HOLD_MS = 500;
const EDGE = 90; // holding a picture this close to the top or bottom scrolls the gallery
const cards = $('#cards');
const scroller = cards.parentElement;
let drag = null; // the finger on a picture; drag.lifted is set once it has been held long enough
let droppedAt = 0;

const cardIds = () => Array.from(cards.children, card => card.dataset.id);

function liftCard() {
  const rect = drag.card.getBoundingClientRect();
  drag.lifted = true;
  drag.grabX = drag.x - rect.left;
  drag.grabY = drag.y - rect.top;
  drag.before = cardIds().join();
  drag.card.classList.add('lifted');
  drag.frame = requestAnimationFrame(autoScroll);
}

// Keeps the held picture under the finger, without letting it leave the grid.
function followFinger() {
  const box = cards.getBoundingClientRect();
  const card = drag.card;
  const x = clamp(drag.x - drag.grabX - box.left, 0, box.width - card.offsetWidth);
  const y = clamp(drag.y - drag.grabY - box.top, 0, box.height - card.offsetHeight);
  card.style.translate = `${x - card.offsetLeft}px ${y - card.offsetTop}px`;
}

// Gives the held picture the place under the finger and slides the others out of the way.
function moveCard() {
  const box = cards.getBoundingClientRect();
  const x = clamp(drag.x - box.left, 0, box.width - 1);
  const y = clamp(drag.y - box.top, 0, box.height - 1);
  const list = Array.from(cards.children);
  const from = list.indexOf(drag.card);
  let to = list.findIndex(c => x >= c.offsetLeft && x <= c.offsetLeft + c.offsetWidth &&
    y >= c.offsetTop && y <= c.offsetTop + c.offsetHeight);
  const last = list[list.length - 1];
  // the empty space after the last picture means "put it at the end"
  if (to < 0 && y > last.offsetTop && x > last.offsetLeft + last.offsetWidth) to = list.length - 1;
  if (to < 0 || to === from) return;

  const old = new Map(list.map(c => [c, [c.offsetLeft, c.offsetTop]]));
  list.splice(from, 1);
  list.splice(to, 0, drag.card);
  // only the other pictures are moved in the page, so the touch stays attached to the held one
  for (const c of list.slice(0, to)) cards.insertBefore(c, drag.card);
  for (const c of list.slice(to + 1)) cards.append(c);
  for (const c of list) {
    if (c === drag.card) continue;
    const [left, top] = old.get(c);
    const dx = left - c.offsetLeft, dy = top - c.offsetTop;
    if (dx || dy) c.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: 180, easing: 'ease-out' });
  }
}

function autoScroll() {
  if (!drag?.lifted) return;
  const rect = scroller.getBoundingClientRect();
  const up = rect.top + EDGE - drag.y;
  const down = drag.y - (rect.bottom - EDGE);
  const step = up > 0 ? -Math.min(up, EDGE) / 6 : down > 0 ? Math.min(down, EDGE) / 6 : 0;
  if (step) {
    scroller.scrollTop += step;
    moveCard();
    followFinger();
  }
  drag.frame = requestAnimationFrame(autoScroll);
}

function endDrag() {
  if (!drag) return;
  clearTimeout(drag.timer);
  cancelAnimationFrame(drag.frame);
  drag.card.classList.remove('lifted');
  drag.card.style.translate = '';
  drag = null;
}

cards.addEventListener('touchstart', event => {
  if (drag?.lifted) return; // other fingers are ignored while a picture is held
  endDrag();
  const card = event.target.closest('.card');
  if (!card || event.touches.length !== 1 || event.target.closest('button') || cards.children.length < 2) return;
  const touch = event.touches[0];
  drag = { card, id: touch.identifier, x: touch.clientX, y: touch.clientY, lifted: false };
  drag.timer = setTimeout(liftCard, HOLD_MS);
}, { passive: true });

cards.addEventListener('touchmove', event => {
  if (!drag) return;
  const touch = Array.from(event.changedTouches).find(t => t.identifier === drag.id);
  if (!drag.lifted) {
    // moving before the hold is over means you are scrolling
    if (event.touches.length > 1 || (touch && Math.hypot(touch.clientX - drag.x, touch.clientY - drag.y) > 10)) endDrag();
    return;
  }
  if (event.cancelable) event.preventDefault(); // the page must not scroll under a held picture
  if (!touch) return;
  drag.x = touch.clientX;
  drag.y = touch.clientY;
  moveCard();
  followFinger();
}, { passive: false });

function dropCard(event) {
  if (!drag || !Array.from(event.changedTouches).some(t => t.identifier === drag.id)) return;
  if (drag.lifted) {
    if (event.cancelable) event.preventDefault(); // letting go must not open the picture
    droppedAt = Date.now();
    const ids = cardIds();
    if (ids.join() !== drag.before) {
      saveOrder(ids);
      buzz();
    }
  }
  endDrag();
}
cards.addEventListener('touchend', dropCard, { passive: false });
cards.addEventListener('touchcancel', dropCard);
scroller.addEventListener('scroll', () => { if (drag && !drag.lifted) endDrag(); }, { passive: true });
cards.addEventListener('contextmenu', event => event.preventDefault());
cards.addEventListener('click', event => {
  if (Date.now() - droppedAt < 400) event.stopPropagation();
}, true);

/* ================= New picture ================= */

let photo = null;
let photoUrl = null;
let draft = null;
let size = 80;

function forgetPhoto() {
  if (photoUrl) URL.revokeObjectURL(photoUrl);
  photo = photoUrl = draft = null;
  $('#create-options').classList.add('hidden');
  $('#file-photo').value = '';
}

// Shrinks the photo to the grid size, averaging pixels so fine detail does not turn into noise.
function samplePhoto(image, longSide) {
  const iw = image.naturalWidth, ih = image.naturalHeight;
  const w = iw >= ih ? longSide : Math.max(1, Math.round(longSide * iw / ih));
  const h = iw >= ih ? Math.max(1, Math.round(longSide * ih / iw)) : longSide;
  const block = 4;
  const draw = (source, width, height) => {
    const canvas = el('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff'; // transparent areas become white
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, width, height);
    return canvas;
  };
  const big = draw(image, w * block * 2, h * block * 2);
  const small = draw(big, w * block, h * block);
  const data = small.getContext('2d').getImageData(0, 0, small.width, small.height).data;
  const out = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sum = [0, 0, 0];
      for (let by = 0; by < block; by++) {
        for (let bx = 0; bx < block; bx++) {
          const p = ((y * block + by) * small.width + x * block + bx) * 4;
          sum[0] += data[p]; sum[1] += data[p + 1]; sum[2] += data[p + 2];
        }
      }
      out.set(sum.map(v => Math.round(v / (block * block))), (y * w + x) * 3);
    }
  }
  return { w, h, pixels: out };
}

function updatePreview() {
  if (!photo) return;
  const { w, h, pixels } = samplePhoto(photo, size);
  const { palette, cells } = quantize(pixels, Number($('#colors').value));
  draft = { w, h, palette, cells };
  const picture = pictureCanvas(draft, new Uint8Array(w * h).fill(1));
  const preview = $('#preview');
  preview.width = w;
  preview.height = h;
  preview.getContext('2d').drawImage(picture, 0, 0);
  $('#preview-info').textContent = `${w}×${h} = ${(w * h).toLocaleString('en')} squares, ${palette.length} colors`;
  $('#create-options').classList.remove('hidden');
}

$('#btn-new').onclick = () => { forgetPhoto(); show('create'); };
$('#create-back').onclick = () => { forgetPhoto(); openGallery(); };

$('#file-photo').onchange = event => {
  const file = event.target.files[0];
  if (!file) return;
  forgetPhoto();
  photoUrl = URL.createObjectURL(file);
  const image = new Image();
  image.onload = () => { photo = image; updatePreview(); };
  image.onerror = () => alert('This picture could not be read. Try another one.');
  image.src = photoUrl;
};

$('#sizes').onclick = event => {
  const button = event.target.closest('button');
  if (!button) return;
  size = Number(button.dataset.size);
  for (const b of $('#sizes').children) b.classList.toggle('on', b === button);
  updatePreview();
};
$('#colors').oninput = () => { $('#colors-value').textContent = $('#colors').value; };
$('#colors').onchange = updatePreview;

$('#btn-start').onclick = async () => {
  if (!draft) return;
  const now = Date.now();
  const art = { id: crypto.randomUUID(), created: now, updated: now, ...draft, history: new Uint32Array(0) };
  try {
    await dbPut(art);
  } catch {
    alert('Could not save on this device. Check free space and that Private Browsing is off.');
    return;
  }
  forgetPhoto();
  openGame(art);
};

/* ================= Coloring ================= */

const board = $('#board');
let game = null;
let saveTimer = null;
let toastTimer = null;
let frame = 0;

function toast(message) {
  const node = $('#toast');
  node.textContent = message;
  node.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.add('hidden'), 1800);
}

function openGame(art) {
  const painted = paintedFlags(art);
  const history = new Uint32Array(art.cells.length);
  history.set(art.history);
  const left = new Array(art.palette.length).fill(0);
  art.cells.forEach((c, i) => { if (!painted[i]) left[c]++; });
  game = {
    art, painted, history, left,
    done: art.history.length,
    selected: Math.max(0, left.findIndex(n => n > 0)),
    tool: 'brush',
    dirty: false,
    fresh: 0, // squares painted since the last tick
    findFrom: 0,
    view: { scale: 1, x: 0, y: 0 },
    base: pictureCanvas(art, painted),
  };
  show('color');
  buildPalette();
  closeBrushMenu();
  closeHighlightMenu();
  showHighlight();
  showBrushSize();
  lastBrushTap = 0;
  setTool('brush');
  selectColor(game.selected);
  updateStatus();
  resizeBoard();
  fitView();
}

/* ----- saving ----- */

function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  const current = game;
  if (!current || !current.dirty) return Promise.resolve();
  current.dirty = false;
  current.art = { ...current.art, updated: Date.now(), history: current.history.slice(0, current.done) };
  return dbPut(current.art).catch(() => {
    current.dirty = true;
    toast('Could not save. Check free space.');
  });
}

function scheduleSave() {
  if (!saveTimer) saveTimer = setTimeout(saveNow, 700);
}

document.addEventListener('visibilitychange', () => { if (document.hidden) saveNow(); });
window.addEventListener('pagehide', saveNow);

/* ----- view ----- */

let boardSize = { width: 0, height: 0, ctx: null };

function resizeBoard() {
  if (!game) return;
  boardSize = sizeCanvas(board);
  requestDraw();
}

function fitScale() {
  return Math.min(boardSize.width / game.art.w, boardSize.height / game.art.h) * 0.96;
}

function fitView() {
  const { view, art } = game;
  view.scale = fitScale();
  view.x = (boardSize.width - art.w * view.scale) / 2;
  view.y = (boardSize.height - art.h * view.scale) / 2;
  requestDraw();
}

// Keeps at least part of the picture on screen.
function clampView() {
  const { view, art } = game;
  view.x = clamp(view.x, boardSize.width / 2 - art.w * view.scale, boardSize.width / 2);
  view.y = clamp(view.y, boardSize.height / 2 - art.h * view.scale, boardSize.height / 2);
}

function zoomLimits() {
  const fit = fitScale();
  return [fit * 0.8, Math.max(48, fit * 3)];
}

function requestDraw() {
  if (!frame) frame = requestAnimationFrame(draw);
}

function draw() {
  frame = 0;
  if (!game) return;
  const { width, height, ctx } = boardSize;
  const { art, painted, view, selected, base } = game;
  const s = view.scale;
  ctx.clearRect(0, 0, width, height);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(base, view.x, view.y, art.w * s, art.h * s);

  const x0 = Math.max(0, Math.floor(-view.x / s));
  const y0 = Math.max(0, Math.floor(-view.y / s));
  const x1 = Math.min(art.w - 1, Math.floor((width - view.x) / s));
  const y1 = Math.min(art.h - 1, Math.floor((height - view.y) / s));
  const detailed = s >= 11; // numbers are readable from this zoom level
  const mark = highlightColors();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `${Math.min(18, s * 0.48)}px -apple-system, system-ui, sans-serif`;

  // Zoomed out, the base picture is enough. Zoomed in, only the visible cells are drawn.
  if (detailed) {
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const i = y * art.w + x;
        if (painted[i]) continue;
        const mine = art.cells[i] === selected;
        const px = view.x + x * s, py = view.y + y * s;
        ctx.fillStyle = mine ? mark.near : theme.cell;
        ctx.fillRect(px, py, s + 0.5, s + 0.5);
        ctx.fillStyle = mine ? mark.number : theme.number;
        ctx.fillText(String(art.cells[i] + 1), px + s / 2, py + s / 2);
      }
    }

    ctx.beginPath();
    for (let x = x0; x <= x1 + 1; x++) {
      ctx.moveTo(view.x + x * s, view.y + y0 * s);
      ctx.lineTo(view.x + x * s, view.y + (y1 + 1) * s);
    }
    for (let y = y0; y <= y1 + 1; y++) {
      ctx.moveTo(view.x + x0 * s, view.y + y * s);
      ctx.lineTo(view.x + (x1 + 1) * s, view.y + y * s);
    }
    ctx.strokeStyle = theme.line;
    ctx.lineWidth = 1;
    ctx.stroke();
  }
}

/* ----- palette, tools, status ----- */

function buildPalette() {
  $('#palette').replaceChildren(...game.art.palette.map((_, color) => {
    const button = swatch(game.art, color);
    button.append(el('small'));
    button.onclick = () => selectColor(color);
    return button;
  }));
}

function selectColor(color) {
  game.selected = color;
  game.findFrom = 0;
  game.base = pictureCanvas(game.art, game.painted, color);
  [...$('#palette').children].forEach((b, i) => b.classList.toggle('on', i === color));
  $('#palette').children[color].scrollIntoView({ inline: 'center', block: 'nearest' });
  $('#btn-fill-all').textContent = `Fill all ${color + 1}`;
  requestDraw();
}

function setTool(tool) {
  game.tool = tool;
  $('#tool-brush').classList.toggle('on', tool === 'brush');
  $('#tool-bucket').classList.toggle('on', tool === 'bucket');
  $('#btn-fill-all').classList.toggle('hidden', tool !== 'bucket');
}

function updateStatus() {
  const total = game.art.cells.length;
  $('#progress').textContent = `${Math.floor(game.done * 100 / total)}%`;
  [...$('#palette').children].forEach((b, i) => {
    b.querySelector('small').textContent = game.left[i] ? String(game.left[i]) : '✓';
  });
  $('#done-panel').classList.toggle('hidden', game.done < total);
}

/* ----- brush size: double tap the Brush button ----- */

const DOUBLE_TAP_MILLISECONDS = 400;
const brushMenu = $('#brush-menu');
let lastBrushTap = 0;

const brushMenuOpen = () => !brushMenu.classList.contains('hidden');
const closeBrushMenu = () => brushMenu.classList.add('hidden');

function showBrushSize() {
  $('#tool-brush').textContent = brushSize > 1 ? `Brush ${brushSize}×${brushSize}` : 'Brush';
  for (const b of brushMenu.children) b.classList.toggle('on', Number(b.dataset.size) === brushSize);
}

brushMenu.replaceChildren(...BRUSH_SIZES.map(size => {
  const button = el('button');
  button.dataset.size = size;
  const square = el('i');
  square.style.width = square.style.height = `${size * 4 + 2}px`;
  button.append(square, el('span', '', `${size}×${size}`));
  button.onclick = () => {
    brushSize = size;
    writeSetting('my-pixels-brush', String(size));
    showBrushSize();
    closeBrushMenu();
  };
  return button;
}));

/* ----- highlight color: hold the Find button ----- */

const HOLD_MILLISECONDS = 450;
const highlightMenu = $('#highlight-menu');
const findButton = $('#btn-find');
let holdFindTimer = null;
let findHeld = false;

const highlightMenuOpen = () => !highlightMenu.classList.contains('hidden');
const closeHighlightMenu = () => highlightMenu.classList.add('hidden');

function showHighlight() {
  for (const b of highlightMenu.children) {
    b.classList.toggle('on', b.dataset.name === highlightName);
    b.querySelector('i').style.backgroundColor = rgb(highlightColors(b.dataset.name).far);
  }
  findButton.style.borderColor = highlightName === 'purple' ? '' : highlightColors().near;
}

highlightMenu.replaceChildren(...Object.entries(HIGHLIGHT_NAMES).map(([name, label]) => {
  const button = el('button');
  button.dataset.name = name;
  button.append(el('i'), el('span', '', label));
  button.onclick = () => {
    highlightName = name;
    writeSetting('my-pixels-highlight', name);
    showHighlight();
    closeHighlightMenu();
    if (!game) return;
    game.base = pictureCanvas(game.art, game.painted, game.selected);
    requestDraw();
  };
  // Safari on iPhone can skip the click for a tap that follows a long press,
  // so the color is chosen as soon as the finger lifts from it.
  button.addEventListener('touchend', event => {
    const touch = event.changedTouches[0];
    if (!button.contains(document.elementFromPoint(touch.clientX, touch.clientY))) return;
    if (event.cancelable) event.preventDefault(); // so one tap cannot count twice
    button.click();
  });
  return button;
}));

findButton.addEventListener('pointerdown', () => {
  findHeld = false;
  clearTimeout(holdFindTimer);
  holdFindTimer = setTimeout(() => {
    findHeld = true;
    closeBrushMenu();
    showHighlight();
    highlightMenu.classList.remove('hidden');
  }, HOLD_MILLISECONDS);
});
for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
  findButton.addEventListener(type, () => clearTimeout(holdFindTimer));
}
findButton.addEventListener('contextmenu', event => event.preventDefault());

// A touch anywhere else closes a menu. The picture handles its own touches further down.
document.addEventListener('pointerdown', event => {
  if (event.target === board) return;
  if (!event.target.closest('#brush-menu, #tool-brush')) closeBrushMenu();
  if (!event.target.closest('#highlight-menu, #btn-find')) closeHighlightMenu();
}, true);

/* ----- painting ----- */

// Strict matching: only an unpainted cell carrying the selected number can be painted.
function paint(i) {
  const { art, painted, selected } = game;
  if (i < 0 || painted[i] || art.cells[i] !== selected) return false;
  painted[i] = 1;
  game.history[game.done++] = i;
  game.left[selected]--;
  game.dirty = true;
  const ctx = game.base.getContext('2d');
  ctx.fillStyle = rgb(art.palette[selected]);
  ctx.fillRect(i % art.w, Math.floor(i / art.w), 1, 1);
  return true;
}

function paintMany(list) {
  let count = 0;
  for (const i of list) if (paint(i)) count++;
  if (!count) return;
  game.fresh += count;
  updateStatus();
  scheduleSave();
  requestDraw();
}

// Runs when a finger lifts: save, then move on if this number is finished.
function finishAction() {
  saveNow();
  if (game.fresh) {
    // one tick for painting, two for finishing a number, three for finishing the picture
    pendingBuzz = game.done === game.art.cells.length ? 3 : game.left[game.selected] === 0 ? 2 : 1;
    game.fresh = 0;
  }
  if (game.left[game.selected] === 0) {
    const count = game.left.length;
    for (let step = 1; step < count; step++) {
      const next = (game.selected + step) % count;
      if (game.left[next] > 0) { selectColor(next); break; }
    }
  }
}

function cellAt(point) {
  const { view, art } = game;
  const x = Math.floor((point.x - view.x) / view.scale);
  const y = Math.floor((point.y - view.y) / view.scale);
  return x >= 0 && y >= 0 && x < art.w && y < art.h ? y * art.w + x : -1;
}

// The cells under the brush: a square of brushSize × brushSize around the finger.
function brushCells(point) {
  const { view, art } = game;
  const left = Math.floor((point.x - view.x) / view.scale - (brushSize - 1) / 2);
  const top = Math.floor((point.y - view.y) / view.scale - (brushSize - 1) / 2);
  const cells = [];
  for (let y = Math.max(0, top); y < Math.min(art.h, top + brushSize); y++) {
    for (let x = Math.max(0, left); x < Math.min(art.w, left + brushSize); x++) cells.push(y * art.w + x);
  }
  return cells;
}

// Paints every matching cell along the finger's path, so fast swipes leave no gaps.
function paintLine(from, to) {
  const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / Math.max(1, game.view.scale / 4)));
  const list = [];
  for (let n = 0; n <= steps; n++) {
    list.push(...brushCells({ x: from.x + (to.x - from.x) * n / steps, y: from.y + (to.y - from.y) * n / steps }));
  }
  paintMany(list);
}

function bucketAt(point) {
  const i = cellAt(point);
  if (i < 0) return;
  const { art, selected } = game;
  if (art.cells[i] !== selected) {
    toast(`That square is number ${art.cells[i] + 1}`);
    return;
  }
  paintMany(floodArea(art.cells, art.w, art.h, i));
  finishAction();
}

/* ----- touch: one finger paints, two fingers move and zoom ----- */

const fingers = new Map();
let gesture = null; // 'wait' | 'paint' | 'bucket' | 'pan' | 'pinch'
let startPoint, lastPoint, pinch, holdTimer;

function localPoint(event, canvas = board) {
  const rect = canvas.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

function pinchState() {
  const [a, b] = [...fingers.values()];
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
}

function startPainting() {
  gesture = 'paint';
  clearTimeout(holdTimer);
  paintLine(startPoint, startPoint);
  lastPoint = startPoint;
}

board.addEventListener('pointerdown', event => {
  if (!game) return;
  event.preventDefault();
  try { board.setPointerCapture(event.pointerId); } catch { /* finger already lifted */ }
  const point = localPoint(event);
  fingers.set(event.pointerId, point);
  clearTimeout(holdTimer);
  if (fingers.size === 1) {
    startPoint = lastPoint = point;
    if (brushMenuOpen() || highlightMenuOpen()) {
      closeBrushMenu();
      closeHighlightMenu();
      gesture = 'dismiss'; // no painting, so nothing is colored by accident
    } else if (cellAt(point) < 0) gesture = 'pan';
    else if (game.tool === 'bucket') gesture = 'bucket';
    else {
      // Short pause so that starting a two-finger zoom does not paint by accident.
      gesture = 'wait';
      holdTimer = setTimeout(() => { if (gesture === 'wait') startPainting(); }, 110);
    }
  } else {
    if (gesture === 'paint') finishAction();
    gesture = 'pinch';
    pinch = pinchState();
  }
});

board.addEventListener('pointermove', event => {
  if (!game || !fingers.has(event.pointerId)) return;
  const point = localPoint(event);
  fingers.set(event.pointerId, point);
  const moved = startPoint ? Math.hypot(point.x - startPoint.x, point.y - startPoint.y) : 0;
  const { view } = game;

  if (gesture === 'pinch') {
    if (fingers.size < 2) return;
    const now = pinchState();
    const [low, high] = zoomLimits();
    const k = clamp(view.scale * now.d / pinch.d, low, high) / view.scale;
    view.x = now.x - (pinch.x - view.x) * k;
    view.y = now.y - (pinch.y - view.y) * k;
    view.scale *= k;
    pinch = now;
    clampView();
    requestDraw();
    return;
  }
  if (gesture === 'bucket' && moved > 10) gesture = 'pan';
  if (gesture === 'wait' && moved > 6) startPainting();
  if (gesture === 'paint') paintLine(lastPoint, point);
  if (gesture === 'pan') {
    view.x += point.x - lastPoint.x;
    view.y += point.y - lastPoint.y;
    clampView();
    requestDraw();
  }
  lastPoint = point;
});

function release(event, cancelled) {
  if (!game || !fingers.has(event.pointerId)) return;
  if (!cancelled && fingers.size === 1) {
    if (gesture === 'wait') startPainting(); // a simple tap
    if (gesture === 'bucket') bucketAt(startPoint);
  }
  fingers.delete(event.pointerId);
  if (gesture === 'pinch' && fingers.size >= 2) pinch = pinchState();
  if (fingers.size === 0) {
    clearTimeout(holdTimer);
    if (gesture === 'paint') finishAction();
    gesture = null;
  }
}
board.addEventListener('pointerup', event => release(event, false));
board.addEventListener('pointercancel', event => release(event, true));

// iOS only allows the tick from a real tap, so it happens as the finger lifts.
board.addEventListener('touchend', () => {
  if (pendingBuzz) buzz(pendingBuzz);
  pendingBuzz = 0;
});

document.addEventListener('click', event => {
  if (!event.target.closest('button')) return;
  buzz(pendingBuzz || 1);
  pendingBuzz = 0;
});

// Stops the iOS long-press magnifier over the picture.
board.addEventListener('touchstart', event => event.preventDefault(), { passive: false });

// Stops Safari from zooming the whole page.
document.addEventListener('gesturestart', event => event.preventDefault());

$('#tool-brush').onclick = event => {
  setTool('brush');
  const double = event.timeStamp - lastBrushTap < DOUBLE_TAP_MILLISECONDS;
  lastBrushTap = double ? 0 : event.timeStamp;
  if (brushMenuOpen()) closeBrushMenu();
  else if (double) brushMenu.classList.remove('hidden');
};
$('#tool-bucket').onclick = () => setTool('bucket');
$('#btn-fill-all').onclick = () => {
  const list = [];
  game.art.cells.forEach((c, i) => { if (c === game.selected) list.push(i); });
  paintMany(list);
  finishAction();
};
$('#btn-fit').onclick = fitView;
$('#btn-find').onclick = () => {
  if (findHeld) { findHeld = false; return; } // that press opened the color menu
  if (highlightMenuOpen()) return closeHighlightMenu();
  const { art, painted, selected, view } = game;
  const total = art.cells.length;
  for (let n = 0; n < total; n++) {
    const i = (game.findFrom + n) % total;
    if (painted[i] || art.cells[i] !== selected) continue;
    view.scale = Math.max(view.scale, 24);
    view.x = boardSize.width / 2 - (i % art.w + 0.5) * view.scale;
    view.y = boardSize.height / 2 - (Math.floor(i / art.w) + 0.5) * view.scale;
    game.findFrom = i + 1;
    requestDraw();
    return;
  }
  toast('This number is finished');
};
$('#color-back').onclick = async () => { await saveNow(); openGallery(); };
$('#btn-watch').onclick = async () => { await saveNow(); openReplay(game.art); };

/* ================= Time-lapse ================= */

const SPEEDS = [2, 4, 8, 16, 32, 64, 128];
const CELLS_PER_SECOND = 10; // the 1× rate
let replay = null;

function openReplay(art) {
  stopReplay();
  game = null;
  show('replay');
  const speed = SPEEDS.find(s => art.history.length / (CELLS_PER_SECOND * s) <= 30) || SPEEDS[SPEEDS.length - 1];
  const order = completionOrder(art.cells, art.history, art.palette.length);
  replay = {
    art, order, speed,
    position: 0, drawn: 0, playing: true, time: 0, frame: 0,
    base: el('canvas'),
    screen: sizeCanvas($('#replay-canvas')),
    view: { zoom: 1, cx: art.w / 2, cy: art.h / 2 }, // cx, cy: the picture point at the screen's center
    anim: null,
  };
  replayFingers.clear();
  replay.base.width = art.w;
  replay.base.height = art.h;
  clearReplayPicture();
  $('#seek').max = art.history.length;
  $('#order').replaceChildren(...order.map(o => swatch(art, o.color, 'div')));
  showSpeed();
  $('#btn-play').textContent = 'Pause';
  replay.frame = requestAnimationFrame(tick);
}

function stopReplay() {
  resetExport();
  if (replay) cancelAnimationFrame(replay.frame);
  replay = null;
}

function clearReplayPicture() {
  const ctx = replay.base.getContext('2d');
  ctx.fillStyle = theme.blank;
  ctx.fillRect(0, 0, replay.art.w, replay.art.h);
  replay.drawn = 0;
}

function renderReplay() {
  const { art, base, screen, order } = replay;
  const target = Math.floor(replay.position);
  if (target < replay.drawn) clearReplayPicture();
  const ctx = base.getContext('2d');
  for (; replay.drawn < target; replay.drawn++) {
    const i = art.history[replay.drawn];
    ctx.fillStyle = rgb(art.palette[art.cells[i]]);
    ctx.fillRect(i % art.w, Math.floor(i / art.w), 1, 1);
  }
  const { scale, x, y } = replayLayout();
  screen.ctx.clearRect(0, 0, screen.width, screen.height);
  screen.ctx.imageSmoothingEnabled = false;
  screen.ctx.drawImage(base, x, y, art.w * scale, art.h * scale);
  $('#seek').value = target;
  [...$('#order').children].forEach((node, n) => node.classList.toggle('reached', target >= order[n].at));
}

function tick(time) {
  if (!replay) return;
  const elapsed = replay.time ? Math.min(0.1, (time - replay.time) / 1000) : 0;
  replay.time = time;
  if (replay.playing) {
    replay.position = Math.min(replay.art.history.length, replay.position + elapsed * CELLS_PER_SECOND * replay.speed);
    if (replay.position >= replay.art.history.length) {
      replay.playing = false;
      $('#btn-play').textContent = 'Play';
    }
  }
  animateReplayView(time);
  renderReplay();
  replay.frame = requestAnimationFrame(tick);
}

/* ----- zooming the time-lapse, while it plays or while paused ----- */

const FIT_MILLISECONDS = 450;
const replayCanvas = $('#replay-canvas');
const replayFingers = new Map();

function replayLayout() {
  const { art, screen, view } = replay;
  const fit = Math.min(screen.width / art.w, screen.height / art.h) * 0.96;
  const scale = fit * view.zoom;
  return { fit, scale, x: screen.width / 2 - view.cx * scale, y: screen.height / 2 - view.cy * scale };
}

// Centered while the picture is smaller than the screen; no empty gaps once it is larger.
function clampReplayView() {
  const { art, screen, view } = replay;
  const { scale } = replayLayout();
  const hold = (center, length, room) => {
    const half = room / (2 * scale);
    return length <= half * 2 ? length / 2 : clamp(center, half, length - half);
  };
  view.cx = hold(view.cx, art.w, screen.width);
  view.cy = hold(view.cy, art.h, screen.height);
}

// Moves the point under `from` to `to`, zooming by `factor`.
function moveReplayView(from, to, factor) {
  const { screen, view } = replay;
  const { fit, scale } = replayLayout();
  const px = view.cx + (from.x - screen.width / 2) / scale;
  const py = view.cy + (from.y - screen.height / 2) / scale;
  view.zoom = clamp(view.zoom * factor, 1, Math.max(3, 48 / fit));
  view.cx = px - (to.x - screen.width / 2) / (fit * view.zoom);
  view.cy = py - (to.y - screen.height / 2) / (fit * view.zoom);
  clampReplayView();
}

// Glides back to the normal place and size without stopping the time-lapse.
function fitReplay() {
  const { art, screen } = replay;
  const from = replayLayout();
  const to = { scale: from.fit, x: (screen.width - art.w * from.fit) / 2, y: (screen.height - art.h * from.fit) / 2 };
  replay.anim = { start: performance.now(), from, to };
}

function animateReplayView(time) {
  const { anim, view, screen } = replay;
  if (!anim) return;
  const t = clamp((time - anim.start) / FIT_MILLISECONDS, 0, 1);
  const eased = 1 - (1 - t) ** 3;
  const mix = key => anim.from[key] + (anim.to[key] - anim.from[key]) * eased;
  const scale = mix('scale');
  view.zoom = scale / anim.to.scale;
  view.cx = (screen.width / 2 - mix('x')) / scale;
  view.cy = (screen.height / 2 - mix('y')) / scale;
  if (t === 1) replay.anim = null;
}

// The point between the first two fingers (or the only finger) and how far apart they are.
function replayTouch() {
  const [a, b = a] = [...replayFingers.values()];
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) };
}

replayCanvas.addEventListener('pointerdown', event => {
  if (!replay) return;
  event.preventDefault();
  try { replayCanvas.setPointerCapture(event.pointerId); } catch { /* finger already lifted */ }
  if (event.isPrimary) replayFingers.clear();
  replayFingers.set(event.pointerId, localPoint(event, replayCanvas));
  replay.anim = null;
});
replayCanvas.addEventListener('pointermove', event => {
  if (!replay || !replayFingers.has(event.pointerId)) return;
  const before = replayTouch();
  replayFingers.set(event.pointerId, localPoint(event, replayCanvas));
  const after = replayTouch();
  moveReplayView(before, after, before.d && after.d ? after.d / before.d : 1);
});
for (const type of ['pointerup', 'pointercancel']) {
  replayCanvas.addEventListener(type, event => replayFingers.delete(event.pointerId));
}
replayCanvas.addEventListener('touchstart', event => event.preventDefault(), { passive: false });

function restartReplay() {
  replay.position = 0;
  replay.playing = true;
  $('#btn-play').textContent = 'Pause';
}

function showSpeed() {
  for (const b of $('#speeds').children) b.classList.toggle('on', Number(b.dataset.speed) === replay.speed);
}

$('#speeds').replaceChildren(...SPEEDS.map(speed => {
  const button = el('button', '', `${speed}×`);
  button.dataset.speed = speed;
  button.onclick = () => { replay.speed = speed; showSpeed(); };
  return button;
}));
$('#btn-play').onclick = () => {
  if (replay.position >= replay.art.history.length) return restartReplay();
  replay.playing = !replay.playing;
  $('#btn-play').textContent = replay.playing ? 'Pause' : 'Play';
};
$('#btn-restart').onclick = restartReplay;
$('#btn-replay-fit').onclick = fitReplay;
$('#seek').oninput = () => {
  replay.position = Number($('#seek').value);
  replay.playing = false;
  $('#btn-play').textContent = 'Play';
};
$('#replay-back').onclick = openGallery;

new ResizeObserver(() => {
  if (game) resizeBoard();
}).observe(board);
new ResizeObserver(() => {
  if (replay) replay.screen = sizeCanvas($('#replay-canvas'));
}).observe($('#replay-canvas'));

/* ================= Backup ================= */

let backupFile = null;

// Two taps: iOS only opens the share sheet directly from a fresh tap.
$('#btn-export').onclick = async () => {
  const list = await dbAll();
  if (!list.length) return alert('There is nothing to export yet.');
  const data = JSON.stringify({ app: 'my-pixels', version: 1, artworks: list.map(serialize), order: savedOrder() });
  const day = new Date().toISOString().slice(0, 10);
  backupFile = new File([data], `my-pixels-backup-${day}.json`, { type: 'application/json' });
  $('#btn-save-backup').classList.remove('hidden');
};

function downloadFile(file) {
  const link = el('a');
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

$('#btn-save-backup').onclick = async () => {
  if (!backupFile) return;
  if (navigator.canShare && navigator.canShare({ files: [backupFile] })) {
    try {
      await navigator.share({ files: [backupFile] });
    } catch (error) {
      if (error.name !== 'AbortError') downloadFile(backupFile);
    }
  } else {
    downloadFile(backupFile);
  }
};

$('#file-backup').onchange = async event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'my-pixels' || !Array.isArray(data.artworks)) throw new Error('Wrong file');
    const incoming = data.artworks.map(deserialize); // check everything before saving anything
    const current = new Map((await dbAll()).map(a => [a.id, a]));
    let count = 0;
    for (const art of incoming) {
      const old = current.get(art.id);
      if (old && old.updated >= art.updated) continue; // never replace newer progress
      await dbPut(art);
      count++;
    }
    // restore your gallery order, unless this device already has one of its own
    if (!savedOrder().length && Array.isArray(data.order)) saveOrder(data.order.filter(isId));
    await openGallery();
    alert(`Imported ${count} picture${count === 1 ? '' : 's'}.`);
  } catch {
    alert('That file is not a valid backup.');
  }
};

/* ================= Export, from the time-lapse ================= */

// Everything here is made on the phone. Files leave the app only through the share menu you open.
const EXPORT_CELLS_PER_SECOND = CELLS_PER_SECOND * 128; // the 128× speed
const LEAD_SECONDS = 0.5; // the blank canvas at the start
const HOLD_SECONDS = 2; // the finished picture at the end
const exportSheet = $('#export-sheet');
const exportPanel = $('#export-panel');
let sheet = null; // while the export menu is open: { art, png, file, job }
let replayToastTimer = null;

const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const scaleFor = (art, longSide) => Math.max(1, Math.floor(longSide / Math.max(art.w, art.h)));
const stopIfCancelled = job => { if (job.cancelled) throw new Error('Cancelled'); };

function replayToast(message) {
  const node = $('#replay-toast');
  node.textContent = message;
  node.classList.remove('hidden');
  clearTimeout(replayToastTimer);
  replayToastTimer = setTimeout(() => node.classList.add('hidden'), 2500);
}

function fileName(extension) {
  const d = new Date();
  const two = n => String(n).padStart(2, '0');
  return `my-pixels-${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}-` +
    `${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}.${extension}`;
}

// The finished picture, one canvas pixel per cell.
function finishedPicture(art) {
  return pictureCanvas(art, new Uint8Array(art.cells.length).fill(1));
}

function upscale(source, scale) {
  const canvas = el('canvas');
  canvas.width = source.width * scale;
  canvas.height = source.height * scale;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function makeGif(art, job, progress) {
  const total = art.history.length;
  const blank = art.palette.length; // the color index after the picture's own colors
  const background = [1, 3, 5].map(i => parseInt(theme.blank.slice(i, i + 2), 16));
  const gif = createGif(art.w, art.h, scaleFor(art, 1200), [...art.palette, background]);
  const cells = new Uint8Array(art.cells.length).fill(blank);
  const step = EXPORT_CELLS_PER_SECOND / 20; // 20 frames a second
  gif.add(cells, LEAD_SECONDS * 100);
  for (let drawn = 0, n = 1; drawn < total; n++) {
    for (const end = Math.min(total, drawn + step); drawn < end; drawn++) {
      cells[art.history[drawn]] = art.cells[art.history[drawn]];
    }
    gif.add(cells, drawn === total ? HOLD_SECONDS * 100 : 5);
    if (n % 8 === 0) {
      progress(drawn / total);
      await pause(0);
      stopIfCancelled(job);
    }
  }
  return new Blob(gif.finish(), { type: 'image/gif' });
}

// Finds the largest size and H.264 setting this device can encode.
async function videoSetup(art) {
  if (!window.VideoEncoder) throw new Error('This browser cannot make videos.');
  for (const longSide of [1920, 1280]) {
    let scale = scaleFor(art, longSide);
    // video needs even dimensions
    if (art.w * scale % 2 || art.h * scale % 2) scale = scale > 1 ? scale - 1 : 2;
    const width = art.w * scale, height = art.h * scale;
    for (const codec of ['avc1.640033', 'avc1.4d0033', 'avc1.420033', 'avc1.640028']) {
      const config = {
        codec, width, height, framerate: 30,
        bitrate: Math.round(width * height * 30 * 0.12), avc: { format: 'avc' },
      };
      try {
        if ((await VideoEncoder.isConfigSupported(config)).supported) return config;
      } catch { /* try the next one */ }
    }
  }
  throw new Error('This device cannot encode the video.');
}

async function makeVideo(art, job, progress) {
  const fps = 30;
  const config = await videoSetup(art);
  const samples = [];
  let description = null, colorSpace = null, failure = null;
  const encoder = new VideoEncoder({
    output(chunk, metadata) {
      const decoder = metadata?.decoderConfig;
      if (decoder?.description) {
        const d = decoder.description;
        description = new Uint8Array(ArrayBuffer.isView(d) ? d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) : d.slice(0));
        colorSpace = decoder.colorSpace?.toJSON ? decoder.colorSpace.toJSON() : decoder.colorSpace;
      }
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      samples.push({ data, key: chunk.type === 'key', frame: Math.round(chunk.timestamp * fps / 1e6) });
    },
    error(error) { failure = error; },
  });

  try {
    encoder.configure(config);
    const base = el('canvas');
    base.width = art.w;
    base.height = art.h;
    const paint = base.getContext('2d');
    paint.fillStyle = theme.blank;
    paint.fillRect(0, 0, art.w, art.h);
    const frame = el('canvas');
    frame.width = config.width;
    frame.height = config.height;
    const ctx = frame.getContext('2d', { alpha: false });
    ctx.imageSmoothingEnabled = false;

    const total = art.history.length;
    const lead = Math.round(LEAD_SECONDS * fps);
    const frames = lead + Math.ceil(total * fps / EXPORT_CELLS_PER_SECOND) + HOLD_SECONDS * fps;
    let drawn = 0;
    for (let n = 0; n < frames; n++) {
      const target = Math.max(0, Math.min(total, Math.floor((n - lead + 1) * EXPORT_CELLS_PER_SECOND / fps)));
      for (; drawn < target; drawn++) {
        const i = art.history[drawn];
        paint.fillStyle = rgb(art.palette[art.cells[i]]);
        paint.fillRect(i % art.w, Math.floor(i / art.w), 1, 1);
      }
      ctx.drawImage(base, 0, 0, config.width, config.height);
      const picture = new VideoFrame(frame, { timestamp: Math.round(n * 1e6 / fps), duration: Math.round(1e6 / fps) });
      encoder.encode(picture, { keyFrame: n % (fps * 2) === 0 });
      picture.close();
      // do not get too far ahead of the encoder
      while (encoder.encodeQueueSize > 6 && !failure) {
        await pause(4);
        stopIfCancelled(job);
      }
      if (failure) throw failure;
      if (n % 10 === 0) {
        progress(n / frames);
        await pause(0);
        stopIfCancelled(job);
      }
    }
    await encoder.flush();
    if (failure) throw failure;
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }
  if (!description || !samples.length) throw new Error('The encoder returned nothing.');
  const parts = buildMp4({ width: config.width, height: config.height, fps, config: description, colorSpace, samples });
  return new Blob(parts, { type: 'video/mp4' });
}

/* ----- the export menu ----- */

function showPanel(name) {
  // keep the menu's height for the other views, so the picture does not jump
  const height = $('#export-menu').offsetHeight;
  if (height) for (const id of ['progress', 'ready']) $(`#export-${id}`).style.minHeight = `${height}px`;
  for (const id of ['menu', 'progress', 'ready']) $(`#export-${id}`).classList.toggle('hidden', id !== name);
}

function showReady(title, note, canSave) {
  $('#ready-title').textContent = title;
  $('#ready-note').textContent = note;
  $('#export-save').classList.toggle('hidden', !canSave);
  showPanel('ready');
}

function openExport() {
  if (!replay || sheet) return;
  cancelAnimationFrame(replay.frame); // the time-lapse waits where it is
  const art = replay.art;
  const picture = finishedPicture(art);
  const preview = $('#export-preview');
  preview.width = art.w;
  preview.height = art.h;
  preview.getContext('2d').drawImage(picture, 0, 0);

  const opened = sheet = { art, png: null, file: null, job: null };
  // prepared now, so that the share menu can open straight from your tap
  $('#export-image').disabled = true;
  upscale(picture, scaleFor(art, 2400)).toBlob(blob => {
    if (!blob || sheet !== opened) return;
    opened.png = new File([blob], fileName('png'), { type: 'image/png' });
    $('#export-image').disabled = false;
  }, 'image/png');

  const seconds = Math.round(LEAD_SECONDS + art.history.length / EXPORT_CELLS_PER_SECOND + HOLD_SECONDS);
  $('#video-note').textContent = `MP4 · 128× · ${seconds} seconds`;
  showPanel('menu');
  exportSheet.classList.remove('hidden');
}

function resetExport() {
  if (sheet?.job) sheet.job.cancelled = true;
  sheet = null;
  exportPanel.style.translate = '';
  exportSheet.classList.add('hidden');
}

function closeExport() {
  if (!sheet) return;
  resetExport();
  if (!replay) return;
  replay.time = 0; // carry on without jumping ahead
  replay.frame = requestAnimationFrame(tick);
}

async function shareFile(file) {
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (error) {
      if (error.name === 'AbortError' || error.name === 'InvalidStateError') return;
    }
  }
  downloadFile(file);
}

async function makeAnimation(kind) {
  const current = sheet;
  if (!current || current.job) return;
  const job = current.job = { cancelled: false };
  const name = kind === 'video' ? 'video' : 'GIF';
  const progress = done => {
    if (job.cancelled) return;
    $('#export-status').textContent = `Making your ${name}… ${Math.floor(done * 100)}%`;
    $('#export-bar i').style.width = `${done * 100}%`;
  };
  progress(0);
  showPanel('progress');
  const lock = navigator.wakeLock?.request('screen').catch(() => null); // keep the screen on
  try {
    const blob = await (kind === 'video' ? makeVideo : makeGif)(current.art, job, progress);
    if (job.cancelled) return;
    current.file = new File([blob], fileName(kind === 'video' ? 'mp4' : 'gif'), { type: blob.type });
    const size = blob.size < 1e6 ? `${Math.ceil(blob.size / 1000)} KB` : `${(blob.size / 1e6).toFixed(1)} MB`;
    showReady(`${kind === 'video' ? 'Video' : 'GIF'} ready · ${size}`,
      `Tap the button, then choose “Save ${kind === 'video' ? 'Video' : 'Image'}”.`, true);
  } catch (error) {
    if (!job.cancelled) showReady(`Could not make the ${name}`, error.message || String(error), false);
  } finally {
    if (current.job === job) current.job = null;
    lock?.then(held => held?.release());
  }
}

async function copyAndDraw() {
  const current = sheet;
  if (!current || current.copying) return;
  current.copying = true;
  const { w, h, palette, cells } = current.art;
  const now = Date.now();
  try {
    await dbPut({
      id: crypto.randomUUID(), created: now, updated: now, w, h,
      palette: palette.map(color => color.slice()), cells: cells.slice(), history: new Uint32Array(0),
    });
  } catch {
    current.copying = false;
    if (sheet === current) showReady('Could not add the drawing', 'Check the free space on your phone.', false);
    return;
  }
  if (sheet === current) closeExport();
  replayToast('New drawing added to Gallery');
}

$('#btn-export-art').onclick = openExport;
$('#export-close').onclick = closeExport;
$('#export-image').onclick = () => sheet?.png && shareFile(sheet.png);
$('#export-video').onclick = () => makeAnimation('video');
$('#export-gif').onclick = () => makeAnimation('gif');
$('#export-copy').onclick = copyAndDraw;
$('#export-save').onclick = () => sheet?.file && shareFile(sheet.file);
$('#export-back').onclick = () => showPanel('menu');
$('#export-cancel').onclick = () => {
  if (sheet?.job) {
    sheet.job.cancelled = true;
    sheet.job = null;
  }
  showPanel('menu');
};
// tapping the picture area or swiping down closes it, unless something is being made
$('#export-area').onclick = event => {
  if (event.target.id !== 'export-close' && !sheet?.job) closeExport();
};
let swipeFrom = null, swipeBy = 0;
exportSheet.addEventListener('touchstart', event => {
  swipeFrom = event.touches.length === 1 && !sheet?.job ? event.touches[0].clientY : null;
  swipeBy = 0;
}, { passive: true });
exportSheet.addEventListener('touchmove', event => {
  if (swipeFrom === null) return;
  swipeBy = Math.max(0, event.touches[0].clientY - swipeFrom);
  exportPanel.style.translate = `0 ${swipeBy}px`;
}, { passive: true });
for (const type of ['touchend', 'touchcancel']) {
  exportSheet.addEventListener(type, () => {
    exportPanel.style.translate = '';
    if (swipeFrom !== null && swipeBy > 80) closeExport();
    swipeFrom = null;
    swipeBy = 0;
  });
}

/* ================= Start ================= */

$('#btn-theme').onclick = () => {
  themeName = themeName === 'dark' ? 'light' : 'dark';
  writeSetting('my-pixels-theme', themeName);
  applyTheme();
  openGallery(); // redraw the thumbnails
};

const showHaptics = () => { $('#btn-haptics').textContent = `Vibration: ${hapticsOn ? 'On' : 'Off'}`; };
$('#btn-haptics').onclick = () => {
  hapticsOn = !hapticsOn;
  writeSetting('my-pixels-haptics', hapticsOn ? 'on' : 'off');
  showHaptics();
};

applyTheme();
showHaptics();

const installed = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
$('#install-hint').classList.toggle('hidden', installed);

// Ask the browser not to clear this app's data.
navigator.storage?.persist?.().catch(() => {});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.serviceWorker.ready.then(() => { $('#offline-note').textContent = 'Ready to work offline ✓'; });
}

openGallery();
