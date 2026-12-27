#!/usr/bin/env node
// Folio agent CLI: few powerful verbs, compact JSON, visual loop.
// Same core backs MCP (mcp.mjs). Headless on .folio.json, or live via
// the desktop app's Unix socket when it is serving the target project
// (auto-discovery; --headless forces file mode, --live forces socket).
// Spec: docs/agent-interface-specification.md
import fs from 'node:fs'; import path from 'node:path'; import net from 'node:net';
import sharp from 'sharp';
import { execFileSync } from 'node:child_process';
// Shared TS layouts/templates are the real product logic; tsx loader needed.
let TPL = null, LAY = null, PS = null;
try { TPL = await import('../../shared/templates.ts'); LAY = await import('../../shared/layouts.ts'); PS = await import('../../shared/pageSetup.ts'); }
catch (e) {
  if (!process.env.FOLIO_TSX) {
    const r = await import('node:child_process');
    const c = r.spawnSync('node', ['--import', 'tsx', process.argv[1], ...process.argv.slice(2)],
      { stdio: 'inherit', env: { ...process.env, FOLIO_TSX: '1' } });
    process.exit(c.status ?? 1);
  } throw e;
}
const args = process.argv.slice(2), cmd = args[0];
const BOOL_FLAGS = new Set(['headless', 'live', 'look', 'unused-only', 'unused_only', 'recursive']);
function parseOpts(list) {
  const opts = {}, pos = [];
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) opts[a.slice(2, eq)] = a.slice(eq + 1);
      else if (BOOL_FLAGS.has(a.slice(2))) opts[a.slice(2)] = true;
      else opts[a.slice(2)] = list[++i];
    } else pos.push(a);
  }
  return { opts, pos };
}
const { opts, pos } = parseOpts(args.slice(1));
const opt = (n, d) => (opts[n] !== undefined ? opts[n] : d);
const out = o => console.log(JSON.stringify(o));
class AgentError extends Error { constructor(m, code) { super(m); this.code = code; } }
const die = m => { throw new AgentError(m); };
const r2 = n => Math.round(n * 100) / 100;
const r3 = n => Math.round(n * 1000) / 1000;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ---------- stable short IDs (persisted, never renumbered) ----------
// pgN / pN are project-global; fN is page-scoped (selection is page+frame).
// Counters + internal-id maps persist in project.agentIds, so deleting
// f2 / p7 never renumbers f3 / p12 and a re-added entity keeps its ID.
function normalizeSetup(j) {
  if (!j.pages?.length) j.pages = [{ id: 'page-1', name: 'Page 1', document: j.document }];
  const n = PS.normalizeProjectSetup(j.pages, j.pageSetup);
  j.pages = n.pages; j.pageSetup = n.projectSetup;
}
function ensureIds(j) {
  normalizeSetup(j);
  // Decision 2026-12-26: pgN/fN deterministic by order, recomputed and
  // never persisted in .folio.json; pN monotonic via sidecar/session map.
  let changed = false;
  if (!j.pages?.length) { j.pages = [{ id: 'page-1', name: 'Page 1', document: j.document }]; changed = true; }
  j.photoRefs = j.photoRefs || [];
  if (!j.agentIds) { j.agentIds = {}; changed = true; }
  const ids = j.agentIds;
  ids.byInternalId = ids.byInternalId || {};
  ids.byInternalId.photos = ids.byInternalId.photos || {};
  j.pages.forEach((pg, i) => {
    if (pg.agentId !== 'pg' + (i + 1)) { pg.agentId = 'pg' + (i + 1); changed = true; }
    if (pg.agentFrameNext !== undefined) { delete pg.agentFrameNext; changed = true; }
    pg.document.frames.forEach((f, fi) => {
      if (f.agentId !== 'f' + (fi + 1)) { f.agentId = 'f' + (fi + 1); changed = true; }
    });
  });
  const map = ids.byInternalId.photos;
  const used = new Set(Object.values(map));
  for (const ph of j.photoRefs) {
    if (map[ph.id]) {
      if (ph.agentId !== map[ph.id]) { ph.agentId = map[ph.id]; changed = true; }
    } else if (ph.agentId && /^p\d+$/.test(ph.agentId) && !used.has(ph.agentId)) {
      map[ph.id] = ph.agentId; used.add(ph.agentId); changed = true;
    } else {
      let n = ids.nextPhoto || 1;
      while (used.has('p' + n)) n++;
      ph.agentId = 'p' + n; map[ph.id] = ph.agentId; used.add(ph.agentId);
      ids.nextPhoto = n + 1; changed = true;
    }
    const n = +ph.agentId.slice(1);
    if ((ids.nextPhoto || 1) <= n) { ids.nextPhoto = n + 1; changed = true; }
  }
  return changed;
}
function stripAgentIds(j) {
  const copy = JSON.parse(JSON.stringify(j));
  delete copy.agentIds;
  for (const pg of copy.pages || []) {
    delete pg.agentId; delete pg.agentFrameNext;
    for (const f of pg.document.frames) delete f.agentId;
  }
  for (const ph of copy.photoRefs || []) delete ph.agentId;
  if (copy.document?.frames) for (const f of copy.document.frames) delete f.agentId;
  return copy;
}
function sidecarPath(projectPath) {
  const dir = path.dirname(path.resolve(projectPath));
  const base = path.basename(projectPath).replace(/\.folio\.json$|\.json$/, '');
  return path.join(dir, '.folio-agent', base + '.ids.json');
}
function loadSidecar(projectPath, j) {
  try {
    const side = JSON.parse(fs.readFileSync(sidecarPath(projectPath), 'utf8'));
    if (side.agentIds) j.agentIds = side.agentIds;
  } catch { /* no sidecar yet; migrate any legacy in-project agentIds */ }
}
function saveSidecar(projectPath, j) {
  const dest = sidecarPath(projectPath);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = dest + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify({ agentIds: j.agentIds }, null, 2) + '\n');
  fs.renameSync(tmp, dest);
}
function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object')
    return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort()
      .map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  return JSON.stringify(v) ?? 'null';
}
function revisionOf(j) {
  const text = canonical(j.pages) + '|' + canonical(j.photoRefs) + '|' + canonical(j.agentIds || {});
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return 'r' + hash.toString(16).padStart(16, '0');
}
function loadProject(p) {
  if (!p) die('missing project path (folio state <project.folio.json>, or run with the Folio app open)');
  if (!fs.existsSync(p)) die(`project not found: ${p} (check the path, or open it in Folio and retry without a path)`);
  let j;
  try { j = JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e) { die(`project is not valid JSON: ${p} (${e.message})`); }
  if (j.state?.pages && !j.pages) {
    j = { version: 1, title: j.title, pages: j.state.pages, activePageId: j.state.activePageId,
      photoRefs: j.state.photos || [], sourceFolders: j.state.sourceFolders || [], agentIds: j.state.agentIds, pageSetup: j.state.pageSetup };
  }
  if (!j.pages?.length && !j.document) die(`not a Folio project (no pages/document): ${p}`);
  loadSidecar(p, j);
  const changed = ensureIds(j);
  return { j, idsChanged: changed };
}
function atomicWrite(p, j) {
  const dir = path.dirname(path.resolve(p));
  const tmp = path.join(dir, `.${path.basename(p)}.tmp-${process.pid}`);
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, JSON.stringify(stripAgentIds(j), null, 2) + '\n'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.renameSync(tmp, p);
  try { const dfd = fs.openSync(dir, 'r'); fs.fsyncSync(dfd); fs.closeSync(dfd); } catch { /* best-effort */ }
}
function snapshotDir(p) { return path.join(path.dirname(path.resolve(p)), '.folio-snapshots'); }
const snapshotPrefix = p => path.basename(p).replace(/\.folio\.json$|\.json$/, '') + '.';
function writeSnapshot(p) {
  const dir = snapshotDir(p); fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(dir, `${snapshotPrefix(p)}${stamp}-${process.pid}.json`);
  fs.copyFileSync(p, dest);
  const mine = fs.readdirSync(dir)
    .filter(f => f.startsWith(snapshotPrefix(p)) && f.endsWith('.json') && !f.includes('.undone.')).sort();
  for (const old of mine.slice(0, Math.max(0, mine.length - 20))) fs.unlinkSync(path.join(dir, old));
  return dest;
}
function syncDocumentMirror(j) {
  const active = j.pages.find(pg => pg.id === j.activePageId) || j.pages[0];
  if (active) { j.activePageId = active.id; j.document = active.document; }
  j.savedAt = new Date().toISOString();
}
const photoByAgentId = (j, id) => j.photoRefs.find(p => p.agentId === id);
function resolvePage(j, id) {
  if (!id) return j.pages.find(pg => pg.id === j.activePageId) || j.pages[0];
  return j.pages.find(pg => pg.agentId === id) ||
    die(`bad page ${id} (have ${j.pages.map(p => p.agentId).join(', ')})`);
}
function resolveFrame(pg, id) {
  const f = pg.document.frames.find(fr => fr.agentId === id);
  if (!f) die(`bad frame ${id} on ${pg.agentId} (have ${pg.document.frames.map(fr => fr.agentId).join(', ') || 'none'})`);
  return f;
}
function guardUnlocked(pg, frame) {
  if (pg.locked) die(`cannot edit ${pg.agentId}${frame ? '/' + frame.agentId : ''}: page is locked (unlock it in Folio or target another page)`);
  if (frame?.locked) die(`cannot edit ${pg.agentId}/${frame.agentId}: frame is locked (unlock in Folio or target another frame)`);
}

