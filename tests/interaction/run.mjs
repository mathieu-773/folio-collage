// Folio interaction regression suite.
//
// One command:  npm run test:interaction
// Spawns its own vite dev server on a free port, drives headless
// Chromium (puppeteer-core) against a seeded project, prints a
// pass/fail summary and exits non-zero on any failure. No agent
// tokens, no network beyond localhost, no screenshots unless a
// group fails (then: test-results/interaction/<group>.png).
//
// Env overrides:
//   FOLIO_URL    use an already-running dev server instead of spawning
//   CHROME_PATH  Chromium / chrome-headless-shell executable
//   ONLY         comma list of group names to run (see --list)
//
// Coverage = the regression-shaped bugs of Dec 2026: frame drag vs
// marquee, crop double-press, tray scroll invariant on drop,
// highlight vs selection, transition G (no tilt/scale), quick-look,
// rescan metadata-only (no ML endpoint), undo compose/shuffle/
// page-add, gutter reflow, apply-all vs locked, pages-zone live
// switch, template slider alignment, export-dialog exclusivity.
import { spawn, execSync } from 'node:child_process';
import { existsSync, globSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = path.join(ROOT, 'test-results/interaction');
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- puppeteer + chromium resolution ----------
let puppeteer;
try { puppeteer = (await import('puppeteer-core')).default; }
catch {
  const fallback = process.env.HOME + '/workspace/tools/headless-test/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';
  if (!existsSync(fallback)) {
    console.error('puppeteer-core not found. Run: npm i -D puppeteer-core');
    process.exit(2);
  }
  puppeteer = (await import(fallback)).default;
}
function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const globbed = globSync(process.env.HOME +
    '/workspace/tools/headless-test/browsers/chrome-headless-shell/linux-*/chrome-headless-shell-linux64/chrome-headless-shell')[0];
  if (globbed) return globbed;
  for (const bin of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']) {
    try { return execSync(`command -v ${bin}`, { encoding: 'utf8' }).trim(); } catch { /* next */ }
  }
  return null;
}

// ---------- vite ----------
async function startVite() {
  if (process.env.FOLIO_URL) return { url: process.env.FOLIO_URL, kill: () => {} };
  const port = 5317 + (process.pid % 400);
  const localVite = path.join(ROOT, 'node_modules/.bin/vite');
  const siblingVite = process.env.HOME + '/workspace/repos/folio-collage/node_modules/.bin/vite';
  const vite = existsSync(localVite) ? localVite : siblingVite;
  if (!existsSync(vite)) {
    console.error('vite not found (node_modules missing). Run npm install, or set FOLIO_URL.');
    process.exit(2);
  }
  const proc = spawn(vite, ['--port', String(port), '--strictPort', '--host', '127.0.0.1'],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  const url = `http://127.0.0.1:${port}/`;
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(url); if (r.ok) return { url, kill: () => proc.kill('SIGTERM') }; }
    catch { /* not up yet */ }
    if (proc.exitCode !== null) break;
    await sleep(500);
  }
  console.error('vite failed to start:\n' + log.slice(-2000));
  proc.kill('SIGTERM');
  process.exit(2);
}

// ---------- seed builders ----------
const canvas = (over = {}) => ({
  id: 'c', name: '320x180', widthMm: 320, heightMm: 180, dpi: 300,
  backgroundColor: '#222222', gutterMm: 4, outerMarginMm: 8, linkMargins: true, ...over,
});
const photo = (i, over = {}) => ({
  id: 'ph' + i, filename: `IMG_${i}.jpg`, relativePath: `IMG_${i}.jpg`,
  absolutePath: `/tmp/IMG_${i}.jpg`, subfolder: '',
  width: i % 2 ? 1600 : 1200, height: i % 2 ? 1200 : 1600,
  aspectRatio: i % 2 ? 4 / 3 : 3 / 4,
  orientationType: i % 2 ? 'landscape' : 'portrait',
  captureDate: `2026-${String(1 + (i % 12)).padStart(2, '0')}-15T10:00:00.000Z`,
  dateSource: 'exif', rating: i % 6, format: 'jpeg', colorSpace: 'sRGB',
  hasEmbeddedProfile: false, fileSize: 1000, hash: 'h' + i, ...over,
});
const img = (pid, over = {}) => ({
  photoId: pid, panX: 0, panY: 0, zoom: 1.2, rotation90: 0,
  fineRotationDeg: 0, mirror: false, ...over,
});
const frame = (id, x, y, w, h, image = null, over = {}) => ({
  id, x, y, w, h, zIndex: 1, cornerRadiusMm: 0, aspectLock: 'free', image, ...over,
});
const page = (id, name, frames, over = {}) => ({
  id, name,
  document: { version: 1, title: 'Suite', layoutSeed: 1, canvas: canvas(), frames },
  ...over,
});
const record = ({ pages, photos, activePageId, sourceFolders = [], extraState = {} }) => ({
  id: 'suite', title: 'Interaction Suite',
  createdAt: '2026-12-20T10:00:00.000Z', modifiedAt: '2026-12-27T10:00:00.000Z',
  state: { pages, activePageId: activePageId || pages[0].id, photos, sourceFolders, ...extraState },
});

