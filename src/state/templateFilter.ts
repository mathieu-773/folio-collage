export interface TemplateCountRange {
  min: number;
  max: number;
}

/** Clamp a min/max photo-count range into [floor, ceil], keeping min <= max. */
export function clampTemplateRange(
  range: TemplateCountRange,
  floor: number,
  ceil: number,
): TemplateCountRange {
  const clamp = (v: number) => Math.max(floor, Math.min(ceil, Math.round(v)));
  const min = clamp(range.min);
  const max = clamp(range.max);
  return min <= max ? { min, max } : { min: max, max: min };
}

export function templateInRange(
  tpl: { frameCount: number; category?: string },
  range: TemplateCountRange,
  overlapOnly: boolean,
): boolean {
  if (overlapOnly && tpl.category !== 'Overlap') return false;
  return tpl.frameCount >= range.min && tpl.frameCount <= range.max;
}
