import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  clampFrameImage,
  createDefaultFrameImage,
  flipFrameOrientation,
  resizeFrameToAspect,
  stepRotation90,
} from '@shared/geometry';
import {
  generateBspLayout,
  generateHarmoniousRatioLayout,
  generateSmartPhotoLayout,
  photosToSmartSpecs,
} from '@shared/layouts';
import {
  DEFAULT_CANVAS,
  RATIO_COMBO_PRESETS,
  flipAspectPreset,
  getAspectRatioValue,
} from '@shared/presets';
import {
  LAYOUT_TEMPLATES,
  applyLayoutPreservingPhotos,
  buildTemplateSlots,
  createFrameId,
  slotsToFrames,
} from '@shared/templates';
import type {
  AppSettings,
  AspectPresetId,
  CanvasConfig,
  CollageDocument,
  CollagePage,
  Frame,
  MediaFilterState,
  PhotoItem,
  SnapGuide,
} from '@shared/types';
import { autosaveClearApi, autosaveReadApi, autosaveWriteApi, isTauri, loadSamplePhotosApi, openProjectApi } from '../api/client';
import {
  beginTransaction as histBegin,
  commitTransaction as histCommit,
  cancelTransaction as histCancel,
  createHistoryState,
  pushHistory,
  redoHistory,
  undoHistory,
  updateDraft as histUpdateDraft,
  type HistoryState,
} from './history';

const SETTINGS_KEY = 'folio.settings.v1';
const FILTERS_KEY = 'folio.filters.v1';
const UI_KEY = 'folio.ui.v1';
const AUTOSAVE_KEY = 'folio.autosave.v1';

export interface AutosaveState {
  savedAt: string;
  pages: CollagePage[];
  activePageId: string;
  photos: PhotoItem[];
  sourceFolders: Array<{ path: string; recursive: boolean }>;
  currentProjectPath: string | null;
}

function readAutosave(): AutosaveState | null {
  try {
    const raw = localStorage.getItem(AUTOSAVE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AutosaveState;
    return parsed.pages?.length ? parsed : null;
  } catch {
    return null;
  }
}

let pageSeq = 1;
function createPageId(): string {
  return `page-${Date.now().toString(36)}-${pageSeq++}`;
}

export const DEFAULT_SETTINGS: AppSettings = {
  showDpiWarnings: true,
  dpiWarnThreshold: 150,
  dpiInfoThreshold: 200,
  snapEnabled: true,
  snapThresholdPx: 7,
  defaultCoverLock: true,
  units: 'mm',
  theme: 'dark',
  showRuleOfThirds: true,
};

export const DEFAULT_FILTERS: MediaFilterState = {
  search: '',
  groupBy: 'month',
  sortBy: 'rating-desc',
  hideUsed: false,
  usageFilter: 'all',
  orientation: 'all',
  minRating: 0,
  year: 'all',
  month: 'all',
  aspect: 'all',
  dateFrom: '',
  dateTo: '',
};

export interface UiPersistedState {
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  trayWidth: number;
  filterDrawerOpen: boolean;
  autoMatchOrientation: boolean;
  autoAdaptTemplates: boolean;
  disclosures: Record<string, boolean>;
}

const DEFAULT_UI: UiPersistedState = {
  leftCollapsed: false,
  rightCollapsed: false,
  trayWidth: 300,
  filterDrawerOpen: false,
  autoMatchOrientation: true,
  autoAdaptTemplates: true,
  disclosures: {
    canvasTemplates: true,
    canvasGenerator: false,
    canvasLayers: false,
    framePosition: false,
    frameAdvancedImage: false,
  },
};

export type ModalKind = null | 'folder' | 'export' | 'settings' | 'shortcuts' | 'relink' | 'project-save' | 'project-open';

export type ContextMenuState =
  | null
  | { kind: 'frame'; x: number; y: number; frameId: string }
  | { kind: 'canvas'; x: number; y: number; normX: number; normY: number }
  | { kind: 'photo'; x: number; y: number; photoId: string };

export interface ToastItem {
  id: number;
  message: string;
  tone: 'info' | 'success' | 'warn' | 'error';
}

function readStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return { ...fallback, ...JSON.parse(raw) };
  } catch {
    return fallback;
  }
}

function createInitialDocument(): CollageDocument {
  const tpl = LAYOUT_TEMPLATES.find((t) => t.id === 'feature-side-3') ?? LAYOUT_TEMPLATES[0];
  return {
    version: 1,
    title: 'Alpine & Coast 2026',
    canvas: { ...DEFAULT_CANVAS },
    frames: slotsToFrames(tpl.build(DEFAULT_CANVAS)),
    activeTemplateId: tpl.id,
    layoutSeed: 42,
    ratioComboId: RATIO_COMBO_PRESETS[0].id,
  };
}

interface CollageContextValue {
  // Document & history
  doc: CollageDocument;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  commitDoc: (updater: (prev: CollageDocument) => CollageDocument, label: string, coalesceKey?: string) => void;
  beginTx: (label: string) => void;
  draftDoc: (updater: (prev: CollageDocument) => CollageDocument) => void;
  commitTx: (label?: string) => void;
  cancelTx: () => void;
  undo: () => void;
  redo: () => void;
  replaceDocument: (next: CollageDocument) => void;
  pages: CollagePage[];
  activePageId: string;
  switchPage: (pageId: string) => void;
  addPage: () => void;
  duplicatePage: (pageId: string) => void;
  deletePage: (pageId: string) => void;
  renamePage: (pageId: string, name: string) => void;
  movePage: (pageId: string, dir: -1 | 1) => void;
  reorderPage: (pageId: string, toIndex: number) => void;
  togglePageLock: (pageId: string) => void;
  activePageLocked: boolean;
  replaceProject: (pages: CollagePage[], activePageId?: string) => void;
  recovery: AutosaveState | null;
  restoreRecovery: () => Promise<void>;
  discardRecovery: () => void;
  clearAutosave: () => void;

  // Media library
  photos: PhotoItem[];
  photosById: Record<string, PhotoItem>;
  usageCounts: Record<string, number>;
  sourceFolders: Array<{ path: string; recursive: boolean }>;
  setLibrary: (photos: PhotoItem[], sourceFolders?: Array<{ path: string; recursive: boolean }>, append?: boolean) => void;
  updatePhotoItem: (photo: PhotoItem) => void;
  missingPhotos: PhotoItem[];
  loadingLibrary: boolean;
  setLoadingLibrary: (v: boolean) => void;

