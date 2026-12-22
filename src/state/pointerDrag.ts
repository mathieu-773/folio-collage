// Pointer-Events drag for tray photos and frame swaps.
//
// HTML5 drag-and-drop collides with Tauri's native OS file-drop handler
// in WebKitGTK, so in-app drags use Pointer Events instead. OS file
// drops stay on the native path (Tauri drag-drop event / browser Files).

export interface PointerDragPayload {
  kind: 'photo' | 'swap';
  id: string; // photoId or source frameId
  label: string;
}

export interface PointerDropDetail extends PointerDragPayload {
  x: number;
  y: number;
  targetFrameId: string | null;
}

export const POINTER_DROP_EVENT = 'folio:pointer-drop';
export const POINTER_DRAG_OVER_EVENT = 'folio:pointer-drag-over';

function frameIdAt(x: number, y: number): string | null {
  const el = document.elementFromPoint(x, y);
  const frame = el?.closest?.('[data-frame-id]') as HTMLElement | null;
  return frame?.dataset.frameId ?? null;
}

/** Start a drag after a small movement threshold so clicks still work. */
export function startPointerDrag(payload: PointerDragPayload, start: PointerEvent) {
  const startX = start.clientX;
  const startY = start.clientY;
  let ghost: HTMLDivElement | null = null;
  let active = false;

  const move = (e: PointerEvent) => {
    if (!active) {
      if (Math.hypot(e.clientX - startX, e.clientY - startY) < 6) return;
      active = true;
      ghost = document.createElement('div');
      ghost.textContent = payload.label;
      ghost.style.cssText =
        'position:fixed;z-index:9999;pointer-events:none;padding:6px 10px;border-radius:8px;' +
        'background:var(--bg-panel-elevated,#222);color:var(--text-primary,#eee);' +
        'border:1px solid var(--accent-border,#3b82f6);font-size:12px;opacity:0.92;' +
        'transform:translate(-50%,-130%);white-space:nowrap;max-width:220px;overflow:hidden;text-overflow:ellipsis;';
      document.body.appendChild(ghost);
      document.body.style.cursor = 'grabbing';
    }
    if (ghost) {
      ghost.style.left = `${e.clientX}px`;
      ghost.style.top = `${e.clientY}px`;
    }
    window.dispatchEvent(
      new CustomEvent(POINTER_DRAG_OVER_EVENT, {
        detail: { ...payload, x: e.clientX, y: e.clientY, targetFrameId: frameIdAt(e.clientX, e.clientY) },
      })
    );
  };

  const up = (e: PointerEvent) => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    document.body.style.cursor = '';
    ghost?.remove();
    window.dispatchEvent(
      new CustomEvent(POINTER_DRAG_OVER_EVENT, {
        detail: { ...payload, x: e.clientX, y: e.clientY, targetFrameId: null },
      })
    );
    if (!active) return;
    window.dispatchEvent(
      new CustomEvent<PointerDropDetail>(POINTER_DROP_EVENT, {
        detail: { ...payload, x: e.clientX, y: e.clientY, targetFrameId: frameIdAt(e.clientX, e.clientY) },
      })
    );
  };

  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}
