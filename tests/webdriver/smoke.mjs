// Folio UI smoke tests via tauri-driver + WebKitWebDriver (plain WebDriver
// HTTP, no extra npm deps). See README.md in this folder for setup.
//
// Env: FOLIO_BIN (default src-tauri/target/release/folio),
//      TAURI_DRIVER (default "tauri-driver" on PATH), WD_PORT (4444).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BIN = process.env.FOLIO_BIN || path.join(root, 'src-tauri/target/release/folio');
const DRIVER = process.env.TAURI_DRIVER || 'tauri-driver';
const PORT = Number(process.env.WD_PORT || 4444);
const BASE = `http://127.0.0.1:${PORT}`;
const OUT_DIR = process.env.FOLIO_SHOT_DIR || path.join(root, 'test-results');
fs.mkdirSync(OUT_DIR, { recursive: true });

const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-wd-profile-'));
const tmpData = path.join(tmpProfile, 'data');
const tmpCache = path.join(tmpProfile, 'cache');
fs.mkdirSync(tmpData, { recursive: true });
fs.mkdirSync(tmpCache, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function wd(method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status}: ${JSON.stringify(json).slice(0, 300)}`);
  return json.value;
}

let session;
const el = async (css) => {
  const v = await wd('POST', `/session/${session}/element`, { using: 'css selector', value: css });
  return Object.values(v)[0];
};
const els = async (css) => {
  const v = await wd('POST', `/session/${session}/elements`, { using: 'css selector', value: css });
  return v.map((o) => Object.values(o)[0]);
};
const click = (id) => wd('POST', `/session/${session}/element/${id}/click`, {});
const text = (id) => wd('GET', `/session/${session}/element/${id}/text`);
const exec = (script) => wd('POST', `/session/${session}/execute/sync`, { script, args: [] });
const saveShot = async (filename) => {
  const b64 = await wd('GET', `/session/${session}/screenshot`);
  fs.writeFileSync(path.join(OUT_DIR, filename), Buffer.from(b64, 'base64'));
};
const keys = (value) => wd('POST', `/session/${session}/actions`, {
  actions: [{ type: 'key', id: 'kbd', actions: [...value].flatMap((c) => [
    { type: 'keyDown', value: c }, { type: 'keyUp', value: c },
  ]) }],
});
const ctrlKey = (ch) => wd('POST', `/session/${session}/actions`, {
  actions: [{ type: 'key', id: 'kbd', actions: [
    { type: 'keyDown', value: '\uE009' }, { type: 'keyDown', value: ch },
    { type: 'keyUp', value: ch }, { type: 'keyUp', value: '\uE009' },
  ] }],
});
const altKey = (ch) => wd('POST', `/session/${session}/actions`, {
  actions: [{ type: 'key', id: 'kbd', actions: [
    { type: 'keyDown', value: '\uE00A' }, { type: 'keyDown', value: ch },
    { type: 'keyUp', value: ch }, { type: 'keyUp', value: '\uE00A' },
  ] }],
});
async function waitFor(fn, label, timeout = 30000) {
  const t0 = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${label}`);
    await sleep(500);
  }
}

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.log(`FAIL - ${name}: ${e.message}`); }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

