// Agent-interface shared logic (spec: docs/agent-interface-specification.md).
// Used by the live GUI to execute agent edit batches with the exact
// template/layout/smart machinery. The Node prototype (tools/agent-cli)
// and the Rust binary mirror these semantics; keep them in sync.
import { clamp, computeImageTransform } from './geometry';
import { generateBspLayout, generateHarmoniousRatioLayout, generateSmartPhotoLayout } from './layouts';
import { LAYOUT_TEMPLATES, applyLayoutPreservingPhotos, buildTemplateSlots, createFrameId, slotsToFrames } from './templates';
import { applyCanvasPatch, diffPageSetup, normalizeProjectSetup, resolvePageSetup } from './pageSetup';
import { reflowFramesForSpacing } from './spacingReflow';
import type { AgentIdState, CanvasConfig, CollagePage, Frame, PhotoItem } from './types';

export type AgentOp = Record<string, unknown> & { op: string };

const r2 = (n: number) => Math.round(n * 100) / 100;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Short IDs (decision 2026-12-26): pgN/fN deterministic by order
 * (page order / frame order in page) — recomputed, never persisted in
 * .folio.json. pN monotonic via a session/sidecar map (agentIds) so a
 * photo keeps its number across deletions/re-adds; the map lives in app
 * data / a sidecar file, not in the project file. base_rev protects
 * agents against renumbering between state and edit.
 */
/** Read-only check mirroring ensureAgentIds: true when it would change
 *  nothing. Lets the store skip deep-cloning pages+photos (499 items)
 *  on every document edit just to discover IDs are already assigned. */
export function agentIdsUpToDate(pages: CollagePage[], photos: PhotoItem[], ids: AgentIdState): boolean {
  for (let i = 0; i < pages.length; i++) {
    const pg = pages[i];
    if (pg.agentId !== `pg${i + 1}` || pg.agentFrameNext !== undefined) return false;
    for (let fi = 0; fi < pg.document.frames.length; fi++) {
      if (pg.document.frames[fi].agentId !== `f${fi + 1}`) return false;
    }
  }
  const map = ids.byInternalId?.photos;
  if (!map) return photos.length === 0;
  for (const ph of photos) {
    if (!ph.agentId || map[ph.id] !== ph.agentId) return false;
    if ((ids.nextPhoto || 1) <= Number(ph.agentId.slice(1))) return false;
  }
  return true;
}

export function ensureAgentIds(
  pages: CollagePage[],
  photos: PhotoItem[],
  ids: AgentIdState
): boolean {
  let changed = false;
  pages.forEach((pg, i) => {
    const id = `pg${i + 1}`;
    if (pg.agentId !== id) { pg.agentId = id; changed = true; }
    if (pg.agentFrameNext !== undefined) { delete pg.agentFrameNext; changed = true; }
    pg.document.frames.forEach((f, fi) => {
      const fid = `f${fi + 1}`;
      if (f.agentId !== fid) { f.agentId = fid; changed = true; }
    });
  });
  ids.byInternalId = ids.byInternalId || {};
  ids.byInternalId.photos = ids.byInternalId.photos || {};
  const map = ids.byInternalId.photos;
  const used = new Set(Object.values(map));
  for (const ph of photos) {
    const remembered = map[ph.id];
    if (remembered) {
      if (ph.agentId !== remembered) { ph.agentId = remembered; changed = true; }
    } else if (ph.agentId && /^p\d+$/.test(ph.agentId) && !used.has(ph.agentId)) {
      map[ph.id] = ph.agentId; used.add(ph.agentId); changed = true;
    } else {
      let n = ids.nextPhoto || 1;
      while (used.has(`p${n}`)) n++;
      ph.agentId = `p${n}`;
      map[ph.id] = ph.agentId; used.add(ph.agentId);
      ids.nextPhoto = n + 1; changed = true;
    }
    const n = Number(ph.agentId.slice(1));
    if ((ids.nextPhoto || 1) <= n) { ids.nextPhoto = n + 1; changed = true; }
  }
  return changed;
}

/** Strip agent IDs before writing a clean .folio.json / bundle. */
export function stripAgentIds<T extends { pages?: CollagePage[]; photoRefs?: PhotoItem[]; agentIds?: unknown }>(project: T): T {
  const copy = JSON.parse(JSON.stringify(project)) as T;
  delete copy.agentIds;
  for (const pg of copy.pages || []) {
    delete pg.agentId; delete pg.agentFrameNext;
    for (const f of pg.document.frames) delete f.agentId;
  }
  for (const ph of copy.photoRefs || []) delete ph.agentId;
  return copy;
}