// ---------- harness ----------
let browser, baseUrl;
const results = [];
function makeCheck(group) {
  return (name, cond, extra = '') => {
    results.push({ group, name, pass: Boolean(cond), extra: String(extra) });
    console.log(`${cond ? 'PASS' : 'FAIL'} [${group}] ${name}${extra ? ' — ' + extra : ''}`);
  };
}

// Fresh page per group: seeded localStorage, API intercepted.
// opts.scanPhotos: photos returned by /api/media/scan (rescan group).
// opts.requests: array collecting intercepted API urls+bodies.
async function openSeeded(rec, opts = {}) {
  const pg = await browser.newPage();
  await pg.setViewport({ width: 1600, height: 1000 });
  const errors = [];
  pg.on('pageerror', (e) => errors.push(String(e)));
  await pg.setRequestInterception(true);
  pg.on('request', (req) => {
    const u = req.url();
    if (u.includes('/api/media/image/')) {
      req.respond({ status: 200, contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1200"><rect width="1600" height="1200" fill="#3a6ea5"/><circle cx="800" cy="500" r="220" fill="#f2d492"/></svg>' });
    } else if (u.includes('/api/media/scan')) {
      opts.requests?.push({ url: u, body: req.postData() || '' });
      req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({
        folder: '/tmp/photos', recursive: true, photos: opts.scanPhotos || [],
        errors: [], skipped: 0, cancelled: false }) });
    } else if (/\/api\//.test(u) && !u.includes('.ts')) {
      opts.requests?.push({ url: u, body: req.postData() || '' });
      req.respond({ status: 200, contentType: 'application/json', body: '{}' });
    } else req.continue();
  });
  await pg.evaluateOnNewDocument((r) => {
    localStorage.setItem('folio.projects.v1', JSON.stringify([r]));
  }, rec);
  await pg.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(700);
  if (await pg.$('.picker-card')) {
    if (!opts.stayInPicker) {
      await pg.keyboard.press('Enter');
      await sleep(700);
    }
  }
  return { pg, errors };
}

const dragMouse = async (pg, x0, y0, dx, dy, steps = 10) => {
  await pg.mouse.move(x0, y0);
  await pg.mouse.down();
  for (let i = 1; i <= steps; i++) {
    await pg.mouse.move(x0 + (dx * i) / steps, y0 + (dy * i) / steps);
    await sleep(30);
  }
  await pg.mouse.up();
  await sleep(400);
};
const frameRect = (pg, id) => pg.evaluate((fid) => {
  const el = document.querySelector(`[data-frame-id="${fid}"]`);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2,
    selected: el.dataset.selected, editing: el.dataset.editing };
}, id);
// Frame geometry relative to the paper (page strip expand/collapse
// shifts the paper on screen; that is not a document change).
const domSnap = (pg) => pg.evaluate(() => {
  const paper = document.querySelector('#collage-paper')?.getBoundingClientRect();
  return JSON.stringify([...document.querySelectorAll('.collage-frame')].map((el) => {
    const r = el.getBoundingClientRect();
    return { id: el.dataset.frameId,
      x: Math.round(r.x - (paper?.x || 0)), y: Math.round(r.y - (paper?.y || 0)),
      w: Math.round(r.width), h: Math.round(r.height) };
  }));
});
const ctrl = async (pg, key) => {
  await pg.keyboard.down('Control');
  await pg.keyboard.press(key);
  await pg.keyboard.up('Control');
  await sleep(600);
};

// ---------- groups ----------
const groups = {};

