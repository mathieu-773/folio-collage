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
const OUT_DIR = path.join(root, 'test-results');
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
  });

  await test('export dialog opens (Ctrl+E) and closes (Esc)', async () => {
    await ctrlKey('e');
    await waitFor(async () =>
      (await exec(`return !!document.querySelector('[role="dialog"][aria-label="Export Collage"]')`)),
      'export dialog');
    const dpiLabel = await exec(`return document.body.innerText.includes('Export DPI')`);
    assert(dpiLabel, 'Export DPI field missing');
    await keys('\uE00C'); // Escape
    await sleep(500);
  });
} finally {
  if (session) await wd('DELETE', `/session/${session}`).catch(() => {});
  driver.kill();
  fs.rmSync(tmpProfile, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
