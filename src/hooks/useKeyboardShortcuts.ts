import { useEffect } from 'react';
import { useCollage } from '../state/store';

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
 * Keyboard shortcut controller engineered for international layouts (including CH Shift+' for '?')
 * and Vim-style modal bindings (h/j/k/l, r/R, i, x, w, c, u).
 */
export function useKeyboardShortcuts() {
  const ctx = useCollage();

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const editingInput = isEditableTarget(e.target);

      // Ctrl/Cmd+P toggles the project picker (instead of printing)
      if (mod && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        ctx.togglePicker();
        return;
      }
      // While the picker is open it owns the keyboard (hjkl, /, Enter, Esc)
      if (ctx.pickerOpen) return;

      // '?' opens keyboard shortcut cheat sheet (strictly e.key === '?' works on CH Shift+', US Shift+/, etc.)
      if (!editingInput && !mod && e.key === '?') {
        e.preventDefault();
        ctx.setActiveModal(ctx.activeModal === 'shortcuts' ? null : 'shortcuts');
        return;
      }

      // Escape cascades cleanly out of active modal -> context menu -> swap -> image edit -> fullscreen -> selection
      if (e.key === 'Escape') {
        if (ctx.contextMenu) {
          ctx.setContextMenu(null);
          return;
        }
        if (ctx.activeModal) {
          ctx.setActiveModal(null);
          return;
        }
        if (ctx.swapSourceFrameId) {
          ctx.cancelSwapMode();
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
        if (ctx.selectedFrameId && !editingInput) {
          ctx.setSelectedFrameId(null);
          return;
        }
        return;
      }

      // Alt+Left/Right switches pages
      if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !editingInput) {
        e.preventDefault();
        const idx = ctx.pages.findIndex((pg) => pg.id === ctx.activePageId);
        const next = ctx.pages[idx + (e.key === 'ArrowRight' ? 1 : -1)];
        if (next) ctx.switchPage(next.id);
        return;
      }

      // Global Cmd/Ctrl shortcuts (work even when focused on sliders/buttons, skip inside text inputs for Z)
      if (mod) {
        const lower = e.key.toLowerCase();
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
          ctx.setActiveModal('project-save');
          return;
        }
        if (lower === 'o') {
          e.preventDefault();
          ctx.setActiveModal('project-open');
          return;
        }
        if (lower === 'e') {
          e.preventDefault();
          ctx.setActiveModal('export');
          return;
        }
        if (lower === 'c' && ctx.selectedFrameId && !editingInput) {
          e.preventDefault();
          ctx.copyFrame(ctx.selectedFrameId);
          return;
        }
        if (lower === 'v' && !editingInput) {
          e.preventDefault();
          ctx.pasteFrame();
          return;
        }
        if (lower === 'x' && ctx.selectedFrameId && !editingInput) {
          e.preventDefault();
          ctx.cutFrame(ctx.selectedFrameId);
          return;
        }
        if (lower === 'd' && ctx.selectedFrameId && !editingInput) {
          e.preventDefault();
          ctx.duplicateFrame(ctx.selectedFrameId);
          return;
        }
        if (lower === ',' && !editingInput) {
          e.preventDefault();
          ctx.setActiveModal('settings');
          return;
        }
        return;
      }

      // Ignore plain keys while typing or when a modal is open
      if (editingInput || ctx.activeModal) return;

      const key = e.key;
      const lower = key.toLowerCase();

      // Quick search focus
      if (key === '/') {
        e.preventDefault();
        if (ctx.ui.leftCollapsed) ctx.updateUi({ leftCollapsed: false });
        window.setTimeout(() => ctx.searchInputRef.current?.focus(), 40);
        return;
      }

      // Tab / Shift+Tab cycles frame selection (z-order) in both modes.
      // Always preventDefault so focus never escapes into the panels.
      if (key === 'Tab') {
        e.preventDefault();
        if (ctx.doc.frames.length === 0) return;
        const ordered = [...ctx.doc.frames].sort((a, b) => a.zIndex - b.zIndex);
        const currentId = ctx.editingFrameId ?? ctx.selectedFrameId;
        const idx = ordered.findIndex((f) => f.id === currentId);
        const next = e.shiftKey
          ? ordered[(idx - 1 + ordered.length) % ordered.length]
          : ordered[(idx + 1) % ordered.length];
        ctx.setSelectedFrameId(next.id);
        if (ctx.editingFrameId) ctx.enterImageEdit(next.id);
        return;
      }

      // B mirrors the photo inside the selected frame
      if (lower === 'b' && ctx.selectedFrameId && ctx.selectedFrame?.image) {
        e.preventDefault();
        ctx.toggleMirrorPhoto(ctx.selectedFrameId);
        return;
      }

      // P pins/unpins (locks) the selected frame
      if (lower === 'p' && ctx.selectedFrameId && !ctx.editingFrameId) {
        e.preventDefault();
        ctx.toggleFrameLock(ctx.selectedFrameId);
        return;
      }

      // Enter toggles Image Edit mode
      if (key === 'Enter' && ctx.selectedFrameId) {
        e.preventDefault();
        if (ctx.editingFrameId) ctx.exitImageEdit();
        else ctx.enterImageEdit(ctx.selectedFrameId);
        return;
      }

      // Delete/Backspace removes image (in Image Edit mode) or frame (in Frame mode)
      if ((key === 'Delete' || key === 'Backspace') && ctx.selectedFrameId) {
        e.preventDefault();
        if (ctx.editingFrameId) {
          ctx.clearFrameImage(ctx.editingFrameId);
        } else {
          ctx.deleteFrame(ctx.selectedFrameId);
        }
        return;
      }

      // Vim & Arrow Nudging (Shift = fine 0.5mm / 0.5% step)
      if (ctx.selectedFrameId) {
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

      // Toggle Image Edit mode (`i`)
      if (lower === 'i' && ctx.selectedFrameId) {
        e.preventDefault();
        if (ctx.editingFrameId) ctx.exitImageEdit();
        else ctx.enterImageEdit(ctx.selectedFrameId);
        return;
      }

      // Swap pick mode (`x`)
      if (lower === 'x' && ctx.selectedFrameId) {
        e.preventDefault();
        if (ctx.swapSourceFrameId) ctx.cancelSwapMode();
        else ctx.startSwapMode(ctx.selectedFrameId);
        return;
      }

      // Flip frame orientation W <-> H (`w`)
      if (lower === 'w' && ctx.selectedFrameId) {
        e.preventDefault();
        ctx.flipFrame(ctx.selectedFrameId);
        return;
      }

      // Reset / Auto-Fit image (`c`)
      if (lower === 'c' && ctx.selectedFrameId && ctx.selectedFrame?.image) {
        e.preventDefault();
        ctx.resetFrameImage(ctx.selectedFrameId);
        return;
      }

      // Z-order layer shortcuts. [ ] { } are AltGr combos on Swiss/German
      // layouts, so PageUp/PageDown/Home/End work as layout-independent
      // alternatives (forward/backward/front/back).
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
      // n = out, m = in (left/right on the keyboard, like -/+); +/- kept as aliases.
      const zoomIn = key === '+' || key === '=' || lower === 'm';
      const zoomOut = key === '-' || lower === 'n';
      if (zoomIn || zoomOut) {
        e.preventDefault();
        const dir = zoomIn ? 1 : -1;
        if (ctx.editingFrameId && ctx.selectedFrame?.image) {
          const img = ctx.selectedFrame.image;
          const nextZoom = dir > 0
            ? Math.min(8, img.zoom * 1.1)
            : Math.max(img.coverLock ? 1 : 0.2, img.zoom / 1.1);
          ctx.commitDoc(
            (prev) => ({
              ...prev,
              frames: prev.frames.map((f) =>
                f.id === ctx.editingFrameId && f.image
                  ? { ...f, image: { ...f.image, zoom: nextZoom } }
                  : f
              ),
            }),
            'Zoom image',
            `zoom:${ctx.editingFrameId}`
          );
          ctx.pushToast(`Photo zoom ${Math.round(nextZoom * 100)}%`);
        } else {
          ctx.setCanvasZoom((z) =>
            dir > 0 ? Math.min(4, +(z * 1.15).toFixed(2)) : Math.max(0.25, +(z / 1.15).toFixed(2))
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
