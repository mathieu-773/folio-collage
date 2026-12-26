// Phase-1 agent CLI tests: node --test tools/agent-cli/agent-cli.test.mjs
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import sharp from 'sharp';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'folio.mjs');
const MCP = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp.mjs');
let dir, project;
function run(...a) {
  const r = spawnSync('node', [CLI, ...a], { encoding: 'utf8', env: { ...process.env, XDG_RUNTIME_DIR: '/nonexistent-folio-test' } });
  return { code: r.status, json: JSON.parse(r.stdout.trim().split('\n').pop()) };
}
const ok = (...a) => { const r = run(...a); assert.equal(r.code, 0, JSON.stringify(r.json)); return r.json; };

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-agent-'));
  const mk = async (name, w, h, bg) => {
    const p = path.join(dir, name);
    await sharp({ create: { width: w, height: h, channels: 3, background: bg } }).jpeg().toFile(p);
    return p;
  };
  const files = [
    await mk('a-land.jpg', 1600, 1000, '#a33'), await mk('b-port.jpg', 900, 1400, '#3a3'),
    await mk('c-small.jpg', 320, 240, '#33a'), await mk('d-land.jpg', 1800, 1200, '#aa3'),
  ];
  const refs = files.map((f, i) => ({ id: 'photo-' + (i + 1), filename: path.basename(f),
    relativePath: f, absolutePath: f, subfolder: '', width: [1600, 900, 320, 1800][i],
    height: [1000, 1400, 240, 1200][i], captureDate: ['2026-08-01', '2026-08-02', '2026-07-01', '2026-08-03'][i],
    dateSource: 'file', rating: [5, 3, 0, 4][i], format: 'jpeg', colorSpace: 'srgb',
    hasEmbeddedProfile: false, fileSize: 1, hash: 'h' + i,
    ...(i === 0 ? { smartDetections: { faces: [{ bbox: { x: 0.02, y: 0.3, w: 0.1, h: 0.2 }, eyes: [[0.05, 0.38], [0.09, 0.38]], conf: 0.9 }], objects: [], pipelineVersion: 1 } } : {}) }));
  const img = id => ({ photoId: id, panX: 0, panY: 0, zoom: 1, rotation90: 0, fineRotationDeg: 0, coverLock: true });
  const doc = { version: 1, title: 'T', canvas: { id: 'c', name: 'A4L', widthMm: 297, heightMm: 210, dpi: 300, backgroundColor: '#fff', gutterMm: 4, outerMarginMm: 10, linkMargins: true },
    frames: [
      { id: 'fr1', x: 0.04, y: 0.05, w: 0.28, h: 0.42, zIndex: 1, cornerRadiusMm: 0, aspectLock: 'free', image: img('photo-1') },
      { id: 'fr2', x: 0.36, y: 0.05, w: 0.28, h: 0.42, zIndex: 2, cornerRadiusMm: 0, aspectLock: 'free', locked: true, image: img('photo-2') },
      { id: 'fr3', x: 0.68, y: 0.05, w: 0.28, h: 0.42, zIndex: 3, cornerRadiusMm: 0, aspectLock: 'free', image: img('photo-1') },
      { id: 'fr4', x: 0.04, y: 0.52, w: 0.6, h: 0.42, zIndex: 4, cornerRadiusMm: 0, aspectLock: 'free', image: img('photo-3') },
    ], layoutSeed: 1 };
  project = path.join(dir, 'test.folio.json');
  fs.writeFileSync(project, JSON.stringify({ version: 1, title: 'T', sourceFolders: [],
    document: doc, pages: [{ id: 'pg-a', name: 'Page 1', document: doc }], activePageId: 'pg-a', photoRefs: refs }, null, 2));
});

test('state: stable ids, locks, slack, QA warnings', () => {
  const s = ok('state', project);
  assert.equal(s.selection, null);
  assert.deepEqual(s.pages[0].frames.map(f => f.id), ['f1', 'f2', 'f3', 'f4']);
  assert.equal(s.pages[0].frames[1].locked, true);
  assert.ok(s.pages[0].frames[0].slack[0] > 0, 'landscape in portrait frame pans x');
  assert.equal(s.pages[0].frames[0].slack[1], 0);
  assert.ok(s.warnings.some(w => w.includes('p1 used 2x')), JSON.stringify(s.warnings));
  assert.ok(s.warnings.some(w => w.includes('DPI (low)')), JSON.stringify(s.warnings));
  assert.ok(s.warnings.some(w => w.includes('face')), JSON.stringify(s.warnings));
  const saved = JSON.parse(fs.readFileSync(project, 'utf8'));
  assert.equal(saved.photoRefs[0].agentId, undefined, '.folio.json stays clean');
  assert.equal(saved.agentIds, undefined);
  const sidecar = JSON.parse(fs.readFileSync(path.join(dir, '.folio-agent', 'test.ids.json'), 'utf8'));
  assert.ok(sidecar.agentIds.nextPhoto >= 5, 'monotonic p counter in sidecar');
  assert.ok(s.revision.startsWith('r'));
});

