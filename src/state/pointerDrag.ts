// Pointer-Events drag for tray photos and frame swaps.
//
// HTML5 drag-and-drop collides with Tauri's native OS file-drop handler
// in WebKitGTK, so in-app drags use Pointer Events instead. OS file
// drops stay on the native path (Tauri drag-drop event / browser Files).

export interface PointerDragPayload {
  kind: 'photo' | 'photos' | 'swap';
  id: string; // photoId (or first photoId for 'photos') or source frameId
  ids?: string[]; // populated for 'photos' multi-drag
  label: string;
}

export interface PointerDropDetail extends PointerDragPayload {
  x: number;
  y: number;
  targetFrameId: string | null;
}

export const POINTER_DROP_EVENT = 'folio:pointer-drop';

let suppressNextClick = false;
/** True once after a real drag, so the trailing click doesn't also act. */
export function consumeDragClickSuppression(): boolean {
  const v = suppressNextClick;
  suppressNextClick = false;
  return v;
}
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
  let arrow: SVGSVGElement | null = null;
  let active = false;

  const sourceCenter = () => {
    if (payload.kind !== 'swap') return null;
    const el = document.querySelector(`[data-frame-id="${payload.id}"]`);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };

  const move = (e: PointerEvent) => {
    if (!active) {
      if (Math.hypot(e.clientX - startX, e.clientY - startY) < 6) return;
      active = true;
      ghost = document.createElement('div');
      ghost.textContent = payload.label;
      ghost.style.cssText =
        'position:fixed;z-index:9999;pointer-events:none;padding:6px 10px;border-radius:8px;' +
        'background:var(--bg-panel-elevated,#222);color:var(--text-primary,#eee);' +
        'border:1px solid var(--accent-border,#3b82f6);font-size:var(--text-body);opacity:0.92;' +
        'transform:translate(-50%,-130%);white-space:nowrap;max-width:220px;overflow:hidden;text-overflow:ellipsis;';
      document.body.appendChild(ghost);
      document.body.style.cursor = 'grabbing';
      if (payload.kind === 'swap') {
        arrow = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        arrow.setAttribute('style', 'position:fixed;inset:0;width:100vw;height:100vh;z-index:9998;pointer-events:none;overflow:visible');
        arrow.innerHTML =
          '<defs><marker id="folio-swap-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">' +
          '<path d="M0,0 L10,5 L0,10 z" fill="var(--accent,#3b82f6)"/></marker></defs>' +
          '<line stroke="var(--accent,#3b82f6)" stroke-width="2" stroke-dasharray="7 6" stroke-linecap="round" ' +
          'marker-start="url(#folio-swap-arrow)" marker-end="url(#folio-swap-arrow)">' +
          '<animate attributeName="stroke-dashoffset" from="26" to="0" dur="0.7s" repeatCount="indefinite"/></line>' +
          '<circle r="5" fill="var(--accent,#3b82f6)"/>';
        document.body.appendChild(arrow);
      }
    }
    if (ghost) {
      ghost.style.left = `${e.clientX}px`;
      ghost.style.top = `${e.clientY}px`;
    }
    if (arrow) {
      const c = sourceCenter();
      const line = arrow.querySelector('line');
      const circle = arrow.querySelector('circle');
      if (c && line && circle) {
        line.setAttribute('x1', String(c.x));
        line.setAttribute('y1', String(c.y));
        line.setAttribute('x2', String(e.clientX));
        line.setAttribute('y2', String(e.clientY));
        circle.setAttribute('cx', String(c.x));
        circle.setAttribute('cy', String(c.y));
      }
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
    arrow?.remove();
    if (active) suppressNextClick = true;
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
