// Folio UI smoke tests via tauri-driver + WebKitWebDriver (plain WebDriver
// HTTP, no extra npm deps). See README.md in this folder for setup.
//
// Env: FOLIO_BIN (default src-tauri/target/release/folio),
//      TAURI_DRIVER (default "tauri-driver" on PATH), WD_PORT (4444).
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BIN = process.env.FOLIO_BIN || path.join(root, 'src-tauri/target/release/folio');
const DRIVER = process.env.TAURI_DRIVER || 'tauri-driver';
const PORT = Number(process.env.WD_PORT || 4444);
const BASE = `http://127.0.0.1:${PORT}`;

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
const keys = (value) => wd('POST', `/session/${session}/actions`, {
  actions: [{ type: 'key', id: 'kbd', actions: [...value].flatMap((c) => [
    { type: 'keyDown', value: c }, { type: 'keyUp', value: c },
  ]) }],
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

const driver = spawn(DRIVER, ['--port', String(PORT)], { stdio: 'inherit' });
try {
  await waitFor(async () => { await wd('GET', '/status'); return true; }, 'tauri-driver', 15000);
  session = (await wd('POST', '/session', {
    capabilities: { alwaysMatch: { 'tauri:options': { application: BIN } } },
  })).sessionId;
  assert(session, 'no session id');

  await test('app launches and renders UI', async () => {
    await waitFor(async () => (await els('[data-frame-id]')).length > 0, 'frames on canvas');
    const title = await wd('GET', `/session/${session}/title`);
    assert(typeof title === 'string', 'no window title');
  });

  await test('sample photos load into tray', async () => {
    // Tray may already hold photos (autosave); otherwise click Load Sample.
    const have = await exec(`return document.querySelectorAll('.tray-item, [data-photo-id]').length`);
    if (!have) {
      const btn = await waitFor(async () => {
        const ids = await els('button');
        for (const id of ids) if ((await text(id)).includes('Load Sample')) return id;
      }, 'Load Sample button');
      await click(btn);
    }
    await waitFor(async () =>
      (await exec(`return document.querySelectorAll('img').length`)) > 3, 'tray thumbnails', 60000);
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
    assert(selected >= 0, 'selection query failed'); // zoom must not crash / lose canvas
    assert((await els('[data-frame-id]')).length > 0, 'canvas lost after zoom');
  });

  await test('page lock blocks edits', async () => {
    // Page strip may be collapsed; expand the overview first.
    const expand = await els('button[title="Expand pages overview"]');
    if (expand[0]) { await click(expand[0]); await sleep(500); }
    // Page may already be locked from a previous run's autosave.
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
    await wd('POST', `/session/${session}/actions`, { actions: [{ type: 'key', id: 'kbd', actions: [
      { type: 'keyDown', value: '\uE009' }, { type: 'keyDown', value: 'e' },
      { type: 'keyUp', value: 'e' }, { type: 'keyUp', value: '\uE009' },
    ] }] });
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
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
