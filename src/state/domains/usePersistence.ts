import { useCallback, useEffect, useRef, useState } from 'react';
import { createDefaultFrameImage } from '@shared/geometry';
import { normalizeProjectSetup } from '@shared/pageSetup';
import {
  classifyDiskChange,
  diskChangeLabel,
  editorSignature,
  normalizeProjectTitle,
  recordSignature,
  type ProjectWriter,
} from '@shared/projectWatch';
import type {
  AgentIdState,
  CanvasConfig,
  CollageDocument,
  CollagePage,
  PhotoItem,
} from '@shared/types';
import {
  autosaveClearApi,
  deleteProjectRecordApi,
  ensurePhotoCacheApi,
  exportProjectBundleApi,
  importProjectApi,
  isTauri,
  listProjectRecordsWithWarningsApi,
  loadSamplePhotosApi,
  readProjectRecordApi,
  statProjectRecordApi,
  writeProjectRecordApi,
  type CorruptProjectFile,
  type ProjectExportOptions,
  type ProjectFileStat,
  type StoredProjectRecord,
} from '../../api/client';
import { pushHistory, type HistoryState } from '../history';
import { firstJsonDiff, hashSignature, logEvent } from '../../utils/logger';
import {
  AUTOSAVE_KEY,
  createInitialDocument,
  createPageId,
  createProjectId,
  estimateRecordBytes,
  readLegacyAutosave,
  sortProjectEntries,
  withProjectTitle,
  type AgentTx,
  type AgentTxSnapshot,
  type BlockedActionState,
  type EditorSnapshot,
  type ProjectListEntry,
  type ToastItem,
} from './types';

interface UsePersistenceArgs {
  pagesWithActive: CollagePage[];
  activePageId: string;
  projectPageSetup: CanvasConfig;
  photos: PhotoItem[];
  setPhotos: React.Dispatch<React.SetStateAction<PhotoItem[]>>;
  sourceFolders: Array<{ path: string; recursive: boolean }>;
  setSourceFolders: React.Dispatch<React.SetStateAction<Array<{ path: string; recursive: boolean }>>>;
  agentIds: AgentIdState;
  setAgentIds: React.Dispatch<React.SetStateAction<AgentIdState>>;
  setAgentUndoStack: React.Dispatch<React.SetStateAction<AgentTx[]>>;
  setAgentRedoStack: React.Dispatch<React.SetStateAction<AgentTx[]>>;
  history: HistoryState<CollageDocument>;
  editSeqRef: React.MutableRefObject<number>;
  pendingWriterRef: React.MutableRefObject<ProjectWriter | null>;
  latestEditorRef: React.MutableRefObject<EditorSnapshot | null>;
  projectSessionRef: React.MutableRefObject<number>;
  lastPersistedRef: React.MutableRefObject<{ projectId: string; signature: string } | null>;
  suppressAutosaveRef: React.MutableRefObject<boolean>;
  currentProjectId: string | null;
  setCurrentProjectId: (id: string | null) => void;
  currentProjectIdRef: React.MutableRefObject<string | null>;
  currentProjectPath: string | null;
  setCurrentProjectPath: (path: string | null) => void;
  currentProjectPathRef: React.MutableRefObject<string | null>;
  replaceProject: (nextPages: CollagePage[], nextActiveId?: string, nextPageSetup?: CanvasConfig | null) => void;
  applyProjectTx: (label: string, afterPartial: Partial<AgentTxSnapshot>) => void;
  abortActiveScan: () => void;
  loadInitialSampleLibrary: (isCancelled?: () => boolean) => Promise<void>;
  setLoadingLibrary: (v: boolean) => void;
  defaultCoverLock: boolean;
  pushToast: (message: string, tone?: ToastItem['tone']) => void;
}

