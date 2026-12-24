/**
 * Apple-style G2/G3 continuous corner (superellipse n = 4) geometry shared
 * identically by the live browser/WebKitGTK preview and the Node/Sharp exporter.
 *
 * At straight-edge joins, curvature kappa(0) = 0 and its derivative kappa'(0) = 0,
 * eliminating the sudden curvature jump seen with standard circular border-radius.
 * Matches the Rust SDF in `src-tauri/src/export.rs` (exponent 4, reach 1.6 * r).
 */

export const SQUIRCLE_EXPONENT = 4;
export const SQUIRCLE_REACH_FACTOR = 1.6;

/**
 * Effective tangent reach `a` along each edge from the corner vertex.
 * Returns 0 when radius is negligible or dimensions are invalid.
 */
export function effectiveSquircleReach(w: number, h: number, r: number): number {
  if (!(r > 0.01) || !(w > 0) || !(h > 0)) return 0;
  return Math.min(w / 2, h / 2, r * SQUIRCLE_REACH_FACTOR);
}

/**
 * Build clockwise polygon vertices around [0, w] x [0, h] using superellipse n = 4
 * corner arcs. Falls back to the 4 sharp rectangle corners when radius <= 0.01.
 */
export function buildSquirclePoints(
  w: number,
  h: number,
  r: number,
  stepsPerCorner = 24
): Array<[number, number]> {
  const a = effectiveSquircleReach(w, h, r);
  if (a <= 0.01) {
    return [
      [0, 0],
      [w, 0],
      [w, h],
      [0, h],
    ];
  }

  const steps = Math.max(4, Math.round(stepsPerCorner));
  const power = 2 / SQUIRCLE_EXPONENT; // 0.5 for n = 4
  const pts: Array<[number, number]> = [];
  const push = (x: number, y: number) => {
    const prev = pts[pts.length - 1];
    if (prev && Math.abs(prev[0] - x) < 1e-4 && Math.abs(prev[1] - y) < 1e-4) return;
    pts.push([x, y]);
  };

  // Top-right corner: (w - a, 0) -> (w, a)
  for (let i = 0; i <= steps; i++) {
    const t = (i / steps) * (Math.PI / 2);
    const u = a * Math.pow(Math.sin(t), power);
    const v = a * Math.pow(Math.cos(t), power);
    push(w - a + u, a - v);
  }
  // Bottom-right corner: (w, h - a) -> (w - a, h)
  for (let i = 0; i <= steps; i++) {
    const t = (i / steps) * (Math.PI / 2);
    const u = a * Math.pow(Math.cos(t), power);
    const v = a * Math.pow(Math.sin(t), power);
    push(w - a + u, h - a + v);
  }
  // Bottom-left corner: (a, h) -> (0, h - a)
  for (let i = 0; i <= steps; i++) {
    const t = (i / steps) * (Math.PI / 2);
    const u = a * Math.pow(Math.sin(t), power);
    const v = a * Math.pow(Math.cos(t), power);
    push(a - u, h - a + v);
  }
  // Top-left corner: (0, a) -> (a, 0)
  for (let i = 0; i <= steps; i++) {
    const t = (i / steps) * (Math.PI / 2);
    const u = a * Math.pow(Math.cos(t), power);
    const v = a * Math.pow(Math.sin(t), power);
    push(a - u, a - v);
  }

  // Drop closing duplicate if it matches the starting point
  if (pts.length > 1) {
    const first = pts[0];
    const last = pts[pts.length - 1];
    if (Math.abs(first[0] - last[0]) < 1e-4 && Math.abs(first[1] - last[1]) < 1e-4) {
      pts.pop();
    }
  }
  return pts;
}

/** Build an SVG path string (`M ... L ... Z`) for the squircle outline. */
export function buildSquircleSvgPath(
  w: number,
  h: number,
  r: number,
  stepsPerCorner = 24
): string {
  const pts = buildSquirclePoints(w, h, r, stepsPerCorner);
  if (pts.length === 0) return '';
  const fmt = (n: number) => n.toFixed(2);
  let d = `M ${fmt(pts[0][0])} ${fmt(pts[0][1])}`;
  for (let i = 1; i < pts.length; i++) {
    d += ` L ${fmt(pts[i][0])} ${fmt(pts[i][1])}`;
  }
  return `${d} Z`;
}

/**
 * Build a CSS `clip-path: polygon(...)` string in px units for WebKitGTK & Chromium.
 * Returns `undefined` when corners are square (`r <= 0.01`).
 */
export function buildSquircleCssClipPath(
  w: number,
  h: number,
  r: number,
  stepsPerCorner = 24
): string | undefined {
  if (!(r > 0.01) || !(w > 0) || !(h > 0)) return undefined;
  const pts = buildSquirclePoints(w, h, r, stepsPerCorner);
  return `polygon(${pts.map(([x, y]) => `${x.toFixed(2)}px ${y.toFixed(2)}px`).join(', ')})`;
}
