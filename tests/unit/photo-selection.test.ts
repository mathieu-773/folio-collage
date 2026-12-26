import { describe, expect, it } from 'vitest';
import {
  NO_PHOTO_SELECTION,
  normalizePhotoSelection,
  resolveTrayActionIds,
  setPhotoSelection,
  togglePhotoSelection,
} from '../../src/state/photoSelection';

describe('tray photo selection model', () => {
  it('single click / highlight never starts selection UI', () => {
    // Plain click only moves the highlight; state stays 'none' and the
    // action target is the highlighted photo.
    expect(resolveTrayActionIds(NO_PHOTO_SELECTION, 'b', ['a', 'b', 'c'])).toEqual(['b']);
  });

  it('Enter uses hjkl highlight, never a stale single selection', () => {
    // Regression: click photo a, hjkl to c, Enter must place c.
    const afterClick = NO_PHOTO_SELECTION; // plain click selects nothing
    expect(resolveTrayActionIds(afterClick, 'c', ['a', 'b', 'c'])).toEqual(['c']);
    // Even a collapsed auto selection resolves to the highlight.
    const collapsed = normalizePhotoSelection('auto', ['a']);
    expect(collapsed.mode).toBe('none');
    expect(resolveTrayActionIds(collapsed, 'c', ['a', 'b', 'c'])).toEqual(['c']);
  });

  it('Ctrl+click a second photo auto-enters selection with both', () => {
    const s = togglePhotoSelection(NO_PHOTO_SELECTION, 'b', 'a');
    expect(s).toEqual({ mode: 'auto', ids: ['a', 'b'] });
    expect(resolveTrayActionIds(s, 'b', ['a', 'b', 'c'])).toEqual(['a', 'b']);
  });

  it('Ctrl+click the highlighted photo alone shows no selection UI', () => {
    expect(togglePhotoSelection(NO_PHOTO_SELECTION, 'a', 'a')).toEqual(NO_PHOTO_SELECTION);
  });

  it('auto selection hides again when it drops to one', () => {
    const s = togglePhotoSelection({ mode: 'auto', ids: ['a', 'b'] }, 'b', 'b');
    expect(s).toEqual(NO_PHOTO_SELECTION);
  });

  it('explicit Select mode stays at 0/1 until Done/Esc', () => {
    expect(normalizePhotoSelection('explicit', [])).toEqual({ mode: 'explicit', ids: [] });
    expect(normalizePhotoSelection('explicit', ['a'])).toEqual({ mode: 'explicit', ids: ['a'] });
    const s = togglePhotoSelection({ mode: 'explicit', ids: ['a'] }, 'a', 'a');
    expect(s).toEqual({ mode: 'explicit', ids: [] });
    // Empty explicit selection falls back to the highlight for Enter.
    expect(resolveTrayActionIds(s, 'b', ['a', 'b'])).toEqual(['b']);
  });

  it('range / Ctrl+A set auto mode, single-item set does not', () => {
    expect(setPhotoSelection(NO_PHOTO_SELECTION, ['a', 'b', 'c'])).toEqual({
      mode: 'auto',
      ids: ['a', 'b', 'c'],
    });
    expect(setPhotoSelection(NO_PHOTO_SELECTION, ['a'])).toEqual(NO_PHOTO_SELECTION);
    // Range inside explicit mode keeps explicit mode.
    expect(setPhotoSelection({ mode: 'explicit', ids: [] }, ['a'])).toEqual({
      mode: 'explicit',
      ids: ['a'],
    });
  });

  it('multi-selection Enter/auto-arrange uses the selected set', () => {
    const s = { mode: 'auto' as const, ids: ['a', 'c'] };
    expect(resolveTrayActionIds(s, 'b', ['a', 'b', 'c'])).toEqual(['a', 'c']);
  });
});
