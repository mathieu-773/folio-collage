import { canonicalJson } from './canonical';
import { diffPageSetup, normalizeProjectSetup } from './pageSetup';
import type { CanvasConfig, CollagePage } from './types';

/** Who last wrote a stored project record. `gui`/`agent-live` writes are
 * made by this app process (live agent edits apply in the GUI, then the
 * GUI autosaves); `agent` is a headless CLI/MCP write to the file.
 * Absent on records written before this field existed. */
export type ProjectWriter = 'gui' | 'agent-live' | 'agent';

export interface ProjectSignatureInput {
  title: string;
  pages: CollagePage[];
  activePageId: string;
  photos: unknown[];
  sourceFolders: unknown[];
  agentIds?: unknown;
  /** Project page-setup default (per-page overrides live on pages).
   * Absent on records written before page setup existed. */
  pageSetup?: CanvasConfig | null;
}

export function normalizeProjectTitle(title: string | undefined): string {
  return title?.trim() ? title : 'Untitled project';
}

/** One normalization for both sides of the comparison. Previously the
 * editor signature used page document titles as-is while the record
 * signature rewrote every page title to the project title, so a record
 * this app had just written could fail to match its own signature and
 * look like an external change. */
export function editorSignature(snap: ProjectSignatureInput): string {
  const title = normalizeProjectTitle(snap.title);
  const titled = snap.pages.map((pg) =>
    pg.document.title === title ? pg : { ...pg, document: { ...pg.document, title } }
  );
  // Normalize page setup on both sides: the editor recomputes the active
  // page's override (diff vs project default) and re-resolves canvases,
  // while a stored record may carry a redundant/absent override. Without
  // this, our own autosave could signature-mismatch and look external.
  const hasCanvas = titled.every((pg) => pg.document?.canvas);
  const { projectSetup, pages: resolved } = hasCanvas
    ? normalizeProjectSetup(titled, snap.pageSetup)
    : { projectSetup: snap.pageSetup ?? null, pages: titled };
  // Canonicalize overrides to the minimal diff: a stored record may carry
  // redundant groups the editor's diff would drop (and vice versa).
  const pages = hasCanvas && projectSetup
    ? resolved.map((pg) => ({
        ...pg,
        pageSetupOverride: diffPageSetup(projectSetup, pg.document.canvas),
      }))
    : resolved;
  const activePageId = pages.some((pg) => pg.id === snap.activePageId)
    ? snap.activePageId
    : (pages[0]?.id ?? '');
  return canonicalJson({
    t: title,
    p: pages,
    a: activePageId,
    ph: snap.photos,
    ai: snap.agentIds ?? {},
    sf: snap.sourceFolders,
    ps: projectSetup,
  });
}

export interface StoredRecordLike {
  title: string;
  lastWriter?: string;
  state: {
    pages?: ProjectSignatureInput['pages'];
    activePageId?: string;
    photos?: unknown[];
    sourceFolders?: unknown[];
    agentIds?: unknown;
    pageSetup?: CanvasConfig | null;
  };
}

export function recordSignature(record: StoredRecordLike): string {
  return editorSignature({
    title: record.title,
    pages: record.state.pages ?? [],
    activePageId: record.state.activePageId ?? '',
    photos: record.state.photos ?? [],
    sourceFolders: record.state.sourceFolders ?? [],
    agentIds: record.state.agentIds ?? {},
    pageSetup: record.state.pageSetup,
  });
}

export type DiskChange =
  | { kind: 'own' }
  | { kind: 'external'; dirty: boolean; writer: ProjectWriter | 'unknown' };

/** Classify a disk record against what this process knows.
 * Own = content this process wrote (recent-write ring, covers the race
 * where the watcher read the previous save while a newer autosave was
 * landing), the last persisted signature, or exactly what's already in
 * the editor. Anything else is a genuine external write; `dirty` says
 * whether the editor holds edits that are neither persisted nor on disk. */
export function classifyDiskChange(args: {
  diskSignature: string;
  lastPersistedSignature: string | null;
  localSignature: string | null;
  ownSignatures: readonly string[];
  lastWriter?: string;
}): DiskChange {
  const { diskSignature, lastPersistedSignature, localSignature, ownSignatures } = args;
  if (
    diskSignature === lastPersistedSignature ||
    diskSignature === localSignature ||
    ownSignatures.includes(diskSignature)
  ) {
    return { kind: 'own' };
  }
  const dirty =
    localSignature !== null &&
    localSignature !== lastPersistedSignature &&
    localSignature !== diskSignature;
  const writer: ProjectWriter | 'unknown' =
    args.lastWriter === 'agent' || args.lastWriter === 'agent-live' || args.lastWriter === 'gui'
      ? args.lastWriter
      : 'unknown';
  return { kind: 'external', dirty, writer };
}

export function diskChangeLabel(writer: ProjectWriter | 'unknown'): string {
  return writer === 'agent' || writer === 'agent-live'
    ? 'Agent changed this project on disk'
    : 'Project changed on disk';
}
