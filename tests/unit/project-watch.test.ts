import { describe, expect, it } from 'vitest';
import {
  classifyDiskChange,
  diskChangeLabel,
  editorSignature,
  recordSignature,
} from '@shared/projectWatch';

const page = (id: string, title: string) => ({
  id,
  name: id,
  document: { title, frames: [] },
});
const snap = (title = 'Calendar', pageTitle = 'Old title') => ({
  title,
  pages: [page('p1', pageTitle), page('p2', '')],
  activePageId: 'p1',
  photos: [],
  sourceFolders: [],
  agentIds: {},
});
const record = (state = snap(), lastWriter?: string) => ({
  title: state.title,
  lastWriter,
  state: {
    pages: state.pages,
    activePageId: state.activePageId,
    photos: state.photos,
    sourceFolders: state.sourceFolders,
    agentIds: state.agentIds,
  },
});

describe('project disk watcher', () => {
  it('own save matches even when page titles differ from project title', () => {
    // Regression: editor signature used page titles as-is, record
    // signature rewrote them, so our own autosave looked external.
    expect(recordSignature(record())).toBe(editorSignature(snap()));
  });

  it('simulated own save while editing further is own, not a toast', () => {
    const saved = editorSignature(snap());
    const localDirty = editorSignature({ ...snap(), activePageId: 'p2' });
    expect(
      classifyDiskChange({
        diskSignature: saved,
        lastPersistedSignature: saved,
        localSignature: localDirty,
        ownSignatures: [saved],
        lastWriter: 'gui',
      })
    ).toEqual({ kind: 'own' });
  });

  it('watcher reading previous save during newer autosave is own', () => {
    const previous = editorSignature(snap());
    const newer = editorSignature({ ...snap(), activePageId: 'p2' });
    expect(
      classifyDiskChange({
        diskSignature: previous,
        lastPersistedSignature: newer, // claimed before write landed
        localSignature: newer,
        ownSignatures: [previous, newer],
        lastWriter: 'gui',
      })
    ).toEqual({ kind: 'own' });
  });

  it('genuine external edit: clean reloads, dirty warns', () => {
    const persisted = editorSignature(snap());
    const external = editorSignature({ ...snap(), activePageId: 'p2' });
    const dirtyLocal = editorSignature(snap('Calendar', 'Mine'));
    expect(
      classifyDiskChange({
        diskSignature: external,
        lastPersistedSignature: persisted,
        localSignature: persisted,
        ownSignatures: [persisted],
      })
    ).toEqual({ kind: 'external', dirty: false, writer: 'unknown' });
    // dirtyLocal differs only in a page title, which normalization erases;
    // use a real content difference instead.
    const dirty = editorSignature({ ...snap(), photos: [{ id: 'x' }] });
    expect(dirty).not.toBe(dirtyLocal);
    expect(
      classifyDiskChange({
        diskSignature: external,
        lastPersistedSignature: persisted,
        localSignature: dirty,
        ownSignatures: [persisted],
      })
    ).toEqual({ kind: 'external', dirty: true, writer: 'unknown' });
  });

  it('headless agent edit is labelled agent', () => {
    const persisted = editorSignature(snap());
    const agent = editorSignature({ ...snap(), activePageId: 'p2' });
    const change = classifyDiskChange({
      diskSignature: agent,
      lastPersistedSignature: persisted,
      localSignature: persisted,
      ownSignatures: [persisted],
      lastWriter: 'agent',
    });
    expect(change).toEqual({ kind: 'external', dirty: false, writer: 'agent' });
    if (change.kind === 'external') {
      expect(diskChangeLabel(change.writer)).toContain('Agent');
    }
  });

  it('own save with project page setup + per-page override matches', () => {
    const canvas = {
      id: 'a4-land', name: 'A4', widthMm: 297, heightMm: 210, dpi: 300,
      backgroundColor: '#fff', gutterMm: 2.5, outerMarginMm: 2.5, linkMargins: true,
    };
    const pageCanvas = { ...canvas, backgroundColor: '#000' };
    const mkPage = (override: unknown) => ({
      id: 'p1', name: 'p1', pageSetupOverride: override,
      document: { title: 'Calendar', canvas: pageCanvas, frames: [] },
    });
    const editor = {
      title: 'Calendar', activePageId: 'p1', photos: [], sourceFolders: [], agentIds: {},
      pageSetup: canvas,
      // editor recomputes active override as a minimal diff
      pages: [mkPage({ backgroundColor: '#000' })],
    };
    const stored = {
      title: 'Calendar', lastWriter: 'gui',
      state: {
        activePageId: 'p1', photos: [], sourceFolders: [], agentIds: {},
        pageSetup: canvas,
        // stored record may carry a redundant override group
        pages: [mkPage({ backgroundColor: '#000', dpi: 300 })],
      },
    };
    expect(recordSignature(stored as never)).toBe(editorSignature(editor as never));
    // a genuine external page-setup change still differs
    const external = {
      ...stored,
      state: { ...stored.state, pageSetup: { ...canvas, gutterMm: 5 } },
    };
    expect(recordSignature(external as never)).not.toBe(editorSignature(editor as never));
  });

  it('smart compose autosave sequence is own, never external', () => {
    // Smart Compose creates fresh frames without agentIds; the autosave
    // lands, then the agent-id effect assigns ids and autosaves again.
    // The watcher may read either save while the editor holds the other.
    const frame = (agentId?: string) => ({
      id: 'frame_new', x: 0, y: 0, w: 0.5, h: 0.5, zIndex: 1,
      ...(agentId ? { agentId } : {}),
      image: { photoId: 'ph1', panX: 0, panY: 0, zoom: 1 },
    });
    const mkSnap = (agentId?: string, agentIds: unknown = {}) => ({
      title: 'Calendar', activePageId: 'p1', photos: [], sourceFolders: [], agentIds,
      pages: [{
        id: 'p1', name: 'p1',
        document: { title: 'Calendar', frames: [frame(agentId)], layoutSeed: 53 },
      }],
    });
    const preIds = editorSignature(mkSnap() as never);
    const postIds = editorSignature(mkSnap('f1', { nextPhoto: 2 }) as never);
    expect(preIds).not.toBe(postIds);
    // watcher reads pre-id save, editor already post-id (dirty vs disk)
    expect(classifyDiskChange({
      diskSignature: preIds, lastPersistedSignature: preIds,
      localSignature: postIds, ownSignatures: [preIds], lastWriter: 'gui',
    })).toEqual({ kind: 'own' });
    // watcher reads post-id save, editor settled post-id
    expect(classifyDiskChange({
      diskSignature: postIds, lastPersistedSignature: postIds,
      localSignature: postIds, ownSignatures: [preIds, postIds], lastWriter: 'gui',
    })).toEqual({ kind: 'own' });
    // watcher reads pre-id save after post-id claimed (ring covers it)
    expect(classifyDiskChange({
      diskSignature: preIds, lastPersistedSignature: postIds,
      localSignature: postIds, ownSignatures: [preIds, postIds], lastWriter: 'gui',
    })).toEqual({ kind: 'own' });
  });

  it('own-signature ring suppresses false external conflict up to 24 prior saves', () => {
    const sigs = Array.from({ length: 24 }, (_, i) =>
      editorSignature({ ...snap(), photos: [{ id: `ph-${i}` }] })
    );
    const latest = sigs[sigs.length - 1];
    expect(
      classifyDiskChange({
        diskSignature: sigs[0],
        lastPersistedSignature: latest,
        localSignature: latest,
        ownSignatures: sigs,
        lastWriter: 'gui',
      })
    ).toEqual({ kind: 'own' });
  });

  it('dirty external write reports external+dirty and recordSignature ignores redundant override', () => {
    const canvas = {
      id: 'custom', name: 'Custom', widthMm: 200, heightMm: 150, dpi: 300,
      backgroundColor: '#fff', gutterMm: 4, outerMarginMm: 8, linkMargins: false,
    };
    const mk = (override: unknown, photos: unknown[]) => ({
      title: 'T',
      activePageId: 'p1',
      photos,
      sourceFolders: [],
      agentIds: {},
      pageSetup: canvas,
      pages: [{
        id: 'p1',
        name: 'Page 1',
        pageSetupOverride: override,
        document: { title: 'T', canvas, frames: [] },
      }],
    });
    const baseSig = editorSignature(mk(null, []) as never);
    const redundantOverrideRec = {
      title: 'T',
      lastWriter: 'gui',
      state: mk({ spacing: { gutterMm: 4, outerMarginMm: 8, linkMargins: false } }, []),
    };
    expect(recordSignature(redundantOverrideRec as never)).toBe(baseSig);
    const localDirty = editorSignature(mk(null, [{ id: 'local' }]) as never);
    const diskExternal = editorSignature(mk(null, [{ id: 'disk' }]) as never);
    expect(
      classifyDiskChange({
        diskSignature: diskExternal,
        lastPersistedSignature: baseSig,
        localSignature: localDirty,
        ownSignatures: [baseSig],
        lastWriter: 'gui',
      })
    ).toEqual({ kind: 'external', dirty: true, writer: 'gui' });
  });
});