// Frame drag must move the frame (marquee used to hijack pointerdown).
groups['frame-drag'] = async (check) => {
  const rec = record({ photos: [photo(1)], pages: [page('pg1', 'Page 1', [
    frame('f1', 0.05, 0.08, 0.4, 0.6, img('ph1')),
    frame('f2', 0.55, 0.08, 0.35, 0.6),
  ])] });
  const { pg, errors } = await openSeeded(rec);
  await pg.waitForSelector('.collage-frame');
  const before = await frameRect(pg, 'f1');
  await dragMouse(pg, before.cx, before.cy, 120, 60);
  const after = await frameRect(pg, 'f1');
  check('frame body drag moves frame', Math.abs(after.x - before.x) > 60,
    `dx=${Math.round(after.x - before.x)}`);
  const f2b = await frameRect(pg, 'f2');
  await dragMouse(pg, f2b.cx, f2b.cy, -60, 50);
  const f2a = await frameRect(pg, 'f2');
  check('empty frame drag moves', Math.abs(f2a.x - f2b.x) > 25, `dx=${Math.round(f2a.x - f2b.x)}`);
  // shift+click multi, empty desk click deselects
  const s1 = await frameRect(pg, 'f1'); const s2 = await frameRect(pg, 'f2');
  await pg.mouse.click(s1.cx, s1.cy); await sleep(300);
  await pg.keyboard.down('Shift');
  await pg.mouse.click(s2.cx, s2.cy);
  await pg.keyboard.up('Shift'); await sleep(300);
  const multi = await pg.evaluate(() =>
    [...document.querySelectorAll('.collage-frame')].filter((e) => e.dataset.selected === 'true').length);
  check('shift+click multi-select', multi === 2, `selected=${multi}`);
  const desk = await pg.evaluate(() => {
    const r = document.querySelector('#collage-paper').getBoundingClientRect();
    return { x: r.x + 20, y: r.bottom + 40 };
  });
  await pg.mouse.click(desk.x, desk.y); await sleep(300);
  const sel = await pg.evaluate(() =>
    [...document.querySelectorAll('.collage-frame')].filter((e) => e.dataset.selected === 'true').length);
  check('empty desk click deselects', sel === 0, `selected=${sel}`);
  check('no page errors', errors.length === 0, errors.join(';'));
  await pg.close();
};

// Crop toggles on the SECOND pointerdown (manual double-press), one
// Done button, Esc exits, frame drag works again after.
groups['crop-double-press'] = async (check) => {
  const rec = record({ photos: [photo(1)], pages: [page('pg1', 'Page 1', [
    frame('f1', 0.05, 0.05, 0.6, 0.9, img('ph1')),
    frame('f2', 0.68, 0.05, 0.27, 0.9),
  ])] });
  const { pg, errors } = await openSeeded(rec);
  await pg.waitForSelector('.collage-frame');
  const r = await frameRect(pg, 'f1');
  await pg.mouse.click(r.cx, r.cy, { count: 2, delay: 60 });
  await sleep(600);
  const inCrop = await pg.evaluate(() => ({
    editing: Boolean(document.querySelector('.collage-frame.editing-image')),
    doneButtons: [...document.querySelectorAll('button')]
      .filter((b) => /^done/i.test(b.textContent.trim()) && b.offsetParent !== null).length,
  }));
  check('double-press enters crop', inCrop.editing);
  check('exactly one Done button', inCrop.doneButtons === 1, `done=${inCrop.doneButtons}`);
  await pg.keyboard.press('Escape'); await sleep(400);
  const exited = await frameRect(pg, 'f1');
  check('Esc exits crop', exited.editing === 'false');
  await dragMouse(pg, exited.cx, exited.cy, -70, -30);
  const moved = await frameRect(pg, 'f1');
  check('frame drag works after crop exit', Math.abs(moved.x - exited.x) > 30,
    `dx=${Math.round(moved.x - exited.x)}`);
  check('no page errors', errors.length === 0, errors.join(';'));
  await pg.close();
};

