import { canonicalJson } from './canonical';
import type { CollagePage } from './types';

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
  const pages = snap.pages.map((pg) =>
    pg.document.title === title ? pg : { ...pg, document: { ...pg.document, title } }
  );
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
