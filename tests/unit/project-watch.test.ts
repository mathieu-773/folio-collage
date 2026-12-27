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
});
