import type { CanvasConfig, CollageDocument, CollagePage, PageSetupOverride } from './types';

/** Project page-setup inheritance.
 * document.canvas is always the effective (resolved) setup, so rendering,
 * export and old readers keep working. A page override stores only the
 * groups that differ from the project default; null/absent = inherit all. */

export type PageSetupGroup = 'format' | 'dpi' | 'background' | 'spacing';

const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function formatOf(c: CanvasConfig) {
  return { id: c.id, name: c.name, widthMm: c.widthMm, heightMm: c.heightMm };
}
export function spacingOf(c: CanvasConfig) {
  return { gutterMm: c.gutterMm, outerMarginMm: c.outerMarginMm, linkMargins: c.linkMargins };
}

export function resolvePageSetup(project: CanvasConfig, override?: PageSetupOverride | null): CanvasConfig {
  if (!override) return { ...project };
  return {
    ...project,
    ...(override.format ?? {}),
    ...(override.dpi !== undefined ? { dpi: override.dpi } : {}),
    ...(override.backgroundColor !== undefined ? { backgroundColor: override.backgroundColor } : {}),
    ...(override.spacing ?? {}),
  };
}

/** Override groups needed for `effective` to differ from `project`. */
export function diffPageSetup(project: CanvasConfig, effective: CanvasConfig): PageSetupOverride | null {
  const o: PageSetupOverride = {};
  if (!eq(formatOf(project), formatOf(effective))) o.format = formatOf(effective);
  if (project.dpi !== effective.dpi) o.dpi = effective.dpi;
  if (project.backgroundColor !== effective.backgroundColor) o.backgroundColor = effective.backgroundColor;
  if (!eq(spacingOf(project), spacingOf(effective))) o.spacing = spacingOf(effective);
  return Object.keys(o).length ? o : null;
}

export function overrideGroups(override?: PageSetupOverride | null): PageSetupGroup[] {
  if (!override) return [];
  const g: PageSetupGroup[] = [];
  if (override.format) g.push('format');
  if (override.dpi !== undefined) g.push('dpi');
  if (override.backgroundColor !== undefined) g.push('background');
  if (override.spacing) g.push('spacing');
  return g;
}

export function patchGroups(patch: Partial<CanvasConfig>): PageSetupGroup[] {
  const g: PageSetupGroup[] = [];
  if (patch.id !== undefined || patch.name !== undefined || patch.widthMm !== undefined || patch.heightMm !== undefined) g.push('format');
  if (patch.dpi !== undefined) g.push('dpi');
  if (patch.backgroundColor !== undefined) g.push('background');
  if (patch.gutterMm !== undefined || patch.outerMarginMm !== undefined || patch.linkMargins !== undefined) g.push('spacing');
  return g;
}

/** Apply a canvas patch with linked-margin semantics. */
export function applyCanvasPatch(canvas: CanvasConfig, patch: Partial<CanvasConfig>): CanvasConfig {
  const next = { ...canvas, ...patch };
  if (next.linkMargins && patch.gutterMm !== undefined) next.outerMarginMm = patch.gutterMm;
  return next;
}

/** Migrate/normalize: project default = supplied setup or first page canvas.
 * Pages without an override field get one diffed from their stored canvas
 * (old projects); pages with an override get their canvas re-resolved. */
export function normalizeProjectSetup(
  pages: CollagePage[],
  supplied?: CanvasConfig | null,
): { projectSetup: CanvasConfig; pages: CollagePage[] } {
  const projectSetup = supplied ? { ...supplied } : { ...(pages[0]?.document.canvas ?? {
    id: 'custom', name: 'Custom', widthMm: 150, heightMm: 100, dpi: 300,
    backgroundColor: '#f7f5f0', gutterMm: 2.5, outerMarginMm: 2.5, linkMargins: true,
  }) };
  const next = pages.map((pg) => {
    const override = pg.pageSetupOverride === undefined
      ? diffPageSetup(projectSetup, pg.document.canvas)
      : pg.pageSetupOverride;
    const canvas = resolvePageSetup(projectSetup, override);
    return { ...pg, pageSetupOverride: override, document: { ...pg.document, canvas } };
  });
  return { projectSetup, pages: next };
}

/** Apply a project setup to every page.
 * mode 'update': inheriting pages follow, custom (overridden) groups stay.
 * mode 'apply-all': overrides custom pages too — every unlocked page ends
 * up exactly on the project setup (override cleared), and custom edits
 * can be made on top afterwards as usual.
 * Locked pages are never changed in either mode: their effective canvas
 * stays, re-expressed as an override against the new project setup so a
 * later unlock/update still preserves it. */
export function applyProjectSetupToPages(
  pages: CollagePage[],
  nextSetup: CanvasConfig,
  mode: 'update' | 'apply-all',
  reflow: (doc: CollageDocument, canvas: CanvasConfig) => CollageDocument =
    (doc, canvas) => ({ ...doc, canvas }),
): { pages: CollagePage[]; lockedKept: number } {
  let lockedKept = 0;
  const nextPages = pages.map((pg) => {
    if (pg.locked) {
      const override = diffPageSetup(nextSetup, pg.document.canvas);
      if (JSON.stringify(override) !== JSON.stringify(pg.pageSetupOverride ?? null)) lockedKept++;
      return { ...pg, pageSetupOverride: override };
    }
    const override = mode === 'apply-all' ? null : (pg.pageSetupOverride ?? null);
    const canvas = resolvePageSetup(nextSetup, override);
    return { ...pg, pageSetupOverride: override, document: reflow(pg.document, canvas) };
  });
  return { pages: nextPages, lockedKept };
}