  // Selection & editing modes
  selectedFrameId: string | null;
  setSelectedFrameId: (id: string | null) => void;
  selectedFrame: Frame | null;
  editingFrameId: string | null;
  enterImageEdit: (frameId: string) => void;
  exitImageEdit: () => void;
  swapSourceFrameId: string | null;
  startSwapMode: (frameId: string) => void;
  cancelSwapMode: () => void;
  swapFrames: (idA: string, idB: string) => void;
  inspectorTab: 'canvas' | 'frame';
  setInspectorTab: (tab: 'canvas' | 'frame') => void;

  // Viewport & Guides
  canvasZoom: number;
  setCanvasZoom: React.Dispatch<React.SetStateAction<number>>;
  canvasPan: { x: number; y: number };
  setCanvasPan: React.Dispatch<React.SetStateAction<{ x: number; y: number }>>;
  resetView: () => void;
  snapGuides: SnapGuide[];
  setSnapGuides: (g: SnapGuide[]) => void;

  // Fullscreen & UI State
  fullscreen: boolean;
  toggleFullscreen: () => void;
  ui: UiPersistedState;
  updateUi: (patch: Partial<UiPersistedState>) => void;
  toggleDisclosure: (key: string) => void;

  // Settings & Filters
  settings: AppSettings;
  updateSettings: (patch: Partial<AppSettings>) => void;
  filters: MediaFilterState;
  updateFilters: (patch: Partial<MediaFilterState>) => void;
  resetFilters: () => void;

  // High-level document actions
  updateCanvas: (patch: Partial<CanvasConfig>, label?: string, coalesceKey?: string) => void;
  applyTemplate: (templateId: string) => void;
  generateBsp: (count?: number) => void;
  shuffleHarmonious: (count?: number, allowedRatios?: number[], comboId?: string) => void;
  smartCompose: () => void;
  addEmptyFrame: (normX?: number, normY?: number) => void;
  addFrameWithPhoto: (photoId: string, normX?: number, normY?: number) => void;
  placePhotoInFrame: (frameId: string, photoId: string) => void;
  clearFrameImage: (frameId: string) => void;
  deleteFrame: (frameId: string) => void;
  toggleFrameLock: (frameId: string) => void;
  duplicateFrame: (frameId: string) => void;
  copyFrame: (frameId: string) => void;
  pasteFrame: () => void;
  cutFrame: (frameId: string) => void;
  reorderFrame: (frameId: string, op: 'front' | 'back' | 'forward' | 'backward') => void;
  setFrameAspect: (frameId: string, preset: AspectPresetId) => void;
  flipFrame: (frameId: string) => void;
  toggleMirrorPhoto: (frameId: string) => void;
  rotateFrameImage90: (frameId: string, delta: 90 | -90) => void;
  resetFrameImage: (frameId: string) => void;
  nudgeSelected: (dx: number, dy: number, fine?: boolean) => void;
  clearAllFrames: () => void;

  // Modals, Context Menus, Toasts
  activeModal: ModalKind;
  setActiveModal: (m: ModalKind) => void;
  contextMenu: ContextMenuState;
  setContextMenu: (c: ContextMenuState) => void;
  toasts: ToastItem[];
  pushToast: (message: string, tone?: ToastItem['tone']) => void;
  currentProjectPath: string | null;
  setCurrentProjectPath: (p: string | null) => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
}

const CollageContext = createContext<CollageContextValue | null>(null);