// ---------- normalized crop geometry ----------
// Agent pan_x/pan_y in [-1,1]: -1 = crop flush left/top, 0 = centred,
// 1 = flush right/bottom, zoom >= 1 relative to cover-fit. Internal panX
// is a frame-fraction image offset (positive = image right = crop window
// left), so agent pan = -internal / maxPan. slack = available travel per
// axis in frame fractions (0 = no travel that way without zooming).
function cropGeometry(frame, canvas, photo, zoomOverride) {
  const Fw = Math.max(0.001, frame.w * canvas.widthMm), Fh = Math.max(0.001, frame.h * canvas.heightMm);
  const Iw = Math.max(1, photo.width), Ih = Math.max(1, photo.height);
  const angle = ((frame.image?.rotation90 || 0) + (frame.image?.fineRotationDeg || 0)) * Math.PI / 180;
  const Bw = (Fw / 2) * Math.abs(Math.cos(angle)) + (Fh / 2) * Math.abs(Math.sin(angle));
  const Bh = (Fw / 2) * Math.abs(Math.sin(angle)) + (Fh / 2) * Math.abs(Math.cos(angle));
  const coverMmPerPixel = Math.max(2 * Bw / Iw, 2 * Bh / Ih);
  const zoom = clamp(zoomOverride ?? frame.image?.zoom ?? 1, 0.2, 8);
  const mmPerPixel = coverMmPerPixel * zoom;
  return { Fw, Fh, Iw, Ih, coverMmPerPixel, zoom, mmPerPixel,
    maxPanX: Math.max(0, Iw * mmPerPixel / 2 - Bw) / Fw,
    maxPanY: Math.max(0, Ih * mmPerPixel / 2 - Bh) / Fh,
    dpi: 25.4 / mmPerPixel, displayWmm: Iw * mmPerPixel, displayHmm: Ih * mmPerPixel };
}
function agentCrop(frame, canvas, photo) {
  const g = cropGeometry(frame, canvas, photo);
  const pan = (internal, max) => max > 1e-9 ? r2(clamp(-internal / max, -1, 1)) : 0;
  return { pan: [pan(frame.image.panX || 0, g.maxPanX), pan(frame.image.panY || 0, g.maxPanY)],
    zoom: r2(g.zoom), slack: [r2(g.maxPanX), r2(g.maxPanY)], dpi: g.dpi, geometry: g };
}
function setAgentCrop(frame, canvas, photo, { pan_x, pan_y, zoom }) {
  const cur = agentCrop(frame, canvas, photo);
  const z = clamp(zoom ?? frame.image.zoom ?? 1, 1, 8);
  const g = cropGeometry(frame, canvas, photo, z);
  const px = clamp(pan_x ?? cur.pan[0], -1, 1), py = clamp(pan_y ?? cur.pan[1], -1, 1);
  frame.image.zoom = r3(z);
  frame.image.panX = r3(-px * g.maxPanX);
  frame.image.panY = r3(-py * g.maxPanY);
  frame.image.coverLock = true; // spec: empty gaps are impossible via agent crop
}
function visibleWindow(frame, canvas, photo) {
  const frameAspect = (frame.w * canvas.widthMm) / Math.max(0.001, frame.h * canvas.heightMm);
  const photoAspect = photo.width / Math.max(1, photo.height);
  const coverW = photoAspect > frameAspect ? frameAspect / photoAspect : 1;
  const coverH = photoAspect > frameAspect ? 1 : photoAspect / frameAspect;
  const zoom = Math.max(0.2, frame.image?.zoom || 1);
  const w = coverW / zoom, h = coverH / zoom;
  const cx = 0.5 - (frame.image?.panX || 0) * w, cy = 0.5 - (frame.image?.panY || 0) * h;
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}
function qaWarnings(j) {
  const warnings = [], usage = new Map();
  for (const pg of j.pages) for (const f of pg.document.frames) {
    if (!f.image) continue;
    const photo = j.photoRefs.find(p => p.id === f.image.photoId);
    const pid = photo?.agentId || f.image.photoId;
    if (!usage.has(pid)) usage.set(pid, []);
    usage.get(pid).push(pg.agentId);
    if (!photo) { warnings.push(`${pg.agentId}/${f.agentId}: photo ${pid} not in project library`); continue; }
    if (photo.absolutePath && !fs.existsSync(photo.absolutePath))
      warnings.push(`${pid}: file missing (${photo.filename || 'unknown'})`);
    const c = agentCrop(f, pg.document.canvas, photo);
    if (c.dpi < 150) warnings.push(`${pg.agentId}/${f.agentId}: ${Math.round(c.dpi)} DPI (low)`);
    if ((f.image.zoom || 1) < 1)
      warnings.push(`${pg.agentId}/${f.agentId}: zoom ${r2(f.image.zoom)} below cover (agent crop clamps >=1)`);
    const win = visibleWindow(f, pg.document.canvas, photo);
    const loss = Math.round((1 - win.w * win.h) * 100);
    if (loss >= 50) {
      const frameAspect = (f.w * pg.document.canvas.widthMm) / (f.h * pg.document.canvas.heightMm);
      const hint = photo.width >= photo.height && frameAspect < 1 ? ' — consider landscape slot'
        : photo.width < photo.height && frameAspect > 1 ? ' — consider portrait slot' : '';
      warnings.push(`${pg.agentId}/${f.agentId}: ${loss}% cropped${hint}`);
    }
    const faces = photo.smartDetections?.faces || [];
    const classes = photo.smartDetections?.classes;
    faces.forEach((face, i) => {
      if ((face.conf ?? 1) < 0.5) return;
      if (classes && classes[i] === 'Background') return;
      const b = face.bbox; if (!b) return;
      const edges = [['left', (b.x - win.x) / win.w], ['right', (win.x + win.w - (b.x + b.w)) / win.w],
        ['top', (b.y - win.y) / win.h], ['bottom', (win.y + win.h - (b.y + b.h)) / win.h]];
      for (const [edge, margin] of edges) {
        if (margin < 0) { warnings.push(`${pg.agentId}/${f.agentId}: face clipped at ${edge} edge`); break; }
        if (margin < 0.03) { warnings.push(`${pg.agentId}/${f.agentId}: face near ${edge} edge`); break; }
      }
    });
  }
  for (const [pid, pages] of usage) if (pages.length > 1)
    warnings.push(`${pid} used ${pages.length}x on ${[...new Set(pages)].join(', ')}`);
  return warnings;
}
function state(j, selection = null) {
  const warnings = qaWarnings(j);
  const s = { title: j.title, selection, revision: revisionOf(j), pageSetup: j.pageSetup ?? null,
    pages: j.pages.map(pg => ({ id: pg.agentId, name: pg.name,
      ...(pg.locked ? { locked: true } : {}),
      canvas: `${pg.document.canvas.widthMm}x${pg.document.canvas.heightMm}mm`, pageSetupOverride: pg.pageSetupOverride ?? null,
      frames: pg.document.frames.map(f => {
        const photo = f.image ? j.photoRefs.find(p => p.id === f.image.photoId) : null;
        const base = { id: f.agentId, at: [r3(f.x), r3(f.y), r3(f.w), r3(f.h)],
          ...(f.locked ? { locked: true } : {}), photo: photo?.agentId ?? null };
        if (f.image && photo) {
          const c = agentCrop(f, pg.document.canvas, photo);
          base.pan = c.pan; base.zoom = c.zoom; base.slack = c.slack;
          if (f.image.smartReason) base.why = f.image.smartReason;
        }
        return base;
      }) })),
    photos: j.photoRefs.length };
  if (warnings.length) s.warnings = warnings;
  return s;
}