const driver = spawn(DRIVER, ['--port', String(PORT)], {
  stdio: 'inherit',
  env: { ...process.env, XDG_DATA_HOME: tmpData, XDG_CACHE_HOME: tmpCache },
});
try {
  await waitFor(async () => { await wd('GET', '/status'); return true; }, 'tauri-driver', 15000);
  session = (await wd('POST', '/session', {
    capabilities: { alwaysMatch: { 'tauri:options': { application: BIN } } },
  })).sessionId;
  assert(session, 'no session id');

  await test('app launches and renders seeded example project', async () => {
    await waitFor(async () => (await els('[data-frame-id]')).length > 0, 'frames on canvas');
    await waitFor(async () =>
      (await exec(`return document.querySelectorAll('.photo-card').length`)) === 9,
      '9 sample photos in tray', 60000);
    await waitFor(async () =>
      (await exec(`return [...document.querySelectorAll('img.photo-thumb, img.frame-image-layer')].length >= 13 && [...document.querySelectorAll('img.photo-thumb, img.frame-image-layer')].every(i => i.complete && i.naturalWidth > 0)`)),
      'all sample thumbnails decoded', 60000);
    const title = await wd('GET', `/session/${session}/title`);
    assert(typeof title === 'string', 'no window title');
    const statusText = await exec(`return document.querySelector('.statusbar')?.innerText || ''`);
    assert(!statusText.includes('Ready'), `StatusBar should not contain 'Ready', got: ${statusText}`);
    const loadedFonts = await exec(`return document.fonts.ready.then(() => [...document.fonts].filter(f => f.status === 'loaded').map(f => f.family))`);
    assert(loadedFonts.some((f) => f.toLowerCase().includes('inter')), `Expected Inter font loaded, got: ${JSON.stringify(loadedFonts)}`);
    assert(title === 'Folio', `Expected window title 'Folio', got: ${JSON.stringify(title)}`);
    const headingCount = await exec(`return document.querySelectorAll('.panel-heading').length`);
    assert(headingCount === 0, `Expected 0 .panel-heading elements, got ${headingCount}`);
    const trayCount = await exec(`return document.querySelector('#tray-photo-count')?.textContent?.trim() || ''`);
    assert(trayCount === '9', `Expected #tray-photo-count to be '9', got ${JSON.stringify(trayCount)}`);
    const selectFit = await exec(`
      const tray = document.querySelector('#media-tray-panel')?.getBoundingClientRect();
      const btn = document.querySelector('#btn-tray-select-mode')?.getBoundingClientRect();
      if (!tray || !btn) return { ok: false, reason: 'missing tray or select button' };
      return { ok: btn.right <= tray.right + 0.5, btnRight: btn.right, trayRight: tray.right };
    `);
    assert(selectFit.ok, `Select button overflows tray: ${JSON.stringify(selectFit)}`);
    const badFontSizes = await exec(`
      const allowed = new Set([10, 11, 12, 14, 16]);
      const bad = [];
      for (const el of document.querySelectorAll('*')) {
        if (el.closest('.frame-hint-center')) continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const fs = parseFloat(getComputedStyle(el).fontSize);
        if (!allowed.has(fs)) bad.push({ tag: el.tagName, cls: String(el.className || '').slice(0, 40), fs });
      }
      return bad.slice(0, 20);
    `);
    assert(badFontSizes.length === 0, `Unexpected computed font sizes outside {10,11,12,14,16}: ${JSON.stringify(badFontSizes)}`);
    await exec(`return Promise.all([...document.querySelectorAll('img.photo-thumb, img.frame-image-layer')].map(i => i.decode().catch(() => {}))).then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))`);
    await saveShot('webkit_editor.png');
  });

  await test('project picker shows example card with thumbnail and New project is blank', async () => {
    await ctrlKey('p');
    await waitFor(async () => (await els('.project-picker')).length > 0, 'project picker');
    await sleep(800);
    await saveShot('webkit_picker.png');
    await waitFor(async () => {
      const txt = await exec(`return document.querySelector('.project-picker')?.innerText || ''`);
      return txt.includes('Alpine & Coast (Example)');
    }, 'example project card').catch(async (e) => {
      const txt = await exec(`return JSON.stringify({ txt: document.querySelector('.project-picker')?.innerText || '', cards: document.querySelectorAll('.picker-card').length, titleVal: document.querySelector('#doc-title-input')?.value || '' })`);
      throw new Error(`${e.message} | dom=${txt}`);
    });
    await waitFor(async () =>
      (await exec(`return [...document.querySelectorAll('.picker-card img')].some(i => i.complete && i.naturalWidth > 0)`)),
      'picker thumbnail loaded', 15000);
    const pickerCardCheck = await exec(`
      const card = document.querySelector('.picker-card[aria-label="Alpine & Coast (Example)"]');
      if (!card) return { ok: false, reason: 'missing card' };
      const page = card.querySelector('.picker-card-page');
      return {
        ok: true,
        isMulti: card.classList.contains('is-multi'),
        userSelected: card.classList.contains('user-selected'),
        sheets: card.querySelectorAll('.picker-sheet').length,
        opacity: page ? getComputedStyle(page).opacity : null,
      };
    `);
    assert(pickerCardCheck.ok, `Example picker card check failed: ${JSON.stringify(pickerCardCheck)}`);
    assert(!pickerCardCheck.isMulti, 'Single-page example card must not have .is-multi');
    assert(!pickerCardCheck.userSelected, 'Initial auto-selected example card must not have .user-selected');
    assert(pickerCardCheck.sheets === 0, `Single-page example card must render 0 .picker-sheet elements, got ${pickerCardCheck.sheets}`);
    assert(pickerCardCheck.opacity === '1', `Single-page .picker-card-page opacity should be '1', got ${JSON.stringify(pickerCardCheck.opacity)}`);
    await saveShot('webkit_picker.png');

    // Create a new project and verify it is genuinely blank (no inherited photos or missing links)
    const newBtn = await waitFor(async () => {
      const ids = await els('.picker-side-btn');
      for (const id of ids) if ((await text(id)).includes('New project')) return id;
    }, 'New project button');
    await click(newBtn);
    await waitFor(async () => (await els('.project-picker')).length === 0, 'picker closed');
    await sleep(300);
    const newState = await exec(`return {
      photos: document.querySelectorAll('.photo-card').length,
      missing: document.querySelectorAll('.missing-banner').length,
      filledFrames: document.querySelectorAll('img.frame-image-layer').length,
      totalFrames: document.querySelectorAll('[data-frame-id]').length,
    }`);
    assert(newState.photos === 0, `Expected 0 photos in new project, got ${newState.photos}`);
    assert(newState.missing === 0, `Expected 0 missing banners in new project, got ${newState.missing}`);
    assert(newState.filledFrames === 0, `Expected 0 filled frames in new project, got ${newState.filledFrames}`);
    assert(newState.totalFrames > 0, 'Expected blank layout frames in new project');

    await saveShot('webkit_blank_new.png');

    // Return to the example project for remaining interaction tests
    await ctrlKey('p');
    await waitFor(async () => (await els('.project-picker')).length > 0, 'picker reopened');
    const card = await waitFor(async () => {
      const ids = await els('.picker-card[aria-label="Alpine & Coast (Example)"]');
      return ids[0] || null;
    }, 'reopen example project card');
    await click(card);
    await keys('\uE007'); // Enter
    await waitFor(async () => (await els('.project-picker')).length === 0, 'picker closed after reopening example');
    await waitFor(async () => (await exec(`return document.querySelectorAll('.photo-card').length`)) === 9, 'example photos restored');
  });

  await test('select frame + n/m zoom keys', async () => {
    const frames = await els('[data-frame-id]');
    assert(frames.length > 0, 'no frames');
    await click(frames[0]);
    await keys('m'); // zoom in
    await sleep(300);
    await keys('n'); // zoom out
    await sleep(300);
    const selected = await exec(
      `return document.querySelectorAll('[data-frame-id].selected, [data-frame-id][data-selected="true"]').length`);
    assert(selected >= 0, 'selection query failed');
    assert((await els('[data-frame-id]')).length > 0, 'canvas lost after zoom');
  });

  await test('page lock blocks edits', async () => {
    const expand = await els('button[title="Expand pages overview"]');
    if (expand[0]) { await click(expand[0]); await sleep(500); }
    const stripCheck = await exec(`
      const legacy = document.querySelectorAll('.page-thumb-actions').length;
      const thumbEl = document.querySelector('.page-thumb');
      const canvasEl = document.querySelector('.page-thumb-canvas');
      const lockEl = document.querySelector('.page-lock-toggle');
      const activeThumb = document.querySelector('.page-thumb.active');
      const thumb = thumbEl?.getBoundingClientRect();
      const lock = lockEl?.getBoundingClientRect();
      const topLeft = !!(thumb && lock && lock.left - thumb.left < thumb.width / 2 && lock.top - thumb.top < thumb.height / 2);
      const isolation = canvasEl ? getComputedStyle(canvasEl).isolation : '';
      const lockZ = lockEl ? Number(getComputedStyle(lockEl).zIndex) : 0;
      const activeBg = activeThumb ? getComputedStyle(activeThumb).backgroundColor : '';
      return { legacy, topLeft, isolation, lockZ, activeBg };
    `);
    assert(stripCheck.legacy === 0, `Expected 0 .page-thumb-actions, got ${stripCheck.legacy}`);
    assert(stripCheck.topLeft, `Expected .page-lock-toggle in top-left corner of .page-thumb, got ${JSON.stringify(stripCheck)}`);
    assert(stripCheck.isolation === 'isolate', `Expected .page-thumb-canvas isolation:isolate, got ${JSON.stringify(stripCheck)}`);
    assert(stripCheck.lockZ >= 20, `Expected .page-lock-toggle z-index >= 20, got ${JSON.stringify(stripCheck)}`);
    assert(stripCheck.activeBg.startsWith('rgb('), `Expected opaque rgb() active thumb background, got ${JSON.stringify(stripCheck)}`);

    const already = await els('.page-lock-badge');
    if (!already.length) {
      const lockBtn = await waitFor(async () => {
        const ids = await els('button[title^="Lock page"]');
        return ids[0];
      }, 'page lock button').catch(async (e) => {
        const titles = await exec(`return [...document.querySelectorAll('button')].map(b=>b.title).filter(Boolean).join(' | ')`);
        throw new Error(e.message + ' titles: ' + titles);
      });
      await click(lockBtn);
    }
    await waitFor(async () => (await els('.page-lock-badge')).length > 0, 'lock badge');
    await keys('a'); // Smart Compose must be rejected on locked page
    await sleep(500);
    const toast = await exec(`return document.body.innerText.toLowerCase().includes('lock')`);
    assert(toast, 'no lock feedback after edit attempt');
    const unlock = await els('button[title*="Unlock page"]');
    if (unlock[0]) await click(unlock[0]);
    await waitFor(async () => (await els('.page-lock-badge')).length === 0, 'lock badge cleared');

    // Right-click page thumb opens context menu with Duplicate Page and Delete Page.
    const openPageCtx = async (idx) => exec(`
      const t = document.querySelectorAll('.page-thumb')[${idx}];
      if (!t) return false;
      const r = t.getBoundingClientRect();
      t.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
      return true;
    `);
    assert(await openPageCtx(0), 'failed to right-click page thumb');
    await waitFor(async () => (await els('#context-menu')).length > 0, 'page context menu');
    const ctxText = await exec(`return document.querySelector('#context-menu')?.innerText || ''`);
    assert(ctxText.includes('Duplicate Page') && ctxText.includes('Delete Page'),
      `Page context menu missing expected items: ${ctxText}`);
    await saveShot('verify_page_ctx_menu.png');

    await exec(`[...document.querySelectorAll('#context-menu .ctx-item')].find(b => (b.textContent || '').includes('Duplicate Page'))?.click()`);
    await waitFor(async () => (await els('.page-thumb')).length === 2, '2 pages after duplicate');
    const beforeIds = await exec(`return [...document.querySelectorAll('.page-thumb')].map(el => el.dataset.pageId)`);
    await click((await els('.page-thumb'))[0]);
    await sleep(150);
    await keys('4'); // Enter Pages zone
    await sleep(150);
    await altKey('\uE014'); // Alt+ArrowRight reorders active page
    await waitFor(async () => {
      const ids = await exec(`return [...document.querySelectorAll('.page-thumb')].map(el => el.dataset.pageId)`);
      return ids[0] === beforeIds[1] && ids[1] === beforeIds[0];
    }, 'pages reordered via Alt+ArrowRight');
    await saveShot('verify_page_strip_2pages.png');

    // Delete the duplicated page (now at index 0) via context menu to restore original Page 1.
    assert(await openPageCtx(0), 'failed to right-click duplicated page thumb');
    await waitFor(async () => (await els('#context-menu')).length > 0, 'page context menu for delete');
    await exec(`[...document.querySelectorAll('#context-menu .ctx-item')].find(b => (b.textContent || '').includes('Delete Page'))?.click()`);
    await waitFor(async () => (await els('.page-thumb')).length === 1, '1 page restored after delete');
    await keys('2'); // Back to Canvas zone
    await sleep(150);
  });

  await test('export dialog opens (Ctrl+E) and closes (Esc)', async () => {
    await ctrlKey('e');
    try {
      await waitFor(async () =>
        (await exec(`return !!document.querySelector('[role="dialog"][aria-label="Export Collage"]')`)),
        'export dialog');
      const dpiLabel = await exec(`return document.body.innerText.includes('Export DPI')`);
      assert(dpiLabel, 'Export DPI field missing');
      const placeholder = await exec(`return document.querySelector('#export-save-path-input')?.getAttribute('placeholder') || ''`);
      await sleep(250);
      await saveShot('verify_export_modal.png');
      assert(placeholder.length > 0 && !placeholder.includes('collage-editor') && placeholder.endsWith('.jpg'),
        `Unexpected export path placeholder: ${JSON.stringify(placeholder)}`);
    } finally {
      await keys('\uE00C'); // Escape
      await sleep(500);
    }
  });

  await test('Page Format picker separates presets from custom and has no orientation duplicates', async () => {
    await click(await el('#tab-inspector-project'));
    await sleep(200);
    const presetCheck = await exec(`
      const sel = document.querySelector('#canvas-preset-select');
      if (!sel) return { ok: false, reason: 'missing select' };
      const opts = [...sel.querySelectorAll('option')].map(o => o.textContent || '');
      const bad = opts.filter(t => /landscape|portrait/i.test(t));
      return { ok: opts.length > 0 && bad.length === 0, count: opts.length, bad };
    `);
    assert(presetCheck.ok, `Preset select check failed: ${JSON.stringify(presetCheck)}`);

    await click(await el('#page-mode-custom'));
    await waitFor(async () =>
      (await exec(`return !!document.querySelector('#canvas-custom-w') && !!document.querySelector('#canvas-custom-h')`)),
      'custom size inputs');

    await click(await el('#page-mode-presets'));
    await waitFor(async () =>
      (await exec(`return !!document.querySelector('#canvas-preset-select')`)),
      'preset select restored');
  });

  await test('multi-select frames, batch inspector, and squircle corner radius', async () => {
    await keys('2');
    await sleep(150);
    await ctrlKey('a');
    await sleep(250);
    const state = await exec(`
      const n = document.querySelectorAll('[data-frame-id]').length;
      const tabText = document.querySelector('#tab-inspector-frame')?.textContent || '';
      const hasInnerImage = document.querySelector('#inspector-panel')?.innerText.includes('Inner Image') || false;
      const hasMultiSlider = !!document.querySelector('#multi-corner-radius-slider');
      return { n, tabText, hasInnerImage, hasMultiSlider };
    `);
    assert(state.n >= 2, `Expected >=2 frames, got ${state.n}`);
    assert(state.tabText.includes(`Frame (${state.n})`), `Expected tab 'Frame (${state.n})', got '${state.tabText}'`);
    assert(!state.hasInnerImage, 'Batch inspector should hide Inner Image crop controls');
    assert(state.hasMultiSlider, 'Missing #multi-corner-radius-slider');
    await saveShot('verify_frame_tab.png');

    const clips = await exec(`
      const slider = document.querySelector('#multi-corner-radius-slider');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(slider, '8');
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      slider.dispatchEvent(new Event('change', { bubbles: true }));
      return new Promise(resolve => setTimeout(() => {
        const vals = [...document.querySelectorAll('.frame-clip')].map(el => el.style.clipPath || '');
        resolve(vals);
      }, 150));
    `);
    assert(clips.length === state.n, `Expected ${state.n} .frame-clip elements, got ${clips.length}`);
    assert(clips.every((c) => c.startsWith('polygon(')), `Expected squircle polygon() clip-path, got ${JSON.stringify(clips)}`);
  });

  await test('off-canvas hjkl nudging and page-edge clipping preview', async () => {
    const leftId = await exec(`
      const frames = [...document.querySelectorAll('[data-frame-id]')];
      frames.sort((a, b) => parseFloat(a.style.left || '0') - parseFloat(b.style.left || '0'));
      return frames[0]?.dataset.frameId || null;
    `);
    assert(leftId, 'No frame found to nudge');
    await click(await el(`[data-frame-id="${leftId}"]`));
    await sleep(150);
    await keys('h'.repeat(25));
    await sleep(250);
    const nudgeState = await exec(`
      const f = document.querySelector('[data-frame-id="${leftId}"]');
      const clip = f?.querySelector('.frame-page-clip');
      return { left: parseFloat(f?.style.left || '0'), clipPath: clip?.style.clipPath || '' };
    `);
    assert(nudgeState.left < 0, `Expected negative left after nudging off-canvas, got ${nudgeState.left}`);
    assert(nudgeState.clipPath.startsWith('inset('), `Expected inset() clip-path on overhang, got '${nudgeState.clipPath}'`);

    await ctrlKey('z');
    await sleep(200);
  });

  await test('library keyboard zone, numbered frame placement hints, and safe delete confirmation', async () => {
    await keys('1');
    await sleep(200);
    const trayState = await exec(`
      return {
        zoneActive: !!document.querySelector('#media-tray-panel.zone-active'),
        searchFocused: document.activeElement?.id === 'media-search-input',
        focusedPhoto: !!document.querySelector('.photo-card.tray-focused'),
      };
    `);
    assert(trayState.zoneActive, 'Expected #media-tray-panel.zone-active after pressing 1');
    assert(!trayState.searchFocused, 'Pressing 1 should focus photos, not search input');
    assert(trayState.focusedPhoto, 'Expected a focused photo card in Library zone');

    await keys('\uE007'); // Enter -> Placement Mode
    await waitFor(async () =>
      (await exec(`return !!document.querySelector('.placement-banner') && document.querySelectorAll('.frame-hint-badge').length >= 1`)),
      'placement banner and hint badges');
    await saveShot('webkit_placement_hints.png');

    await keys('1'); // Place photo into frame 1
    await waitFor(async () =>
      (await exec(`return !document.querySelector('.placement-banner') && document.querySelectorAll('.frame-hint-badge').length === 0`)),
      'placement mode closed after pressing 1');

    const usedCard = await el('.photo-card[data-used="true"]');
    await click(usedCard);
    await sleep(150);
    await keys('\uE017'); // Delete
    await waitFor(async () =>
      (await exec(`return !!document.querySelector('#confirm-delete-photos-modal')`)),
      'confirm delete photos modal');
    const modalText = await exec(`return document.querySelector('#confirm-delete-photos-modal')?.innerText || ''`);
    assert(modalText.includes('currently in use'), `Expected in-use warning in modal, got: ${modalText}`);
    assert(modalText.includes('empty frames'), `Expected 'empty frames' explanation in modal, got: ${modalText}`);

    await keys('\uE00C'); // Escape cancels
    await waitFor(async () =>
      (await exec(`return !document.querySelector('#confirm-delete-photos-modal')`)),
      'confirm delete modal closed on Esc');
    const photoCount = await exec(`return document.querySelectorAll('.photo-card').length`);
    assert(photoCount === 9, `Expected 9 photos remaining after Esc, got ${photoCount}`);
  });

  await test('tray selection model: single click highlight only, ctrl+click multi, search Esc', async () => {
    const cards = await els('.photo-card');
    assert(cards.length === 9, `expected 9 cards, got ${cards.length}`);
    await click(cards[0]);
    await sleep(200);
    let state = await exec(`return {
      bar: !!document.querySelector('#tray-selection-bar'),
      badges: document.querySelectorAll('.photo-select-badge').length,
      focused: !!document.querySelector('.photo-card.tray-focused'),
    }`);
    assert(!state.bar && state.badges === 0, `single click must not open selection UI: ${JSON.stringify(state)}`);
    assert(state.focused, 'single click should highlight the photo');

    // Ctrl+click a second photo (synthetic event; React root listener).
    await exec(`document.querySelectorAll('.photo-card')[1].dispatchEvent(
      new MouseEvent('click', { bubbles: true, ctrlKey: true }))`);
    await sleep(200);
    state = await exec(`return {
      bar: document.querySelector('#tray-selection-bar')?.innerText || '',
      badges: document.querySelectorAll('.photo-select-badge').length,
      checked: document.querySelectorAll('.photo-select-badge.checked').length,
    }`);
    assert(state.bar.includes('2 selected'), `ctrl+click should auto-enter selection: ${JSON.stringify(state)}`);
    assert(state.badges === 9 && state.checked === 2, `checkboxes expected: ${JSON.stringify(state)}`);
    const barFit = await exec(`
      const tray = document.querySelector('#media-tray-panel')?.getBoundingClientRect();
      const done = document.querySelector('#btn-tray-clear-selection')?.getBoundingClientRect();
      if (!tray || !done) return { ok: false, reason: 'missing tray or done button' };
      return { ok: done.right <= tray.right + 0.5, doneRight: done.right, trayRight: tray.right };
    `);
    assert(barFit.ok, `Tray selection bar Done button clips tray: ${JSON.stringify(barFit)}`);
    await saveShot('verify_tray_selection.png');

    await keys('\uE00C'); // Esc exits selection
    await sleep(200);
    assert(!(await exec(`return !!document.querySelector('#tray-selection-bar')`)), 'Esc should hide selection UI');

    // Explicit Select stays until Done, even at 0 selected.
    await click(await el('#btn-tray-select-mode'));
    await sleep(200);
    assert(await exec(`return (document.querySelector('#tray-selection-bar')?.innerText || '').includes('0 selected')`),
      'explicit Select should show toolbar at 0 selected');
    await click(await el('#btn-tray-clear-selection'));
    await sleep(200);
    assert(!(await exec(`return !!document.querySelector('#tray-selection-bar')`)), 'Done should hide selection UI');

    // Enter places the hjkl-highlighted photo, not the earlier clicked one.
    await click((await els('.photo-card'))[0]);
    await sleep(150);
    await keys('ll');
    await sleep(150);
    const highlighted = await exec(`return document.querySelector('.photo-card.tray-focused')?.dataset.filename || ''`);
    await keys('\uE007'); // Enter -> placement
    await sleep(250);
    const banner = await exec(`return document.querySelector('.placement-banner')?.innerText || ''`);
    assert(highlighted && banner.includes(highlighted),
      `Enter should place highlighted '${highlighted}', banner: ${banner}`);
    await keys('\uE00C'); // cancel placement
    await sleep(150);

    // Esc in fuzzy search unfocuses it (query kept), hjkl works again.
    await keys('/');
    await sleep(250);
    assert(await exec(`return document.activeElement?.id === 'media-search-input'`), 'search should focus on /');
    await keys('a');
    await sleep(150);
    await keys('\uE00C');
    await sleep(200);
    state = await exec(`return {
      focused: document.activeElement?.id || '',
      query: document.querySelector('#media-search-input')?.value || '',
    }`);
    assert(state.focused !== 'media-search-input', `Esc should blur search: ${JSON.stringify(state)}`);
    assert(state.query.length > 0, 'Esc should keep the search query');
    const clearBtn = await els('.input-clear-btn');
    if (clearBtn.length) await click(clearBtn[0]);
    await sleep(200);
  });

  await test('Alt+I debug view (agent IDs + smart overlay) and Smart Crop / Allow Agent Edits settings', async () => {
    await keys('2');
    await sleep(150);
    const frameCount = await exec(`return document.querySelectorAll('[data-frame-id]').length`);
    assert(frameCount >= 4, `Expected >=4 frames, got ${frameCount}`);

    await altKey('i');
    await waitFor(async () =>
      (await exec(`return document.querySelectorAll('.agent-id-overlay').length`)) === frameCount,
      'agent ID overlays visible');
    const overlayIds = await exec(`return [...document.querySelectorAll('.agent-id-overlay')].map(el => el.dataset.agentId)`);
    for (let i = 1; i <= frameCount; i++) {
      assert(overlayIds.includes(`f${i}`), `Missing agent overlay f${i}, got ${JSON.stringify(overlayIds)}`);
    }

    // Esc also turns debug view off.
    await keys('\uE00C');
    await waitFor(async () =>
      (await exec(`return document.querySelectorAll('.agent-id-overlay').length === 0`)),
      'debug view hidden after Esc');

    await ctrlKey(',');
    await waitFor(async () =>
      (await exec(`return !!document.querySelector('[role="dialog"][aria-label="Studio Settings"]')`)),
      'settings modal');
    const cardCount = await exec(`return document.querySelectorAll('[role="dialog"][aria-label="Studio Settings"] .settings-card').length`);
    assert(cardCount >= 2, `Expected grouped .settings-card sections, got ${cardCount}`);
    const toggles = await exec(`return {
      smart: document.querySelector('#settings-toggle-smart-crop')?.getAttribute('aria-checked'),
      agent: document.querySelector('#settings-toggle-agent-edits')?.getAttribute('aria-checked'),
    }`);
    assert(toggles.smart === 'true', `Expected Smart Crop default true, got ${toggles.smart}`);
    assert(toggles.agent === 'false', `Expected Allow Agent Edits default false, got ${toggles.agent}`);
    await saveShot('verify_settings_dark.png');

    // Toggle light theme briefly for visual QA, then restore dark theme.
    await click(await el('#settings-theme-light'));
    await waitFor(async () =>
      (await exec(`return document.documentElement.dataset.theme === 'light'`)),
      'light theme applied');
    await keys('\uE00C'); // Escape closes settings
    await waitFor(async () =>
      (await exec(`return !document.querySelector('[role="dialog"][aria-label="Studio Settings"]')`)),
      'settings modal closed');
    await sleep(250);
    await saveShot('verify_editor_light.png');

    await ctrlKey(',');
    await waitFor(async () =>
      (await exec(`return !!document.querySelector('[role="dialog"][aria-label="Studio Settings"]')`)),
      'settings modal reopened');
    await click(await el('#settings-theme-dark'));
    await waitFor(async () =>
      (await exec(`return document.documentElement.dataset.theme !== 'light'`)),
      'dark theme restored');
    await keys('\uE00C');
    await waitFor(async () =>
      (await exec(`return !document.querySelector('[role="dialog"][aria-label="Studio Settings"]')`)),
      'settings modal closed after restoring dark theme');

    // Command Palette opens with Ctrl+Shift+P, uses real theme text color, and closes on Esc.
    await wd('POST', `/session/${session}/actions`, {
      actions: [{ type: 'key', id: 'kbd', actions: [
        { type: 'keyDown', value: '\uE009' }, { type: 'keyDown', value: '\uE008' },
        { type: 'keyDown', value: 'P' }, { type: 'keyUp', value: 'P' },
        { type: 'keyUp', value: '\uE008' }, { type: 'keyUp', value: '\uE009' },
      ] }],
    });
    await waitFor(async () =>
      (await exec(`return !!document.querySelector('[role="dialog"][aria-label="Command Palette"]')`)),
      'command palette open');
    const palColor = await exec(`
      const inp = document.querySelector('[role="dialog"][aria-label="Command Palette"] input');
      return inp ? getComputedStyle(inp).color : '';
    `);
    assert(palColor && palColor !== 'rgb(0, 0, 0)', `Command Palette input color did not resolve from theme tokens: ${JSON.stringify(palColor)}`);
    await keys('\uE00C'); // Escape closes palette
    await waitFor(async () =>
      (await exec(`return !document.querySelector('[role="dialog"][aria-label="Command Palette"]')`)),
      'command palette closed');
  });
} finally {
  if (session) await wd('DELETE', `/session/${session}`).catch(() => {});
  driver.kill();
  fs.rmSync(tmpProfile, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