export const CollageProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [history, setHistory] = useState<HistoryState<CollageDocument>>(() =>
    createHistoryState(createInitialDocument())
  );
  const [pages, setPages] = useState<CollagePage[]>(() => [
    { id: 'page-1', name: 'Page 1', document: history.present },
  ]);
  const [activePageId, setActivePageId] = useState('page-1');
  const [recovery, setRecovery] = useState<AutosaveState | null>(() => readAutosave());
  useEffect(() => {
    if (!isTauri) return;
    void autosaveReadApi()
      .then((raw) => {
        if (!raw) return;
        const parsed = JSON.parse(raw) as AutosaveState;
        if (parsed.pages?.length) {
          recoveryPending.current = true;
          setRecovery(parsed);
        }
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const pageHistories = useRef(new Map<string, HistoryState<CollageDocument>>());
  const recoveryPending = useRef(recovery !== null);
  const [photos, setPhotos] = useState<PhotoItem[]>([]);
  const [sourceFolders, setSourceFolders] = useState<Array<{ path: string; recursive: boolean }>>([]);
  const [loadingLibrary, setLoadingLibrary] = useState(false);

  const [selectedFrameId, setSelectedFrameIdRaw] = useState<string | null>(null);
  const [editingFrameId, setEditingFrameId] = useState<string | null>(null);
  const [swapSourceFrameId, setSwapSourceFrameId] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<'canvas' | 'frame'>('canvas');

  const [canvasZoom, setCanvasZoom] = useState(1);
  const [canvasPan, setCanvasPan] = useState({ x: 0, y: 0 });
  const [snapGuides, setSnapGuides] = useState<SnapGuide[]>([]);
  const [fullscreen, setFullscreen] = useState(false);
  const [activeModal, setActiveModal] = useState<ModalKind>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState>(null);
  const [currentProjectPath, setCurrentProjectPath] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const [settings, setSettings] = useState<AppSettings>(() =>
    readStorage(SETTINGS_KEY, DEFAULT_SETTINGS)
  );
  const [filters, setFilters] = useState<MediaFilterState>(() =>
    readStorage(FILTERS_KEY, DEFAULT_FILTERS)
  );
  const [ui, setUi] = useState<UiPersistedState>(() =>
    readStorage(UI_KEY, DEFAULT_UI)
  );

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const toastSeq = useRef(1);
  const doc = history.present;

  // Apply theme attribute to document root
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', settings.theme);
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      // ignore quota
    }
  }, [settings]);

  useEffect(() => {
    try {
      localStorage.setItem(FILTERS_KEY, JSON.stringify(filters));
    } catch {
      // ignore
    }
  }, [filters]);

  useEffect(() => {
    try {
      localStorage.setItem(UI_KEY, JSON.stringify(ui));
    } catch {
      // ignore
    }
  }, [ui]);

  const pushToast = useCallback((message: string, tone: ToastItem['tone'] = 'info') => {
    const id = toastSeq.current++;
    setToasts((prev) => [...prev.slice(-1), { id, message, tone }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 2600);
  }, []);

  const photosById = useMemo(() => {
    const map: Record<string, PhotoItem> = {};
    for (const p of photos) map[p.id] = p;
    return map;
  }, [photos]);

  // Active page's live document is history.present; other pages are stored.
  const pagesWithActive = useMemo(
    () => pages.map((pg) => (pg.id === activePageId ? { ...pg, document: doc } : pg)),
    [pages, activePageId, doc]
  );

  const usageCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const pg of pagesWithActive) {
      for (const f of pg.document.frames) {
        if (f.image?.photoId) {
          counts[f.image.photoId] = (counts[f.image.photoId] || 0) + 1;
        }
      }
    }
    return counts;
  }, [pagesWithActive]);

  const missingPhotos = useMemo(
    () => photos.filter((p) => p.missing),
    [photos]
  );

  const selectedFrame = useMemo(
    () => doc.frames.find((f) => f.id === selectedFrameId) ?? null,
    [doc.frames, selectedFrameId]
  );

  // Sync inspector tab naturally on selection
  const setSelectedFrameId = useCallback((id: string | null) => {
    setSelectedFrameIdRaw(id);
    if (id === null) {
      setEditingFrameId(null);
      setInspectorTab('canvas');
    } else {
      setInspectorTab('frame');
      setEditingFrameId((prev) => (prev === id ? prev : null));
    }
  }, []);

  const loadInitialSampleLibrary = useCallback(
    async (isCancelled?: () => boolean) => {
      setLoadingLibrary(true);
      try {
        const res = await loadSamplePhotosApi();
        if (isCancelled?.()) return;
        setPhotos(res.photos);
        setSourceFolders([{ path: res.folder, recursive: res.recursive }]);

        // Pre-populate the initial 4-slot layout with a curated selection showcasing
        // landscape hero (5*), real HEIC portrait, lake 4*, and winter chalet 2*
        const byHint = (sub: string) => res.photos.find((p) => p.filename.includes(sub));
        const seeded = [
          byHint('zermatt'),
          byHint('coast_cliff'),
          byHint('alpine_lake'),
          byHint('alpine_chalet'),
        ];
        if (seeded.every(Boolean)) {
          setHistory((prev) => {
            const nextDoc: CollageDocument = {
              ...prev.present,
              frames: prev.present.frames.map((f, idx) => {
                const p = seeded[idx];
                return p
                  ? { ...f, image: createDefaultFrameImage(p.id, settings.defaultCoverLock) }
                  : f;
              }),
            };
            return createHistoryState(nextDoc);
          });
        }
      } catch {
        // Silent fallback if sample folder absent
      } finally {
        if (!isCancelled?.()) setLoadingLibrary(false);
      }
    },
    [settings.defaultCoverLock]
  );

  // Load curated sample library once on initial mount so the studio opens rich & ready
  useEffect(() => {
    if (recoveryPending.current) return;
    let cancelled = false;
    void loadInitialSampleLibrary(() => cancelled);
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // History primitives. A locked active page rejects all document edits.
  const activePageLocked = pages.find((pg) => pg.id === activePageId)?.locked ?? false;
  const lockedToastAt = useRef(0);
  const guardPageLocked = useCallback((): boolean => {
    if (!activePageLocked) return false;
    const now = Date.now();
    if (now - lockedToastAt.current > 1500) {
      lockedToastAt.current = now;
      pushToast('Page is locked — unlock it in the page strip to edit', 'warn');
    }
    return true;
  }, [activePageLocked, pushToast]);

  const commitDoc = useCallback(
    (updater: (prev: CollageDocument) => CollageDocument, label: string, coalesceKey?: string) => {
      if (guardPageLocked()) return;
      setHistory((prev) => pushHistory(prev, updater(prev.present), label, coalesceKey));
    },
    [guardPageLocked]
  );

  const beginTx = useCallback((label: string) => {
    if (guardPageLocked()) return;
    setHistory((prev) => histBegin(prev, label));
  }, [guardPageLocked]);

  const draftDoc = useCallback((updater: (prev: CollageDocument) => CollageDocument) => {
    if (activePageLocked) return;
    setHistory((prev) => histUpdateDraft(prev, updater(prev.present)));
  }, [activePageLocked]);

  const commitTx = useCallback((label?: string) => {
    setHistory((prev) => histCommit(prev, label));
  }, []);

  const cancelTx = useCallback(() => {
    setHistory((prev) => histCancel(prev));
  }, []);

  const undo = useCallback(() => {
    if (guardPageLocked()) return;
    setHistory((prev) => {
      const { state, undoneLabel } = undoHistory(prev);
      if (undoneLabel) pushToast(`Undo: ${undoneLabel}`);
      return state;
    });
  }, [pushToast, guardPageLocked]);

  const redo = useCallback(() => {
    if (guardPageLocked()) return;
    setHistory((prev) => {
      const { state, redoneLabel } = redoHistory(prev);
      if (redoneLabel) pushToast(`Redo: ${redoneLabel}`);
      return state;
    });
  }, [pushToast, guardPageLocked]);

  const resetSelection = useCallback(() => {
    setSelectedFrameIdRaw(null);
    setEditingFrameId(null);
    setSwapSourceFrameId(null);
    setCanvasZoom(1);
    setCanvasPan({ x: 0, y: 0 });
  }, []);

  const replaceProject = useCallback(
    (nextPages: CollagePage[], nextActiveId?: string) => {
      const list = nextPages.length
        ? nextPages
        : [{ id: createPageId(), name: 'Page 1', document: createInitialDocument() }];
      const active = list.find((pg) => pg.id === nextActiveId) ?? list[0];
      pageHistories.current.clear();
      setPages(list);
      setActivePageId(active.id);
      setHistory(createHistoryState(active.document));
      resetSelection();
    },
    [resetSelection]
  );

  const replaceDocument = useCallback(
    (next: CollageDocument) => {
      replaceProject([{ id: createPageId(), name: 'Page 1', document: next }]);
    },
    [replaceProject]
  );

  const switchPage = useCallback(
    (pageId: string) => {
      if (pageId === activePageId) return;
      const target = pagesWithActive.find((pg) => pg.id === pageId);
      if (!target) return;
      pageHistories.current.set(activePageId, history);
      setPages(pagesWithActive);
      setActivePageId(pageId);
      setHistory(pageHistories.current.get(pageId) ?? createHistoryState(target.document));
      resetSelection();
    },
    [activePageId, history, pagesWithActive, resetSelection]
  );

  const addPage = useCallback(() => {
    const id = createPageId();
    const blank: CollageDocument = {
      ...doc,
      title: doc.title,
      frames: doc.frames.map((f) => ({ ...f, id: createFrameId(), image: null, locked: false })),
    };
    pageHistories.current.set(activePageId, history);
    setPages([...pagesWithActive, { id, name: `Page ${pagesWithActive.length + 1}`, document: blank }]);
    setActivePageId(id);
    setHistory(createHistoryState(blank));
    resetSelection();
  }, [activePageId, doc, history, pagesWithActive, resetSelection]);

  const duplicatePage = useCallback(
    (pageId: string) => {
      const src = pagesWithActive.find((pg) => pg.id === pageId);
      if (!src) return;
      const id = createPageId();
      const copy: CollageDocument = JSON.parse(JSON.stringify(src.document)) as CollageDocument;
      copy.frames = copy.frames.map((f) => ({ ...f, id: createFrameId() }));
      const idx = pagesWithActive.findIndex((pg) => pg.id === pageId);
      const next = [...pagesWithActive];
      next.splice(idx + 1, 0, { id, name: `${src.name} copy`, document: copy });
      pageHistories.current.set(activePageId, history);
      setPages(next);
      setActivePageId(id);
      setHistory(createHistoryState(copy));
      resetSelection();
    },
    [activePageId, history, pagesWithActive, resetSelection]
  );

  const deletePage = useCallback(
    (pageId: string) => {
      if (pagesWithActive.length <= 1) return;
      if (pagesWithActive.find((pg) => pg.id === pageId)?.locked) {
        pushToast('Page is locked — unlock it before deleting', 'warn');
        return;
      }
      const next = pagesWithActive.filter((pg) => pg.id !== pageId);
      pageHistories.current.delete(pageId);
      setPages(next);
      if (pageId === activePageId) {
        setActivePageId(next[0].id);
        setHistory(pageHistories.current.get(next[0].id) ?? createHistoryState(next[0].document));
        resetSelection();
      }
    },
    [activePageId, pagesWithActive, resetSelection, pushToast]
  );

  const renamePage = useCallback((pageId: string, name: string) => {
    setPages((prev) => prev.map((pg) => (pg.id === pageId ? { ...pg, name } : pg)));
  }, []);

  const togglePageLock = useCallback(
    (pageId: string) => {
      const target = pagesWithActive.find((pg) => pg.id === pageId);
      setPages(pagesWithActive.map((pg) => (pg.id === pageId ? { ...pg, locked: !pg.locked } : pg)));
      pushToast(target?.locked ? 'Page unlocked' : 'Page locked — edits blocked', 'success');
    },
    [pagesWithActive, pushToast]
  );

  const movePage = useCallback(
    (pageId: string, dir: -1 | 1) => {
      const idx = pagesWithActive.findIndex((pg) => pg.id === pageId);
      const swap = idx + dir;
      if (idx < 0 || swap < 0 || swap >= pagesWithActive.length) return;
      const next = [...pagesWithActive];
      [next[idx], next[swap]] = [next[swap], next[idx]];
      setPages(next);
    },
    [pagesWithActive]
  );

  const reorderPage = useCallback(
    (pageId: string, toIndex: number) => {
      const idx = pagesWithActive.findIndex((pg) => pg.id === pageId);
      if (idx < 0) return;
      const target = Math.max(0, Math.min(pagesWithActive.length - 1, toIndex));
      if (target === idx) return;
      const next = [...pagesWithActive];
      const [moved] = next.splice(idx, 1);
      next.splice(target, 0, moved);
      setPages(next);
    },
    [pagesWithActive]
  );

  // Autosave (debounced) once the user has actually changed something.
  useEffect(() => {
    if (recoveryPending.current) return;
    if (history.past.length === 0 && pagesWithActive.length <= 1) return;
    const t = window.setTimeout(() => {
      try {
        const state: AutosaveState = {
          savedAt: new Date().toISOString(),
          pages: pagesWithActive,
          activePageId,
          photos,
          sourceFolders,
          currentProjectPath,
        };
        localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(state));
        // Desktop: also persist to a real file in the app data dir.
        void autosaveWriteApi(JSON.stringify(state)).catch(() => {});
      } catch {
        // quota — autosave is best-effort
      }
    }, 800);
    return () => window.clearTimeout(t);
  }, [pagesWithActive, activePageId, photos, sourceFolders, currentProjectPath, history.past.length]);

  const clearAutosave = useCallback(() => {
    try {
      localStorage.removeItem(AUTOSAVE_KEY);
    } catch { /* ignore */ }
    void autosaveClearApi().catch(() => {});
  }, []);

  const discardRecovery = useCallback(() => {
    clearAutosave();
    recoveryPending.current = false;
    setRecovery(null);
    void loadInitialSampleLibrary();
  }, [clearAutosave, loadInitialSampleLibrary]);

  const restoreRecovery = useCallback(async () => {
    if (!recovery) return;
    recoveryPending.current = false;
    try {
      const res = await openProjectApi({
        project: {
          version: 1,
          title: recovery.pages[0]?.document.title ?? 'Recovered',
          savedAt: recovery.savedAt,
          sourceFolders: recovery.sourceFolders,
          document: recovery.pages.find((pg) => pg.id === recovery.activePageId)?.document
            ?? recovery.pages[0].document,
          pages: recovery.pages,
          activePageId: recovery.activePageId,
          photoRefs: recovery.photos.map((ph) => ({
            id: ph.id, filename: ph.filename, relativePath: ph.relativePath,
            absolutePath: ph.absolutePath, subfolder: ph.subfolder, width: ph.width,
            height: ph.height, captureDate: ph.captureDate, dateSource: ph.dateSource,
            rating: ph.rating, format: ph.format, colorSpace: ph.colorSpace,
            hasEmbeddedProfile: ph.hasEmbeddedProfile, fileSize: ph.fileSize, hash: ph.hash,
          })),
        },
      });
      setPhotos(res.photos);
      setSourceFolders(res.sourceFolders);
      replaceProject(recovery.pages, recovery.activePageId);
      setCurrentProjectPath(recovery.currentProjectPath);
      pushToast(
        res.missingCount > 0
          ? `Recovered autosave (${res.missingCount} missing photo(s))`
          : 'Recovered autosave',
        res.missingCount > 0 ? 'warn' : 'success'
      );
    } catch {
      setPhotos(recovery.photos);
      setSourceFolders(recovery.sourceFolders);
      replaceProject(recovery.pages, recovery.activePageId);
      pushToast('Recovered autosave (photo links unverified)', 'warn');
    }
    setRecovery(null);
  }, [recovery, replaceProject, pushToast]);

  const setLibrary = useCallback(
    (nextPhotos: PhotoItem[], folders?: Array<{ path: string; recursive: boolean }>, append = false) => {
      if (append) {
        setPhotos((prev) => {
          const map = new Map(prev.map((p) => [p.id, p]));
          for (const p of nextPhotos) map.set(p.id, p);
          return Array.from(map.values());
        });
        if (folders) {
          setSourceFolders((prev) => {
            const seen = new Set(prev.map((f) => f.path));
            return [...prev, ...folders.filter((f) => !seen.has(f.path))];
          });
        }
      } else {
        setPhotos(nextPhotos);
        if (folders) setSourceFolders(folders);
      }
    },
    []
  );

  const updatePhotoItem = useCallback((updated: PhotoItem) => {
    setPhotos((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
  }, []);

  const enterImageEdit = useCallback((frameId: string) => {
    const f = doc.frames.find((x) => x.id === frameId);
    if (!f || !f.image) return;
    setSelectedFrameIdRaw(frameId);
    setEditingFrameId(frameId);
    setInspectorTab('frame');
    setSwapSourceFrameId(null);
  }, [doc.frames]);

  const exitImageEdit = useCallback(() => {
    setEditingFrameId(null);
  }, []);

  const startSwapMode = useCallback((frameId: string) => {
    const target = doc.frames.find((f) => f.id === frameId);
    if (target?.locked) {
      pushToast('Frame is locked — press P to unlock', 'warn');
      return;
    }
    setEditingFrameId(null);
    setSelectedFrameIdRaw(frameId);
    setSwapSourceFrameId(frameId);
    pushToast('Click another frame to swap photos (Esc to cancel)');
  }, [doc.frames, pushToast]);

  const cancelSwapMode = useCallback(() => {
    setSwapSourceFrameId(null);
  }, []);

  const swapFrames = useCallback(
    (idA: string, idB: string) => {
      if (idA === idB) {
        setSwapSourceFrameId(null);
        return;
      }
      const faCheck = doc.frames.find((f) => f.id === idA);
      const fbCheck = doc.frames.find((f) => f.id === idB);
      if (faCheck?.locked || fbCheck?.locked) {
        setSwapSourceFrameId(null);
        pushToast('Frame is locked — press P to unlock', 'warn');
        return;
      }
      commitDoc((prev) => {
        const fa = prev.frames.find((f) => f.id === idA);
        const fb = prev.frames.find((f) => f.id === idB);
        if (!fa || !fb) return prev;
        return {
          ...prev,
          frames: prev.frames.map((f) => {
            if (f.id === idA) {
              const p = fb.image ? photosById[fb.image.photoId] : undefined;
              const next: Frame = { ...f, image: fb.image ? { ...fb.image, panX: 0, panY: 0, zoom: 1 } : null };
              return p && next.image ? clampFrameImage(next, prev.canvas, p.width, p.height) : next;
            }
            if (f.id === idB) {
              const p = fa.image ? photosById[fa.image.photoId] : undefined;
              const next: Frame = { ...f, image: fa.image ? { ...fa.image, panX: 0, panY: 0, zoom: 1 } : null };
              return p && next.image ? clampFrameImage(next, prev.canvas, p.width, p.height) : next;
            }
            return f;
          }),
        };
      }, 'Swap photos');
      setSwapSourceFrameId(null);
      pushToast('Photos swapped', 'success');
    },
    [commitDoc, doc.frames, photosById, pushToast]
  );

  const resetView = useCallback(() => {
    setCanvasZoom(1);
    setCanvasPan({ x: 0, y: 0 });
  }, []);

  const toggleFullscreen = useCallback(() => {
    setFullscreen((prev) => !prev);
  }, []);

  const updateUi = useCallback((patch: Partial<UiPersistedState>) => {
    setUi((prev) => ({ ...prev, ...patch }));
  }, []);

  const toggleDisclosure = useCallback((key: string) => {
    setUi((prev) => ({
      ...prev,
      disclosures: { ...prev.disclosures, [key]: !prev.disclosures[key] },
    }));
  }, []);

  const updateSettings = useCallback((patch: Partial<AppSettings>) => {
    setSettings((prev) => ({ ...prev, ...patch }));
  }, []);

  const updateFilters = useCallback((patch: Partial<MediaFilterState>) => {
    setFilters((prev) => ({ ...prev, ...patch }));
  }, []);

  const resetFilters = useCallback(() => {
    setFilters(DEFAULT_FILTERS);
  }, []);

  // Document mutations
  const updateCanvas = useCallback(
    (patch: Partial<CanvasConfig>, label = 'Update canvas', coalesceKey?: string) => {
      commitDoc((prev) => {
        const nextCanvas: CanvasConfig = { ...prev.canvas, ...patch };
        if (nextCanvas.linkMargins && patch.gutterMm !== undefined) {
          nextCanvas.outerMarginMm = patch.gutterMm;
        }
        const spacingChanged =
          patch.gutterMm !== undefined ||
          patch.outerMarginMm !== undefined ||
          patch.linkMargins !== undefined;
        const sizeChanged =
          patch.widthMm !== undefined || patch.heightMm !== undefined;
        let nextFrames = prev.frames;
        if (
          spacingChanged &&
          prev.activeTemplateId &&
          prev.activeTemplateId !== 'overlap-stack'
        ) {
          const tpl = LAYOUT_TEMPLATES.find((t) => t.id === prev.activeTemplateId);
          if (tpl) {
            const slots = buildTemplateSlots(tpl, nextCanvas, ui.autoAdaptTemplates);
            if (slots.length === prev.frames.length) {
              nextFrames = prev.frames.map((f, idx) => {
                const s = slots[idx];
                const updated: Frame = {
                  ...f,
                  x: s.x,
                  y: s.y,
                  w: s.w,
                  h: s.h,
                };
                const p = updated.image ? photosById[updated.image.photoId] : undefined;
                return p && updated.image
                  ? clampFrameImage(updated, nextCanvas, p.width, p.height)
                  : updated;
              });
            }
          }
        } else if (sizeChanged) {
          nextFrames = prev.frames.map((f) => {
            const p = f.image ? photosById[f.image.photoId] : undefined;
            return p && f.image ? clampFrameImage(f, nextCanvas, p.width, p.height) : f;
          });
        }
        return { ...prev, canvas: nextCanvas, frames: nextFrames };
      }, label, coalesceKey);
    },
    [commitDoc, photosById, ui.autoAdaptTemplates]
  );

  const applyTemplate = useCallback(
    (templateId: string) => {
      const tpl = LAYOUT_TEMPLATES.find((t) => t.id === templateId);
      if (!tpl) return;
      commitDoc((prev) => {
        const slots = buildTemplateSlots(tpl, prev.canvas, ui.autoAdaptTemplates);
        const frames = applyLayoutPreservingPhotos(
          slots,
          prev.frames,
          prev.canvas,
          photosById,
          ui.autoMatchOrientation
        ).map((f) => {
          const p = f.image ? photosById[f.image.photoId] : undefined;
          return p ? clampFrameImage(f, prev.canvas, p.width, p.height) : f;
        });
        return { ...prev, frames, activeTemplateId: templateId };
      }, `Apply ${tpl.name}`);
      setEditingFrameId(null);
      pushToast(`Applied "${tpl.name}" (photos preserved)`, 'success');
    },
    [commitDoc, photosById, pushToast, ui.autoAdaptTemplates, ui.autoMatchOrientation]
  );

  const generateBsp = useCallback(
    (count?: number) => {
      commitDoc((prev) => {
        const n = count ?? Math.max(2, prev.frames.length || 4);
        const nextSeed = prev.layoutSeed + 17;
        const slots = generateBspLayout(n, prev.canvas, nextSeed);
        const frames = applyLayoutPreservingPhotos(
          slots,
          prev.frames,
          prev.canvas,
          photosById,
          ui.autoMatchOrientation
        ).map((f) => {
          const p = f.image ? photosById[f.image.photoId] : undefined;
          return p && f.image ? clampFrameImage(f, prev.canvas, p.width, p.height) : f;
        });
        return { ...prev, frames, layoutSeed: nextSeed, activeTemplateId: null };
      }, 'Shuffle BSP layout');
      setEditingFrameId(null);
      pushToast('Generated BSP layout');
    },
    [commitDoc, photosById, pushToast, ui.autoMatchOrientation]
  );

  const shuffleHarmonious = useCallback(
    (count?: number, allowedRatios?: number[], comboId?: string) => {
      commitDoc((prev) => {
        const n = count ?? Math.max(2, prev.frames.length || 4);
        const cid = comboId ?? prev.ratioComboId ?? RATIO_COMBO_PRESETS[0].id;
        const preset = RATIO_COMBO_PRESETS.find((c) => c.id === cid) ?? RATIO_COMBO_PRESETS[0];
        const ratios = allowedRatios ?? preset.ratios;
        const nextSeed = prev.layoutSeed + 31;
        const slots = generateHarmoniousRatioLayout(n, ratios, prev.canvas, nextSeed);
        const frames = applyLayoutPreservingPhotos(
          slots,
          prev.frames,
          prev.canvas,
          photosById,
          ui.autoMatchOrientation
        ).map((f) => {
          const p = f.image ? photosById[f.image.photoId] : undefined;
          return p ? clampFrameImage(f, prev.canvas, p.width, p.height) : f;
        });
        return { ...prev, frames, layoutSeed: nextSeed, ratioComboId: cid, activeTemplateId: null };
      }, 'Shuffle harmonious layout');
      setEditingFrameId(null);
      pushToast('Shuffled harmonious ratios');
    },
    [commitDoc, photosById, pushToast, ui.autoMatchOrientation]
  );

  const smartCompose = useCallback(() => {
    commitDoc((prev) => {
      const placedPhotos = prev.frames
        .filter((f) => f.image && photosById[f.image.photoId])
        .map((f) => photosById[f.image!.photoId]);

      const sourcePhotos =
        placedPhotos.length >= 2
          ? placedPhotos
          : photos.filter((p) => !p.missing).slice(0, Math.max(4, Math.min(8, photos.length)));

      if (sourcePhotos.length === 0) return prev;
      const nextSeed = prev.layoutSeed + 53;
      const res = generateSmartPhotoLayout(
        photosToSmartSpecs(sourcePhotos),
        prev.canvas,
        nextSeed
      );

      // Preserve existing rotation/coverLock if photo was already placed
      const existingByPhoto = new Map<string, Frame['image']>();
      for (const f of prev.frames) {
        if (f.image) existingByPhoto.set(f.image.photoId, f.image);
      }

      const frames: Frame[] = res.slots.map((s, idx) => {
        const pid = s.assignedPhotoId;
        const existingImg = pid ? existingByPhoto.get(pid) : null;
        const p = pid ? photosById[pid] : undefined;
        const raw: Frame = {
          id: createFrameId(),
          x: s.x,
          y: s.y,
          w: s.w,
          h: s.h,
          zIndex: idx + 1,
          cornerRadiusMm: 0,
          aspectLock: 'free',
          image: pid
            ? existingImg
              ? { ...existingImg, panX: 0, panY: 0, zoom: 1 }
              : createDefaultFrameImage(pid, settings.defaultCoverLock)
            : null,
        };
        return p && raw.image ? clampFrameImage(raw, prev.canvas, p.width, p.height) : raw;
      });
      return { ...prev, frames, layoutSeed: nextSeed, activeTemplateId: null };
    }, 'Smart compose layout');
    setEditingFrameId(null);
    pushToast('Smart-composed layout matching photo ratios & ratings', 'success');
  }, [commitDoc, photos, photosById, pushToast, settings.defaultCoverLock]);

  const addEmptyFrame = useCallback(
    (normX = 0.3, normY = 0.25) => {
      const id = createFrameId();
      commitDoc((prev) => {
        const maxZ = prev.frames.reduce((m, f) => Math.max(m, f.zIndex), 0);
        const w = 0.32;
        const h = 0.36;
        const x = Math.max(0, Math.min(1 - w, normX - w / 2));
        const y = Math.max(0, Math.min(1 - h, normY - h / 2));
        return {
          ...prev,
          frames: [
            ...prev.frames,
            {
              id,
              x,
              y,
              w,
              h,
              zIndex: maxZ + 1,
              cornerRadiusMm: 0,
              aspectLock: 'free',
              image: null,
            },
          ],
        };
      }, 'Add frame');
      setSelectedFrameId(id);
    },
    [commitDoc, setSelectedFrameId]
  );

  const addFrameWithPhoto = useCallback(
    (photoId: string, normX = 0.5, normY = 0.5) => {
      const photo = photosById[photoId];
      if (!photo) return;
      const id = createFrameId();
      commitDoc((prev) => {
        const maxZ = prev.frames.reduce((m, f) => Math.max(m, f.zIndex), 0);
        const photoRatio = photo.width / Math.max(1, photo.height);
        const canvasRatio = prev.canvas.widthMm / Math.max(1, prev.canvas.heightMm);
        let w = 0.34;
        let h = (w * canvasRatio) / photoRatio;
        if (h > 0.55) {
          h = 0.55;
          w = (h * photoRatio) / canvasRatio;
        }
        const x = Math.max(0, Math.min(1 - w, normX - w / 2));
        const y = Math.max(0, Math.min(1 - h, normY - h / 2));
        const f: Frame = {
          id,
          x,
          y,
          w,
          h,
          zIndex: maxZ + 1,
          cornerRadiusMm: 0,
          aspectLock: 'free',
          image: createDefaultFrameImage(photoId, settings.defaultCoverLock),
        };
        return {
          ...prev,
          frames: [...prev.frames, clampFrameImage(f, prev.canvas, photo.width, photo.height)],
        };
      }, 'Place photo');
      setSelectedFrameId(id);
    },
    [commitDoc, photosById, setSelectedFrameId, settings.defaultCoverLock]
  );

  const placePhotoInFrame = useCallback(
    (frameId: string, photoId: string) => {
      const target = doc.frames.find((f) => f.id === frameId);
      if (target?.locked) {
        pushToast('Frame is locked — press P to unlock', 'warn');
        return;
      }
      const photo = photosById[photoId];
      commitDoc((prev) => ({
        ...prev,
        frames: prev.frames.map((f) => {
          if (f.id !== frameId || f.locked) return f;
          const next: Frame = {
            ...f,
            image: createDefaultFrameImage(photoId, settings.defaultCoverLock),
          };
          return photo ? clampFrameImage(next, prev.canvas, photo.width, photo.height) : next;
        }),
      }), 'Replace photo');
      setSelectedFrameId(frameId);
    },
    [commitDoc, doc.frames, photosById, pushToast, setSelectedFrameId, settings.defaultCoverLock]
  );

  const clearFrameImage = useCallback(
    (frameId: string) => {
      const target = doc.frames.find((f) => f.id === frameId);
      if (target?.locked) {
        pushToast('Frame is locked — press P to unlock', 'warn');
        return;
      }
      commitDoc((prev) => ({
        ...prev,
        frames: prev.frames.map((f) => (f.id === frameId && !f.locked ? { ...f, image: null } : f)),
      }), 'Clear frame photo');
      setEditingFrameId((prev) => (prev === frameId ? null : prev));
    },
    [commitDoc, doc.frames, pushToast]
  );

  const deleteFrame = useCallback(
    (frameId: string) => {
      const target = doc.frames.find((f) => f.id === frameId);
      if (!target) return;
      if (target.locked) {
        pushToast('Frame is locked — press P to unlock', 'warn');
        return;
      }
      commitDoc((prev) => ({
        ...prev,
        frames: prev.frames.filter((f) => f.id !== frameId),
      }), 'Delete frame');
      setSelectedFrameIdRaw((prev) => (prev === frameId ? null : prev));
      setEditingFrameId((prev) => (prev === frameId ? null : prev));
    },
    [commitDoc, doc.frames, pushToast]
  );

  const toggleFrameLock = useCallback(
    (frameId: string) => {
      const target = doc.frames.find((f) => f.id === frameId);
      if (!target) return;
      const nextLocked = !target.locked;
      commitDoc(
        (prev) => ({
          ...prev,
          frames: prev.frames.map((f) => (f.id === frameId ? { ...f, locked: nextLocked } : f)),
        }),
        nextLocked ? 'Lock frame' : 'Unlock frame'
      );
      pushToast(nextLocked ? 'Frame locked (P to unlock)' : 'Frame unlocked');
    },
    [commitDoc, doc.frames, pushToast]
  );

  const duplicateFrame = useCallback(
    (frameId: string) => {
      const newId = createFrameId();
      commitDoc((prev) => {
        const src = prev.frames.find((f) => f.id === frameId);
        if (!src) return prev;
        const maxZ = prev.frames.reduce((m, f) => Math.max(m, f.zIndex), 0);
        const dup: Frame = {
          ...src,
          id: newId,
          locked: false,
          x: Math.min(1 - src.w, src.x + 0.03),
          y: Math.min(1 - src.h, src.y + 0.03),
          zIndex: maxZ + 1,
          image: src.image ? { ...src.image } : null,
        };
        return { ...prev, frames: [...prev.frames, dup] };
      }, 'Duplicate frame');
      setSelectedFrameId(newId);
    },
    [commitDoc, setSelectedFrameId]
  );

  const frameClipboard = useRef<Frame | null>(null);
  const copyFrame = useCallback(
    (frameId: string) => {
      const src = doc.frames.find((f) => f.id === frameId);
      if (!src) return;
      frameClipboard.current = JSON.parse(JSON.stringify(src)) as Frame;
      pushToast('Frame copied (Ctrl+V to paste)');
    },
    [doc.frames, pushToast]
  );
  const pasteFrame = useCallback(() => {
    const src = frameClipboard.current;
    if (!src) return;
    const newId = createFrameId();
    commitDoc((prev) => {
      const maxZ = prev.frames.reduce((mx, f) => Math.max(mx, f.zIndex), 0);
      const dup: Frame = {
        ...JSON.parse(JSON.stringify(src)) as Frame,
        id: newId,
        locked: false,
        x: src.x + 0.03,
        y: src.y + 0.03,
        zIndex: maxZ + 1,
      };
      return { ...prev, frames: [...prev.frames, dup] };
    }, 'Paste frame');
    setSelectedFrameId(newId);
  }, [commitDoc, setSelectedFrameId]);
  const cutFrame = useCallback(
    (frameId: string) => {
      copyFrame(frameId);
      commitDoc(
        (prev) => ({ ...prev, frames: prev.frames.filter((f) => f.id !== frameId || f.locked) }),
        'Cut frame'
      );
    },
    [copyFrame, commitDoc]
  );

  const reorderFrame = useCallback(
    (frameId: string, op: 'front' | 'back' | 'forward' | 'backward') => {
      commitDoc((prev) => {
        const sorted = [...prev.frames].sort((a, b) => a.zIndex - b.zIndex);
        const idx = sorted.findIndex((f) => f.id === frameId);
        if (idx === -1) return prev;
        const [item] = sorted.splice(idx, 1);
        if (op === 'front') sorted.push(item);
        else if (op === 'back') sorted.unshift(item);
        else if (op === 'forward') sorted.splice(Math.min(sorted.length, idx + 1), 0, item);
        else if (op === 'backward') sorted.splice(Math.max(0, idx - 1), 0, item);

        const zMap = new Map(sorted.map((f, i) => [f.id, i + 1]));
        return {
          ...prev,
          frames: prev.frames.map((f) => ({ ...f, zIndex: zMap.get(f.id) ?? f.zIndex })),
        };
      }, `Layer: ${op}`);
    },
    [commitDoc]
  );

  const setFrameAspect = useCallback(
    (frameId: string, preset: AspectPresetId) => {
      const target = doc.frames.find((f) => f.id === frameId);
      if (target?.locked) {
        pushToast('Frame is locked — press P to unlock', 'warn');
        return;
      }
      commitDoc((prev) => ({
        ...prev,
        frames: prev.frames.map((f) => {
          if (f.id !== frameId || f.locked) return f;
          if (preset === 'free') return { ...f, aspectLock: 'free' };
          const photo = f.image ? photosById[f.image.photoId] : undefined;
          const pRatio = photo
            ? f.image?.rotation90 === 90 || f.image?.rotation90 === 270
              ? photo.height / Math.max(1, photo.width)
              : photo.width / Math.max(1, photo.height)
            : undefined;
          const ratio = getAspectRatioValue(preset, pRatio);
          if (!ratio) return { ...f, aspectLock: preset };
          const resized = resizeFrameToAspect(f, ratio, prev.canvas);
          const next = { ...resized, aspectLock: preset };
          return photo && next.image ? clampFrameImage(next, prev.canvas, photo.width, photo.height) : next;
        }),
      }), `Frame ratio ${preset}`);
    },
    [commitDoc, doc.frames, photosById, pushToast]
  );

  const flipFrame = useCallback(
    (frameId: string) => {
      const target = doc.frames.find((f) => f.id === frameId);
      if (target?.locked) {
        pushToast('Frame is locked — press P to unlock', 'warn');
        return;
      }
      commitDoc((prev) => ({
        ...prev,
        frames: prev.frames.map((f) => {
          if (f.id !== frameId || f.locked) return f;
          const flipped = flipFrameOrientation(f, prev.canvas);
          const next = { ...flipped, aspectLock: flipAspectPreset(f.aspectLock) };
          const photo = next.image ? photosById[next.image.photoId] : undefined;
          return photo && next.image ? clampFrameImage(next, prev.canvas, photo.width, photo.height) : next;
        }),
      }), 'Flip frame orientation');
    },
    [commitDoc, doc.frames, photosById, pushToast]
  );

  const toggleMirrorPhoto = useCallback(
    (frameId: string) => {
      commitDoc(
        (prev) => ({
          ...prev,
          frames: prev.frames.map((f) =>
            f.id === frameId && f.image
              ? { ...f, image: { ...f.image, mirror: !f.image.mirror } }
              : f
          ),
        }),
        'Mirror photo'
      );
    },
    [commitDoc]
  );

  const rotateFrameImage90 = useCallback(
    (frameId: string, delta: 90 | -90) => {
      commitDoc((prev) => ({
        ...prev,
        frames: prev.frames.map((f) => {
          if (f.id !== frameId || !f.image) return f;
          const next: Frame = {
            ...f,
            image: {
              ...f.image,
              rotation90: stepRotation90(f.image.rotation90, delta),
            },
          };
          const photo = photosById[next.image!.photoId];
          return photo ? clampFrameImage(next, prev.canvas, photo.width, photo.height) : next;
        }),
      }), `Rotate ${delta > 0 ? '+90°' : '-90°'}`);
    },
    [commitDoc, photosById]
  );

  const resetFrameImage = useCallback(
    (frameId: string) => {
      commitDoc((prev) => ({
        ...prev,
        frames: prev.frames.map((f) => {
          if (f.id !== frameId || !f.image) return f;
          return {
            ...f,
            image: {
              ...f.image,
              panX: 0,
              panY: 0,
              zoom: 1,
              fineRotationDeg: 0,
              coverLock: true,
            },
          };
        }),
      }), 'Reset / Auto-Fit image');
    },
    [commitDoc]
  );

  const nudgeSelected = useCallback(
    (dx: number, dy: number, fine = false) => {
      const targetId = editingFrameId ?? selectedFrameId;
      if (!targetId) return;
      if (editingFrameId) {
        const step = fine ? 0.005 : 0.025;
        commitDoc((prev) => ({
          ...prev,
          frames: prev.frames.map((f) => {
            if (f.id !== targetId || !f.image) return f;
            const next: Frame = {
              ...f,
              image: {
                ...f.image,
                panX: f.image.panX + dx * step,
                panY: f.image.panY + dy * step,
              },
            };
            const p = photosById[next.image!.photoId];
            return p ? clampFrameImage(next, prev.canvas, p.width, p.height) : next;
          }),
        }), 'Nudge image', `pan:${targetId}`);
      } else {
        const stepMm = fine ? 0.5 : 2;
        commitDoc((prev) => ({
          ...prev,
          frames: prev.frames.map((f) => {
            if (f.id !== targetId || f.locked) return f;
            const stepX = stepMm / Math.max(1, prev.canvas.widthMm);
            const stepY = stepMm / Math.max(1, prev.canvas.heightMm);
            return {
              ...f,
              x: Math.max(0, Math.min(1 - f.w, f.x + dx * stepX)),
              y: Math.max(0, Math.min(1 - f.h, f.y + dy * stepY)),
            };
          }),
        }), 'Nudge frame', `move:${targetId}`);
      }
    },
    [commitDoc, editingFrameId, photosById, selectedFrameId]
  );

  const clearAllFrames = useCallback(() => {
    commitDoc((prev) => ({ ...prev, frames: [], activeTemplateId: null }), 'Clear canvas');
    setSelectedFrameId(null);
  }, [commitDoc, setSelectedFrameId]);

  const value: CollageContextValue = {
    doc,
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
    undoLabel: history.past[history.past.length - 1]?.label ?? null,
    redoLabel: history.future[0]?.label ?? null,
    commitDoc,
    beginTx,
    draftDoc,
    commitTx,
    cancelTx,
    undo,
    redo,
    replaceDocument,
    pages: pagesWithActive,
    activePageId,
    switchPage,
    addPage,
    duplicatePage,
    deletePage,
    renamePage,
    movePage,
    reorderPage,
    togglePageLock,
    activePageLocked,
    replaceProject,
    recovery,
    restoreRecovery,
    discardRecovery,
    clearAutosave,

    photos,
    photosById,
    usageCounts,
    sourceFolders,
    setLibrary,
    updatePhotoItem,
    missingPhotos,
    loadingLibrary,
    setLoadingLibrary,

    selectedFrameId,
    setSelectedFrameId,
    selectedFrame,
    editingFrameId,
    enterImageEdit,
    exitImageEdit,
    swapSourceFrameId,
    startSwapMode,
    cancelSwapMode,
    swapFrames,
    inspectorTab,
    setInspectorTab,

    canvasZoom,
    setCanvasZoom,
    canvasPan,
    setCanvasPan,
    resetView,
    snapGuides,
    setSnapGuides,

    fullscreen,
    toggleFullscreen,
    ui,
    updateUi,
    toggleDisclosure,

    settings,
    updateSettings,
    filters,
    updateFilters,
    resetFilters,

    updateCanvas,
    applyTemplate,
    generateBsp,
    shuffleHarmonious,
    smartCompose,
    addEmptyFrame,
    addFrameWithPhoto,
    placePhotoInFrame,
    clearFrameImage,
    deleteFrame,
    toggleFrameLock,
    duplicateFrame,
    copyFrame,
    pasteFrame,
    cutFrame,
    reorderFrame,
    setFrameAspect,
    flipFrame,
    toggleMirrorPhoto,
    rotateFrameImage90,
    resetFrameImage,
    nudgeSelected,
    clearAllFrames,

    activeModal,
    setActiveModal,
    contextMenu,
    setContextMenu,
    toasts,
    pushToast,
    currentProjectPath,
    setCurrentProjectPath,
    searchInputRef,
  };

  return <CollageContext.Provider value={value}>{children}</CollageContext.Provider>;
};

export function useCollage(): CollageContextValue {
  const ctx = useContext(CollageContext);
  if (!ctx) throw new Error('useCollage must be used inside CollageProvider');
  return ctx;
}