// ---------- photos / contact (server-side filters) ----------
const orientationOf = (w, h) => { const ar = w / Math.max(1, h);
  return ar > 1.08 ? 'landscape' : ar < 1 / 1.08 ? 'portrait' : 'square'; };
async function scanPhotos(dir) {
  if (!fs.existsSync(dir)) die(`folder not found: ${dir} (check the path)`);
  const files = [];
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true }))
    if (e.isFile() && /\.(jpe?g|png|webp|heic|heif|tiff?)$/i.test(e.name))
      files.push(path.join(e.parentPath, e.name));
  files.sort();
  const res = [];
  for (const f of files) {
    let w = 0, h = 0, rating = 0, date = null;
    try {
      const m = await sharp(f).metadata();
      w = m.width || 0; h = m.height || 0;
      if (m.orientation >= 5) [w, h] = [h, w];
      const xmp = m.xmp?.toString('utf8') || '';
      const rm = xmp.match(/Rating="(\d)"/) || xmp.match(/<xmp:Rating>(\d)</);
      if (rm) rating = +rm[1];
      const exif = m.exif?.toString('latin1') || '';
      const dm = exif.match(/(20\d\d):(\d\d):(\d\d)[ T](\d\d):(\d\d):(\d\d)/);
      if (dm) date = `${dm[1]}-${dm[2]}-${dm[3]}T${dm[4]}:${dm[5]}:${dm[6]}`;
    } catch { /* HEIC etc: sharp cannot decode; Rust binary can */ }
    if (!date) {
      const fm = path.basename(f).match(/(20\d\d)[-_]?(\d\d)[-_]?(\d\d)/);
      date = fm ? `${fm[1]}-${fm[2]}-${fm[3]}` : fs.statSync(f).mtime.toISOString();
    }
    res.push({ file: path.basename(f), path: f, absolutePath: f, w, h, width: w, height: h,
      ar: h ? r2(w / h) : 0, date, captureDate: date, rating, orientation: orientationOf(w, h) });
  }
  return res;
}
function usedPhotoIds(j) {
  const used = new Set();
  if (j) for (const pg of j.pages) for (const f of pg.document.frames)
    if (f.image) used.add(f.image.photoId);
  return used;
}
function filterPhotos(list, filters, j) {
  const used = usedPhotoIds(j);
  let r = list.map(p => ({ ...p, used: p.internalId ? used.has(p.internalId) : false }));
  const dateOf = p => String(p.captureDate || p.date || '').slice(0, 10);
  if (filters.date_from) r = r.filter(p => dateOf(p) >= filters.date_from);
  if (filters.date_to) r = r.filter(p => dateOf(p) <= filters.date_to);
  if (filters.month) {
    const m = String(filters.month);
    r = r.filter(p => /^\d{4}-\d{2}$/.test(m) ? dateOf(p).startsWith(m)
      : dateOf(p).slice(5, 7) === m.padStart(2, '0'));
  }
  if (filters.min_rating !== undefined) r = r.filter(p => (p.rating || 0) >= +filters.min_rating);
  if (filters.orientation) {
    if (!['landscape', 'portrait', 'square'].includes(filters.orientation))
      die(`bad orientation ${filters.orientation} (landscape|portrait|square)`);
    r = r.filter(p => p.orientation === filters.orientation);
  }
  if (filters.unused_only) {
    if (!j) die('unused_only needs a project (pass --project <file> so usage is known)');
    r = r.filter(p => !p.used);
  }
  const total = r.length;
  const offset = Math.max(0, +filters.offset || 0);
  const limit = filters.limit !== undefined ? Math.max(0, +filters.limit) : r.length;
  return { photos: r.slice(offset, offset + limit), total, offset, limit: Math.min(limit, Math.max(0, total - offset)) };
}
function filtersFromOpts(defaultLimit) {
  const f = {};
  for (const k of ['date_from', 'date_to', 'month', 'min_rating', 'orientation', 'limit', 'offset', 'base_rev', 'expect_revision'])
    if (opts[k] !== undefined) f[k] = opts[k];
  if (opts['date-from']) f.date_from = opts['date-from'];
  if (opts['date-to']) f.date_to = opts['date-to'];
  if (opts['min-rating'] !== undefined) f.min_rating = opts['min-rating'];
  if (opts['unused-only'] || opts.unused_only) f.unused_only = true;
  if (f.limit === undefined && defaultLimit) f.limit = defaultLimit;
  return f;
}
async function candidatePhotos(dir, projectPath) {
  // Returns {list, project, idScope}. Project candidates keep persisted
  // pN; folder scans match project photos by path, the rest get
  // session-only IDs continuing after the project's highest pN.
  let j = null;
  if (projectPath) { const loaded = loadProject(projectPath); j = loaded.j;
    if (loaded.idsChanged) saveSidecar(projectPath, j); }
  if (!dir && j) {
    return { j, idScope: 'project', list: j.photoRefs.map(p => ({
      id: p.agentId, internalId: p.id, file: p.filename, path: p.absolutePath, absolutePath: p.absolutePath,
      w: p.width, h: p.height, width: p.width, height: p.height, ar: r2(p.width / Math.max(1, p.height)),
      date: String(p.captureDate || '').slice(0, 10), captureDate: p.captureDate,
      rating: p.rating || 0, orientation: orientationOf(p.width, p.height) })) };
  }
  if (!dir) die('missing folder or --project (folio photos <dir> [--project <file>] | folio photos --project <file>)');
  const scanned = await scanPhotos(dir);
  const byPath = new Map((j?.photoRefs || []).map(p => [path.resolve(p.absolutePath || ''), p]));
  let next = j?.agentIds?.nextPhoto || 1;
  for (const p of scanned) {
    const match = byPath.get(path.resolve(p.path));
    if (match) { p.id = match.agentId; p.internalId = match.id; }
    else p.id = 'p' + (next++);
  }
  return { j, idScope: j ? 'project+session' : 'session', list: scanned };
}
const publicPhoto = p => ({ id: p.id, file: p.file, w: p.w, h: p.h, ar: p.ar,
  date: String(p.captureDate || p.date || '').slice(0, 10), rating: p.rating || 0,
  orientation: p.orientation, used: Boolean(p.used) });
