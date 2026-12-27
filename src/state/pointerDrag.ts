// In-app pointer drag helper (tray photo -> frame/paper, frame -> frame swap).
//
// HTML5 drag-and-drop collides with Tauri's native OS file-drop handler
// in WebKitGTK, so in-app drags use Pointer Events instead. OS file
// drops stay on the native path (Tauri drag-drop event / browser Files).
//
// Drag ghost: the real thumbnail tracks the cursor 1:1 (no trailing lag).
// A single photo shows just the thumbnail; multiple photos render as a
// tilted stack with a count badge.

import { prefersReducedMotion } from './motion';

export interface PointerDragPayload {
  kind: 'photo' | 'photos' | 'swap';
  id: string; // photoId (or first photoId for 'photos') or source frameId
  ids?: string[]; // populated for 'photos' multi-drag
  label: string;
  thumbUrls?: string[]; // preview thumbnails for the drag ghost
}

export interface PointerDropDetail extends PointerDragPayload {
  x: number;
  y: number;
  targetFrameId: string | null;
}

export const POINTER_DROP_EVENT = 'folio:pointer-drop';
export const POINTER_DRAG_OVER_EVENT = 'folio:pointer-drag-over';

let suppressClickUntil = 0;
export function consumeDragClickSuppression(): boolean {
  // Only the click synthesized right after drag pointerup is suppressed.
  // A persistent flag ate the user's next genuine tray click (stale
  // focus, then keyboard nav jumped from the wrong photo).
  if (Date.now() > suppressClickUntil) return false;
  suppressClickUntil = 0;
  return true;
}

function frameIdAt(x: number, y: number): string | null {
  const el = document.elementFromPoint(x, y);
  const frame = el?.closest('[data-frame-id]') as HTMLElement | null;
  return frame?.dataset.frameId ?? null;
}

function buildGhost(payload: PointerDragPayload): HTMLDivElement {
  const ghost = document.createElement('div');
  ghost.className = 'folio-drag-ghost';
  const count = payload.kind === 'photos' ? (payload.ids?.length ?? 1) : 1;
  const thumbs = payload.thumbUrls ?? [];
  if (thumbs.length > 0) {
    const layers = count > 1 ? Math.min(3, Math.max(2, thumbs.length)) : 1;
    for (let i = layers - 1; i >= 0; i--) {
      const img = document.createElement('img');
      img.src = thumbs[Math.min(i, thumbs.length - 1)];
      img.alt = '';
      img.draggable = false;
      img.className = 'folio-drag-ghost-img';
      if (count > 1 && i > 0) {
        img.style.transform = `rotate(${i % 2 === 0 ? -5 : 5}deg) translate(${i * 3}px, ${i * 3}px)`;
        img.style.opacity = '0.75';
      }
      ghost.appendChild(img);
    }
    if (count > 1) {
      const badge = document.createElement('span');
      badge.className = 'folio-drag-ghost-count';
      badge.textContent = String(count);
      ghost.appendChild(badge);
    }
  } else {
    ghost.textContent = payload.label;
    ghost.classList.add('folio-drag-ghost-label');
  }
  return ghost;
}

/** Start a drag after a small movement threshold so clicks still work. */
export function startPointerDrag(payload: PointerDragPayload, start: PointerEvent) {
  const startX = start.clientX;
  const startY = start.clientY;
  let ghost: HTMLDivElement | null = null;
  let arrow: SVGSVGElement | null = null;
  let active = false;
  let ghostX = startX;
  let ghostY = startY;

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
      ghost = buildGhost(payload);
      ghostX = e.clientX;
      ghostY = e.clientY;
      ghost.style.left = `${ghostX}px`;
      ghost.style.top = `${ghostY}px`;
      document.body.appendChild(ghost);
      document.body.style.cursor = 'grabbing';
      if (payload.kind === 'swap') {
        arrow = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        arrow.setAttribute('style', 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:9998;');
        arrow.innerHTML =
          '<line stroke="#3b82f6" stroke-width="2" stroke-dasharray="5 4" stroke-linecap="round"/>' +
          '<circle r="4" fill="#3b82f6"/>';
        document.body.appendChild(arrow);
      }
    }
    // Direct 1:1 cursor tracking (no trailing spring lag).
    ghostX = e.clientX;
    ghostY = e.clientY;
    if (ghost) {
      ghost.style.left = `${ghostX}px`;
      ghost.style.top = `${ghostY}px`;
    }
    if (arrow) {
      const c = sourceCenter();
      const line = arrow.querySelector('line');
      const dot = arrow.querySelector('circle');
      if (c && line && dot) {
        line.setAttribute('x1', String(c.x));
        line.setAttribute('y1', String(c.y));
        line.setAttribute('x2', String(e.clientX));
        line.setAttribute('y2', String(e.clientY));
        dot.setAttribute('cx', String(c.x));
        dot.setAttribute('cy', String(c.y));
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
    arrow?.remove();
    if (active) suppressClickUntil = Date.now() + 500;
    const targetFrameId = frameIdAt(e.clientX, e.clientY);
    window.dispatchEvent(
      new CustomEvent(POINTER_DRAG_OVER_EVENT, {
        detail: { ...payload, x: e.clientX, y: e.clientY, targetFrameId: null },
      })
    );
    if (!active) {
      ghost?.remove();
      return;
    }
    // Invalid drop (not on a frame, not on the paper): fly back to origin.
    const paper = document.getElementById('collage-paper')?.getBoundingClientRect();
    const onPaper =
      paper && e.clientX >= paper.left && e.clientX <= paper.right && e.clientY >= paper.top && e.clientY <= paper.bottom;
    const valid =
      payload.kind === 'swap'
        ? Boolean(targetFrameId && targetFrameId !== payload.id)
        : Boolean(targetFrameId || onPaper);
    if (ghost && !valid && !prefersReducedMotion()) {
      const g = ghost;
      const anim = g.animate(
        [
          { left: `${ghostX}px`, top: `${ghostY}px`, opacity: 1 },
          { left: `${startX}px`, top: `${startY}px`, opacity: 0.4 },
        ],
        { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
      );
      anim.onfinish = () => g.remove();
      window.setTimeout(() => g.remove(), 300);
    } else {
      ghost?.remove();
    }
    window.dispatchEvent(
      new CustomEvent<PointerDropDetail>(POINTER_DROP_EVENT, {
        detail: { ...payload, x: e.clientX, y: e.clientY, targetFrameId },
      })
    );
  };

  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}