/** Normalized agent crop view of a frame: pan [-1,1], zoom, slack. */
export function agentCropOf(frame: Frame, canvas: CollagePage['document']['canvas'], photo: PhotoItem) {
  const t = computeImageTransform(frame, canvas, photo.width, photo.height);
  const pan = (internal: number, max: number) => (max > 1e-9 ? r2(clamp(-internal / max, -1, 1)) : 0);
  return {
    pan: [pan(frame.image?.panX || 0, t.maxPanX), pan(frame.image?.panY || 0, t.maxPanY)] as [number, number],
    zoom: r2(t.zoom),
    slack: [r2(t.maxPanX), r2(t.maxPanY)] as [number, number],
  };
}

export function setAgentCrop(
  frame: Frame,
  canvas: CollagePage['document']['canvas'],
  photo: PhotoItem,
  crop: { pan_x?: number; pan_y?: number; zoom?: number }
): void {
  if (!frame.image) return;
  const cur = agentCropOf(frame, canvas, photo);
  const zoom = clamp(crop.zoom ?? frame.image.zoom ?? 1, 1, 8);
  const probe: Frame = { ...frame, image: { ...frame.image, zoom, coverLock: true } };
  const t = computeImageTransform(probe, canvas, photo.width, photo.height);
  const px = clamp(crop.pan_x ?? cur.pan[0], -1, 1);
  const py = clamp(crop.pan_y ?? cur.pan[1], -1, 1);
  frame.image.zoom = r3(zoom);
  frame.image.panX = r3(-px * t.maxPanX);
  frame.image.panY = r3(-py * t.maxPanY);
  frame.image.coverLock = true;
}

export interface AgentProject {
  pages: CollagePage[];
  photos: PhotoItem[];
  agentIds: AgentIdState;
  activePageId: string;
  pageSetup?: CanvasConfig;
}

const SETUP_FIELDS = ['id','name','widthMm','heightMm','dpi','backgroundColor','gutterMm','outerMarginMm','linkMargins'];
function validateSetupPatch(raw: unknown): Partial<CanvasConfig> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('page_setup set must be an object');
  const set = raw as Record<string, unknown>;
  for (const k of Object.keys(set)) if (!SETUP_FIELDS.includes(k)) throw new Error(`unknown page_setup field ${k}`);
  const num = (k: string, lo: number, hi: number) => {
    if (set[k] !== undefined && (typeof set[k] !== 'number' || !Number.isFinite(set[k]) || (set[k] as number) < lo || (set[k] as number) > hi))
      throw new Error(`page_setup ${k} must be a number in [${lo}, ${hi}]`);
  };
  num('widthMm', 10, 2000); num('heightMm', 10, 2000); num('dpi', 50, 1200);
  num('gutterMm', 0, 100); num('outerMarginMm', 0, 100);
  for (const k of ['id','name']) if (set[k] !== undefined && (typeof set[k] !== 'string' || !(set[k] as string))) throw new Error(`page_setup ${k} must be a non-empty string`);
  if (set.backgroundColor !== undefined && (typeof set.backgroundColor !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(set.backgroundColor))) throw new Error('page_setup backgroundColor must be #rrggbb');
  if (set.linkMargins !== undefined && typeof set.linkMargins !== 'boolean') throw new Error('page_setup linkMargins must be boolean');
  if (!Object.keys(set).length) throw new Error('page_setup set needs at least one field');
  return set as Partial<CanvasConfig>;
}
function reflowSetup(pg: CollagePage, canvas: CanvasConfig): void {
  const prev = pg.document.canvas;
  pg.document.canvas = canvas;
  const spacing = prev.gutterMm !== canvas.gutterMm || prev.outerMarginMm !== canvas.outerMarginMm;
  if (spacing && pg.document.activeTemplateId !== 'overlap-stack') {
    const tpl = pg.document.activeTemplateId
      ? LAYOUT_TEMPLATES.find((t) => t.id === pg.document.activeTemplateId) : undefined;
    const slots = tpl ? buildTemplateSlots(tpl, canvas) : null;
    if (slots && slots.length === pg.document.frames.length) {
      pg.document.frames.forEach((f, i) => { f.x = slots[i].x; f.y = slots[i].y; f.w = slots[i].w; f.h = slots[i].h; });
    } else {
      // Placed non-template layout: re-solve existing geometry so the
      // new gutter/margin actually applies (photos/crops preserved).
      const solved = reflowFramesForSpacing(pg.document.frames, prev, canvas);
      pg.document.frames.forEach((f, i) => { f.x = solved[i].x; f.y = solved[i].y; f.w = solved[i].w; f.h = solved[i].h; });
    }
  }
}

