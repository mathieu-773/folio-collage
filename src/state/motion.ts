// Shared motion helpers. All animation in Folio is cause->effect,
// snappy, interruptible, and off under prefers-reduced-motion.
// Direct manipulation (drag/resize/pan) and keyboard nudges never animate.

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export const EASE_OUT = 'cubic-bezier(0.22, 1, 0.36, 1)';
export const EASE_POP = 'cubic-bezier(0.34, 1.35, 0.64, 1)';
export const FLIP_MS = 430;
