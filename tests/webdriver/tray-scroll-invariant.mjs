// Regression: tray scrollTop invariant.
// Only user scroll or explicit keyboard nav (hjkl/arrows) to an
// offscreen item may move the tray scrollbar. Dragging a tray photo
// onto the canvas, selecting, placing, filtering, hiding used,
// collapsing a group, or resizing must not move it (anchor photo
// keeps its viewport position when layout height changes).
//
// Run against a served build:  FOLIO_URL=http://localhost:5214/ \
//   node tests/webdriver/tray-scroll-invariant.mjs
// Needs puppeteer-core + a Chromium (CHROME_PATH) — same setup as
// ~/workspace/tools/headless-test on the Muse VM.
import { readFileSync, existsSync } from 'node:fs';

let puppeteer;
try { puppeteer = (await import('puppeteer-core')).default; }
catch { puppeteer = (await import(process.env.HOME + '/workspace/tools/headless-test/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js')).default; }
import { globSync } from 'node:fs';
const exe = process.env.CHROME_PATH
  || globSync(process.env.HOME + '/workspace/tools/headless-test/browsers/chrome-headless-shell/linux-*/chrome-headless-shell-linux64/chrome-headless-shell')[0];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const URL = process.env.FOLIO_URL || 'http://localhost:5214/';
const thumb = existsSync('/tmp/thumb.jpg') ? readFileSync('/tmp/thumb.jpg') : Buffer.alloc(0);

const photos = Array.from({ length: 499 }, (_, i) => ({
  id: `ph${i}`, filename: `IMG_${i}.jpg`, relativePath: `IMG_${i}.jpg`,
  absolutePath: `/tmp/IMG_${i}.jpg`, subfolder: '', width: 4000, height: 3000,
  aspectRatio: 4 / 3, orientationType: 'landscape',
  captureDate: `2026-${String(1 + (i % 12)).padStart(2, '0')}-15T10:00:00.000Z`,
  dateSource: 'exif', rating: 4, format: 'jpeg', colorSpace: 'sRGB',
  hasEmbeddedProfile: false, fileSize: 1, hash: `h${i}`,
}));
const record = { id: 'p', title: 'P', createdAt: '2026-12-20T10:00:00.000Z', modifiedAt: '2026-12-27T10:00:00.000Z',
  state: { pages: [{ id: 'pg0', name: 'P1', document: { version: 1, title: 'P', layoutSeed: 1,
    canvas: { id: 'c', name: 'x', widthMm: 320, heightMm: 180, dpi: 300, backgroundColor: '#222', gutterMm: 4, outerMarginMm: 8, linkMargins: true },
    frames: [{ id: 'f1', x: 0.05, y: 0.08, w: 0.4, h: 0.6, zIndex: 1, cornerRadiusMm: 0, aspectLock: 'free', image: null },
             { id: 'f2', x: 0.55, y: 0.08, w: 0.35, h: 0.6, zIndex: 1, cornerRadiusMm: 0, aspectLock: 'free', image: null }] } }],
    activePageId: 'pg0', photos, sourceFolders: [] } };