/** Smart-place hook: returns internal pan/zoom + reason, or null for centre. */
export type SmartPlaceFn = (
  page: CollagePage,
  frame: Frame,
  photo: PhotoItem
) => Promise<{ panX: number; panY: number; zoom: number; why: string } | null>;

function resolvePage(p: AgentProject, id: unknown): CollagePage {
  if (!id) return p.pages.find((pg) => pg.id === p.activePageId) || p.pages[0];
  const pg = p.pages.find((x) => x.agentId === id);
  if (!pg) throw new Error(`bad page ${String(id)} (have ${p.pages.map((x) => x.agentId).join(', ')})`);
  return pg;
}
function resolveFrame(pg: CollagePage, id: unknown): Frame {
  const f = pg.document.frames.find((fr) => fr.agentId === id);
  if (!f) throw new Error(`bad frame ${String(id)} on ${pg.agentId} (have ${pg.document.frames.map((fr) => fr.agentId).join(', ') || 'none'})`);
  return f;
}
function guardUnlocked(pg: CollagePage, frame?: Frame): void {
  if (pg.locked) throw new Error(`cannot edit ${pg.agentId}${frame ? '/' + frame.agentId : ''}: page is locked (unlock it in Folio or target another page)`);
  if (frame?.locked) throw new Error(`cannot edit ${pg.agentId}/${frame.agentId}: frame is locked (unlock in Folio or target another frame)`);
}

/**
 * Execute an agent edit batch on a deep-cloned project. Throws with an
 * actionable message before mutating the caller's state (atomic batch).
 */