async function contactSheet(photos, outPath) {
  if (!photos.length) die('no photos match the filters (widen date/rating/orientation or check unused_only)');
  const cols = Math.min(4, photos.length), cell = Math.floor(1024 / cols), labelH = 28;
  const rows = Math.ceil(photos.length / cols), W = cols * cell, H = rows * (cell + labelH), comps = [];
  for (const [i, p] of photos.entries()) {
    const x = (i % cols) * cell, y = Math.floor(i / cols) * (cell + labelH);
    try {
      const thumb = await sharp(p.path).rotate().resize(cell, cell, { fit: 'cover' }).jpeg({ quality: 72 }).toBuffer();
      comps.push({ input: thumb, left: x, top: y });
    } catch {
      const ph = Buffer.from(`<svg width="${cell}" height="${cell}"><rect width="100%" height="100%" fill="#333"/><text x="10" y="${cell / 2}" font-family="sans-serif" font-size="15" fill="#ccc">no preview (HEIC? use folio binary)</text></svg>`);
      comps.push({ input: ph, left: x, top: y });
    }
    const label = `${p.id} ${p.rating ? '*'.repeat(p.rating) + ' ' : ''}${String(p.captureDate || '').slice(0, 10)} ${p.file.slice(0, 18)}`;
    comps.push({ input: Buffer.from(`<svg width="${cell}" height="${labelH}"><rect width="100%" height="100%" fill="#111"/><text x="8" y="19" font-family="sans-serif" font-size="15" fill="#fff">${label.replace(/&/g, '&amp;')}</text></svg>`),
      left: x, top: y + cell });
  }
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  await sharp({ create: { width: W, height: H, channels: 3, background: '#222' } })
    .composite(comps).jpeg({ quality: 80 }).toFile(outPath);
  return { out: outPath, w: W, h: H, photos: photos.length, ids: photos.map(p => p.id),
    est_image_tokens: Math.round(W * H / 750) };
}

// ---------- rendering (look / export / variants) ----------
async function frameCropBuffer(frame, canvas, photo, fw, fh) {
  // Bright frame region exactly as placed (rotation/mirror honoured).
  const g = cropGeometry(frame, canvas, photo);
  const dw = Math.max(1, Math.round(g.displayWmm / canvas.widthMm * (fw / frame.w)));
  const dh = Math.max(1, Math.round(g.displayHmm / canvas.heightMm * (fh / frame.h)));
  let img = sharp(photo.absolutePath).rotate();
  if (frame.image.mirror) img = img.flop();
  const angle = (frame.image.rotation90 || 0) + (frame.image.fineRotationDeg || 0);
  if (angle) img = img.rotate(angle, { background: { r: 0, g: 0, b: 0, alpha: 0 } });
  const scaled = await img.resize(dw, dh, { fit: 'fill' }).png().toBuffer();
  const left = Math.round(dw / 2 - (frame.image.panX || 0) * fw - fw / 2);
  const top = Math.round(dh / 2 - (frame.image.panY || 0) * fh - fh / 2);
  const ex = clamp(left, 0, Math.max(0, dw - fw)), ey = clamp(top, 0, Math.max(0, dh - fh));
  const ew = Math.min(fw, dw - ex), eh = Math.min(fh, dh - ey);
  const crop = await sharp(scaled).extract({ left: ex, top: ey, width: ew, height: eh }).png().toBuffer();
  if (ew === fw && eh === fh && ex === left && ey === top) return crop;
  return sharp({ create: { width: fw, height: fh, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: crop, left: ex - left, top: ey - top }]).png().toBuffer();
}
async function renderPage(j, pg, outPath, { labels = false, width = 1200 } = {}) {
  const doc = pg.document, c = doc.canvas;
  const W = width, H = Math.round(width * c.heightMm / c.widthMm), comps = [];
  const frames = [...doc.frames].sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0));
  for (const f of frames) {
    const fw = Math.max(1, Math.round(f.w * W)), fh = Math.max(1, Math.round(f.h * H));
    const fx = Math.round(f.x * W), fy = Math.round(f.y * H);
    const photo = f.image ? j.photoRefs.find(p => p.id === f.image.photoId) : null;
    if (f.image && photo && fs.existsSync(photo.absolutePath)) {
      try { comps.push({ input: await frameCropBuffer(f, c, photo, fw, fh), left: fx, top: fy }); }
      catch { /* missing/undecodable: label still shows */ }
    } else if (labels) {
      comps.push({ input: Buffer.from(`<svg width="${fw}" height="${fh}"><rect width="100%" height="100%" fill="#ddd"/></svg>`), left: fx, top: fy });
    }
    if (labels) {
      const text = `${f.agentId} ${photo?.agentId || 'empty'}${f.locked ? ' LOCK' : ''}`;
      const lw = Math.min(fw, 24 + text.length * 10);
      comps.push({ input: Buffer.from(`<svg width="${fw}" height="${fh}"><rect width="100%" height="100%" fill="none" stroke="#ff0" stroke-width="3"/><rect width="${lw}" height="30" fill="#000" fill-opacity="0.75"/><text x="8" y="21" font-family="sans-serif" font-size="17" fill="#ff0">${text}</text></svg>`),
        left: fx, top: fy });
    }
  }
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  await sharp({ create: { width: W, height: H, channels: 3, background: c.backgroundColor || '#fff' } })
    .composite(comps).jpeg({ quality: 85 }).toFile(outPath);
  return { out: outPath, w: W, h: H, page: pg.agentId, est_image_tokens: Math.round(W * H / 750) };
}
async function renderFrameContext(j, pg, frame, outPath) {
  // Single frame + uncropped overflow dimmed to ~30% outside the border.
  if (!frame.image) die(`${pg.agentId}/${frame.agentId} is empty — place a photo first, then look --frame`);
  const photo = j.photoRefs.find(p => p.id === frame.image.photoId);
  if (!photo || !fs.existsSync(photo.absolutePath))
    die(`${pg.agentId}/${frame.agentId}: photo file missing (${photo?.filename || 'unknown'})`);
  const c = pg.document.canvas, g = cropGeometry(frame, c, photo);
  const frameAspect = g.Fw / g.Fh;
  let fw = frameAspect >= 1 ? 384 : Math.round(384 * frameAspect);
  let fh = frameAspect >= 1 ? Math.round(384 / frameAspect) : 384;
  const dw = Math.round(fw * g.displayWmm / g.Fw), dh = Math.round(fh * g.displayHmm / g.Fh);
  const imgLeft = Math.round(fw / 2 + (frame.image.panX || 0) * fw - dw / 2);
  const imgTop = Math.round(fh / 2 + (frame.image.panY || 0) * fh - dh / 2);
  const minX = Math.min(0, imgLeft), minY = Math.min(0, imgTop);
  const totalW = Math.max(fw, imgLeft + dw) - minX, totalH = Math.max(fh, imgTop + dh) - minY;
  const scale = Math.min(1, 640 / Math.max(totalW, totalH));
  const W = Math.max(1, Math.round(totalW * scale)), H = Math.max(1, Math.round(totalH * scale));
  const S = v => Math.round(v * scale);
  let img = sharp(photo.absolutePath).rotate();
  if (frame.image.mirror) img = img.flop();
  const angle = (frame.image.rotation90 || 0) + (frame.image.fineRotationDeg || 0);
  if (angle) img = img.rotate(angle, { background: { r: 0, g: 0, b: 0, alpha: 0 } });
  const dimmed = await img.resize(Math.max(1, S(dw)), Math.max(1, S(dh)), { fit: 'fill' })
    .modulate({ brightness: 0.3 }).png().toBuffer();
  const bright = await frameCropBuffer(frame, c, photo, Math.max(1, S(fw)), Math.max(1, S(fh)));
  const crop = agentCrop(frame, c, photo);
  const label = `${frame.agentId} ${photo.agentId} pan [${crop.pan}] zoom ${crop.zoom}${frame.locked ? ' LOCK' : ''}`;
  const overlay = Buffer.from(`<svg width="${W}" height="${H}"><rect x="${S(-minX)}" y="${S(-minY)}" width="${S(fw)}" height="${S(fh)}" fill="none" stroke="#ff0" stroke-width="3"/><rect width="${Math.min(W, 24 + label.length * 10)}" height="30" fill="#000" fill-opacity="0.8"/><text x="8" y="21" font-family="sans-serif" font-size="16" fill="#ff0">${label}</text></svg>`);
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  await sharp({ create: { width: W, height: H, channels: 3, background: '#111' } })
    .composite([{ input: dimmed, left: S(imgLeft - minX), top: S(imgTop - minY) },
      { input: bright, left: S(-minX), top: S(-minY) }, { input: overlay, left: 0, top: 0 }])
    .jpeg({ quality: 85 }).toFile(outPath);
  return { out: outPath, w: W, h: H, page: pg.agentId, frame: frame.agentId,
    pan: crop.pan, zoom: crop.zoom, slack: crop.slack, est_image_tokens: Math.round(W * H / 750) };
}

