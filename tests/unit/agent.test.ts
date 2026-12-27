import { describe, expect, it } from 'vitest';
import { ensureAgentIds, executeAgentOps, stripAgentIds } from '../../shared/agent';
import type { CollagePage, PhotoItem } from '../../shared/types';

const canvas = { id: 'c', name: 'A4L', widthMm: 297, heightMm: 210, dpi: 300,
  backgroundColor: '#fff', gutterMm: 4, outerMarginMm: 10, linkMargins: true };
function page(): CollagePage {
  return { id: 'pg-a', name: 'Page 1', document: { version: 1, title: 'T', canvas,
    layoutSeed: 1, frames: [0, 1].map((i) => ({
      id: `fr${i + 1}`, x: 0.04 + i * 0.4, y: 0.05, w: 0.3, h: 0.4, zIndex: i + 1,
      cornerRadiusMm: 0, aspectLock: 'free' as const, locked: i === 1,
      image: { photoId: `photo-${i + 1}`, panX: 0, panY: 0, zoom: 1,
        rotation90: 0 as const, fineRotationDeg: 0, coverLock: true },
    })) } };
}
const photos: PhotoItem[] = [1, 2, 3].map((i) => ({
  id: `photo-${i}`, filename: `${i}.jpg`, relativePath: '', absolutePath: `/${i}.jpg`,
  subfolder: '', width: 1600, height: 1000, aspectRatio: 1.6,
  orientationType: 'landscape', captureDate: '2026-08-01', dateSource: 'file',
  rating: 0, format: 'jpeg', colorSpace: 'srgb', hasEmbeddedProfile: false,
  fileSize: 1, hash: `h${i}`,
}));

describe('agent ids', () => {
  it('pg/f deterministic by order, p monotonic via map', () => {
    const pages = [page()];
    const ids = {};
    ensureAgentIds(pages, photos, ids);
    expect(pages[0].agentId).toBe('pg1');
    expect(pages[0].document.frames.map((f) => f.agentId)).toEqual(['f1', 'f2']);
    expect(photos.map((p) => p.agentId)).toEqual(['p1', 'p2', 'p3']);
    const stripped = stripAgentIds({ pages, photoRefs: photos, agentIds: ids });
    expect(stripped.pages[0].agentId).toBeUndefined();
    expect(stripped.photoRefs[0].agentId).toBeUndefined();
  });
});

describe('executeAgentOps', () => {
  it('lock refusal names op index and is atomic', async () => {
    const input = { pages: [page()], photos, agentIds: {}, activePageId: 'pg-a' };
    await expect(executeAgentOps(input, [
      { op: 'clear', frame: 'f1' },
      { op: 'crop', frame: 'f2', pan_x: 0 },
    ])).rejects.toThrow(/op 1 \(crop\): cannot edit pg1\/f2: frame is locked/);
    expect(input.pages[0].document.frames[0].image).not.toBeNull();
  });
  it('normalized crop pan_x=1 flush right', async () => {
    const input = { pages: [page()], photos, agentIds: {}, activePageId: 'pg-a' };
    const out = await executeAgentOps(input, [{ op: 'crop', frame: 'f1', pan_x: 1, zoom: 1 }]);
    expect(out.pages[0].document.frames[0].image!.panX).toBeLessThan(0);
  });
});

describe('page_setup op', () => {
  it('project propagates, page override stays, apply_all clears, locked keeps', async () => {
    const cover = page(); cover.id = 'pg-b'; cover.name = 'Cover';
    cover.document = { ...cover.document, canvas: { ...canvas, outerMarginMm: 0, gutterMm: 0 } };
    const locked = page(); locked.id = 'pg-c'; locked.locked = true;
    const input = { pages: [page(), cover, locked], photos, agentIds: {}, activePageId: 'pg-a' };
    const out = await executeAgentOps(input, [
      { op: 'page_setup', scope: 'project', set: { dpi: 600, gutterMm: 5 } },
    ]);
    expect(out.pageSetup?.dpi).toBe(600);
    expect(out.pages[0].document.canvas.gutterMm).toBe(5);
    expect(out.pages[1].document.canvas.outerMarginMm).toBe(0); // cover spacing override
    expect(out.pages[1].document.canvas.dpi).toBe(600); // inherits dpi
    expect(out.pages[2].document.canvas.dpi).toBe(300); // locked kept
    const out2 = await executeAgentOps(out, [{ op: 'page_setup', scope: 'apply_all' }]);
    expect(out2.pages[1].pageSetupOverride).toBeNull();
    expect(out2.pages[1].document.canvas.outerMarginMm).toBe(5);
    expect(out2.pages[2].document.canvas.dpi).toBe(300);
    // custom change on top after apply_all works again
    const out3 = await executeAgentOps(out2, [
      { op: 'page_setup', scope: 'page', page: 'pg2', set: { gutterMm: 0 } },
    ]);
    expect(out3.pages[1].document.canvas.gutterMm).toBe(0);
    expect(out3.pages[1].pageSetupOverride?.spacing?.gutterMm).toBe(0);
    expect(out3.pages[2].document.canvas.dpi).toBe(300); // locked still unchanged
    await expect(executeAgentOps(out2, [
      { op: 'page_setup', scope: 'page', page: 'pg3', set: { dpi: 150 } },
    ])).rejects.toThrow(/locked/);
  });
});
