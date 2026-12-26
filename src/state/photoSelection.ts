// Tray photo selection model.
//
// Two distinct concepts that must never be conflated:
//  - highlight (focusedPhotoId): the hjkl/click cursor. Always exists,
//    never shows selection UI on its own.
//  - selection (selectedPhotoIds + mode): a set for batch actions.
//    The selection interface (checkboxes + toolbar) is visible only in
//    a selection mode:
//      'explicit' — user pressed Select; stays until Done/Esc, even at 0/1.
//      'auto'     — entered by multi-selecting (Ctrl/Shift+click, Ctrl+A,
//                   Space, Shift+hjkl); hides again at <= 1 selected.
//      'none'     — no selection UI; batch keys act on the highlight only.
//
// Enter/Delete/auto-arrange resolve their targets through
// resolveTrayActionIds so a stale single "selected" photo can never win
// over the photo the user actually navigated to.

export type PhotoSelectionMode = 'none' | 'auto' | 'explicit';

export interface PhotoSelectionState {
  mode: PhotoSelectionMode;
  ids: string[];
}

export const NO_PHOTO_SELECTION: PhotoSelectionState = { mode: 'none', ids: [] };

/** Normalise a proposed selection: auto mode collapses at <= 1. */
export function normalizePhotoSelection(
  mode: PhotoSelectionMode,
  ids: string[]
): PhotoSelectionState {
  const unique = Array.from(new Set(ids));
  if (mode === 'none') return NO_PHOTO_SELECTION;
  if (mode === 'auto' && unique.length <= 1) return NO_PHOTO_SELECTION;
  return { mode, ids: unique };
}

/**
 * Toggle one photo (Ctrl/Cmd+click, Space, click in explicit mode).
 * From 'none', toggling a photo different from the current highlight
 * starts an auto selection of [highlight, photo] — that is what the user
 * means by Ctrl+clicking a second photo after clicking the first.
 * Toggling the highlighted photo alone stays highlight-only (no UI).
 */
export function togglePhotoSelection(
  state: PhotoSelectionState,
  photoId: string,
  highlightedId: string | null
): PhotoSelectionState {
  if (state.mode === 'none') {
    if (highlightedId && highlightedId !== photoId) {
      return { mode: 'auto', ids: [highlightedId, photoId] };
    }
    return NO_PHOTO_SELECTION;
  }
  const next = state.ids.includes(photoId)
    ? state.ids.filter((id) => id !== photoId)
    : [...state.ids, photoId];
  return normalizePhotoSelection(state.mode, next);
}

/** Replace the selection with a range/set (Shift+click, Ctrl+A, Shift+hjkl). */
export function setPhotoSelection(
  state: PhotoSelectionState,
  ids: string[]
): PhotoSelectionState {
  const mode = state.mode === 'explicit' ? 'explicit' : 'auto';
  return normalizePhotoSelection(mode, ids);
}

/**
 * Which photos a tray batch action (Enter place, Delete, auto-arrange)
 * acts on. In a selection mode with a non-empty set: the set. Otherwise
 * the highlighted photo — never a leftover selection.
 */
export function resolveTrayActionIds(
  state: PhotoSelectionState,
  highlightedId: string | null,
  visibleIds: string[]
): string[] {
  if (state.mode !== 'none' && state.ids.length > 0) return [...state.ids];
  if (highlightedId) return [highlightedId];
  return visibleIds.length > 0 ? [visibleIds[0]] : [];
}