// ---------- smart crop on place (exact Rust solver) ----------
const FOLIO_BIN = process.env.FOLIO_BIN || new URL('../../src-tauri/target/release/folio', import.meta.url).pathname;
function smartPlace(pg, frame, photo) {
  try {
    if (!fs.existsSync(FOLIO_BIN)) throw new Error('no folio binary (set FOLIO_BIN)');
    let det = photo.smartDetections;
    if (!det) {
      const env = { ...process.env };
      if (!env.FOLIO_ORT_LIB) {
        const v = process.env.HOME + '/workspace/tools/folio-smart-prototype/vendor/onnxruntime-linux-x64-1.32.0/lib/libonnxruntime.so';
        if (fs.existsSync(v)) env.FOLIO_ORT_LIB = v;
      }
      const line = JSON.stringify({ id: photo.id, path: photo.absolutePath, hash: photo.hash || photo.id });
      const txt = execFileSync(FOLIO_BIN, ['--index-worker'], { input: line + '\n', encoding: 'utf8', env, timeout: 120000 });
      const resp = JSON.parse(txt.trim().split('\n')[0]);
      if (!resp.entry) throw new Error(resp.error || 'index failed');
      det = resp.entry; photo.smartDetections = det;
    }
    const c = pg.document.canvas;
    const frameAspect = (frame.w * c.widthMm) / (frame.h * c.heightMm);
    const photoAspect = photo.width / Math.max(1, photo.height);
    const txt = execFileSync(FOLIO_BIN, ['--smart-solve'], { encoding: 'utf8', timeout: 30000,
      input: JSON.stringify({ faces: det.faces, objects: det.objects, aspect: frameAspect / photoAspect }) });
    const r = JSON.parse(txt), win = r.window;
    const coverW = photoAspect > frameAspect ? frameAspect / photoAspect : 1;
    const coverH = photoAspect > frameAspect ? 1 : photoAspect / frameAspect;
    return { panX: r3((0.5 - (win.x + win.w / 2)) / win.w), panY: r3((0.5 - (win.y + win.h / 2)) / win.h),
      zoom: r3(clamp(Math.max(1, coverW / win.w), 1, 8)), why: r.reason, heads: `${r.headsKept}/${r.headsTotal}` };
  } catch (e) { return { panX: 0, panY: 0, zoom: 1, why: 'FallbackCentre', note: String(e.message).slice(0, 120) }; }
}
function applyLayout(j, pg, op) {
  const locked = pg.document.frames.filter(f => f.locked);
  if (pg.locked) die(`cannot edit ${pg.agentId}: page is locked (unlock it in Folio or target another page)`);
  if (locked.length) die(`cannot re-layout ${pg.agentId}: frame(s) ${locked.map(f => f.agentId).join(', ')} locked (unlock in Folio or edit unlocked frames individually)`);
  const doc = pg.document, c = doc.canvas, photosById = {};
  for (const p of j.photoRefs) photosById[p.id] = { ...p, aspectRatio: p.width / Math.max(1, p.height) };
  const oldById = new Map(doc.frames.map(f => [f.id, f]));
  let slots;
  if (op.op === 'layout') {
    const tpl = TPL.LAYOUT_TEMPLATES.find(t => t.id === op.template) ||
      die(`bad template ${op.template} (run: folio layouts)`);
    slots = TPL.buildTemplateSlots(tpl, c);
    doc.activeTemplateId = tpl.id;
  } else if (op.mode === 'bsp') slots = LAY.generateBspLayout(op.count || doc.frames.length, c, op.seed || 1);
  else if (op.mode === 'harmonious') slots = LAY.generateHarmoniousRatioLayout(op.count || doc.frames.length, [4 / 3, 3 / 4, 1, 3 / 2, 2 / 3], c, op.seed || 1);
  else if (op.mode === 'smart' || !op.mode) {
    const placed = doc.frames.filter(f => f.image).map(f => photosById[f.image.photoId]).filter(Boolean);
    const specs = (placed.length ? placed : j.photoRefs.slice(0, op.count || 6))
      .map(p => ({ photoId: p.id, aspectRatio: p.width / Math.max(1, p.height), rating: p.rating || 0 }));
    if (!specs.length) die('auto smart needs placed photos or a photo library (place photos first)');
    const r = LAY.generateSmartPhotoLayout(specs, c, op.seed || 1); slots = r.slots;
    doc.frames = TPL.applyLayoutPreservingPhotos(slots, doc.frames, c, photosById, true, true);
    slots.forEach((s, i) => {
      if (s.assignedPhotoId && doc.frames[i] && !doc.frames[i].image)
        doc.frames[i].image = { photoId: s.assignedPhotoId, panX: 0, panY: 0, zoom: 1, rotation90: 0, fineRotationDeg: 0, coverLock: true };
    });
    doc.frames.forEach(f => { const old = oldById.get(f.id); if (old?.agentId) f.agentId = old.agentId; });
    return;
  } else die(`bad auto mode ${op.mode} (smart|bsp|harmonious)`);
  doc.frames = TPL.applyLayoutPreservingPhotos(slots, doc.frames, c, photosById, true, true);
  doc.frames.forEach(f => { const old = oldById.get(f.id); if (old?.agentId) f.agentId = old.agentId; });
}
let frameSeq = 1;
function edit(j, ops) {
  if (!Array.isArray(ops) || !ops.length) die('edit needs a non-empty ops array, e.g. [{"op":"place","frame":"f1","photo":"p3"}]');
  let applied = 0;
  for (const [opIndex, op] of ops.entries()) {
   try {
    if (op.op === 'page_add') {
      const src = resolvePage(j, op.page);
      const canvas = { ...j.pageSetup };
      let frames;
      if (op.template) {
        const tpl = TPL.LAYOUT_TEMPLATES.find(t => t.id === op.template) ||
          die(`bad template ${op.template} (run: folio layouts)`);
        frames = TPL.slotsToFrames(TPL.buildTemplateSlots(tpl, canvas));
      } else {
        frames = src.document.frames.map(f => ({ ...JSON.parse(JSON.stringify(f)),
          id: `frame-agent-${Date.now().toString(36)}-${frameSeq++}`, agentId: undefined, image: null, locked: false }));
      }
      const pg = { id: `page-agent-${Date.now().toString(36)}-${frameSeq++}`,
        name: op.name || `Page ${j.pages.length + 1}`,
        document: { version: 1, title: src.document.title, canvas, frames, layoutSeed: src.document.layoutSeed || 1 }, pageSetupOverride: null };
      j.pages.push(pg); ensureIds(j); applied++; continue;
    }
    if (op.op === 'page_setup') {
      const scope = op.scope;
      const validate = (set) => {
        if (!set || typeof set !== 'object' || Array.isArray(set)) die('page_setup set must be an object');
        const fields = ['id','name','widthMm','heightMm','dpi','backgroundColor','gutterMm','outerMarginMm','linkMargins'];
        for (const k of Object.keys(set)) if (!fields.includes(k)) die(`unknown page_setup field ${k}`);
        if (!Object.keys(set).length) die('page_setup set needs at least one field');
        for (const [k,lo,hi] of [['widthMm',10,2000],['heightMm',10,2000],['dpi',50,1200],['gutterMm',0,100],['outerMarginMm',0,100]])
          if (set[k] !== undefined && (typeof set[k] !== 'number' || set[k] < lo || set[k] > hi)) die(`page_setup ${k} must be a number in [${lo}, ${hi}]`);
        if (set.backgroundColor !== undefined && !/^#[0-9a-fA-F]{6}$/.test(set.backgroundColor)) die('page_setup backgroundColor must be #rrggbb');
        return set;
      };
      if (scope === 'project' || scope === 'apply_all') {
        const next = scope === 'project' ? PS.applyCanvasPatch(j.pageSetup, validate(op.set)) : j.pageSetup;
        for (const pg of j.pages) {
          if (pg.locked) { pg.pageSetupOverride = PS.diffPageSetup(next, pg.document.canvas); continue; }
          if (scope === 'apply_all') pg.pageSetupOverride = null;
          pg.document.canvas = PS.resolvePageSetup(next, pg.pageSetupOverride);
        }
        j.pageSetup = next;
      } else if (scope === 'page' || scope === 'reset') {
        const pg = resolvePage(j, op.page); guardUnlocked(pg);
        if (scope === 'reset') { pg.pageSetupOverride = null; pg.document.canvas = { ...j.pageSetup }; }
        else {
          pg.document.canvas = PS.applyCanvasPatch(pg.document.canvas, validate(op.set));
          pg.pageSetupOverride = PS.diffPageSetup(j.pageSetup, pg.document.canvas);
        }
      } else die('page_setup scope must be project|page|apply_all|reset');
      applied++; continue;
    }
    const pg = resolvePage(j, op.page);
    const fr = pg.document.frames;
    if (op.op === 'place') {
      const frame = resolveFrame(pg, op.frame); guardUnlocked(pg, frame);
      const photo = photoByAgentId(j, op.photo) ||
        die(`unknown photo ${op.photo} (run photos or contact to list candidates)`);
      const explicit = op.pan_x !== undefined || op.pan_y !== undefined || op.zoom !== undefined || op.pan || op.set;
      const sm = explicit || op.smart === false
        ? { panX: 0, panY: 0, zoom: 1, why: explicit ? 'Manual' : 'FallbackCentre' }
        : smartPlace(pg, frame, photo);
      frame.image = { photoId: photo.id, panX: sm.panX, panY: sm.panY, zoom: sm.zoom,
        rotation90: 0, fineRotationDeg: 0, coverLock: true, smartReason: sm.why };
      if (sm.note) frame.image.smartNote = sm.note;
      if (explicit) {
        const pan = op.set?.pan || op.pan;
        setAgentCrop(frame, pg.document.canvas, photo,
          { pan_x: op.pan_x ?? pan?.[0], pan_y: op.pan_y ?? pan?.[1], zoom: op.zoom ?? op.set?.zoom });
        frame.image.manualOverride = true;
      }
    } else if (op.op === 'swap') {
      const a = resolveFrame(pg, op.a), b = resolveFrame(pg, op.b);
      guardUnlocked(pg, a); guardUnlocked(pg, b);
      [a.image, b.image] = [b.image, a.image];
    } else if (op.op === 'crop') {
      const frame = resolveFrame(pg, op.frame); guardUnlocked(pg, frame);
      if (!frame.image) die(`${pg.agentId}/${op.frame} is empty (place a photo first)`);
      const photo = j.photoRefs.find(p => p.id === frame.image.photoId);
      if (!photo) die(`${pg.agentId}/${op.frame}: photo not in project library`);
      const cur = agentCrop(frame, pg.document.canvas, photo);
      const pan = op.set?.pan || op.pan;
      let pan_x = op.pan_x ?? pan?.[0], pan_y = op.pan_y ?? pan?.[1];
      if (op.pan_delta) { pan_x = cur.pan[0] + op.pan_delta[0]; pan_y = cur.pan[1] + op.pan_delta[1]; }
      let zoom = op.zoom ?? op.set?.zoom;
      if (op.zoom_mult) zoom = (frame.image.zoom || 1) * op.zoom_mult;
      if (pan_x === undefined && pan_y === undefined && zoom === undefined)
        die('crop needs pan_x/pan_y/zoom (absolute, pan in [-1,1], zoom >=1) or pan_delta/zoom_mult');
      setAgentCrop(frame, pg.document.canvas, photo, { pan_x, pan_y, zoom });
      frame.image.manualOverride = true; frame.image.smartReason = 'Manual';
    } else if (op.op === 'clear') {
      const frame = resolveFrame(pg, op.frame); guardUnlocked(pg, frame);
      frame.image = null;
    } else if (op.op === 'layout' || op.op === 'auto') {
      applyLayout(j, pg, op);
    } else if (op.op === 'split') {
      const frame = resolveFrame(pg, op.frame); guardUnlocked(pg, frame);
      const g = 0.008;
      const horiz = op.dir ? op.dir === 'h'
        : frame.w * pg.document.canvas.widthMm > frame.h * pg.document.canvas.heightMm;
      const b = { ...JSON.parse(JSON.stringify(frame)),
        id: `frame-agent-${Date.now().toString(36)}-${frameSeq++}`, agentId: undefined, image: null };
      if (horiz) { const w = (frame.w - g) / 2; b.x = frame.x + w + g; b.w = w; frame.w = w; }
      else { const h = (frame.h - g) / 2; b.y = frame.y + h + g; b.h = h; frame.h = h; }
      fr.splice(fr.indexOf(frame) + 1, 0, b); ensureIds(j);
    } else if (op.op === 'merge') {
      const a = resolveFrame(pg, op.a), b = resolveFrame(pg, op.b);
      guardUnlocked(pg, a); guardUnlocked(pg, b);
      if (a === b) die('merge needs two different frames');
      const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
      a.w = Math.max(a.x + a.w, b.x + b.w) - x; a.h = Math.max(a.y + a.h, b.y + b.h) - y;
      a.x = x; a.y = y;
      fr.splice(fr.indexOf(b), 1);
    } else die(`unknown op ${op.op} (place|swap|crop|clear|layout|auto|split|merge|page_add|page_setup)`);
    applied++;
   } catch (e) { throw new AgentError(`op ${opIndex} (${op.op}): ${e.message}`, e.code); }
  }
  ensureIds(j);
  return applied;
}
async function variants(j, pg, frameId, outPath) {
  const frame = resolveFrame(pg, frameId);
  if (!frame.image) die(`${pg.agentId}/${frameId} empty — place first`);
  const photo = j.photoRefs.find(p => p.id === frame.image.photoId);
  const smart = smartPlace(pg, frame, photo);
  const smartFrame = JSON.parse(JSON.stringify(frame));
  smartFrame.image = { ...frame.image, panX: smart.panX, panY: smart.panY, zoom: smart.zoom };
  const cur = agentCrop(frame, pg.document.canvas, photo);
  const sm = agentCrop(smartFrame, pg.document.canvas, photo);
  const vars = [['A current', cur], ['B centre', { pan: [0, 0], zoom: 1 }],
    [`C smart ${smart.why}`, sm], ['D tighter', { pan: sm.pan, zoom: r2(sm.zoom * 1.25) }]];
  const cell = 360, labelH = 34, comps = [];
  const fw = Math.round(frame.w * 1200), fh = Math.round(frame.h * 1200 * pg.document.canvas.heightMm / pg.document.canvas.widthMm);
  for (const [i, [name, v]] of vars.entries()) {
    const save = { ...frame.image };
    frame.image = { ...frame.image, panX: 0, panY: 0, zoom: 1, coverLock: true };
    setAgentCrop(frame, pg.document.canvas, photo, { pan_x: v.pan[0], pan_y: v.pan[1], zoom: v.zoom });
    const tmp = `/tmp/folio-var-${process.pid}-${i}.jpg`;
    await renderPage(j, pg, tmp, { width: 1200 });
    const crop = await sharp(tmp)
      .extract({ left: Math.round(frame.x * 1200), top: Math.round(frame.y * 1200 * pg.document.canvas.heightMm / pg.document.canvas.widthMm), width: fw, height: fh })
      .resize(cell, cell, { fit: 'cover' }).jpeg({ quality: 82 }).toBuffer();
    frame.image = save;
    comps.push({ input: crop, left: i * cell, top: 0 });
    comps.push({ input: Buffer.from(`<svg width="${cell}" height="${labelH}"><rect width="100%" height="100%" fill="#111"/><text x="10" y="23" font-family="sans-serif" font-size="15" fill="#fff">${name} pan [${v.pan}] z${v.zoom}</text></svg>`), left: i * cell, top: cell });
  }
  await sharp({ create: { width: cell * 4, height: cell + labelH, channels: 3, background: '#222' } })
    .composite(comps).jpeg({ quality: 85 }).toFile(outPath);
  return { out: outPath, frame: frameId, est_image_tokens: Math.round(cell * 4 * (cell + labelH) / 750),
    pick: 'edit crop {pan_x,pan_y,zoom} with the letter values above',
    variants: vars.map(([name, v]) => ({ name, pan: v.pan, zoom: v.zoom })) };
}

// ---------- live IPC auto-discovery ----------
function socketPath() {
  if (process.env.FOLIO_IPC_SOCKET) return process.env.FOLIO_IPC_SOCKET;
  const rt = process.env.XDG_RUNTIME_DIR;
  return rt ? path.join(rt, 'folio', 'ipc.sock') : null;
}
function readDiscoveries() {
  if (process.env.FOLIO_IPC_SOCKET)
    return [{ socket: process.env.FOLIO_IPC_SOCKET, token: process.env.FOLIO_IPC_TOKEN || '', pid: 0 }];
  const rt = process.env.XDG_RUNTIME_DIR;
  if (!rt) return [];
  const instDir = path.join(rt, 'folio', 'instances');
  const out = [];
  try {
    for (const name of fs.readdirSync(instDir)) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(instDir, name);
      try {
        const d = JSON.parse(fs.readFileSync(file, 'utf8'));
        // Prune dead instances.
        let alive = false;
        try { process.kill(d.pid, 0); alive = true; } catch { alive = false; }
        if (!alive || !fs.existsSync(d.socket)) {
          try { fs.unlinkSync(file); } catch {}
          if (d.socket) try { fs.unlinkSync(d.socket); } catch {}
          continue;
        }
        out.push(d);
      } catch { try { fs.unlinkSync(file); } catch {} }
    }
  } catch { /* no instances dir */ }
  if (!out.length) {
    const sock = path.join(rt, 'folio', 'ipc.sock');
    if (fs.existsSync(sock)) out.push({ socket: sock, token: '', pid: 0 });
  }
  return out;
}
function liveRequest(verb, reqArgs) {
  return new Promise(resolve => {
    const discoveries = readDiscoveries();
    if (!discoveries.length) return resolve(null);
    let chosen;
    if (reqArgs.project) {
      const want = (() => { try { return fs.realpathSync(reqArgs.project); } catch { return path.resolve(reqArgs.project); } })();
      chosen = discoveries.find(d => d.projectPath === want);
      if (!chosen) {
        if (discoveries.some(d => d.projectPath))
          return resolve({ error: 'live Folio serves a different project', code: 'project_mismatch' });
        chosen = discoveries[0];
      }
    } else if (discoveries.length === 1) chosen = discoveries[0];
    else return resolve({ error: `multiple Folio instances open (${discoveries.map(d => `pid ${d.pid} ${JSON.stringify(d.title || '')}`).join(', ')}); pass a project path or set FOLIO_IPC_SOCKET`, code: 'ambiguous_instance' });
    const sock = net.createConnection(chosen.socket);
    let buf = '', settled = false;
    const done = v => { if (!settled) { settled = true; sock.destroy(); resolve(v); } };
    sock.setTimeout(120000, () => done({ error: 'live Folio did not answer in 120s (is a modal open?)', code: 'live_timeout' }));
    sock.on('error', () => done(null));
    sock.on('connect', () => sock.write(JSON.stringify({ verb, args: reqArgs, token: chosen.token || '' }) + '\n'));
    sock.on('data', d => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl >= 0) { try { done(JSON.parse(buf.slice(0, nl))); } catch { done(null); } }
    });
    sock.on('close', () => { if (buf.trim()) { try { done(JSON.parse(buf)); } catch { done(null); } } else done(null); });
  });
}
async function tryLive(verb, reqArgs) {
  if (opts.headless) return undefined;
  const res = await liveRequest(verb, reqArgs);
  if (!res) {
    if (opts.live) die(`no live Folio socket at ${socketPath() || '$XDG_RUNTIME_DIR/folio/ipc.sock'} (open the Folio app, or drop --live for headless)`);
    return undefined;
  }
  if (res.error) {
    // Live app serves a different project: headless on the named file is
    // the spec'd resolution. Permission/lock errors must NOT fall back.
    if (res.code === 'project_mismatch' && reqArgs.project && !opts.live) return undefined;
    const e = new AgentError(res.error, res.code);
    if (res.state) e.payload = { code: res.code, state: res.state };
    throw e;
  }
  return res.result;
}
const GUIDE = `Folio Collage is a desktop photo collage editor. Drive it with folio agent verbs (or folio_* MCP tools) to curate photos, pick layouts, and refine crops visually.
Workflow: 1. state — pages, frames, locks, live selection, QA warnings. 2. photos/contact with server-side filters (date, month, rating, orientation, unused_only); never inspect full-res photos. 3. Batch changes in one edit (place, swap, crop, layout, clear, page_add) with look:true; smart-crop runs automatically on place. 4. Respect locked frames/pages. Use look --frame to see dimmed overflow before tweaking pan_x/pan_y (-1..1, -1 flush left/top) and zoom (>=1); slack shows travel per axis. 5. Fix warnings (low DPI, duplicates, clipped faces) before export. Undo: folio undo <project> (headless snapshot) or Ctrl+Z (live batch = one step).`;
const GUIDE_FULL = GUIDE + `
Verbs:
  folio state [project]                 pages/frames/photos pg1 f1 p1, pan/zoom/slack, locks, selection, warnings
  folio photos [dir] [--project f] [--date-from --date-to --month --min-rating --orientation --unused-only --limit --offset]
  folio contact [dir] --out s.jpg [same filters]   labelled sheet <=1024px wide (SEE candidates)
  folio look [project] [--page pg1] [--frame f3] --out p.jpg   page+overlay, or frame+dimmed overflow (SEE)
  folio layouts                         template ids + auto modes
  folio variants [project] --frame f1 --out v.jpg  A current B centre C smart D tighter
  folio edit [project] '<ops>' [--out p.jpg]       atomic batch; ops:
    place {page?,frame,photo,smart?,pan_x?,pan_y?,zoom?}  swap {a,b}  clear {frame}
    crop {frame,pan_x,pan_y,zoom} absolute | crop {frame,pan_delta:[dx,dy],zoom_mult}
    layout {template}  auto {mode:smart|bsp|harmonious,count,seed}  split {frame,dir}  merge {a,b}
    page_add {template?,name?}  page_setup {scope:project|page|apply_all|reset,set?}   (layout/auto/split/merge keep placed photos; locked frames refuse)
  folio export [project] [--page pg1] --out f.jpg  clean full-res render (all pages if no --page)
  folio undo [project]                  restore pre-edit snapshot (headless) / one live batch
Live: if the Folio app is open serving the project, verbs go over
$XDG_RUNTIME_DIR/folio/ipc.sock (mutating verbs need Settings > Allow
Agent Edits). --headless forces file mode, --live forces the socket.
Rules: state/photos first, never guess ids. Judge from images, not numbers.`;
function reqArgs(extra = {}) {
  const a = { ...extra };
  for (const k of ['project', 'dir', 'page', 'frame', 'out', 'width', 'date_from', 'date_to',
    'month', 'min_rating', 'orientation', 'limit', 'offset', 'base_rev', 'expect_revision'])
    if (opts[k] !== undefined) a[k] = opts[k];
  if (opts['date-from']) a.date_from = opts['date-from'];
  if (opts['date-to']) a.date_to = opts['date-to'];
  if (opts['min-rating'] !== undefined) a.min_rating = opts['min-rating'];
  if (opts['unused-only'] || opts.unused_only) a.unused_only = true;
  if (opts['base-rev']) a.base_rev = opts['base-rev'];
  return a;
}
const isProjectPath = p => p && /\.json$/i.test(p);
async function main() {
  if (cmd === 'guide' || !cmd) { console.log(opt('short') ? GUIDE : GUIDE_FULL); return; }
  if (cmd === 'layouts') {
    out({ templates: TPL.LAYOUT_TEMPLATES.map(t => ({ id: t.id, name: t.name, frames: t.frameCount, cat: t.category })),
      auto: ['smart (photo-aspect aware)', 'bsp (seeded random)', 'harmonious (ratio tiling)'] });
    return;
  }
  if (cmd === 'state') {
    const project = pos[0] || opts.project;
    const live = await tryLive('state', reqArgs({ project }));
    if (live !== undefined) return out(live);
    const { j, idsChanged } = loadProject(project);
    if (idsChanged) saveSidecar(project, j);
    return out(state(j));
  }
  if (cmd === 'photos' || cmd === 'contact') {
    const dir = pos[0] && !isProjectPath(pos[0]) ? pos[0] : undefined;
    const project = opts.project || (isProjectPath(pos[0]) ? pos[0] : undefined);
    const live = await tryLive(cmd, reqArgs({ dir, project, out: opt('out', 'contact.jpg') }));
    if (live !== undefined) return out(live);
    const { list, j, idScope } = await candidatePhotos(dir, project);
    const filtered = filterPhotos(list, filtersFromOpts(cmd === 'contact' ? 24 : 100), j);
    if (cmd === 'photos')
      return out({ photos: filtered.photos.map(publicPhoto), total: filtered.total,
        offset: filtered.offset, limit: filtered.limit, id_scope: idScope });
    const sheet = await contactSheet(filtered.photos, opt('out', 'contact.jpg'));
    return out({ ...sheet, total: filtered.total, offset: filtered.offset, id_scope: idScope });
  }
  if (cmd === 'look' || cmd === 'variants') {
    const project = pos[0] || opts.project;
    const live = await tryLive(cmd, reqArgs({ project, page: opt('page'), frame: opt('frame'),
      out: opt('out', cmd + '.jpg') }));
    if (live !== undefined) return out(live);
    const { j, idsChanged } = loadProject(project);
    if (idsChanged) saveSidecar(project, j);
    const pg = resolvePage(j, opt('page'));
    if (cmd === 'variants') return out(await variants(j, pg, opt('frame') || die('variants needs --frame fN'), opt('out', 'variants.jpg')));
    if (opt('frame')) return out(await renderFrameContext(j, pg, resolveFrame(pg, opt('frame')), opt('out', 'look.jpg')));
    return out(await renderPage(j, pg, opt('out', 'look.jpg'), { labels: true, width: +opt('width', 1200) }));
  }
  if (cmd === 'export') {
    const project = pos[0] || opts.project;
    const live = await tryLive('export', reqArgs({ project, page: opt('page'), out: opt('out', 'export.jpg') }));
    if (live !== undefined) return out(live);
    const { j, idsChanged } = loadProject(project);
    if (idsChanged) saveSidecar(project, j);
    const pages = opt('page') ? [resolvePage(j, opt('page'))] : j.pages;
    const base = opt('out', 'export.jpg');
    const exports = [];
    for (const pg of pages) {
      const outPath = pages.length > 1 ? base.replace(/(\.[^.]+)$/, `-${pg.agentId}$1`) : base;
      const width = +opt('width', Math.round(pg.document.canvas.widthMm / 25.4 * (pg.document.canvas.dpi || 300)));
      exports.push(await renderPage(j, pg, outPath, { width }));
    }
    return out(pages.length > 1 ? { exports } : { ...exports[0], exports });
  }
  if (cmd === 'edit') {
    const project = pos[0] && isProjectPath(pos[0]) ? pos[0] : opts.project;
    const opsText = project === pos[0] ? pos[1] : pos[0];
    if (!opsText) die('edit needs ops JSON, e.g. folio edit <project> \'[{"op":"place","frame":"f1","photo":"p3"}]\'');
    let payload;
    try { payload = JSON.parse(opsText); } catch (e) { die(`ops is not valid JSON (${e.message})`); }
    const ops = Array.isArray(payload) ? payload : payload.ops;
    const wantLook = Boolean(opts.look || payload.look || opt('out'));
    const live = await tryLive('edit', reqArgs({ project, ops, look: wantLook,
      page: opt('page') || payload.page, out: opt('out', 'look.jpg') }));
    if (live !== undefined) return out(live);
    if (!project) die('edit needs a project path (or the Folio app open with Allow Agent Edits)');
    const { j } = loadProject(project);
    const baseRev = opt('base-rev') || opt('base_rev') || opt('expect-revision') || payload.base_rev || payload.expect_revision;
    if (baseRev && baseRev !== revisionOf(j)) {
      const e = new AgentError(`CONFLICT: edit base_rev ${baseRev} but project is ${revisionOf(j)} (re-run state and retry)`, 'conflict');
      e.payload = { code: 'conflict', state: state(j) };
      throw e;
    }
    const work = JSON.parse(JSON.stringify(j));
    const applied = edit(work, ops); // throws before any write: batch is atomic
    syncDocumentMirror(work);
    const snapshot = writeSnapshot(project);
    atomicWrite(project, work);
    saveSidecar(project, work);
    const r = { applied, snapshot, ...state(work) };
    if (wantLook) {
      const pg = resolvePage(work, opt('page') || payload.page || ops.find(o => o.page)?.page);
      r.render = await renderPage(work, pg, opt('out', 'look.jpg'), { labels: true });
    }
    return out(r);
  }
  if (cmd === 'undo') {
    const project = pos[0] || opts.project;
    const live = await tryLive('undo', reqArgs({ project }));
    if (live !== undefined) return out(live);
    if (!project) die('undo needs a project path (or the Folio app open)');
    const dir = snapshotDir(project);
    const snaps = fs.existsSync(dir)
      ? fs.readdirSync(dir).filter(f => f.startsWith(snapshotPrefix(project)) && f.endsWith('.json') && !f.includes('.undone.')).sort()
      : [];
    if (!snaps.length) die(`no snapshots for ${project} in ${dir} (nothing to undo)`);
    const latest = path.join(dir, snaps[snaps.length - 1]);
    const restored = JSON.parse(fs.readFileSync(latest, 'utf8'));
    ensureIds(restored);
    const undone = path.join(dir, `${snapshotPrefix(project)}${new Date().toISOString().replace(/[:.]/g, '-')}.undone.json`);
    fs.copyFileSync(project, undone);
    loadSidecar(project, restored);
    ensureIds(restored);
    atomicWrite(project, restored);
    saveSidecar(project, restored);
    fs.unlinkSync(latest);
    return out({ undone: true, restored_from: latest, ...state(restored) });
  }
  die(`unknown command ${cmd} (state|photos|contact|look|edit|export|undo|layouts|variants|guide)`);
}
try { await main(); }
catch (e) {
  out({ error: e.message, ...(e.payload || {}), hint: 'folio guide' });
  process.exit(1);
}