// Tray scrollTop invariant: only user scroll / keyboard reveal may
// move it. Drag-drop onto canvas and click-select must not.
groups['tray-scroll-drop'] = async (check) => {
  const photos = Array.from({ length: 499 }, (_, i) => photo(i, {
    width: 4000, height: 3000, aspectRatio: 4 / 3, orientationType: 'landscape', rating: 4,
  }));
  const rec = record({ photos, pages: [page('pg1', 'Page 1', [
    frame('f1', 0.05, 0.08, 0.4, 0.6), frame('f2', 0.55, 0.08, 0.35, 0.6),
  ])] });
  const { pg, errors } = await openSeeded(rec);
  await pg.waitForSelector('.photo-card'); await sleep(900);
  const scrollTop = () => pg.evaluate(() =>
    Math.round(document.querySelector('.panel-scroll').scrollTop));
  await pg.evaluate(() => { document.querySelector('.panel-scroll').scrollTop = 6000; });
  await sleep(500);
  const base = await scrollTop();
  check('tray scrolled deep', base > 3000, `base=${base}`);
  const visibleCard = () => pg.evaluate(() => {
    const sc = document.querySelector('.panel-scroll').getBoundingClientRect();
    for (const c of document.querySelectorAll('.photo-card')) {
      const r = c.getBoundingClientRect();
      if (r.top > sc.top + 40 && r.bottom < sc.bottom - 10)
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, id: c.dataset.photoId };
    }
    return null;
  });
  const vc = await visibleCard();
  await pg.mouse.click(vc.x, vc.y); await sleep(400);
  check('click select keeps scrollTop', Math.abs(await scrollTop() - base) <= 1,
    `${base} -> ${await scrollTop()}`);
  const drag = await pg.evaluate(() => {
    const sc = document.querySelector('.panel-scroll').getBoundingClientRect();
    const cardEl = [...document.querySelectorAll('.photo-card')].find((c) => {
      const r = c.getBoundingClientRect();
      return r.top > sc.top + 40 && r.bottom < sc.bottom - 10;
    });
    const c = cardEl.getBoundingClientRect();
    const f = document.querySelector('[data-frame-id="f1"]').getBoundingClientRect();
    return { cx: c.x + c.width / 2, cy: c.y + c.height / 2,
      fx: f.x + f.width / 2, fy: f.y + f.height / 2, id: cardEl.dataset.photoId };
  });
  await pg.mouse.move(drag.cx, drag.cy); await pg.mouse.down();
  for (let i = 1; i <= 12; i++) {
    await pg.mouse.move(drag.cx + (drag.fx - drag.cx) * i / 12,
      drag.cy + (drag.fy - drag.cy) * i / 12);
    await sleep(40);
  }
  await pg.mouse.up(); await sleep(700);
  check('drag-drop to canvas keeps scrollTop', Math.abs(await scrollTop() - base) <= 1,
    `${base} -> ${await scrollTop()} (dragged ${drag.id})`);
  check('no page errors', errors.length === 0, errors.join(';'));
  await pg.close();
};

// Highlight != selection: plain click highlights only, Ctrl+click selects.
groups['selection-highlight'] = async (check) => {
  const rec = record({ photos: [1, 2, 3, 4, 5, 6].map((i) => photo(i)),
    pages: [page('pg1', 'Page 1', [frame('f1', 0.05, 0.08, 0.4, 0.6)])] });
  const { pg, errors } = await openSeeded(rec);
  await pg.waitForSelector('.photo-card'); await sleep(600);
  const state = () => pg.evaluate(() => ({
    focused: document.querySelector('.photo-card.tray-focused')?.dataset.photoId ?? null,
    selected: document.querySelectorAll('.photo-card.selected').length,
    badges: document.querySelectorAll('.photo-select-badge').length,
  }));
  const cards = await pg.$$('.photo-card');
  await cards[0].click(); await sleep(400);
  let s = await state();
  check('plain click: highlight only, no selection UI',
    s.focused !== null && s.selected === 0 && s.badges === 0, JSON.stringify(s));
  await pg.keyboard.down('Control');
  await (await pg.$$('.photo-card'))[1].click();
  await pg.keyboard.up('Control'); await sleep(400);
  s = await state();
  check('ctrl+click: selection appears', s.selected >= 1, JSON.stringify(s));
  await pg.keyboard.press('Escape'); await sleep(300);
  s = await state();
  check('Esc clears selection', s.selected === 0, JSON.stringify(s));
  check('no page errors', errors.length === 0, errors.join(';'));
  await pg.close();
};

