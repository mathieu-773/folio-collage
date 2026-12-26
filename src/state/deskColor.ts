/**
 * Desk colour that adapts to the page background so the page always
 * stands out from the desk (Mathieu, 2026-12-24): a dark page on the
 * near-black dark-theme desk used to blend in. Dark page -> lighter
 * dark-grey desk; light page -> the theme's normal desk. Mid colours
 * interpolate. Neutral grey only — no tint, no slop.
 */
export function parseColor(color: string): [number, number, number] | null {
  const c = color.trim().toLowerCase();
  const hex = c.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/);
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].split('').map((x) => x + x).join('') : hex[1];
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const rgb = c.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  return null;
}

/** WCAG relative luminance 0..1. */
export function relativeLuminance([r, g, b]: [number, number, number]): number {
  const f = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

const mix = (a: number, b: number, t: number) => Math.round(a + (b - a) * t);
const grey = (v: number) => `rgb(${v}, ${v + 2}, ${v + 6})`; // faint cool grey, matches desk tokens

/**
 * Desk background for a given page background + app theme.
 * Dark theme: desk ranges #111214 (light page) -> ~#3d4046 (black page).
 * Light theme: desk ranges #dde1e7 (light page) -> ~#9aa1ab (dark page,
 * still clearly lighter than the page, darker than panels).
 */
export function deskColorForPage(pageBg: string, theme: 'dark' | 'light'): string {
  const rgb = parseColor(pageBg);
  if (!rgb) return theme === 'dark' ? '#111214' : '#dde1e7';
  const lum = relativeLuminance(rgb);
  // t=1 for black page, 0 for light page; smoothstep between lum .35 and .02
  const t = Math.min(1, Math.max(0, (0.35 - lum) / 0.33));
  const s = t * t * (3 - 2 * t);
  if (theme === 'dark') return grey(mix(0x11, 0x3d, s));
  return grey(mix(0xdd, 0x9a, s));
}
