import { useEffect } from 'react';
import { getOrderedFrames, parseHintKey, useCollage } from '../state/store';
import { resolveTrayActionIds } from '../state/photoSelection';

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return (
    tag === 'input' ||
    tag === 'textarea' ||
    tag === 'select' ||
    target.isContentEditable
  );
}

/**
 * Single centralized keyboard controller for Folio.
 * Engineered for international layouts (including CH Shift+' for '?'),
 * Lazygit-style focus zones (1 Library / 2 Canvas / 3 Inspector / 4 Pages),
 * numbered frame placement/swap hints, and Vim-style modal bindings.
 */
export function useKeyboardShortcuts() {
  const ctx = useCollage();

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const editingInput = isEditableTarget(e.target);
      const key = e.key;
      const lower = key.toLowerCase();

      // 1. Ctrl/Cmd+P toggles the project picker (instead of printing).
      if (mod && !e.shiftKey && lower === 'p') {
        e.preventDefault();
        ctx.togglePicker();
        return;
      }
      // While the picker is open it owns the keyboard (hjkl, /, Enter, Esc).
      if (ctx.pickerOpen) return;

      // 1b. Tray quick-look owns the keyboard while open: Space/Esc close,
      // Left/Right (h/l) step through tray order. Navigation moves the
      // tray cursor only — selection is never touched.
      if (ctx.quickLookPhotoId) {
        e.preventDefault();
        if (e.code === 'Space' || key === ' ') {
          if (!e.repeat) ctx.setQuickLookPhotoId(null);
          return;
        }
        if (key === 'Escape') {
          ctx.setQuickLookPhotoId(null);
          return;
        }
        const delta =
          key === 'ArrowLeft' || lower === 'h' ? -1 :
          key === 'ArrowRight' || lower === 'l' ? 1 : 0;
        if (delta !== 0) {
          const list = ctx.visibleTrayPhotoIds;
          const curIdx = list.indexOf(ctx.quickLookPhotoId);
          if (curIdx !== -1) {
            const nextId = list[Math.max(0, Math.min(list.length - 1, curIdx + delta))];
            ctx.setQuickLookPhotoId(nextId);
            ctx.setFocusedPhotoId(nextId);
            ctx.trayAnchorPhotoIdRef.current = nextId;
          }
        }
        return;
      }

      // 2. Ctrl/Cmd+1 / 2 / 3 / 4 switch focus zones even from editable inputs.
      if (mod && !e.shiftKey && !e.altKey && (key === '1' || key === '2' || key === '3' || key === '4')) {
        e.preventDefault();
        const zone = key === '1' ? 'tray' : key === '2' ? 'canvas' : key === '3' ? 'inspector' : 'pages';
        ctx.setActiveZone(zone, { focusControl: true });
        return;
      }

      // 3. Delete confirmation modal owns Esc; let buttons handle Enter/Tab.
      if (ctx.pendingDeletePhotoIds) {
        if (key === 'Escape') {
          e.preventDefault();
          ctx.cancelDeletePhotos();
        }
        return;
      }

      // 4. Numbered Placement Mode (from Library Enter).
      if (ctx.placementPhotoIds && ctx.placementPhotoIds.length > 0) {
        e.preventDefault();
        const ordered = getOrderedFrames(ctx.doc.frames);
        if (key === 'Escape') {
          ctx.cancelPlacementMode();
          return;
        }
        if (key === 'Enter' && ctx.placementPhotoIds.length > 1) {
          ctx.composeFromPhotos(ctx.placementPhotoIds);
          ctx.cancelPlacementMode();
          return;
        }
        if (ctx.placementPhotoIds.length > 1 && lower === 'a' && ordered.length < 10) {
          ctx.composeFromPhotos(ctx.placementPhotoIds);
          ctx.cancelPlacementMode();
          return;
        }
        if (
          ctx.placementPhotoIds.length === 1 &&
          ((lower === 'n' && ordered.length < 23) || (e.shiftKey && lower === 'n'))
        ) {
          ctx.placeAsNewFrame();
          return;
        }
        const hintIdx = parseHintKey(lower);
        if (hintIdx !== null && hintIdx < ordered.length) {
          ctx.placeIntoFrameIndex(hintIdx);
        }
        return;
      }

      // 5. Swap Pick Mode supports numbered hint keys.
      if (ctx.swapSourceFrameId && !editingInput) {
        if (key === 'Escape') {
          e.preventDefault();
          ctx.cancelSwapMode();
          return;
        }
        const hintIdx = parseHintKey(lower);
        if (hintIdx !== null && !mod && !e.altKey) {
          const target = getOrderedFrames(ctx.doc.frames)[hintIdx];
          if (target && target.id !== ctx.swapSourceFrameId && !target.locked) {
            e.preventDefault();
            ctx.swapFrames(ctx.swapSourceFrameId, target.id);
          }
          return;
        }
      }

      // 6. '?' opens keyboard shortcut cheat sheet (works on CH Shift+', US Shift+/, etc.)
      if (!editingInput && !mod && key === '?') {
        e.preventDefault();
        ctx.setActiveModal(ctx.activeModal === 'shortcuts' ? null : 'shortcuts');
        return;
      }

      // 7. Escape cascade.
      if (key === 'Escape') {
        // Esc in fuzzy search: unfocus (keep query) so hjkl nav works again.
        if (editingInput && e.target instanceof HTMLElement && e.target.id === 'media-search-input') {
          e.preventDefault();
          e.target.blur();
          ctx.setActiveZone('tray');
          return;
        }
        if (ctx.contextMenu) {
          ctx.setContextMenu(null);
          return;
        }
        if (ctx.activeModal) {
          ctx.setActiveModal(null);
          return;
        }
        if (ctx.editingFrameId) {
          ctx.exitImageEdit();
          return;
        }
        if (ctx.fullscreen) {
          ctx.toggleFullscreen();
          return;
        }
        if (ctx.debugView) {
          ctx.toggleDebugView();
          return;
        }
        if (ctx.activeZone === 'inspector') {
          if (document.activeElement instanceof HTMLElement) {
            document.activeElement.blur();
          }
          ctx.setActiveZone('canvas');
          return;
        }
        if (ctx.activeZone === 'pages' && !editingInput) {
          ctx.setActiveZone('canvas');
          return;
        }
        if (ctx.activeZone === 'tray' && !editingInput) {
          if (ctx.photoSelectionMode !== 'none') {
            ctx.exitPhotoSelectionMode();
          } else {
            ctx.setActiveZone('canvas');
          }
          return;
        }
        if (ctx.selectedFrameIds.length > 0 && !editingInput) {
          ctx.setSelectedFrameId(null);
          return;
        }
        return;
      }

      // 7b. Alt+I toggles debug view: agent IDs/lock + smart-crop overlay.
      if (e.altKey && !mod && (e.code === 'KeyI' || lower === 'i') && !editingInput) {
        e.preventDefault();
        ctx.toggleDebugView();
        return;
      }

      // 8. Alt+Left/Right: reorder active page inside Pages zone (or Alt+h/l),
      // switch pages outside Pages zone. Alt+Shift+Left/Right reorders anywhere.
      if (e.altKey && !mod && !editingInput) {
        if (e.shiftKey && (key === 'ArrowLeft' || key === 'ArrowRight')) {
          e.preventDefault();
          const dir = key === 'ArrowRight' ? 1 : -1;
          ctx.movePage(ctx.activePageId, dir);
          ctx.setFocusedPageId(ctx.activePageId);
          return;
        }
        if (
          ctx.activeZone === 'pages' &&
          (key === 'ArrowLeft' || key === 'ArrowRight' || lower === 'h' || lower === 'l')
        ) {
          e.preventDefault();
          const dir = key === 'ArrowRight' || lower === 'l' ? 1 : -1;
          ctx.movePage(ctx.activePageId, dir);
          ctx.setFocusedPageId(ctx.activePageId);
          return;
        }
        if (key === 'ArrowLeft' || key === 'ArrowRight') {
          e.preventDefault();
          const idx = ctx.pages.findIndex((pg) => pg.id === ctx.activePageId);
          const next = ctx.pages[idx + (key === 'ArrowRight' ? 1 : -1)];
          if (next) ctx.switchPage(next.id);
          return;
        }
      }

      // 9. Global Cmd/Ctrl shortcuts.
      if (mod) {
        if (lower === 'z' && !editingInput) {
          e.preventDefault();
          if (e.shiftKey) ctx.redo();
          else ctx.undo();
          return;
        }
        if (lower === 'y' && !editingInput) {
          e.preventDefault();
          ctx.redo();
          return;
        }
        if (lower === 's') {
          e.preventDefault();
          void ctx.saveNow();
          return;
        }
        if (lower === 'o') {
          e.preventDefault();
          ctx.openPicker();
          return;
        }
        if (lower === 'e') {
          e.preventDefault();
          ctx.setActiveModal('export');
          return;
        }
        if (lower === 'a' && !editingInput) {
          e.preventDefault();
          if (ctx.activeZone === 'tray') {
            ctx.setSelectedPhotoIds(ctx.visibleTrayPhotoIds);
          } else {
            ctx.selectAllFrames();
          }
          return;
        }
        if (lower === 'c' && ctx.selectedFrameIds.length > 0 && !editingInput) {
          e.preventDefault();
          ctx.copySelectedFrames();
          return;
        }
        if (lower === 'v' && !editingInput) {
          e.preventDefault();
          ctx.pasteFrames();
          return;
        }
        if (lower === 'x' && ctx.selectedFrameIds.length > 0 && !editingInput) {
          e.preventDefault();
          ctx.copySelectedFrames();
          ctx.deleteSelectedFrames();
          return;
        }
        if (lower === 'd' && ctx.selectedFrameIds.length > 0 && !editingInput) {
          e.preventDefault();
          ctx.duplicateSelectedFrames();
          return;
        }
        if (lower === ',' && !editingInput) {
          e.preventDefault();
          ctx.setActiveModal('settings');
          return;
        }
        return;
      }

      // 10. Ignore plain keys while typing or when a modal is open.
      if (editingInput || ctx.activeModal) return;

      // 11. Lazygit-style zone jumps (plain 1/2/3 or t).
      if (key === '1') {
        e.preventDefault();
        ctx.setActiveZone('tray', { focusControl: true });
        return;
      }
      if (lower === 't' && !e.altKey) {
        e.preventDefault();
        if (ctx.activeZone === 'tray') ctx.setActiveZone('canvas', { focusControl: true });
        else ctx.setActiveZone('tray', { focusControl: true });
        return;
      }
      if (key === '2') {
        e.preventDefault();
        ctx.setActiveZone('canvas', { focusControl: true });
        return;
      }
      if (key === '3') {
        e.preventDefault();
        ctx.setActiveZone('inspector', { focusControl: true });
        return;
      }
      if (key === '4') {
        e.preventDefault();
        ctx.setActiveZone('pages', { focusControl: true });
        return;
      }

      // 12. Quick fuzzy media search focus.
      if (key === '/') {
        e.preventDefault();
        if (ctx.ui.leftCollapsed) ctx.updateUi({ leftCollapsed: false });
        window.setTimeout(() => ctx.searchInputRef.current?.focus(), 40);
        return;
      }

      // 13. Library (Media Tray) zone keyboard bindings.
      if (ctx.activeZone === 'tray') {
        const list = ctx.visibleTrayPhotoIds;
        const moveFocus = (delta: number) => {
          e.preventDefault();
          if (list.length === 0) return;
          const curIdx = ctx.focusedPhotoId ? list.indexOf(ctx.focusedPhotoId) : -1;
          const baseIdx = curIdx === -1 ? 0 : curIdx;
          const nextIdx = Math.max(0, Math.min(list.length - 1, baseIdx + delta));
          const nextId = list[nextIdx];
          ctx.setFocusedPhotoId(nextId);
          ctx.requestTrayScrollToPhoto(nextId);
          if (e.shiftKey) {
            const anchorId = ctx.trayAnchorPhotoIdRef.current ?? (curIdx === -1 ? nextId : list[curIdx]);
            ctx.trayAnchorPhotoIdRef.current = anchorId;
            const anchorIdx = list.indexOf(anchorId);
            if (anchorIdx !== -1) {
              const lo = Math.min(anchorIdx, nextIdx);
              const hi = Math.max(anchorIdx, nextIdx);
              ctx.setSelectedPhotoIds(list.slice(lo, hi + 1));
            }
          } else {
            ctx.trayAnchorPhotoIdRef.current = nextId;
          }
        };

        if (key === 'ArrowLeft' || lower === 'h') {
          moveFocus(-1);
          return;
        }
        if (key === 'ArrowRight' || lower === 'l') {
          moveFocus(1);
          return;
        }
        if (key === 'ArrowDown' || lower === 'j') {
          moveFocus(2);
          return;
        }
        if (key === 'ArrowUp' || lower === 'k') {
          moveFocus(-2);
          return;
        }
        if (e.code === 'Space' || key === ' ') {
          e.preventDefault();
          if (e.repeat) return;
          const targetId = ctx.focusedPhotoId ?? list[0];
          if (targetId) {
            ctx.trayAnchorPhotoIdRef.current = targetId;
            ctx.setFocusedPhotoId(targetId);
            // Plain Space = quick-look preview (no selection change);
            // Shift+Space keeps the old deliberate-mark behaviour.
            if (e.shiftKey) ctx.markSelectedPhotoId(targetId);
            else ctx.setQuickLookPhotoId(targetId);
          }
          return;
        }
        if (key === 'Enter') {
          e.preventDefault();
          const ids = resolveTrayActionIds(
            { mode: ctx.photoSelectionMode, ids: ctx.selectedPhotoIds },
            ctx.focusedPhotoId,
            list
          );
          if (ids.length > 0) ctx.startPlacementMode(ids);
          return;
        }
        if (key === 'Delete' || key === 'Backspace') {
          e.preventDefault();
          const ids = resolveTrayActionIds(
            { mode: ctx.photoSelectionMode, ids: ctx.selectedPhotoIds },
            ctx.focusedPhotoId,
            list
          );
          if (ids.length > 0) ctx.requestDeletePhotos(ids);
          return;
        }
        if (lower === 'o') {
          e.preventDefault();
          ctx.setActiveModal('folder');
          return;
        }
        if (lower === 'u') {
          e.preventDefault();
          const next = !ctx.filters.hideUsed;
          ctx.updateFilters({ hideUsed: next });
          ctx.pushToast(next ? 'Hiding used photos' : 'Showing all photos');
          return;
        }
        if (key === ',') {
          e.preventDefault();
          ctx.updateUi({ leftCollapsed: !ctx.ui.leftCollapsed });
          return;
        }
        if (key === '.') {
          e.preventDefault();
          ctx.updateUi({ rightCollapsed: !ctx.ui.rightCollapsed });
          return;
        }
        return;
      }

      // 13b. Pages zone: arrows/hjkl move the selected page and show it
      // immediately (cursor = open page, no Enter needed). Arrows/hjkl
      // here never nudge frames or move the tray cursor.
      if (ctx.activeZone === 'pages') {
        const list = ctx.pages;
        if (list.length === 0) return;
        const curIdx = Math.max(
          0,
          list.findIndex((pg) => pg.id === ctx.activePageId)
        );
        const select = (idx: number) => {
          e.preventDefault();
          const next = list[Math.max(0, Math.min(list.length - 1, idx))];
          ctx.setFocusedPageId(next.id);
          ctx.switchPage(next.id);
        };
        const move = (delta: number) => select(curIdx + delta);
        if (key === 'ArrowLeft' || lower === 'h' || key === 'ArrowUp' || lower === 'k') {
          move(-1);
          return;
        }
        if (key === 'ArrowRight' || lower === 'l' || key === 'ArrowDown' || lower === 'j') {
          move(1);
          return;
        }
        if (key === 'Home') {
          select(0);
          return;
        }
        if (key === 'End') {
          select(list.length - 1);
          return;
        }
        // Swallow other plain keys in this zone so canvas bindings
        // (nudge/delete/zoom...) cannot fire while browsing pages.
        // Zone jumps (1-4/t), '/', '?' and Esc are handled above.
        if (!e.altKey) {
          e.preventDefault();
          return;
        }
        return;
      }

      // 14. Canvas / Inspector fallback keyboard bindings.
      // Tab / Shift+Tab cycles frame selection in visual reading order.
      if (key === 'Tab') {
        e.preventDefault();
        if (ctx.doc.frames.length === 0) return;
        const ordered = getOrderedFrames(ctx.doc.frames);
        const currentId = ctx.editingFrameId ?? ctx.selectedFrameId;
        const idx = ordered.findIndex((f) => f.id === currentId);
        const next = e.shiftKey
          ? ordered[(idx - 1 + ordered.length) % ordered.length]
          : ordered[(idx + 1) % ordered.length];
        ctx.setSelectedFrameId(next.id);
        if (ctx.editingFrameId) ctx.enterImageEdit(next.id);
        return;
      }

      // Shift+N adds an empty frame (checked BEFORE lowercase 'n' zoomOut).
      if (e.shiftKey && lower === 'n' && !e.altKey) {
        e.preventDefault();
        ctx.addEmptyFrame();
        return;
      }

      // Alt+h/j/k/l resizes the single selected frame.
      if (e.altKey && !mod && ctx.selectedFrameId && ctx.selectedFrameIds.length === 1 && !ctx.editingFrameId) {
        const step = e.shiftKey ? 1 : 5;
        if (lower === 'h' || key === 'ArrowLeft') {
          e.preventDefault();
          ctx.resizeSelectedBy(-step, 0);
          return;
        }
        if (lower === 'l' || key === 'ArrowRight') {
          e.preventDefault();
          ctx.resizeSelectedBy(step, 0);
          return;
        }
        if (lower === 'k' || key === 'ArrowUp') {
          e.preventDefault();
          ctx.resizeSelectedBy(0, -step);
          return;
        }
        if (lower === 'j' || key === 'ArrowDown') {
          e.preventDefault();
          ctx.resizeSelectedBy(0, step);
          return;
        }
      }

      // B mirrors the photo inside the selected frame
      if (lower === 'b' && ctx.selectedFrameId && ctx.selectedFrame?.image) {
        e.preventDefault();
        ctx.toggleMirrorPhoto(ctx.selectedFrameId);
        return;
      }

      // P pins/unpins (locks) the selected frame(s)
      if (lower === 'p' && ctx.selectedFrameIds.length > 0 && !ctx.editingFrameId) {
        e.preventDefault();
        ctx.toggleSelectedFramesLock();
        return;
      }

      // Enter toggles Image Edit mode
      if (key === 'Enter' && ctx.selectedFrameId) {
        e.preventDefault();
        if (ctx.editingFrameId) ctx.exitImageEdit();
        else ctx.enterImageEdit(ctx.selectedFrameId);
        return;
      }

      // Delete/Backspace removes image (in Image Edit mode) or frame(s) (in Frame mode)
      if ((key === 'Delete' || key === 'Backspace') && ctx.selectedFrameIds.length > 0) {
        e.preventDefault();
        if (ctx.editingFrameId) {
          ctx.clearFrameImage(ctx.editingFrameId);
        } else {
          ctx.deleteSelectedFrames();
        }
        return;
      }

      // Vim & Arrow Nudging (Shift = fine 0.5mm / 0.5% step; allows off-canvas bleed)
      if (ctx.selectedFrameIds.length > 0) {
        const fine = e.shiftKey;
        if (key === 'ArrowLeft' || lower === 'h') {
          e.preventDefault();
          ctx.nudgeSelected(-1, 0, fine);
          return;
        }
        if (key === 'ArrowRight' || lower === 'l') {
          e.preventDefault();
          ctx.nudgeSelected(1, 0, fine);
          return;
        }
        if (key === 'ArrowUp' || lower === 'k') {
          e.preventDefault();
          ctx.nudgeSelected(0, -1, fine);
          return;
        }
        if (key === 'ArrowDown' || lower === 'j') {
          e.preventDefault();
          ctx.nudgeSelected(0, 1, fine);
          return;
        }
      }

      // Rotate inner image (r = +90, Shift+R = -90)
      if (lower === 'r' && ctx.selectedFrameId) {
        const f = ctx.selectedFrame;
        if (f?.image) {
          e.preventDefault();
          ctx.rotateFrameImage90(f.id, e.shiftKey ? -90 : 90);
          return;
        }
      }

      // Toggle Image Edit mode ('i')
      if (lower === 'i' && ctx.selectedFrameId) {
        e.preventDefault();
        if (ctx.editingFrameId) ctx.exitImageEdit();
        else ctx.enterImageEdit(ctx.selectedFrameId);
        return;
      }

      // Swap pick mode ('x')
      if (lower === 'x' && ctx.selectedFrameId) {
        e.preventDefault();
        if (ctx.swapSourceFrameId) ctx.cancelSwapMode();
        else ctx.startSwapMode(ctx.selectedFrameId);
        return;
      }

      // Flip frame orientation W <-> H ('w')
      if (lower === 'w' && ctx.selectedFrameId) {
        e.preventDefault();
        ctx.flipFrame(ctx.selectedFrameId);
        return;
      }

      // Reset / Auto-Fit image ('c')
      if (lower === 'c' && ctx.selectedFrameId && ctx.selectedFrame?.image) {
        e.preventDefault();
        ctx.resetFrameImage(ctx.selectedFrameId);
        return;
      }

      // Z-order layer shortcuts (PageUp/PageDown/Home/End as AltGr-free alternatives)
      if (ctx.selectedFrameId) {
        if (key === '[' || key === 'PageDown') {
          e.preventDefault();
          ctx.reorderFrame(ctx.selectedFrameId, 'backward');
          return;
        }
        if (key === ']' || key === 'PageUp') {
          e.preventDefault();
          ctx.reorderFrame(ctx.selectedFrameId, 'forward');
          return;
        }
        if (key === '{' || key === 'End') {
          e.preventDefault();
          ctx.reorderFrame(ctx.selectedFrameId, 'back');
          return;
        }
        if (key === '}' || key === 'Home') {
          e.preventDefault();
          ctx.reorderFrame(ctx.selectedFrameId, 'front');
          return;
        }
      }

      // Zoom inner image in Image Edit mode or canvas otherwise.
      const zoomIn = key === '+' || key === '=' || lower === 'm';
      const zoomOut = key === '-' || lower === 'n';
      if (zoomIn || zoomOut) {
        e.preventDefault();
        const dir = zoomIn ? 1 : -1;
        if (ctx.editingFrameId && ctx.selectedFrame?.image) {
          const img = ctx.selectedFrame.image;
          const nextZoom =
            dir > 0
              ? Math.min(8, img.zoom * 1.1)
              : Math.max(img.coverLock ? 1 : 0.2, img.zoom / 1.1);
          ctx.commitDoc(
            (prev) => ({
              ...prev,
              frames: prev.frames.map((f) =>
                f.id === ctx.editingFrameId && f.image
                  ? { ...f, image: { ...f.image, zoom: nextZoom, manualOverride: true, smartReason: 'Manual' } }
                  : f
              ),
            }),
            'Zoom image',
            `zoom:${ctx.editingFrameId}`
          );
          ctx.pushToast(`Photo zoom ${Math.round(nextZoom * 100)}%`);
        } else {
          ctx.setCanvasZoom((z) =>
            dir > 0
              ? Math.min(4, +(z * 1.15).toFixed(2))
              : Math.max(0.25, +(z / 1.15).toFixed(2))
          );
        }
        return;
      }

      if (key === '0') {
        e.preventDefault();
        ctx.resetView();
        return;
      }

      // Panel & workspace shortcuts
      if (lower === 'f') {
        e.preventDefault();
        ctx.toggleFullscreen();
        return;
      }
      if (lower === 'g') {
        e.preventDefault();
        ctx.updateSettings({ snapEnabled: !ctx.settings.snapEnabled });
        ctx.pushToast(`Snapping ${!ctx.settings.snapEnabled ? 'enabled' : 'disabled'}`);
        return;
      }
      if (lower === 'u') {
        e.preventDefault();
        const next = !ctx.filters.hideUsed;
        ctx.updateFilters({ hideUsed: next });
        ctx.pushToast(next ? 'Hiding used photos' : 'Showing all photos');
        return;
      }
      if (lower === 's') {
        e.preventDefault();
        ctx.shuffleHarmonious();
        return;
      }
      if (lower === 'a') {
        e.preventDefault();
        ctx.smartCompose();
        return;
      }
      if (key === ',') {
        e.preventDefault();
        ctx.updateUi({ leftCollapsed: !ctx.ui.leftCollapsed });
        return;
      }
      if (key === '.') {
        e.preventDefault();
        ctx.updateUi({ rightCollapsed: !ctx.ui.rightCollapsed });
        return;
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [ctx]);
}