// Transition G: pure translateX + opacity. No tilt, no scale, ever.
groups['transition-no-tilt'] = async (check) => {
  const mk = (i) => page('pg' + i, 'Page ' + i,
    [frame('f' + i, 0.1, 0.1, 0.5, 0.5)]);
  const rec = record({ photos: [], pages: [mk(1), mk(2), mk(3)] });
  const { pg, errors } = await openSeeded(rec);
  await pg.waitForSelector('.page-thumb'); await sleep(600);
  // Sample computed transforms of incoming/outgoing during switch.
  await pg.evaluate(() => {
    window.__samples = [];
    const t0 = performance.now();
    const tick = () => {
      for (const sel of ['#collage-paper', '.page-transition-outgoing']) {
        const el = document.querySelector(sel);
        if (!el) continue;
        const m = new DOMMatrixReadOnly(getComputedStyle(el).transform);
        window.__samples.push({ sel, t: performance.now() - t0,
          rot: Math.atan2(m.b, m.a) * 180 / Math.PI,
          scale: Math.hypot(m.a, m.b), tx: m.e, ty: m.f });
      }
      if (performance.now() - t0 < 700) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await pg.evaluate(() => {
    const thumbs = [...document.querySelectorAll('.page-thumb')];
    (thumbs.find((t) => !t.classList.contains('active')) || thumbs[1])?.click();
  });
  await sleep(900);
  const samples = await pg.evaluate(() => window.__samples);
  const maxRot = Math.max(0, ...samples.map((s) => Math.abs(s.rot)));
  const maxScaleDev = Math.max(0, ...samples.map((s) => Math.abs(s.scale - 1)));
  const maxTy = Math.max(0, ...samples.map((s) => Math.abs(s.ty)));
  check('transition sampled', samples.length > 5, `samples=${samples.length}`);
  check('no tilt (rotation 0)', maxRot < 0.01, `maxRot=${maxRot.toFixed(4)}deg`);
  check('no scale', maxScaleDev < 0.001, `maxScaleDev=${maxScaleDev.toFixed(4)}`);
  check('pure translateX (ty 0)', maxTy < 0.5, `maxTy=${maxTy.toFixed(2)}px`);
  check('no page errors', errors.length === 0, errors.join(';'));
  await pg.close();
};

// Quick-look: Space opens, arrows step, Space/Esc close, selection untouched.
groups['quick-look'] = async (check) => {
  const rec = record({ photos: [1, 2, 3].map((i) => photo(i)),
    pages: [page('pg1', 'Page 1', [])] });
  const { pg, errors } = await openSeeded(rec);
  await pg.waitForSelector('.photo-card'); await sleep(600);
  await pg.keyboard.press('1'); await sleep(300);
  await pg.keyboard.press(' '); await sleep(500);
  let s = await pg.evaluate(() => ({
    open: Boolean(document.querySelector('.quick-look')),
    meta: document.querySelector('.quick-look-meta')?.textContent?.trim() ?? null,
    selected: document.querySelectorAll('.photo-card.selected').length,
  }));
  check('Space opens quick-look', s.open, s.meta || '');
  check('selection untouched', s.selected === 0);
  const meta1 = s.meta;
  await pg.keyboard.press('ArrowRight'); await sleep(400);
  s = await pg.evaluate(() => ({
    meta: document.querySelector('.quick-look-meta')?.textContent?.trim() ?? null,
    selected: document.querySelectorAll('.photo-card.selected').length,
  }));
  check('ArrowRight steps photo', s.meta !== meta1, `${meta1} -> ${s.meta}`);
  await pg.keyboard.press('Escape'); await sleep(400);
  s = await pg.evaluate(() => ({
    open: Boolean(document.querySelector('.quick-look')),
    focused: Boolean(document.querySelector('.photo-card.tray-focused')),
  }));
  check('Esc closes, tray highlight kept', !s.open && s.focused);
  check('no page errors', errors.length === 0, errors.join(';'));
  await pg.close();
};

// Rescan is metadata-only: no smart/ML endpoint, placements preserved.
// (Zero-decode itself is Tauri-side; web fallback cannot prove it —
// see README. This asserts the observable contract in web mode.)
groups['rescan-no-ml'] = async (check) => {
  const photos = [1, 2, 3].map((i) => photo(i));
  const rec = record({ photos,
    sourceFolders: [{ path: '/tmp/photos', recursive: true }],
    pages: [page('pg1', 'Page 1', [frame('f1', 0.05, 0.08, 0.4, 0.6, img('ph1'))])] });
  const requests = [];
  const { pg, errors } = await openSeeded(rec, { requests, scanPhotos: photos });
  await pg.waitForSelector('.collage-frame'); await sleep(600);
  const before = await domSnap(pg);
  requests.length = 0;
  await pg.keyboard.down('Control'); await pg.keyboard.down('Shift');
  await pg.keyboard.press('p');
  await pg.keyboard.up('Shift'); await pg.keyboard.up('Control');
  await sleep(400);
  await pg.keyboard.type('Rescan Library');
  await sleep(300);
  await pg.keyboard.press('Enter');
  await sleep(1200);
  const scanCalls = requests.filter((r) => r.url.includes('/api/media/scan'));
  const mlCalls = requests.filter((r) => /smart|detect|ml|infer/i.test(r.url));
  check('rescan issued scan request', scanCalls.length >= 1, `scan=${scanCalls.length}`);
  check('no ML/smart endpoint called', mlCalls.length === 0,
    mlCalls.map((r) => r.url).join(','));
  check('placements preserved', (await domSnap(pg)) === before);
  const toast = await pg.evaluate(() =>
    [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '));
  check('rescan toast', /rescanned|EXIF/i.test(toast), toast || '(none)');
  check('no page errors', errors.length === 0, errors.join(';'));
  await pg.close();
};

// Undo queue: compose, shuffle, page-add are single grouped entries.
groups['undo-compose-shuffle-page'] = async (check) => {
  const photos = [1, 2, 3, 4].map((i) => photo(i));
  const rec = record({ photos, pages: [page('pg1', 'Page 1', [
    frame('f1', 0.05, 0.08, 0.4, 0.6, img('ph1', { panX: 0.11, zoom: 1.3 })),
    frame('f2', 0.55, 0.08, 0.35, 0.6, img('ph2', { panX: -0.07, zoom: 1.3 })),
    frame('f3', 0.05, 0.72, 0.3, 0.2, img('ph3', { panX: 0.03, zoom: 1.3 })),
  ])] });
  const { pg, errors } = await openSeeded(rec);
  await pg.waitForSelector('.collage-frame'); await sleep(600);
  const before = await domSnap(pg);
  await pg.evaluate(() => {
    [...document.querySelectorAll('button')]
      .find((b) => b.textContent.includes('Smart Compose'))?.click();
  });
  await sleep(900);
  const composed = await domSnap(pg);
  check('smart compose changes layout', composed !== before);
  await ctrl(pg, 'z');
  check('compose undo restores exact frames', (await domSnap(pg)) === before);
  await pg.evaluate(() => document.querySelector('#btn-shuffle-layout')?.click());
  await sleep(900);
  check('shuffle changes layout', (await domSnap(pg)) !== before);
  await ctrl(pg, 'z');
  check('shuffle undo restores exact frames', (await domSnap(pg)) === before);
  const pageCount = () => pg.evaluate(() => {
    const m = document.querySelector('#page-strip-compact')?.textContent.match(/(\d+)\/(\d+)/);
    return m ? Number(m[2]) : document.querySelectorAll('[data-page-id]').length;
  });
  const pc0 = await pageCount();
  await pg.evaluate(() => document.querySelector('#btn-add-page')?.click());
  await sleep(700);
  check('add page increases count', (await pageCount()) > pc0);
  await ctrl(pg, 'z'); await sleep(600);
  const afterUndoSnap = await domSnap(pg);
  check('page-add undo restores count+frames',
    (await pageCount()) === pc0 && afterUndoSnap === before,
    `pages=${await pageCount()}/${pc0} snap=${afterUndoSnap} before=${before}`);
  check('no page errors', errors.length === 0, errors.join(';'));
  await pg.close();
};

// Gutter change reflows placed frames (photos/crops preserved).
groups['gutter-reflow'] = async (check) => {
  const rec = record({ photos: [photo(1), photo(2)], pages: [page('pg1', 'Page 1', [
    frame('f1', 0.025, 0.044, 0.469, 0.911, img('ph1')),
    frame('f2', 0.506, 0.044, 0.469, 0.911, img('ph2')),
  ])] });
  const { pg, errors } = await openSeeded(rec);
  await pg.waitForSelector('.collage-frame'); await sleep(600);
  // Open Page Setup (Canvas tab, first section, collapsed by default).
  await pg.evaluate(() => {
    const t = [...document.querySelectorAll('.disclosure-trigger')]
      .find((e) => /page setup/i.test(e.textContent));
    t?.click();
  });
  await sleep(500);
  const hasSlider = await pg.evaluate(() => Boolean(document.querySelector('#canvas-gutter-slider')));
  check('gutter slider reachable', hasSlider);
  const before = await frameRect(pg, 'f1');
  await pg.evaluate(() => {
    const s = document.querySelector('#canvas-gutter-slider');
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype, 'value').set;
    setter.call(s, '16');
    s.dispatchEvent(new Event('input', { bubbles: true }));
    s.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await sleep(700);
  const after = await frameRect(pg, 'f1');
  check('gutter increase reflows placed frame', after.w < before.w - 5,
    `w ${Math.round(before.w)} -> ${Math.round(after.w)}`);
  const imgs = await pg.evaluate(() =>
    document.querySelectorAll('.collage-frame img').length);
  check('photos preserved after reflow', imgs >= 2, `imgs=${imgs}`);
  check('no page errors', errors.length === 0, errors.join(';'));
  await pg.close();
};

// Apply-all overrides custom pages, locked pages unchanged.
groups['apply-all-locked'] = async (check) => {
  // Project setup gutter 4; pg2 custom gutter 12, pg3 locked gutter 12.
  const p1 = page('pg1', 'Page 1', [frame('f1', 0.05, 0.08, 0.4, 0.6, img('ph1'))]);
  const p2 = page('pg2', 'Page 2', [frame('f2', 0.05, 0.08, 0.4, 0.6, img('ph1'))]);
  p2.document.canvas = canvas({ gutterMm: 12 });
  p2.pageSetupOverride = { spacing: { gutterMm: 12, outerMarginMm: 8, linkMargins: true } };
  const p3 = page('pg3', 'Page 3', [frame('f3', 0.05, 0.08, 0.4, 0.6, img('ph1'))]);
  p3.document.canvas = canvas({ gutterMm: 12 });
  p3.pageSetupOverride = { spacing: { gutterMm: 12, outerMarginMm: 8, linkMargins: true } };
  p3.locked = true;
  const rec = record({ photos: [photo(1)], pages: [p1, p2, p3],
    extraState: { projectPageSetup: { canvas: canvas() } } });
  const { pg, errors } = await openSeeded(rec);
  await pg.waitForSelector('.collage-frame'); await sleep(600);
  await pg.evaluate(() => document.querySelector('#tab-inspector-project')?.click());
  await sleep(500);
  const clicked = await pg.evaluate(() => {
    const b = [...document.querySelectorAll('button')]
      .find((x) => /apply to all pages/i.test(x.textContent));
    if (b) { b.click(); return true; }
    return false;
  });
  check('apply-all button present', clicked);
  await sleep(700);
  // Read persisted record: autosave may lag, wait then inspect.
  await sleep(800);
  const gutters = await pg.evaluate(() => {
    const recs = JSON.parse(localStorage.getItem('folio.projects.v1') || '[]');
    return (recs[0]?.state?.pages || []).map((p) => ({
      name: p.name, gutter: p.document?.canvas?.gutterMm, locked: Boolean(p.locked),
    }));
  });
  const byName = Object.fromEntries(gutters.map((g) => [g.name, g]));
  check('custom page overridden to project gutter',
    byName['Page 2']?.gutter === 4, JSON.stringify(gutters));
  check('locked page unchanged',
    byName['Page 3']?.gutter === 12, JSON.stringify(gutters));
  check('no page errors', errors.length === 0, errors.join(';'));
  await pg.close();
};

// Pages zone: arrows/hjkl switch page live, Esc back to Canvas.
groups['pages-zone'] = async (check) => {
  const mk = (i) => page('pg' + i, 'Page ' + i, [frame('f' + i, 0.1, 0.1, 0.5, 0.5)]);
  const rec = record({ photos: [], pages: [1, 2, 3, 4, 5].map(mk) });
  const { pg, errors } = await openSeeded(rec);
  await pg.waitForSelector('.page-thumb'); await sleep(600);
  const state = () => pg.evaluate(() => ({
    zone: [...document.querySelectorAll('.zone-crumb')]
      .find((e) => e.classList.contains('active'))?.textContent?.trim(),
    active: document.querySelector('.page-thumb.active .page-thumb-name')?.textContent,
    focused: document.querySelector('.page-thumb.focused .page-thumb-name')?.textContent ?? null,
  }));
  await pg.keyboard.press('4'); await sleep(300);
  let s = await state();
  check('4 enters Pages zone on open page', /Pages/.test(s.zone) && s.focused === 'Page 1',
    JSON.stringify(s));
  await pg.keyboard.press('l'); await pg.keyboard.press('ArrowRight'); await sleep(300);
  s = await state();
  check('l+ArrowRight switches live (cursor=open)',
    s.focused === 'Page 3' && s.active === 'Page 3', JSON.stringify(s));
  await pg.keyboard.press('Escape'); await sleep(300);
  s = await state();
  check('Esc to Canvas, page unchanged', /Canvas/.test(s.zone) && s.active === 'Page 3',
    JSON.stringify(s));
  await pg.keyboard.press('ArrowRight'); await sleep(300);
  s = await state();
  check('canvas ArrowRight does not switch page', s.active === 'Page 3');
  check('no page errors', errors.length === 0, errors.join(';'));
  await pg.close();
};

// Template count slider: thumbs vertically centred on track.
groups['slider-alignment'] = async (check) => {
  const rec = record({ photos: [photo(1)],
    pages: [page('pg1', 'Page 1', [frame('f1', 0.05, 0.08, 0.4, 0.6)])] });
  const { pg, errors } = await openSeeded(rec);
  await pg.waitForSelector('#tpl-count-min', { timeout: 8000 }); await sleep(600);
  const geo = await pg.evaluate(() => {
    const d = document.querySelector('.dual-range').getBoundingClientRect();
    const i = document.querySelector('#tpl-count-min').getBoundingClientRect();
    return { dualCy: d.y + d.height / 2, inputCy: i.y + i.height / 2,
      label: document.body.textContent.match(/of \d+ layouts match/)?.[0] ?? null };
  });
  check('slider input centred on track', Math.abs(geo.inputCy - geo.dualCy) <= 0.6,
    `delta=${(geo.inputCy - geo.dualCy).toFixed(2)}px`);
  check('filter count label under slider', Boolean(geo.label), geo.label || '');
  check('no page errors', errors.length === 0, errors.join(';'));
  await pg.close();
};

// Export dialog: bundle vs project-file exclusive, used count shown.
groups['export-dialog'] = async (check) => {
  const photos = [1, 2, 3, 4, 5, 6].map((i) => photo(i));
  const frames = photos.slice(0, 3).map((p, i) =>
    frame('f' + (i + 1), 0.02 + i * 0.33, 0.03, 0.31, 0.9, img(p.id, { zoom: 1 })));
  const rec = record({ photos, pages: [page('pg1', 'Page 1', frames)] });
  const { pg, errors } = await openSeeded(rec, { stayInPicker: true });
  await pg.waitForSelector('.picker-card'); await sleep(400);
  await pg.evaluate(() => {
    [...document.querySelectorAll('button')]
      .find((b) => b.textContent.includes('Export project'))?.click();
  });
  await sleep(500);
  const dlg = await pg.evaluate(() =>
    document.querySelector('[aria-label="Export project"]')?.textContent || '');
  check('export dialog opens with bundle option', dlg.includes('Bundle (.folio.zip)'));
  check('used count shown (3 of 6)', /3 of 6 library photos used/.test(dlg));
  check('include-all checkbox present', dlg.includes('Include all library images'));
  await pg.evaluate(() => {
    const r = [...document.querySelectorAll('input[type=radio]')];
    r[1]?.click();
  });
  await sleep(300);
  const cbDisabled = await pg.evaluate(() =>
    document.querySelector('input[type=checkbox]')?.disabled);
  check('project-file mode disables checkbox (exclusive)', cbDisabled === true);
  check('no page errors', errors.length === 0, errors.join(';'));
  await pg.close();
};

// ---------- main ----------
const only = (process.env.ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);
if (process.argv.includes('--list')) {
  console.log(Object.keys(groups).join('\n'));
  process.exit(0);
}
const chrome = findChrome();
if (!chrome) {
  console.error('No Chromium found. Set CHROME_PATH.');
  process.exit(2);
}
const vite = await startVite();
baseUrl = vite.url;
console.log(`Folio interaction suite — ${baseUrl} (chrome: ${chrome})`);
browser = await puppeteer.launch({
  executablePath: chrome,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
  timeout: 90000,
});
const t0 = Date.now();
for (const [name, fn] of Object.entries(groups)) {
  if (only.length && !only.includes(name)) continue;
  const before = results.length;
  try {
    await fn(makeCheck(name));
  } catch (e) {
    results.push({ group: name, name: 'group crashed', pass: false, extra: String(e).slice(0, 300) });
    console.log(`FAIL [${name}] group crashed — ${String(e).slice(0, 300)}`);
  }
  const groupResults = results.slice(before);
  if (groupResults.some((r) => !r.pass)) {
    try {
      const pages = await browser.pages();
      const pg = pages[pages.length - 1];
      if (pg) await pg.screenshot({ path: path.join(OUT, name + '.png') });
    } catch { /* screenshot best-effort */ }
  }
}
await browser.close();
vite.kill();
const passed = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass);
console.log(`\n${passed}/${results.length} checks passed in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
if (failed.length) {
  console.log('FAILURES:');
  for (const f of failed) console.log(`  [${f.group}] ${f.name}${f.extra ? ' — ' + f.extra : ''}`);
  console.log(`Failure screenshots: ${OUT}`);
  process.exit(1);
}
console.log('ALL PASS');