test('normalized crop: pan_x=1 flush right, zoom clamps >=1', () => {
  const s = ok('edit', project, '[{"op":"crop","frame":"f1","pan_x":1,"zoom":0.5}]');
  assert.deepEqual(s.pages[0].frames[0].pan, [1, 0]);
  assert.equal(s.pages[0].frames[0].zoom, 1);
  const saved = JSON.parse(fs.readFileSync(project, 'utf8'));
  assert.ok(saved.pages[0].document.frames[0].image.panX < 0, 'internal panX negative = image left');
});

test('lock enforcement + atomic batch (nothing applied on error)', () => {
  const beforeText = fs.readFileSync(project, 'utf8');
  const r = run('edit', project, '[{"op":"clear","frame":"f1"},{"op":"crop","frame":"f2","pan_x":0}]');
  assert.equal(r.code, 1);
  assert.match(r.json.error, /op 1 \(crop\): cannot edit pg1\/f2: frame is locked/);
  assert.equal(fs.readFileSync(project, 'utf8'), beforeText);
  const r2 = run('edit', project, '[{"op":"layout","template":"grid-2x2"}]');
  assert.match(r2.json.error, /locked/);
  const r3 = run('edit', project, '[{"op":"place","frame":"f1","photo":"p99"}]');
  assert.match(r3.json.error, /unknown photo p99 \(run photos or contact/);
  const r4 = run('edit', project, '[{"op":"clear","frame":"f9"}]');
  assert.match(r4.json.error, /bad frame f9 on pg1 \(have f1, f2, f3, f4\)/);
});

test('photos filters server-side', () => {
  const aug = ok('photos', '--project', project, '--month', '2026-08', '--min-rating', '4');
  assert.deepEqual(aug.photos.map(p => p.id), ['p1', 'p4']);
  const unused = ok('photos', '--project', project, '--unused-only');
  assert.deepEqual(unused.photos.map(p => p.id), ['p4']);
  const page = ok('photos', '--project', project, '--limit', '2', '--offset', '2');
  assert.equal(page.total, 4); assert.deepEqual(page.photos.map(p => p.id), ['p3', 'p4']);
  const port = ok('photos', '--project', project, '--orientation', 'portrait');
  assert.deepEqual(port.photos.map(p => p.id), ['p2']);
});

test('stable ids survive split/merge/page_add; snapshot + undo', () => {
  const s = ok('edit', project, '[{"op":"split","frame":"f4","dir":"h"},{"op":"page_add","name":"Two"}]');
  assert.deepEqual(s.pages[0].frames.map(f => f.id), ['f1', 'f2', 'f3', 'f4', 'f5']);
  assert.equal(s.pages[1].id, 'pg2');
  assert.deepEqual(s.pages[1].frames.map(f => f.id), ['f1', 'f2', 'f3', 'f4', 'f5']);
  const m = ok('edit', project, '[{"op":"merge","a":"f4","b":"f5"}]');
  assert.deepEqual(m.pages[0].frames.map(f => f.id), ['f1', 'f2', 'f3', 'f4']);
  const u = ok('undo', project);
  assert.equal(u.undone, true);
  assert.deepEqual(u.pages[0].frames.map(f => f.id), ['f1', 'f2', 'f3', 'f4', 'f5']);
  assert.ok(fs.existsSync(path.join(dir, '.folio-snapshots')));
});

test('base_rev conflict returns CONFLICT + updated state', () => {
  const s = ok('state', project);
  const r = run('edit', project, '[{"op":"clear","frame":"f1"}]', '--base-rev', 'r0000000000000000');
  assert.equal(r.code, 1);
  assert.match(r.json.error, /^CONFLICT:/);
  assert.equal(r.json.code, 'conflict');
  assert.equal(r.json.state.revision, s.revision);
  const good = ok('edit', project, '[{"op":"crop","frame":"f1","pan_x":0}]', '--base-rev', s.revision);
  assert.equal(good.applied, 1);
});

test('look --frame dimmed overflow + contact + export', () => {
  const look = ok('look', project, '--frame', 'f1', '--out', path.join(dir, 'look.jpg'));
  assert.ok(fs.statSync(look.out).size > 1000);
  assert.ok(look.w <= 640 && look.h <= 640);
  const contact = ok('contact', '--project', project, '--out', path.join(dir, 'contact.jpg'), '--limit', '4');
  assert.ok(contact.w <= 1024);
  const exp = ok('export', project, '--page', 'pg1', '--out', path.join(dir, 'exp.jpg'), '--width', '800');
  assert.equal(exp.w, 800);
});

test('MCP initialize instructions + tools + call', () => {
  const input = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'folio_state', arguments: { project } } },
  ].map(x => JSON.stringify(x)).join('\n') + '\n';
  const outText = execFileSync('node', [MCP], { input, encoding: 'utf8',
    env: { ...process.env, XDG_RUNTIME_DIR: '/nonexistent-folio-test' } });
  const msgs = outText.trim().split('\n').map(l => JSON.parse(l));
  const words = msgs[0].result.instructions.split(/\s+/).length;
  assert.ok(words >= 90 && words <= 150, `instructions ${words} words`);
  assert.deepEqual(msgs[1].result.tools.map(t => t.name),
    ['folio_state', 'folio_photos', 'folio_contact', 'folio_look', 'folio_edit', 'folio_export', 'folio_undo', 'folio_guide']);
  assert.match(msgs[2].result.content[0].text, /"pg1"/);
});
