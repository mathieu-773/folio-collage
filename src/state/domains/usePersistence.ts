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
  writeProjectRecordApi,
  type CorruptProjectFile,
  type ProjectExportOptions,
  type StoredProjectRecord,
} from '../../api/client';
import { pushHistory, type HistoryState } from '../history';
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
  const [pickerOpen, setPickerOpenRaw] = useState(false);

  const projectsRef = useRef<ProjectListEntry[]>([]);
  const pickerOpenRef = useRef(false);
  const bootDoneRef = useRef(false);
  const bootPromiseRef = useRef<Promise<void> | null>(null);
  const legacyAutosavePendingRef = useRef(false);
  const flushInFlightRef = useRef<Promise<void> | null>(null);
  const ownSignaturesRef = useRef<Map<string, string[]>>(new Map());
  const externalWarnedRef = useRef<string>('');

  const rememberOwnSignature = useCallback((projectId: string, signature: string) => {
    const ring = ownSignaturesRef.current.get(projectId) ?? [];
    if (!ring.includes(signature)) {
      ownSignaturesRef.current.set(projectId, [...ring.slice(-7), signature]);
    }
  }, []);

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

  const flushAutosave = useCallback(async (): Promise<void> => {
    while (flushInFlightRef.current) {
      try {
        await flushInFlightRef.current;
      } catch {
        // previous write failed; fall through and retry with latest state
      }
    }
    if (!bootDoneRef.current || suppressAutosaveRef.current) return;
    const snap = latestEditorRef.current;
    if (!snap) return;
    const currentId = currentProjectIdRef.current;
    if (!currentId && snap.historyPast === 0 && snap.pages.length <= 1) return;
    const title = normalizeProjectTitle(snap.title);
    const signature = editorSignature({ ...snap, title });
    if (
      lastPersistedRef.current?.signature === signature &&
      (currentId === null || lastPersistedRef.current.projectId === currentId)
    ) {
      return;
    }
    if (currentId && isTauri) {
      const diskEntry = await readProjectRecordApi(currentId).catch(() => null);
      const disk = diskEntry?.record;
      if (disk) {
        const change = classifyDiskChange({
          diskSignature: recordSignature(disk),
          lastPersistedSignature: lastPersistedRef.current?.signature ?? null,
          localSignature: signature,
          ownSignatures: ownSignaturesRef.current.get(currentId) ?? [],
          lastWriter: disk.lastWriter,
        });
        if (change.kind === 'external') {
          if (externalWarnedRef.current !== disk.modifiedAt) {
            externalWarnedRef.current = disk.modifiedAt;
            pushToast(
              `${diskChangeLabel(change.writer)}; not overwriting it. Reload Project From Disk (Ctrl+Shift+P) to take the disk version.`,
              'error'
            );
          }
          throw new Error('Project changed on disk; autosave blocked to avoid overwriting it');
        }
      }
    }
    const existing = currentId
      ? projectsRef.current.find((e) => e.record.id === currentId)?.record
      : undefined;
    const now = new Date().toISOString();
    const record: StoredProjectRecord = {
      id: existing?.id ?? createProjectId(),
      title,
      createdAt: existing?.createdAt ?? now,
      modifiedAt: now,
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
    lastPersistedRef.current = { projectId: record.id, signature };
    rememberOwnSignature(record.id, signature);
    const writePromise = writeProjectRecordApi(record);
    flushInFlightRef.current = writePromise;
    try {
      await writePromise;
    } catch (err) {
      if (lastPersistedRef.current?.signature === signature) {
        lastPersistedRef.current = prevPersisted;
      }
      throw err;
    } finally {
      if (flushInFlightRef.current === writePromise) flushInFlightRef.current = null;
    }
    pendingWriterRef.current = null;
    upsertProjectEntry(record);
    if (legacyAutosavePendingRef.current) clearAutosave();
    if (!existing && currentProjectIdRef.current === null && projectSessionRef.current === session) {
      setCurrentProjectId(record.id);
    }
  }, [
    clearAutosave,
    currentProjectIdRef,
    lastPersistedRef,
    latestEditorRef,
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
        // best-effort; signature was rolled back, next change retries
      });
    }, 800);
    return () => window.clearTimeout(t);
  }, [pagesWithActive, activePageId, projectPageSetup, photos, sourceFolders, currentProjectId, flushAutosave, suppressAutosaveRef]);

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
    setPickerOpen(true);
    void (async () => {
      try {
        await flushAutosave();
      } catch {
        // list still shows last persisted state
      }
      await refreshProjects();
    })();
  }, [flushAutosave, refreshProjects, setPickerOpen]);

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
    async (id: string): Promise<boolean> => {
      let skipFlush = false;
      if (id === currentProjectIdRef.current) {
        await refreshProjects();
        const disk = projectsRef.current.find((e) => e.record.id === id)?.record;
        const snap = latestEditorRef.current;
        const change = disk
          ? classifyDiskChange({
              diskSignature: recordSignature(disk),
              lastPersistedSignature: lastPersistedRef.current?.signature ?? null,
              localSignature: snap ? editorSignature(snap) : null,
              ownSignatures: ownSignaturesRef.current.get(id) ?? [],
              lastWriter: disk.lastWriter,
            })
          : null;
        if (!disk || change?.kind === 'own') {
          setPickerOpen(false);
          return true;
        }
        if (change?.kind === 'external' && change.dirty) {
          pushToast(`${diskChangeLabel(change.writer)}, but you have unsaved edits here. Not reloading.`, 'error');
          setPickerOpen(false);
          return false;
        }
        skipFlush = true;
      }
      let entry = projectsRef.current.find((e) => e.record.id === id);
      if (!entry) {
        await refreshProjects();
        entry = projectsRef.current.find((e) => e.record.id === id);
      }
      if (!entry) {
        pushToast('Project not found', 'error');
        return false;
      }
      if (!skipFlush) {
        try {
          await flushAutosave();
        } catch {
          pushToast('Could not save the current project. Not switching', 'error');
          return false;
        }
      }
      const record = projectsRef.current.find((e) => e.record.id === id)?.record ?? entry.record;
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
      abortActiveScan();
      projectSessionRef.current++;
      replaceProject(nextPages, nextActiveId, record.state.pageSetup);
      setPhotos(storedPhotos);
      setAgentIds(record.state.agentIds ?? {});
      setAgentUndoStack([]);
      setAgentRedoStack([]);
      editSeqRef.current = 0;
      setSourceFolders(nextFolders);
      setCurrentProjectPath(null);
      setCurrentProjectId(id);
      rememberOwnSignature(id, recordSignature(record));
      const normalized = normalizeProjectSetup(nextPages, record.state.pageSetup);
      lastPersistedRef.current = {
        projectId: id,
        signature: editorSignature({
          pages: normalized.pages,
          activePageId: nextActiveId,
          pageSetup: normalized.projectSetup,
          photos: storedPhotos,
          sourceFolders: nextFolders,
          agentIds: record.state.agentIds ?? {},
          title,
        }),
      };
      setPickerOpen(false);
      const session = projectSessionRef.current;
      void ensurePhotoCacheApi(storedPhotos, nextFolders)
        .then((ensured) => {
          if (projectSessionRef.current !== session || currentProjectIdRef.current !== id) return;
          setPhotos((prev) => {
            const byId = new Map(ensured.map((ph) => [ph.id, ph]));
            return prev.map((ph) => byId.get(ph.id) ?? ph);
          });
        })
        .catch(() => {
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
    ]
  );

  const reloadProjectFromDisk = useCallback(async (): Promise<boolean> => {
    const id = currentProjectIdRef.current;
    if (!id) {
      pushToast('No project open to reload', 'error');
      return false;
    }
    await refreshProjects();
    const disk = projectsRef.current.find((e) => e.record.id === id)?.record;
    const snap = latestEditorRef.current;
    const change = disk
      ? classifyDiskChange({
          diskSignature: recordSignature(disk),
          lastPersistedSignature: lastPersistedRef.current?.signature ?? null,
          localSignature: snap ? editorSignature(snap) : null,
          ownSignatures: ownSignaturesRef.current.get(id) ?? [],
          lastWriter: disk.lastWriter,
        })
      : null;
    if (!disk || change?.kind === 'own') {
      pushToast('Project on disk is unchanged', 'success');
      return true;
    }
    const ok = await openProject(id);
    if (ok) pushToast('Reloaded project from disk', 'success');
    return ok;
  }, [currentProjectIdRef, lastPersistedRef, latestEditorRef, openProject, pushToast, refreshProjects]);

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
    lastPersistedRef.current = {
      projectId: record.id,
      signature: editorSignature({
        pages: [page],
        activePageId: page.id,
        pageSetup: page.document.canvas,
        photos: nextPhotos,
        sourceFolders: nextFolders,
        agentIds: {},
        title,
      }),
    };
    upsertProjectEntry(record);
    setPickerOpen(false);
    return record.id;
  }, [
    abortActiveScan,
    editSeqRef,
    flushAutosave,
    lastPersistedRef,
    projectSessionRef,
    pushToast,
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
      lastPersistedRef.current = {
        projectId: record.id,
        signature: editorSignature({
          pages: [page],
          activePageId: page.id,
          pageSetup: page.document.canvas,
          photos: res.photos,
          sourceFolders: nextFolders,
          agentIds: {},
          title,
        }),
      };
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
    projectSessionRef,
    pushToast,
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

  return {
    projects,
    projectsLoading,
    corruptProjects,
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
    reloadProjectFromDisk,
    importProject,
  };
}