export function usePersistence({
  pagesWithActive,
  activePageId,
  projectPageSetup,
  photos,
  setPhotos,
  sourceFolders,
  setSourceFolders,
  agentIds,
  setAgentIds,
  setAgentUndoStack,
  setAgentRedoStack,
  history,
  editSeqRef,
  pendingWriterRef,
  latestEditorRef,
  projectSessionRef,
  lastPersistedRef,
  suppressAutosaveRef,
  currentProjectId,
  setCurrentProjectId,
  currentProjectIdRef,
  setCurrentProjectPath,
  currentProjectPathRef,
  replaceProject,
  applyProjectTx,
  abortActiveScan,
  loadInitialSampleLibrary,
  setLoadingLibrary,
  defaultCoverLock,
  pushToast,
}: UsePersistenceArgs) {
  const [projects, setProjects] = useState<ProjectListEntry[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [corruptProjects, setCorruptProjects] = useState<CorruptProjectFile[]>([]);
  const [diskConflict, setDiskConflict] = useState<{
    projectId: string;
    writer: ProjectWriter | 'unknown';
    modifiedAt: string;
  } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [blockedAction, setBlockedAction] = useState<BlockedActionState | null>(null);
  const [pickerOpen, setPickerOpenRaw] = useState(false);

  const projectsRef = useRef<ProjectListEntry[]>([]);
  const pickerOpenRef = useRef(false);
  const bootDoneRef = useRef(false);
  const bootPromiseRef = useRef<Promise<void> | null>(null);
  const legacyAutosavePendingRef = useRef(false);
  const flushLockRef = useRef<Promise<void> | null>(null);
  const closingRef = useRef(false);
  const ownSignaturesRef = useRef<Map<string, string[]>>(new Map());
  const lastFileStatRef = useRef<Map<string, ProjectFileStat>>(new Map());
  const lastWriteIdRef = useRef<Map<string, string>>(new Map());
  const externalWarnedRef = useRef<string>('');

  const rememberOwnSignature = useCallback((projectId: string, signature: string) => {
    const hash = hashSignature(signature);
    const ring = ownSignaturesRef.current.get(projectId) ?? [];
    if (!ring.includes(hash)) {
      ownSignaturesRef.current.set(projectId, [...ring.slice(-23), hash]);
    }
  }, []);

  const newWriteId = useCallback(
    () => `gui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    []
  );

  const setPickerOpen = useCallback((open: boolean) => {
    pickerOpenRef.current = open;
    setPickerOpenRaw(open);
  }, []);

  const setProjectEntries = useCallback((entries: ProjectListEntry[]) => {
    const next = sortProjectEntries(entries);
    projectsRef.current = next;
    setProjects(next);
  }, []);

  const upsertProjectEntry = useCallback(
    (record: StoredProjectRecord, bytes?: number) => {
      const entry: ProjectListEntry = { record, bytes: bytes ?? estimateRecordBytes(record) };
      setProjectEntries([...projectsRef.current.filter((e) => e.record.id !== record.id), entry]);
    },
    [setProjectEntries]
  );

  const clearAutosave = useCallback(() => {
    legacyAutosavePendingRef.current = false;
    try {
      localStorage.removeItem(AUTOSAVE_KEY);
    } catch {
      // ignore
    }
    void autosaveClearApi().catch(() => {});
  }, []);

  const flushAutosave = useCallback(async (opts?: { force?: boolean }): Promise<void> => {
    const force = Boolean(opts?.force);
    // Serialize the entire read-check-write critical section so concurrent
    // autosave timers, picker switches, manual saves, and close flushes never race.
    const prev = flushLockRef.current;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    flushLockRef.current = gate;
    if (prev) {
      try {
        await prev;
      } catch {
        // previous write failed; fall through and retry with latest state
      }
    }
    try {
      if (!bootDoneRef.current || suppressAutosaveRef.current) return;
      const snap = latestEditorRef.current;
      if (!snap) return;
      const currentId = currentProjectIdRef.current;
      if (!currentId && snap.historyPast === 0 && snap.pages.length <= 1) return;
      const title = normalizeProjectTitle(snap.title);
      const signature = editorSignature({ ...snap, title });
      if (
        !force &&
        lastPersistedRef.current?.signature === signature &&
        (currentId === null || lastPersistedRef.current.projectId === currentId)
      ) {
        return;
      }
      if (!force && currentId && isTauri) {
        const knownStat = lastFileStatRef.current.get(currentId);
        const curStat = await statProjectRecordApi(currentId).catch(() => null);
        const statChanged =
          !knownStat ||
          !curStat ||
          knownStat.mtimeSecs !== curStat.mtimeSecs ||
          knownStat.mtimeNanos !== curStat.mtimeNanos ||
          knownStat.bytes !== curStat.bytes;
        if (statChanged) {
          const diskEntry = await readProjectRecordApi(currentId).catch(() => null);
          const disk = diskEntry?.record;
          if (disk) {
            const knownWriteId = lastWriteIdRef.current.get(currentId);
            const isOwnWriteId = Boolean(knownWriteId && disk.writeId === knownWriteId);
            if (isOwnWriteId) {
              if (curStat) lastFileStatRef.current.set(currentId, curStat);
            } else {
              const diskSig = recordSignature(disk);
              const change = classifyDiskChange({
                diskSignature: hashSignature(diskSig),
                lastPersistedSignature: lastPersistedRef.current?.signature
                  ? hashSignature(lastPersistedRef.current.signature)
                  : null,
                localSignature: hashSignature(signature),
                ownSignatures: ownSignaturesRef.current.get(currentId) ?? [],
                lastWriter: disk.lastWriter,
              });
              if (change.kind === 'external') {
                const diff = firstJsonDiff(
                  {
                    title,
                    pages: snap.pages,
                    activePageId: snap.activePageId,
                    pageSetup: snap.pageSetup,
                    photos: snap.photos,
                    sourceFolders: snap.sourceFolders,
                    agentIds: snap.agentIds,
                  },
                  {
                    title: disk.title,
                    pages: disk.state?.pages ?? [],
                    activePageId: disk.state?.activePageId ?? '',
                    pageSetup: disk.state?.pageSetup ?? null,
                    photos: disk.state?.photos ?? [],
                    sourceFolders: disk.state?.sourceFolders ?? [],
                    agentIds: disk.state?.agentIds ?? {},
                  }
                );
                logEvent('warn', 'persistence.disk_conflict', 'flushAutosave blocked by disk change', {
                  projectId: currentId,
                  writer: change.writer,
                  diskModifiedAt: disk.modifiedAt,
                  diskLastWriter: disk.lastWriter ?? null,
                  diskWriteId: disk.writeId ?? null,
                  knownWriteId: knownWriteId ?? null,
                  lastPersistedProjectId: lastPersistedRef.current?.projectId ?? null,
                  lastPersistedLen: lastPersistedRef.current?.signature.length ?? 0,
                  localSigLen: signature.length,
                  diskSigLen: diskSig.length,
                  ownRingSize: (ownSignaturesRef.current.get(currentId) ?? []).length,
                  diff,
                });
                setDiskConflict({
                  projectId: currentId,
                  writer: change.writer,
                  modifiedAt: disk.modifiedAt,
                });
                if (externalWarnedRef.current !== disk.modifiedAt) {
                  externalWarnedRef.current = disk.modifiedAt;
                  pushToast(
                    `${diskChangeLabel(change.writer)}; autosave paused so your edits aren't lost.`,
                    'error'
                  );
                }
                throw new Error('Project changed on disk; autosave blocked to avoid overwriting it');
              } else if (curStat) {
                lastFileStatRef.current.set(currentId, curStat);
              }
            }
          }
        }
      }
      const existing = currentId
        ? projectsRef.current.find((e) => e.record.id === currentId)?.record
        : undefined;
      const now = new Date().toISOString();
      const writeId = newWriteId();
      const record: StoredProjectRecord = {
        id: existing?.id ?? currentId ?? createProjectId(),
        title,
        createdAt: existing?.createdAt ?? now,
        modifiedAt: now,
        writeId,
        lastWriter: pendingWriterRef.current ?? 'gui',
        state: {
          pages: snap.pages,
          activePageId: snap.activePageId,
          pageSetup: snap.pageSetup,
          photos: snap.photos,
          sourceFolders: snap.sourceFolders,
          agentIds: snap.agentIds,
        },
      };
      const session = projectSessionRef.current;
      const prevPersisted = lastPersistedRef.current;
      const prevWriteId = lastWriteIdRef.current.get(record.id);
      lastPersistedRef.current = { projectId: record.id, signature };
      lastWriteIdRef.current.set(record.id, writeId);
      rememberOwnSignature(record.id, signature);
      const writeT0 = performance.now();
      let writtenStat: ProjectFileStat | null = null;
      try {
        writtenStat = await writeProjectRecordApi(record);
      } catch (err) {
        if (lastPersistedRef.current?.signature === signature) {
          lastPersistedRef.current = prevPersisted;
        }
        if (prevWriteId !== undefined) lastWriteIdRef.current.set(record.id, prevWriteId);
        else lastWriteIdRef.current.delete(record.id);
        const msg = err instanceof Error ? err.message : 'Failed to save project';
        logEvent('error', 'persistence.autosave_error', msg, {
          projectId: record.id,
          force,
          pages: record.state.pages?.length ?? 0,
          photos: record.state.photos?.length ?? 0,
        });
        setSaveError(msg);
        console.warn('autosave failed:', err);
        throw err;
      }
      if (writtenStat) {
        lastFileStatRef.current.set(record.id, writtenStat);
      }
      const writeMs = Math.round(performance.now() - writeT0);
      if (writeMs > 250 || force) {
        logEvent('info', 'persistence.autosave', 'writeProjectRecord completed', {
          projectId: record.id,
          force,
          writeMs,
          pages: record.state.pages?.length ?? 0,
          photos: record.state.photos?.length ?? 0,
        });
      }
      pendingWriterRef.current = null;
      externalWarnedRef.current = '';
      setDiskConflict(null);
      setSaveError(null);
      upsertProjectEntry(record);
      if (legacyAutosavePendingRef.current) clearAutosave();
      if (!existing && currentProjectIdRef.current === null && projectSessionRef.current === session) {
        setCurrentProjectId(record.id);
      }
    } finally {
      if (flushLockRef.current === gate) flushLockRef.current = null;
      release();
    }
  }, [
    clearAutosave,
    currentProjectIdRef,
    lastPersistedRef,
    latestEditorRef,
    newWriteId,
    pendingWriterRef,
    projectSessionRef,
    pushToast,
    rememberOwnSignature,
    setCurrentProjectId,
    suppressAutosaveRef,
    upsertProjectEntry,
  ]);

  useEffect(() => {
    if (!bootDoneRef.current || suppressAutosaveRef.current) return;
    const t = window.setTimeout(() => {
      void flushAutosave().catch(() => {
        // best-effort; conflict/error banner keeps the state visible
      });
    }, 800);
    return () => window.clearTimeout(t);
  }, [pagesWithActive, activePageId, projectPageSetup, photos, sourceFolders, agentIds, currentProjectId, flushAutosave, suppressAutosaveRef]);

  const refreshProjects = useCallback(async () => {
    try {
      const res = await listProjectRecordsWithWarningsApi();
      setProjectEntries(res.entries);
      setCorruptProjects(res.warnings);
    } catch {
      // keep locally known list
    }
  }, [setProjectEntries]);

  const openPicker = useCallback(() => {
    const t0 = performance.now();
    logEvent('info', 'picker.open', 'opening project picker', {
      currentProjectId: currentProjectIdRef.current,
    });
    setPickerOpen(true);
    void (async () => {
      try {
        await flushAutosave();
      } catch {
        // list still shows last persisted state
      }
      await refreshProjects();
      logEvent('info', 'picker.open', 'project picker refreshed', {
        ms: Math.round(performance.now() - t0),
        count: projectsRef.current.length,
      });
    })();
  }, [currentProjectIdRef, flushAutosave, refreshProjects, setPickerOpen]);

  const closePicker = useCallback(() => {
    if (currentProjectIdRef.current || projectsRef.current.length === 0) {
      setPickerOpen(false);
    }
  }, [currentProjectIdRef, setPickerOpen]);

  const togglePicker = useCallback(() => {
    if (pickerOpenRef.current) closePicker();
    else openPicker();
  }, [closePicker, openPicker]);

  const saveNow = useCallback(async (): Promise<void> => {
    try {
      await flushAutosave();
      pushToast('All changes saved', 'success');
    } catch {
      pushToast('Could not save project', 'error');
    }
  }, [flushAutosave, pushToast]);

  const openProject = useCallback(
    async (id: string, opts?: { force?: boolean; skipFlush?: boolean }): Promise<boolean> => {
      const openT0 = performance.now();
      const force = Boolean(opts?.force);
      logEvent('info', 'project.open', 'start', {
        targetId: id,
        currentId: currentProjectIdRef.current,
        force,
        flushLocked: flushLockRef.current !== null,
      });
      let skipFlush = Boolean(opts?.skipFlush);
      let freshEntry: { record: StoredProjectRecord; bytes: number } | null = null;
      if (id === currentProjectIdRef.current) {
        if (flushLockRef.current) {
          try {
            await flushLockRef.current;
          } catch {
            // continue checking settled disk copy
          }
        }
        if (isTauri) {
          freshEntry = await readProjectRecordApi(id).catch(() => null);
        }
        if (!freshEntry) {
          await refreshProjects();
          freshEntry = projectsRef.current.find((e) => e.record.id === id) ?? null;
        }
        const disk = freshEntry?.record;
        const snap = latestEditorRef.current;
        if (!force) {
          const change = disk
            ? classifyDiskChange({
                diskSignature: hashSignature(recordSignature(disk)),
                lastPersistedSignature: lastPersistedRef.current?.signature
                  ? hashSignature(lastPersistedRef.current.signature)
                  : null,
                localSignature: snap ? hashSignature(editorSignature(snap)) : null,
                ownSignatures: ownSignaturesRef.current.get(id) ?? [],
                lastWriter: disk.lastWriter,
              })
            : null;
          if (!disk || change?.kind === 'own') {
            setPickerOpen(false);
            return true;
          }
          if (change?.kind === 'external' && change.dirty) {
            setDiskConflict({
              projectId: id,
              writer: change.writer,
              modifiedAt: disk.modifiedAt,
            });
            pushToast(`${diskChangeLabel(change.writer)}, but you have unsaved edits here. Not reloading.`, 'error');
            setPickerOpen(false);
            return false;
          }
        }
        skipFlush = true;
      }
      if (!skipFlush) {
        try {
          await flushAutosave();
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Failed to save current project';
          const isConflict = /changed on disk/i.test(msg);
          setBlockedAction({
            kind: 'switch',
            reason: isConflict ? 'conflict' : 'error',
            message: msg,
            targetProjectId: id,
          });
          return false;
        }
      }
      if (!freshEntry && isTauri) {
        freshEntry = await readProjectRecordApi(id).catch(() => null);
      }
      let entry = freshEntry ?? projectsRef.current.find((e) => e.record.id === id) ?? null;
      if (!entry) {
        await refreshProjects();
        entry = projectsRef.current.find((e) => e.record.id === id) ?? null;
      }
      if (!entry) {
        pushToast('Project not found', 'error');
        return false;
      }
      const record = entry.record;
      upsertProjectEntry(record, entry.bytes);
      const storedPhotos = record.state.photos ?? [];
      const title = record.title.trim() ? record.title : 'Untitled project';
      const storedPages = record.state.pages?.length
        ? record.state.pages
        : [{ id: createPageId(), name: 'Page 1', document: { ...createInitialDocument(), title } }];
      const nextPages = withProjectTitle(storedPages, title);
      const nextActiveId = nextPages.some((pg) => pg.id === record.state.activePageId)
        ? record.state.activePageId
        : nextPages[0].id;
      const nextFolders = record.state.sourceFolders ?? [];
      const nextAgentIds = record.state.agentIds ?? {};
      const normalized = normalizeProjectSetup(nextPages, record.state.pageSetup);
      abortActiveScan();
      projectSessionRef.current++;
      replaceProject(nextPages, nextActiveId, record.state.pageSetup);
      setPhotos(storedPhotos);
      setAgentIds(nextAgentIds);
      setAgentUndoStack([]);
      setAgentRedoStack([]);
      editSeqRef.current = 0;
      setSourceFolders(nextFolders);
      setCurrentProjectPath(null);
      setCurrentProjectId(id);
      externalWarnedRef.current = '';
      setDiskConflict(null);
      setSaveError(null);
      latestEditorRef.current = {
        pages: normalized.pages,
        activePageId: nextActiveId,
        pageSetup: normalized.projectSetup,
        photos: storedPhotos,
        sourceFolders: nextFolders,
        agentIds: nextAgentIds,
        title,
        historyPast: 0,
      };
      rememberOwnSignature(id, recordSignature(record));
      if (record.writeId) lastWriteIdRef.current.set(id, record.writeId);
      else lastWriteIdRef.current.delete(id);
      if (isTauri) {
        void statProjectRecordApi(id)
          .then((st) => {
            if (st) lastFileStatRef.current.set(id, st);
          })
          .catch(() => {});
      }
      lastPersistedRef.current = {
        projectId: id,
        signature: editorSignature({
          pages: normalized.pages,
          activePageId: nextActiveId,
          pageSetup: normalized.projectSetup,
          photos: storedPhotos,
          sourceFolders: nextFolders,
          agentIds: nextAgentIds,
          title,
        }),
      };
      setPickerOpen(false);
      logEvent('info', 'project.open', 'state swapped, resolving photo cache', {
        id,
        ms: Math.round(performance.now() - openT0),
        pages: nextPages.length,
        photos: storedPhotos.length,
      });
      const session = projectSessionRef.current;
      const cacheT0 = performance.now();
      void ensurePhotoCacheApi(storedPhotos, nextFolders)
        .then((ensured) => {
          const cacheMs = Math.round(performance.now() - cacheT0);
          logEvent('info', 'project.resolve_photos', 'completed', {
            id,
            stale: projectSessionRef.current !== session || currentProjectIdRef.current !== id,
            count: ensured.length,
            ms: cacheMs,
          });
          if (projectSessionRef.current !== session || currentProjectIdRef.current !== id) return;
          setPhotos((prev) => {
            const byId = new Map(ensured.map((ph) => [ph.id, ph]));
            return prev.map((ph) => byId.get(ph.id) ?? ph);
          });
        })
        .catch((err) => {
          logEvent('warn', 'project.resolve_photos', 'failed', {
            id,
            ms: Math.round(performance.now() - cacheT0),
            error: err instanceof Error ? err.message : String(err),
          });
          // keep stored photo metadata; missing thumbs degrade gracefully
        });
      return true;
    },
    [
      abortActiveScan,
      currentProjectIdRef,
      editSeqRef,
      flushAutosave,
      lastPersistedRef,
      latestEditorRef,
      projectSessionRef,
      pushToast,
      refreshProjects,
      rememberOwnSignature,
      replaceProject,
      setAgentIds,
      setAgentRedoStack,
      setAgentUndoStack,
      setCurrentProjectId,
      setCurrentProjectPath,
      setPhotos,
      setPickerOpen,
      setSourceFolders,
      upsertProjectEntry,
    ]
  );

  const forceSaveOverDisk = useCallback(async (): Promise<boolean> => {
    try {
      await flushAutosave({ force: true });
      pushToast('Saved your edits over the disk version', 'success');
      return true;
    } catch {
      pushToast('Could not save project', 'error');
      return false;
    }
  }, [flushAutosave, pushToast]);

  const reloadProjectFromDisk = useCallback(async (opts?: { force?: boolean }): Promise<boolean> => {
    const id = currentProjectIdRef.current;
    if (!id) {
      pushToast('No project open to reload', 'error');
      return false;
    }
    const force = opts?.force ?? true;
    if (!force) {
      const fresh = isTauri ? await readProjectRecordApi(id).catch(() => null) : null;
      const disk = fresh?.record ?? projectsRef.current.find((e) => e.record.id === id)?.record;
      const snap = latestEditorRef.current;
      const change = disk
        ? classifyDiskChange({
            diskSignature: hashSignature(recordSignature(disk)),
            lastPersistedSignature: lastPersistedRef.current?.signature
              ? hashSignature(lastPersistedRef.current.signature)
              : null,
            localSignature: snap ? hashSignature(editorSignature(snap)) : null,
            ownSignatures: ownSignaturesRef.current.get(id) ?? [],
            lastWriter: disk.lastWriter,
          })
        : null;
      if (!disk || change?.kind === 'own') {
        pushToast('Project on disk is unchanged', 'success');
        return true;
      }
    }
    const ok = await openProject(id, { force });
    if (ok) pushToast('Reloaded project from disk', 'success');
    return ok;
  }, [currentProjectIdRef, lastPersistedRef, latestEditorRef, openProject, pushToast]);

  useEffect(() => {
    if (!isTauri) return;
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    void (async () => {
      const { listen } = await import('@tauri-apps/api/event');
      const un = await listen<{ projectId?: string; projectPath?: string }>(
        'project-changed-on-disk',
        (event) => {
          const { projectId, projectPath } = event.payload ?? {};
          const id = currentProjectIdRef.current;
          const matches =
            (projectId && id === projectId) ||
            (projectPath && currentProjectPathRef.current === projectPath);
          if (!matches || !id) return;
          logEvent('info', 'persistence.ipc_event', 'project-changed-on-disk received', {
            projectId: projectId ?? null,
            projectPath: projectPath ?? null,
            currentId: id,
          });
          const prevSig = lastPersistedRef.current?.signature;
          void openProject(id).then((ok) => {
            if (ok && lastPersistedRef.current?.signature !== prevSig) {
              pushToast('Reloaded agent project changes', 'success');
            }
          });
        }
      );
      if (cancelled) un();
      else unlisten = un;
    })();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [currentProjectIdRef, currentProjectPathRef, lastPersistedRef, openProject, pushToast]);

  // Flush pending autosave when closing the window so edits inside the 800ms debounce are never lost.
  useEffect(() => {
    const hasPendingUnsaved = () => {
      if (flushLockRef.current !== null) return true;
      if (!bootDoneRef.current || suppressAutosaveRef.current) return false;
      const snap = latestEditorRef.current;
      if (!snap) return false;
      const currentId = currentProjectIdRef.current;
      if (!currentId && snap.historyPast === 0 && snap.pages.length <= 1) return false;
      const sig = editorSignature({ ...snap, title: normalizeProjectTitle(snap.title) });
      return (
        lastPersistedRef.current?.signature !== sig ||
        (currentId !== null && lastPersistedRef.current.projectId !== currentId)
      );
    };

    if (!isTauri) {
      const onUnload = () => {
        if (hasPendingUnsaved()) {
          void flushAutosave().catch(() => {});
        }
      };
      window.addEventListener('beforeunload', onUnload);
      return () => window.removeEventListener('beforeunload', onUnload);
    }

    let unlisten: (() => void) | null = null;
    let cancelled = false;
    void (async () => {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const win = getCurrentWindow();
      const un = await win.onCloseRequested(async (event) => {
        if (closingRef.current) return;
        if (!hasPendingUnsaved()) return;
        event.preventDefault();
        closingRef.current = true;
        try {
          await flushAutosave();
          await win.destroy();
        } catch (err) {
          closingRef.current = false;
          const msg = err instanceof Error ? err.message : 'Failed to save current project';
          const isConflict = /changed on disk/i.test(msg);
          setBlockedAction({
            kind: 'close',
            reason: isConflict ? 'conflict' : 'error',
            message: msg,
          });
        }
      });
      if (cancelled) un();
      else unlisten = un;
    })();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [currentProjectIdRef, flushAutosave, lastPersistedRef, latestEditorRef, suppressAutosaveRef]);

  const createProject = useCallback(async (): Promise<string | null> => {
    try {
      await flushAutosave();
    } catch {
      pushToast('Could not save the current project. Not switching', 'error');
      return null;
    }
    const title = 'Untitled project';
    const page: CollagePage = {
      id: createPageId(),
      name: 'Page 1',
      document: { ...createInitialDocument(), title },
      pageSetupOverride: null,
    };
    const nextPhotos: PhotoItem[] = [];
    const nextFolders: Array<{ path: string; recursive: boolean }> = [];
    const now = new Date().toISOString();
    const record: StoredProjectRecord = {
      id: createProjectId(),
      title,
      createdAt: now,
      modifiedAt: now,
      lastWriter: 'gui',
      state: {
        pages: [page],
        activePageId: page.id,
        pageSetup: page.document.canvas,
        photos: nextPhotos,
        sourceFolders: nextFolders,
      },
    };
    try {
      await writeProjectRecordApi(record);
    } catch {
      pushToast('Could not create project', 'error');
      return null;
    }
    abortActiveScan();
    projectSessionRef.current++;
    replaceProject([page], page.id);
    setPhotos([]);
    setAgentIds({});
    setAgentUndoStack([]);
    setAgentRedoStack([]);
    editSeqRef.current = 0;
    setSourceFolders([]);
    setCurrentProjectPath(null);
    setCurrentProjectId(record.id);
    externalWarnedRef.current = '';
    setDiskConflict(null);
    setSaveError(null);
    latestEditorRef.current = {
      pages: [page],
      activePageId: page.id,
      pageSetup: page.document.canvas,
      photos: nextPhotos,
      sourceFolders: nextFolders,
      agentIds: {},
      title,
      historyPast: 0,
    };
    const sig = editorSignature({
      pages: [page],
      activePageId: page.id,
      pageSetup: page.document.canvas,
      photos: nextPhotos,
      sourceFolders: nextFolders,
      agentIds: {},
      title,
    });
    rememberOwnSignature(record.id, sig);
    lastPersistedRef.current = { projectId: record.id, signature: sig };
    upsertProjectEntry(record);
    setPickerOpen(false);
    return record.id;
  }, [
    abortActiveScan,
    editSeqRef,
    flushAutosave,
    lastPersistedRef,
    latestEditorRef,
    projectSessionRef,
    pushToast,
    rememberOwnSignature,
    replaceProject,
    setAgentIds,
    setAgentRedoStack,
    setAgentUndoStack,
    setCurrentProjectId,
    setCurrentProjectPath,
    setPhotos,
    setPickerOpen,
    setSourceFolders,
    upsertProjectEntry,
  ]);

  const createExampleProject = useCallback(async (): Promise<string | null> => {
    try {
      await flushAutosave();
    } catch {
      pushToast('Could not save the current project. Not switching', 'error');
      return null;
    }
    setLoadingLibrary(true);
    try {
      const res = await loadSamplePhotosApi();
      const title = 'Alpine & Coast (Example)';
      const baseDoc = { ...createInitialDocument(), title };
      const byHint = (sub: string) => res.photos.find((p) => p.filename.includes(sub));
      const seeded = [
        byHint('zermatt'),
        byHint('coast_cliff'),
        byHint('alpine_lake'),
        byHint('alpine_chalet'),
      ];
      const docWithSamples: CollageDocument = {
        ...baseDoc,
        frames: baseDoc.frames.map((f, idx) => {
          const p = seeded[idx];
          return p ? { ...f, image: createDefaultFrameImage(p.id, defaultCoverLock) } : f;
        }),
      };
      const page: CollagePage = {
        id: createPageId(),
        name: 'Page 1',
        document: docWithSamples,
        pageSetupOverride: null,
      };
      const nextFolders = res.folder ? [{ path: res.folder, recursive: res.recursive }] : [];
      const now = new Date().toISOString();
      const record: StoredProjectRecord = {
        id: createProjectId(),
        title,
        createdAt: now,
        modifiedAt: now,
        lastWriter: 'gui',
        state: {
          pages: [page],
          activePageId: page.id,
          pageSetup: page.document.canvas,
          photos: res.photos,
          sourceFolders: nextFolders,
        },
      };
      await writeProjectRecordApi(record);
      abortActiveScan();
      projectSessionRef.current++;
      replaceProject([page], page.id);
      setPhotos(res.photos);
      setAgentIds({});
      setAgentUndoStack([]);
      setAgentRedoStack([]);
      editSeqRef.current = 0;
      setSourceFolders(nextFolders);
      setCurrentProjectPath(null);
      setCurrentProjectId(record.id);
      externalWarnedRef.current = '';
      setDiskConflict(null);
      setSaveError(null);
      latestEditorRef.current = {
        pages: [page],
        activePageId: page.id,
        pageSetup: page.document.canvas,
        photos: res.photos,
        sourceFolders: nextFolders,
        agentIds: {},
        title,
        historyPast: 0,
      };
      const sig = editorSignature({
        pages: [page],
        activePageId: page.id,
        pageSetup: page.document.canvas,
        photos: res.photos,
        sourceFolders: nextFolders,
        agentIds: {},
        title,
      });
      rememberOwnSignature(record.id, sig);
      lastPersistedRef.current = { projectId: record.id, signature: sig };
      upsertProjectEntry(record);
      setPickerOpen(false);
      return record.id;
    } catch {
      pushToast('Could not load example project', 'error');
      return null;
    } finally {
      setLoadingLibrary(false);
    }
  }, [
    abortActiveScan,
    defaultCoverLock,
    editSeqRef,
    flushAutosave,
    lastPersistedRef,
    latestEditorRef,
    projectSessionRef,
    pushToast,
    rememberOwnSignature,
    replaceProject,
    setAgentIds,
    setAgentRedoStack,
    setAgentUndoStack,
    setCurrentProjectId,
    setCurrentProjectPath,
    setLoadingLibrary,
    setPhotos,
    setPickerOpen,
    setSourceFolders,
    upsertProjectEntry,
  ]);

  const duplicateProject = useCallback(
    async (id: string): Promise<string | null> => {
      if (id === currentProjectIdRef.current) {
        try {
          await flushAutosave();
        } catch {
          pushToast('Could not save the current project before duplicating', 'error');
          return null;
        }
      }
      const entry = projectsRef.current.find((e) => e.record.id === id);
      if (!entry) {
        pushToast('Project not found', 'error');
        return null;
      }
      const copy = JSON.parse(JSON.stringify(entry.record)) as StoredProjectRecord;
      const now = new Date().toISOString();
      copy.id = createProjectId();
      copy.title = `${entry.record.title.trim() || 'Untitled project'} copy`;
      copy.createdAt = now;
      copy.modifiedAt = now;
      copy.lastWriter = 'gui';
      copy.state.pages = withProjectTitle(copy.state.pages ?? [], copy.title);
      try {
        await writeProjectRecordApi(copy);
      } catch {
        pushToast('Could not duplicate project', 'error');
        return null;
      }
      upsertProjectEntry(copy);
      pushToast('Project duplicated', 'success');
      return copy.id;
    },
    [currentProjectIdRef, flushAutosave, pushToast, upsertProjectEntry]
  );

  const deleteProject = useCallback(
    async (id: string): Promise<boolean> => {
      const entry = projectsRef.current.find((e) => e.record.id === id);
      if (!entry) return false;
      if (id === currentProjectIdRef.current) {
        try {
          await flushAutosave();
        } catch {
          // deleting anyway
        }
      }
      try {
        await deleteProjectRecordApi(id);
      } catch {
        pushToast('Could not delete project', 'error');
        return false;
      }
      const remaining = projectsRef.current.filter((e) => e.record.id !== id);
      setProjectEntries(remaining);
      if (id === currentProjectIdRef.current) {
        projectSessionRef.current++;
        setCurrentProjectId(null);
        lastPersistedRef.current = null;
        if (remaining.length > 0) {
          suppressAutosaveRef.current = true;
          setPickerOpen(true);
        } else {
          replaceProject([{ id: createPageId(), name: 'Page 1', document: createInitialDocument() }]);
          suppressAutosaveRef.current = true;
          setPhotos([]);
          setSourceFolders([]);
          setCurrentProjectPath(null);
          setPickerOpen(true);
        }
      }
      pushToast(`Deleted "${entry.record.title || 'Untitled project'}"`, 'success');
      return true;
    },
    [
      currentProjectIdRef,
      flushAutosave,
      lastPersistedRef,
      projectSessionRef,
      pushToast,
      replaceProject,
      setCurrentProjectId,
      setCurrentProjectPath,
      setPhotos,
      setPickerOpen,
      setProjectEntries,
      setSourceFolders,
      suppressAutosaveRef,
    ]
  );

  const renameProject = useCallback(
    async (id: string, rawTitle: string): Promise<boolean> => {
      const title = rawTitle.trim();
      if (!title) return false;
      const entry = projectsRef.current.find((e) => e.record.id === id);
      if (!entry) return false;
      const now = new Date().toISOString();
      let record: StoredProjectRecord;
      if (id === currentProjectIdRef.current && latestEditorRef.current) {
        try {
          await flushAutosave();
        } catch {
          // rename write below may still succeed
        }
        const snap = latestEditorRef.current;
        const nextPages = withProjectTitle(snap.pages, title);
        record = {
          ...entry.record,
          title,
          modifiedAt: now,
          lastWriter: 'gui',
          state: {
            pages: nextPages,
            activePageId: snap.activePageId,
            pageSetup: snap.pageSetup,
            photos: snap.photos,
            sourceFolders: snap.sourceFolders,
            agentIds: snap.agentIds,
          },
        };
        try {
          await writeProjectRecordApi(record);
        } catch {
          pushToast('Could not rename project', 'error');
          return false;
        }
        applyProjectTx('Rename project', {
          pages: nextPages,
          history: pushHistory(history, { ...history.present, title }, 'Rename project'),
        });
        lastPersistedRef.current = {
          projectId: id,
          signature: editorSignature({ ...snap, pages: nextPages, title }),
        };
        rememberOwnSignature(id, lastPersistedRef.current.signature);
      } else {
        record = {
          ...entry.record,
          title,
          modifiedAt: now,
          lastWriter: 'gui',
          state: {
            ...entry.record.state,
            pages: withProjectTitle(entry.record.state.pages ?? [], title),
          },
        };
        try {
          await writeProjectRecordApi(record);
        } catch {
          pushToast('Could not rename project', 'error');
          return false;
        }
      }
      upsertProjectEntry(record);
      return true;
    },
    [
      applyProjectTx,
      currentProjectIdRef,
      flushAutosave,
      history,
      lastPersistedRef,
      latestEditorRef,
      pushToast,
      rememberOwnSignature,
      upsertProjectEntry,
    ]
  );

  const exportProjectBundle = useCallback(
    async (id?: string, options?: ProjectExportOptions): Promise<boolean> => {
      let record: StoredProjectRecord | undefined;
      if (id && id !== currentProjectIdRef.current) {
        record = projectsRef.current.find((e) => e.record.id === id)?.record;
        if (!record) {
          pushToast('Project not found', 'error');
          return false;
        }
      } else {
        try {
          await flushAutosave();
        } catch {
          pushToast('Could not save the current project before exporting', 'error');
          return false;
        }
        const currentId = currentProjectIdRef.current;
        record = currentId ? projectsRef.current.find((e) => e.record.id === currentId)?.record : undefined;
        if (!record) {
          const snap = latestEditorRef.current;
          if (!snap) return false;
          const now = new Date().toISOString();
          record = {
            id: createProjectId(),
            title: snap.title.trim() ? snap.title : 'Untitled project',
            createdAt: now,
            modifiedAt: now,
            lastWriter: 'gui',
            state: {
              pages: snap.pages,
              activePageId: snap.activePageId,
              pageSetup: snap.pageSetup,
              photos: snap.photos,
              sourceFolders: snap.sourceFolders,
              agentIds: snap.agentIds,
            },
          };
        }
      }
      try {
        const res = await exportProjectBundleApi(record, options);
        if (res.blob) {
          const url = URL.createObjectURL(res.blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = res.filename || `${record.title || 'folio-project'}.folio.zip`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          window.setTimeout(() => URL.revokeObjectURL(url), 4000);
        }
        pushToast(
          res.savedPath
            ? `${options?.projectFileOnly ? 'Project file' : 'Bundle'} saved to ${res.savedPath}`
            : 'Project exported',
          'success'
        );
        if (res.skippedCount && res.skippedCount > 0) {
          pushToast(
            `${res.skippedCount} photo file(s) were missing and not included in the bundle`,
            'error'
          );
        }
        return true;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Export failed';
        if (!/cancel/i.test(message)) pushToast(message, 'error');
        return false;
      }
    },
    [currentProjectIdRef, flushAutosave, latestEditorRef, pushToast]
  );

  const importProject = useCallback(async (): Promise<string | null> => {
    let record: StoredProjectRecord | null;
    try {
      record = await importProjectApi();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Import failed', 'error');
      return null;
    }
    if (!record) return null;
    if (projectsRef.current.some((e) => e.record.id === record!.id)) {
      record = { ...record, id: createProjectId() };
    }
    try {
      await writeProjectRecordApi(record);
    } catch {
      pushToast('Could not store the imported project', 'error');
      return null;
    }
    upsertProjectEntry(record);
    pushToast(`Imported "${record.title || 'Untitled project'}"`, 'success');
    await openProject(record.id);
    return record.id;
  }, [openProject, pushToast, upsertProjectEntry]);

  // Boot: list stored projects, migrate legacy autosave, or seed example project.
  useEffect(() => {
    if (bootPromiseRef.current) return;
    bootPromiseRef.current = (async () => {
      const legacy = await readLegacyAutosave();
      let entries: ProjectListEntry[] | null = null;
      try {
        const res = await listProjectRecordsWithWarningsApi();
        entries = res.entries;
        setCorruptProjects(res.warnings);
      } catch {
        entries = null;
      }

      if (entries && entries.length > 0) {
        setProjectEntries(entries);
        if (legacy) clearAutosave();
        suppressAutosaveRef.current = true;
        bootDoneRef.current = true;
        setProjectsLoading(false);
        setPickerOpen(true);
        return;
      }

      if (entries && legacy) {
        const activeDoc =
          legacy.pages.find((pg) => pg.id === legacy.activePageId)?.document ??
          legacy.pages[0]?.document;
        const title = activeDoc?.title.trim() ? activeDoc.title : 'Recovered project';
        const stamp =
          legacy.savedAt && !Number.isNaN(Date.parse(legacy.savedAt))
            ? legacy.savedAt
            : new Date().toISOString();
        const record: StoredProjectRecord = {
          id: createProjectId(),
          title,
          createdAt: stamp,
          modifiedAt: stamp,
          state: {
            pages: withProjectTitle(legacy.pages, title),
            activePageId: legacy.activePageId,
            pageSetup: legacy.pageSetup,
            photos: legacy.photos ?? [],
            sourceFolders: legacy.sourceFolders ?? [],
          },
        };
        try {
          await writeProjectRecordApi(record);
          clearAutosave();
          setProjectEntries([{ record, bytes: estimateRecordBytes(record) }]);
          suppressAutosaveRef.current = true;
          bootDoneRef.current = true;
          setProjectsLoading(false);
          setPickerOpen(true);
          pushToast('Recovered your previous autosave as a project', 'success');
          return;
        } catch {
          // fall through to restoring autosave straight into editor
        }
      }

      if (legacy) {
        legacyAutosavePendingRef.current = true;
        let ensuredPhotos = legacy.photos ?? [];
        try {
          ensuredPhotos = await ensurePhotoCacheApi(ensuredPhotos, legacy.sourceFolders ?? []);
        } catch {
          // keep stored photo metadata
        }
        replaceProject(legacy.pages, legacy.activePageId, legacy.pageSetup);
        setPhotos(ensuredPhotos);
        setSourceFolders(legacy.sourceFolders ?? []);
        setCurrentProjectPath(legacy.currentProjectPath ?? null);
        bootDoneRef.current = true;
        setProjectsLoading(false);
        pushToast('Recovered autosave (project storage unavailable)', 'warn');
        return;
      }

      suppressAutosaveRef.current = false;
      bootDoneRef.current = true;
      setProjectsLoading(false);
      if (entries) {
        const exampleId = await createExampleProject();
        if (!exampleId) void loadInitialSampleLibrary();
      } else {
        void loadInitialSampleLibrary();
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const resolveBlockedAction = useCallback(
    async (choice: 'stay' | 'overwrite' | 'reload' | 'discard'): Promise<void> => {
      const pending = blockedAction;
      setBlockedAction(null);
      if (!pending || choice === 'stay') return;

      if (choice === 'reload') {
        await reloadProjectFromDisk({ force: true });
        return;
      }

      if (choice === 'overwrite') {
        const ok = await forceSaveOverDisk();
        if (!ok) return;
        if (pending.kind === 'switch' && pending.targetProjectId) {
          await openProject(pending.targetProjectId, { skipFlush: true });
        } else if (pending.kind === 'close' && isTauri) {
          const { getCurrentWindow } = await import('@tauri-apps/api/window');
          closingRef.current = true;
          await getCurrentWindow().destroy();
        }
        return;
      }

      if (choice === 'discard') {
        setDiskConflict(null);
        setSaveError(null);
        if (pending.kind === 'switch' && pending.targetProjectId) {
          await openProject(pending.targetProjectId, { skipFlush: true });
        } else if (pending.kind === 'close' && isTauri) {
          const { getCurrentWindow } = await import('@tauri-apps/api/window');
          closingRef.current = true;
          await getCurrentWindow().destroy();
        }
      }
    },
    [blockedAction, forceSaveOverDisk, openProject, reloadProjectFromDisk]
  );

  return {
    projects,
    projectsLoading,
    corruptProjects,
    diskConflict,
    saveError,
    blockedAction,
    resolveBlockedAction,
    pickerOpen,
    openPicker,
    closePicker,
    togglePicker,
    clearAutosave,
    saveNow,
    createProject,
    createExampleProject,
    openProject,
    duplicateProject,
    deleteProject,
    renameProject,
    exportProjectBundle,
    forceSaveOverDisk,
    reloadProjectFromDisk,
    importProject,
  };
}