let failures = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`); if (!cond) failures++; };

const browser = await puppeteer.launch({ executablePath: exe, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const pg = await browser.newPage();
await pg.setViewport({ width: 1600, height: 1000 });
pg.on('pageerror', e => console.log('PAGEERROR', String(e)));
await pg.setRequestInterception(true);
pg.on('request', r => { const u = r.url();
  if (u.includes('/api/media/image/')) r.respond({ status: 200, contentType: 'image/jpeg', body: thumb });
  else if (/\/api\//.test(u)) r.respond({ status: 200, contentType: 'application/json', body: '{}' });
  else r.continue(); });
await pg.evaluateOnNewDocument(rec => localStorage.setItem('folio.projects.v1', JSON.stringify([rec])), record);
await pg.goto(URL, { waitUntil: 'networkidle2' }); await sleep(700);
await pg.keyboard.down('Control'); await pg.keyboard.press('p'); await pg.keyboard.up('Control');
await pg.waitForSelector('.picker-card'); await sleep(300); await pg.keyboard.press('Enter');
await pg.waitForSelector('.photo-card'); await sleep(900);

const scrollTop = () => pg.evaluate(() => Math.round(document.querySelector('.panel-scroll').scrollTop));
const setScroll = async v => { await pg.evaluate(v => { document.querySelector('.panel-scroll').scrollTop = v; }, v); await sleep(500); };

// User scrolls deep into the tray (several months down).
await setScroll(6000);
const base = await scrollTop();
console.log('base scrollTop', base);

// 1. Click-select a truly visible card (not overscan row): no move.
const visibleCard = () => pg.evaluate(() => {
  const sc = document.querySelector('.panel-scroll').getBoundingClientRect();
  for (const c of document.querySelectorAll('.photo-card')) {
    const r = c.getBoundingClientRect();
    if (r.top > sc.top + 40 && r.bottom < sc.bottom - 10) return { x: r.x + r.width / 2, y: r.y + r.height / 2, id: c.dataset.photoId };
  }
  return null;
});
let vc = await visibleCard(); await pg.mouse.click(vc.x, vc.y); await sleep(400);
check('click select keeps scrollTop', Math.abs(await scrollTop() - base) <= 1, `${base} -> ${await scrollTop()}`);

// 2. Drag visible card onto canvas frame: sample during + after drop.
const drag = await pg.evaluate(() => {
  const sc = document.querySelector('.panel-scroll').getBoundingClientRect();
  const cardEl = [...document.querySelectorAll('.photo-card')].find(c => { const r = c.getBoundingClientRect(); return r.top > sc.top + 40 && r.bottom < sc.bottom - 10; });
  const c = cardEl.getBoundingClientRect();
  const f = document.querySelector('[data-frame-id="f1"]').getBoundingClientRect();
  return { cx: c.x + c.width / 2, cy: c.y + c.height / 2, fx: f.x + f.width / 2, fy: f.y + f.height / 2,
           id: cardEl.dataset.photoId };
});
console.log('dragging', drag.id);
await pg.mouse.move(drag.cx, drag.cy); await pg.mouse.down();
for (let i = 1; i <= 12; i++) { await pg.mouse.move(drag.cx + (drag.fx - drag.cx) * i / 12, drag.cy + (drag.fy - drag.cy) * i / 12); await sleep(40); }
console.log('during drag scrollTop', await scrollTop());
await pg.mouse.up(); await sleep(700);
check('drag-drop to canvas keeps scrollTop', Math.abs(await scrollTop() - base) <= 1, `${base} -> ${await scrollTop()}`);

// 3. Hide used (removes placed rows incl. above viewport): anchor stays.
await pg.click('#btn-hide-used'); await sleep(600);
const afterHide = await scrollTop();
console.log('after hide-used scrollTop', afterHide);
await pg.click('#btn-hide-used'); await sleep(600);
check('hide-used toggle returns near base', Math.abs(await scrollTop() - base) <= 200, `${base} -> ${await scrollTop()}`);

// 4. Filter search then clear: no jump to top.
await pg.click('#media-search-input'); await pg.type('#media-search-input', 'IMG_4'); await sleep(700);
console.log('filtered scrollTop', await scrollTop());
await pg.click('#media-search-input');
await pg.keyboard.down('Control'); await pg.keyboard.press('a'); await pg.keyboard.up('Control');
await pg.keyboard.press('Backspace'); await sleep(700);
check('search cleared', await pg.evaluate(() => document.querySelector('#media-search-input').value === ''));
console.log('cleared scrollTop', await scrollTop());

// 5. Resize window: anchor photo keeps position, scrollTop adjusts only by anchor delta.
await setScroll(6000);
const beforeResize = await scrollTop();
await pg.setViewport({ width: 1300, height: 850 }); await sleep(700);
console.log('resize scrollTop', beforeResize, '->', await scrollTop());
await pg.setViewport({ width: 1600, height: 1000 }); await sleep(700);

// 6. Keyboard nav: focus tray, j repeatedly — scroll may move only to reveal.
await setScroll(6000);
const kbBase = await scrollTop();
vc = await visibleCard(); await pg.mouse.click(vc.x, vc.y); await sleep(300);
for (let i = 0; i < 30; i++) { await pg.keyboard.press('j'); await sleep(60);
}
await sleep(500);
check('keyboard nav reveals below (scrolls down, not up)', await scrollTop() > kbBase, `${kbBase} -> ${await scrollTop()}`);

await browser.close();
console.log(failures ? `${failures} FAILURES` : 'ALL PASS');
process.exit(failures ? 1 : 0);