export async function executeAgentOps(
  input: AgentProject,
  ops: AgentOp[],
  smartPlace?: SmartPlaceFn
): Promise<AgentProject> {
  if (!Array.isArray(ops) || !ops.length) throw new Error('edit needs a non-empty ops array');
  const p: AgentProject = JSON.parse(JSON.stringify(input)) as AgentProject;
  const normalized = normalizeProjectSetup(p.pages, p.pageSetup);
  p.pages = normalized.pages; p.pageSetup = normalized.projectSetup;
  ensureAgentIds(p.pages, p.photos, p.agentIds);
  const photosById: Record<string, PhotoItem> = {};
  for (const ph of p.photos) photosById[ph.id] = ph;

  for (const [opIndex, op] of ops.entries()) {
   try {
    if (op.op === 'page_add') {
      const src = resolvePage(p, op.page);
      const canvas = { ...p.pageSetup! };
      let frames: Frame[];
      if (op.template) {
        const tpl = LAYOUT_TEMPLATES.find((t) => t.id === op.template);
        if (!tpl) throw new Error(`bad template ${String(op.template)} (folio layouts)`);
        frames = slotsToFrames(buildTemplateSlots(tpl, canvas));
      } else {
        frames = src.document.frames.map((f) => ({
          ...JSON.parse(JSON.stringify(f)) as Frame,
          id: createFrameId(), agentId: undefined, image: null, locked: false,
        }));
      }
      p.pages.push({
        id: `page-agent-${Date.now().toString(36)}-${p.pages.length}`,
        name: typeof op.name === 'string' ? op.name : `Page ${p.pages.length + 1}`,
        document: { version: 1, title: src.document.title, canvas, frames, layoutSeed: src.document.layoutSeed || 1 },
        pageSetupOverride: null,
      });
      ensureAgentIds(p.pages, p.photos, p.agentIds);
      continue;
    }
    if (op.op === 'page_setup') {
      const scope = op.scope;
      if (scope === 'project' || scope === 'apply_all') {
        const nextSetup: CanvasConfig = scope === 'project'
          ? applyCanvasPatch(p.pageSetup!, validateSetupPatch(op.set)) : p.pageSetup!;
        for (const pg of p.pages) {
          if (pg.locked) { pg.pageSetupOverride = diffPageSetup(nextSetup, pg.document.canvas); continue; }
          if (scope === 'apply_all') pg.pageSetupOverride = null;
          reflowSetup(pg, resolvePageSetup(nextSetup, pg.pageSetupOverride));
        }
        p.pageSetup = nextSetup;
        continue;
      }
      if (scope !== 'page' && scope !== 'reset') throw new Error('page_setup scope must be project|page|apply_all|reset');
      const pg = resolvePage(p, op.page); guardUnlocked(pg);
      if (scope === 'reset') { pg.pageSetupOverride = null; reflowSetup(pg, { ...p.pageSetup! }); }
      else {
        const canvas = applyCanvasPatch(pg.document.canvas, validateSetupPatch(op.set));
        reflowSetup(pg, canvas);
        pg.pageSetupOverride = diffPageSetup(p.pageSetup!, canvas);
      }
      continue;
    }
    const pg = resolvePage(p, op.page);
    const doc = pg.document;
    if (op.op === 'place') {
      const frame = resolveFrame(pg, op.frame); guardUnlocked(pg, frame);
      const photo = p.photos.find((ph) => ph.agentId === op.photo);
      if (!photo) throw new Error(`unknown photo ${String(op.photo)} (run photos or contact to list candidates)`);
      const explicit = op.pan_x !== undefined || op.pan_y !== undefined || op.zoom !== undefined;
      let image: Frame['image'] = {
        photoId: photo.id, panX: 0, panY: 0, zoom: 1, rotation90: 0, fineRotationDeg: 0,
        coverLock: true, smartReason: explicit ? 'Manual' : 'FallbackCentre',
      };
      if (!explicit && op.smart !== false && smartPlace) {
        const sm = await smartPlace(pg, frame, photo).catch(() => null);
        if (sm) image = { ...image!, panX: sm.panX, panY: sm.panY, zoom: clamp(sm.zoom, 1, 8), smartReason: sm.why };
      }
      frame.image = image;
      if (explicit) {
        setAgentCrop(frame, doc.canvas, photo, {
          pan_x: op.pan_x as number | undefined, pan_y: op.pan_y as number | undefined,
          zoom: op.zoom as number | undefined,
        });
        frame.image.manualOverride = true;
      }
    } else if (op.op === 'swap') {
      const a = resolveFrame(pg, op.a), b = resolveFrame(pg, op.b);
      guardUnlocked(pg, a); guardUnlocked(pg, b);
      [a.image, b.image] = [b.image, a.image];
    } else if (op.op === 'crop') {
      const frame = resolveFrame(pg, op.frame); guardUnlocked(pg, frame);
      if (!frame.image) throw new Error(`${pg.agentId}/${String(op.frame)} is empty (place a photo first)`);
      const photo = photosById[frame.image.photoId];
      if (!photo) throw new Error(`${pg.agentId}/${String(op.frame)}: photo not in project library`);
      const cur = agentCropOf(frame, doc.canvas, photo);
      const panArr = (op.set as { pan?: number[] } | undefined)?.pan || (op.pan as number[] | undefined);
      let pan_x = (op.pan_x as number | undefined) ?? panArr?.[0];
      let pan_y = (op.pan_y as number | undefined) ?? panArr?.[1];
      if (Array.isArray(op.pan_delta)) { pan_x = cur.pan[0] + op.pan_delta[0]; pan_y = cur.pan[1] + op.pan_delta[1]; }
      let zoom = (op.zoom as number | undefined) ?? (op.set as { zoom?: number } | undefined)?.zoom;
      if (typeof op.zoom_mult === 'number') zoom = (frame.image.zoom || 1) * op.zoom_mult;
      if (pan_x === undefined && pan_y === undefined && zoom === undefined)
        throw new Error('crop needs pan_x/pan_y/zoom (absolute, pan in [-1,1], zoom >=1) or pan_delta/zoom_mult');
      setAgentCrop(frame, doc.canvas, photo, { pan_x, pan_y, zoom });
      frame.image.manualOverride = true; frame.image.smartReason = 'Manual';
    } else if (op.op === 'clear') {
      const frame = resolveFrame(pg, op.frame); guardUnlocked(pg, frame);
      frame.image = null;
    } else if (op.op === 'layout' || op.op === 'auto') {
      guardUnlocked(pg);
      const locked = doc.frames.filter((f) => f.locked);
      if (locked.length) throw new Error(`cannot re-layout ${pg.agentId}: frame(s) ${locked.map((f) => f.agentId).join(', ')} locked (unlock in Folio or edit unlocked frames individually)`);
      const oldById = new Map(doc.frames.map((f) => [f.id, f]));
      let slots;
      if (op.op === 'layout') {
        const tpl = LAYOUT_TEMPLATES.find((t) => t.id === op.template);
        if (!tpl) throw new Error(`bad template ${String(op.template)} (folio layouts)`);
        slots = buildTemplateSlots(tpl, doc.canvas);
        doc.activeTemplateId = tpl.id;
      } else if (op.mode === 'bsp') slots = generateBspLayout(Number(op.count) || doc.frames.length, doc.canvas, Number(op.seed) || 1);
      else if (op.mode === 'harmonious') slots = generateHarmoniousRatioLayout(Number(op.count) || doc.frames.length, [4 / 3, 3 / 4, 1, 3 / 2, 2 / 3], doc.canvas, Number(op.seed) || 1);
      else if (op.mode === 'smart' || !op.mode) {
        const placed = doc.frames.filter((f) => f.image).map((f) => photosById[f.image!.photoId]).filter(Boolean);
        const specs = (placed.length ? placed : p.photos.slice(0, Number(op.count) || 6))
          .map((ph) => ({ photoId: ph.id, aspectRatio: ph.width / Math.max(1, ph.height), rating: ph.rating || 0 }));
        if (!specs.length) throw new Error('auto smart needs placed photos or a photo library (place photos first)');
        const r = generateSmartPhotoLayout(specs, doc.canvas, Number(op.seed) || 1);
        slots = r.slots;
        doc.frames = applyLayoutPreservingPhotos(slots, doc.frames, doc.canvas, photosById, true, true);
        slots.forEach((s, i) => {
          if (s.assignedPhotoId && doc.frames[i] && !doc.frames[i].image)
            doc.frames[i].image = { photoId: s.assignedPhotoId, panX: 0, panY: 0, zoom: 1, rotation90: 0, fineRotationDeg: 0, coverLock: true };
        });
        doc.frames.forEach((f) => { const old = oldById.get(f.id); if (old?.agentId) f.agentId = old.agentId; });
        continue;
      } else throw new Error(`bad auto mode ${String(op.mode)} (smart|bsp|harmonious)`);
      doc.frames = applyLayoutPreservingPhotos(slots, doc.frames, doc.canvas, photosById, true, true);
      doc.frames.forEach((f) => { const old = oldById.get(f.id); if (old?.agentId) f.agentId = old.agentId; });
    } else if (op.op === 'split') {
      const frame = resolveFrame(pg, op.frame); guardUnlocked(pg, frame);
      const g = 0.008;
      const horiz = op.dir ? op.dir === 'h'
        : frame.w * doc.canvas.widthMm > frame.h * doc.canvas.heightMm;
      const b: Frame = { ...JSON.parse(JSON.stringify(frame)) as Frame, id: createFrameId(), agentId: undefined, image: null };
      if (horiz) { const w = (frame.w - g) / 2; b.x = frame.x + w + g; b.w = w; frame.w = w; }
      else { const h = (frame.h - g) / 2; b.y = frame.y + h + g; b.h = h; frame.h = h; }
      doc.frames.splice(doc.frames.indexOf(frame) + 1, 0, b);
      ensureAgentIds(p.pages, p.photos, p.agentIds);
    } else if (op.op === 'merge') {
      const a = resolveFrame(pg, op.a), b = resolveFrame(pg, op.b);
      guardUnlocked(pg, a); guardUnlocked(pg, b);
      if (a === b) throw new Error('merge needs two different frames');
      const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
      a.w = Math.max(a.x + a.w, b.x + b.w) - x; a.h = Math.max(a.y + a.h, b.y + b.h) - y;
      a.x = x; a.y = y;
      doc.frames.splice(doc.frames.indexOf(b), 1);
    } else {
      throw new Error(`unknown op ${op.op} (place|swap|crop|clear|layout|auto|split|merge|page_add|page_setup)`);
    }
   } catch (e) {
     throw new Error(`op ${opIndex} (${op.op}): ${e instanceof Error ? e.message : String(e)}`);
   }
  }
  ensureAgentIds(p.pages, p.photos, p.agentIds);
  return p;
}
