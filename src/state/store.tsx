import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  clamp,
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
  resolveShuffleCount,
  computeUsageCounts,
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
import { agentIdsUpToDate, ensureAgentIds, executeAgentOps, type AgentOp } from '@shared/agent';
import { canonicalJson } from '@shared/canonical';
import {
  classifyDiskChange,
  diskChangeLabel,
  editorSignature,
  normalizeProjectTitle,
  recordSignature,
  type ProjectWriter,
} from '@shared/projectWatch';
import { applyCanvasPatch, applyProjectSetupToPages, diffPageSetup, normalizeProjectSetup } from '@shared/pageSetup';
import { reflowFramesForSpacing } from '@shared/spacingReflow';
import type {
  AgentIdState,
  AppSettings,
  AspectPresetId,
  CanvasConfig,
  CollageDocument,
  CollagePage,
  Frame,
  MediaFilterState,
  PhotoItem,
  PageSetupOverride,
  SnapGuide,
} from '@shared/types';
import {
  autosaveClearApi,
  autosaveReadApi,
  cancelScanApi,
  deleteProjectRecordApi,
  ensurePhotoCacheApi,
  exportProjectBundleApi,
  type ProjectExportOptions,
  importProjectApi,
  isTauri,
  listProjectRecordsWithWarningsApi,
  loadSamplePhotosApi,
  readProjectRecordApi,
  scanFolderStreamApi,
  writeProjectRecordApi,
  type CorruptProjectFile,
  type ScanErrorItem,
  type ScanProgressEvent,
  type StoredProjectRecord,
} from '../api/client';

export type { StoredProjectRecord };
import {
  frameAspect as smartFrameAspect,
  smartIndex,
  smartSolve,
  windowToPanZoom,
  type SmartDetections,
} from './smartCrop';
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
import {
  NO_PHOTO_SELECTION,
  normalizePhotoSelection,
  setPhotoSelection as applyPhotoSelectionSet,
  togglePhotoSelection as applyPhotoSelectionToggle,
  type PhotoSelectionMode,
  type PhotoSelectionState,
} from './photoSelection';
export type { PhotoSelectionMode };

const SETTINGS_KEY = 'folio.settings.v1';
const FILTERS_KEY = 'folio.filters.v1';
const UI_KEY = 'folio.ui.v1';
const AUTOSAVE_KEY = 'folio.autosave.v1';

export interface AutosaveState {
  savedAt: string;
  pages: CollagePage[];
  activePageId: string;
  pageSetup?: CanvasConfig;
  photos: PhotoItem[];
  agentIds?: AgentIdState;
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

export interface ProjectListEntry {
  record: StoredProjectRecord;
  bytes: number;
}

interface EditorSnapshot {
  pages: CollagePage[];
  activePageId: string;
  pageSetup: CanvasConfig;
  photos: PhotoItem[];
  agentIds?: AgentIdState;
  sourceFolders: Array<{ path: string; recursive: boolean }>;
  title: string;
  historyPast: number;
}

let projectSeq = 1;
function createProjectId(): string {
  return `project-${Date.now().toString(36)}-${projectSeq++}-${Math.random().toString(36).slice(2, 8)}`;
}

function estimateRecordBytes(record: StoredProjectRecord): number {
  try {
    return JSON.stringify(record).length;
  } catch {
    return 0;
  }
}

function sortProjectEntries(entries: ProjectListEntry[]): ProjectListEntry[] {
  return [...entries].sort(
    (a, b) => Date.parse(b.record.modifiedAt || '') - Date.parse(a.record.modifiedAt || '')
  );
}


function withProjectTitle(pages: CollagePage[], title: string): CollagePage[] {
  return pages.map((pg) =>
    pg.document.title === title ? pg : { ...pg, document: { ...pg.document, title } }
  );
}

/** Legacy single-autosave (pre project picker): localStorage, Tauri file wins. */
async function readLegacyAutosave(): Promise<AutosaveState | null> {
  let legacy = readAutosave();
  if (isTauri) {
    try {
      const raw = await autosaveReadApi();
      if (raw) {
        const parsed = JSON.parse(raw) as AutosaveState;
        if (parsed.pages?.length) legacy = parsed;
      }
    } catch {
      // fall back to localStorage copy
    }
  }
  return legacy;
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
  smartCropEnabled: true,
  smartComposeUseStars: true,
  smartDebugOverlay: false,
  allowAgentEdits: false,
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
  templatesHeight: number;
}

const DEFAULT_UI: UiPersistedState = {
  leftCollapsed: false,
  rightCollapsed: false,
  trayWidth: 300,
  filterDrawerOpen: false,
  autoMatchOrientation: true,
  autoAdaptTemplates: true,
  templatesHeight: 290,
  disclosures: {
    canvasTemplates: true,
    canvasPageSetup: false,
    projectPageSetup: true,
    canvasGenerator: false,
    canvasLayers: false,
    framePosition: false,
    frameAdvancedImage: false,
  },
};

export type ModalKind = null | 'folder' | 'export' | 'settings' | 'shortcuts' | 'relink';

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
    title: 'Untitled project',
    canvas: { ...DEFAULT_CANVAS },
    frames: slotsToFrames(tpl.build(DEFAULT_CANVAS)),
    activeTemplateId: tpl.id,
    layoutSeed: 42,
    ratioComboId: RATIO_COMBO_PRESETS[0].id,
  };
}

export type WorkspaceZone = 'tray' | 'canvas' | 'inspector' | 'pages';

export function getOrderedFrames(frames: Frame[]): Frame[] {
  return [...frames].sort((a, b) =>
    Math.abs(a.y - b.y) > 0.06 ? a.y - b.y : a.x - b.x || a.zIndex - b.zIndex
  );
}

export function frameHintKey(index: number): string | null {
  if (index >= 0 && index <= 8) return String(index + 1);
  if (index >= 9 && index <= 34) return String.fromCharCode('a'.charCodeAt(0) + (index - 9));
  return null;
}

export function parseHintKey(key: string): number | null {
  if (key.length !== 1) return null;
  if (key >= '1' && key <= '9') return key.charCodeAt(0) - '1'.charCodeAt(0);
  const lower = key.toLowerCase();
  if (lower >= 'a' && lower <= 'z') return 9 + (lower.charCodeAt(0) - 'a'.charCodeAt(0));
  return null;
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
  replaceProject: (pages: CollagePage[], activePageId?: string, pageSetup?: CanvasConfig | null) => void;
  projectPageSetup: CanvasConfig;
  activePageSetupOverride: PageSetupOverride | null;
  updateProjectPageSetup: (patch: Partial<CanvasConfig>, label?: string, coalesceKey?: string) => void;
  applyProjectSetupToAll: () => void;
  resetPageSetup: () => void;
  clearAutosave: () => void;
  saveNow: () => Promise<void>;

  // Stored projects & project picker
  projects: ProjectListEntry[];
  projectsLoading: boolean;
  corruptProjects: CorruptProjectFile[];
  currentProjectId: string | null;
  pickerOpen: boolean;
  openPicker: () => void;
  closePicker: () => void;
  togglePicker: () => void;
  createProject: () => Promise<string | null>;
  createExampleProject: () => Promise<string | null>;
  openProject: (id: string) => Promise<boolean>;
  duplicateProject: (id: string) => Promise<string | null>;
  deleteProject: (id: string) => Promise<boolean>;
  renameProject: (id: string, title: string) => Promise<boolean>;
  exportProjectBundle: (id?: string, options?: ProjectExportOptions) => Promise<boolean>;
  reloadProjectFromDisk: () => Promise<boolean>;
  importProject: () => Promise<string | null>;

  // Media library
  photos: PhotoItem[];
  photosById: Record<string, PhotoItem>;
  usageCounts: Record<string, number>;
  sourceFolders: Array<{ path: string; recursive: boolean }>;
  setLibrary: (photos: PhotoItem[], sourceFolders?: Array<{ path: string; recursive: boolean }>, append?: boolean) => void;
  updatePhotoItem: (photo: PhotoItem) => void;
  updatePhotoItems: (items: PhotoItem[]) => void;
  missingPhotos: PhotoItem[];
  loadingLibrary: boolean;
  setLoadingLibrary: (v: boolean) => void;
  scanProgress: ScanProgressEvent | null;
  scanErrors: ScanErrorItem[];
  clearScanErrors: () => void;
  reportImportErrors: (errors: ScanErrorItem[]) => void;
  startFolderScan: (folder: string, recursive: boolean, append: boolean, metadataOnly?: boolean) => Promise<boolean>;
  cancelFolderScan: () => void;
  reindexLibrary: () => Promise<boolean>;
  selectedPhotoIds: string[];
  photoSelectionMode: PhotoSelectionMode;
  /** Replace selection set (range/Ctrl+A); auto mode collapses at <=1. */
  setSelectedPhotoIds: (ids: string[]) => void;
  toggleSelectedPhotoId: (id: string) => void;
  markSelectedPhotoId: (id: string) => void;
  enterPhotoSelectionMode: () => void;
  exitPhotoSelectionMode: () => void;
  focusedPhotoId: string | null;
  setFocusedPhotoId: React.Dispatch<React.SetStateAction<string | null>>;
  /** Tray quick-look (Space): fullscreen preview photo, null = closed.
   *  Preview only — opening/navigating never changes selection. */
  quickLookPhotoId: string | null;
  setQuickLookPhotoId: React.Dispatch<React.SetStateAction<string | null>>;
  visibleTrayPhotoIds: string[];
  setVisibleTrayPhotoIds: React.Dispatch<React.SetStateAction<string[]>>;
  /** Tray photos actually in/near the viewport (virtual rows), for
   *  adhoc smart scope. NOT visibleTrayPhotoIds, which is every
   *  filtered photo and drives keyboard nav / Ctrl+A. */
  /** Setter only: viewport ids live in a ref inside the store, not in
   *  React state. Scrolling the tray must not re-render the whole app
   *  (unmemoized context) just to update the smart-crop scope. */
  setViewportTrayPhotoIds: (ids: string[]) => void;
  pendingDeletePhotoIds: string[] | null;
  requestDeletePhotos: (ids: string[]) => void;
  cancelDeletePhotos: () => void;
  removePhotosFromLibrary: (photoIds: string[]) => void;
  composeFromPhotos: (photoIds: string[], normX?: number, normY?: number) => void;

  // Selection & editing modes
  selectedFrameId: string | null;
  selectedFrameIds: string[];
  selectedFrames: Frame[];
  setSelectedFrameId: (id: string | null) => void;
  setSelectedFrameIds: (ids: string[]) => void;
  toggleFrameSelection: (id: string) => void;
  selectAllFrames: () => void;
  selectedFrame: Frame | null;
  editingFrameId: string | null;
  enterImageEdit: (frameId: string) => void;
  exitImageEdit: () => void;
  swapSourceFrameId: string | null;
  startSwapMode: (frameId: string) => void;
  cancelSwapMode: () => void;
  swapFrames: (idA: string, idB: string) => void;
  activeZone: WorkspaceZone;
  /** Pages-zone cursor: always the open (active) page; moving it switches live. */
  focusedPageId: string | null;
  setFocusedPageId: React.Dispatch<React.SetStateAction<string | null>>;
  setActiveZone: (zone: WorkspaceZone, opts?: { focusControl?: boolean }) => void;
  inspectorPanelRef: React.RefObject<HTMLElement | null>;
  trayAnchorPhotoIdRef: React.MutableRefObject<string | null>;
  /** Explicit keyboard-nav scroll request. Tray scrollTop must only
   *  change on user scroll or this — never as a side effect of focus,
   *  selection, placement, filtering or resize. */
  trayScrollRequest: { photoId: string; seq: number } | null;
  requestTrayScrollToPhoto: (photoId: string) => void;
  placementPhotoIds: string[] | null;
  startPlacementMode: (photoIds: string[]) => void;
  cancelPlacementMode: () => void;
  placeIntoFrameIndex: (index: number) => void;
  placeAsNewFrame: () => void;
  inspectorTab: 'canvas' | 'frame' | 'project';
  setInspectorTab: (tab: 'canvas' | 'frame' | 'project') => void;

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
  debugView: boolean;
  toggleDebugView: () => void;
  smartDetections: Record<string, SmartDetections>;
  smartPins: Record<string, boolean[]>;
  toggleSmartPin: (photoId: string, faceIndex: number) => void;
  applySmartCrop: (frameId: string) => void;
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
  updateSelectedFrames: (updater: (f: Frame) => Frame, label: string, coalesceKey?: string) => void;
  deleteSelectedFrames: () => void;
  clearSelectedFramesImages: () => void;
  toggleSelectedFramesLock: () => void;
  setSelectedFramesAspect: (preset: AspectPresetId) => void;
  duplicateSelectedFrames: () => void;
  copySelectedFrames: () => void;
  pasteFrames: () => void;
  reorderFrame: (frameId: string, op: 'front' | 'back' | 'forward' | 'backward') => void;
  setFrameAspect: (frameId: string, preset: AspectPresetId) => void;
  flipFrame: (frameId: string) => void;
  toggleMirrorPhoto: (frameId: string) => void;
  rotateFrameImage90: (frameId: string, delta: 90 | -90) => void;
  resetFrameImage: (frameId: string) => void;
  nudgeSelected: (dx: number, dy: number, fine?: boolean) => void;
  resizeSelectedBy: (dwMm: number, dhMm: number) => void;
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
    { id: 'page-1', name: 'Page 1', document: history.present, pageSetupOverride: null },
  ]);
  const [projectPageSetup, setProjectPageSetup] = useState<CanvasConfig>({ ...DEFAULT_CANVAS });
  const [activePageId, setActivePageId] = useState('page-1');
  const pageHistories = useRef(new Map<string, HistoryState<CollageDocument>>());

  // Stored projects & picker. The editor behind the start-screen picker is a
  // placeholder until a project is opened/created (suppressAutosaveRef).
  const [projects, setProjects] = useState<ProjectListEntry[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(true);
  const [corruptProjects, setCorruptProjects] = useState<CorruptProjectFile[]>([]);
  const [currentProjectId, setCurrentProjectIdState] = useState<string | null>(null);
  const [pickerOpen, setPickerOpenRaw] = useState(false);
  const projectsRef = useRef<ProjectListEntry[]>([]);
  const currentProjectIdRef = useRef<string | null>(null);
  const pickerOpenRef = useRef(false);
  const bootDoneRef = useRef(false);
  const bootPromiseRef = useRef<Promise<void> | null>(null);
  const suppressAutosaveRef = useRef(true);
  const legacyAutosavePendingRef = useRef(false);
  const projectSessionRef = useRef(0);
  const lastPersistedRef = useRef<{ projectId: string; signature: string } | null>(null);
  const flushInFlightRef = useRef<Promise<void> | null>(null);
  // Signatures of records this process wrote (ring per project), so the
  // disk watcher recognises its own autosaves even when it read the
  // previous save while a newer one was landing.
  const ownSignaturesRef = useRef<Map<string, string[]>>(new Map());
  const rememberOwnSignature = useCallback((projectId: string, signature: string) => {
    const ring = ownSignaturesRef.current.get(projectId) ?? [];
    if (!ring.includes(signature)) {
      ownSignaturesRef.current.set(projectId, [...ring.slice(-7), signature]);
    }
  }, []);
  // Set by live agent edits; consumed by the next autosave so the record
  // is attributed to the agent, not mistaken for an external change.
  const pendingWriterRef = useRef<ProjectWriter | null>(null);
  const externalWarnedRef = useRef<string>('');
  const latestEditorRef = useRef<EditorSnapshot | null>(null);

  const setCurrentProjectId = useCallback((id: string | null) => {
    currentProjectIdRef.current = id;
    setCurrentProjectIdState(id);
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
      setProjectEntries([
        ...projectsRef.current.filter((e) => e.record.id !== record.id),
        entry,
      ]);
    },
    [setProjectEntries]
  );
  const clearAutosave = useCallback(() => {
    legacyAutosavePendingRef.current = false;
    try {
      localStorage.removeItem(AUTOSAVE_KEY);
    } catch { /* ignore */ }
    void autosaveClearApi().catch(() => {});
  }, []);
  const [photos, setPhotos] = useState<PhotoItem[]>([]);
  const photosRef = useRef<PhotoItem[]>([]);
  useEffect(() => { photosRef.current = photos; }, [photos]);
  const [sourceFolders, setSourceFolders] = useState<Array<{ path: string; recursive: boolean }>>([]);
  const [loadingLibrary, setLoadingLibrary] = useState(false);
  const [scanProgress, setScanProgress] = useState<ScanProgressEvent | null>(null);
  const [scanErrors, setScanErrors] = useState<ScanErrorItem[]>([]);
  const activeScanIdRef = useRef<string | null>(null);
  const [photoSelection, setPhotoSelection] = useState<PhotoSelectionState>(NO_PHOTO_SELECTION);
  const selectedPhotoIds = photoSelection.ids;
  const photoSelectionMode = photoSelection.mode;
  const setSelectedPhotoIds = useCallback((ids: string[]) => {
    setPhotoSelection((prev) => applyPhotoSelectionSet(prev, ids));
  }, []);
  const toggleSelectedPhotoId = useCallback((id: string) => {
    setPhotoSelection((prev) => applyPhotoSelectionToggle(prev, id, focusedPhotoIdRef.current));
  }, []);
  const markSelectedPhotoId = useCallback((id: string) => {
    // Shift+Space = deliberate marking: first mark enters explicit selection UI.
    // Plain Space is quick-look preview and never touches selection.
    setPhotoSelection((prev) =>
      prev.mode === 'none'
        ? { mode: 'explicit', ids: [id] }
        : applyPhotoSelectionToggle(prev, id, focusedPhotoIdRef.current)
    );
  }, []);
  const enterPhotoSelectionMode = useCallback(() => {
    setPhotoSelection((prev) => ({ mode: 'explicit', ids: prev.ids }));
  }, []);
  const exitPhotoSelectionMode = useCallback(() => {
    setPhotoSelection(NO_PHOTO_SELECTION);
  }, []);
  const [focusedPhotoId, setFocusedPhotoId] = useState<string | null>(null);
  const [quickLookPhotoId, setQuickLookPhotoId] = useState<string | null>(null);
  const [visibleTrayPhotoIds, setVisibleTrayPhotoIds] = useState<string[]>([]);
  const viewportTrayPhotoIdsRef = useRef<string[]>([]);
  const scheduleSmartScopeRef = useRef<(() => void) | null>(null);
  const setViewportTrayPhotoIds = useCallback((ids: string[]) => {
    const prev = viewportTrayPhotoIdsRef.current;
    if (prev.length === ids.length && prev.every((id, i) => id === ids[i])) return;
    viewportTrayPhotoIdsRef.current = ids;
    scheduleSmartScopeRef.current?.();
  }, []);
  const [pendingDeletePhotoIds, setPendingDeletePhotoIds] = useState<string[] | null>(null);

  const [selectedFrameIds, setSelectedFrameIdsRaw] = useState<string[]>([]);
  const [editingFrameId, setEditingFrameId] = useState<string | null>(null);
  const [swapSourceFrameId, setSwapSourceFrameId] = useState<string | null>(null);
  const [activeZone, setActiveZoneRaw] = useState<WorkspaceZone>('canvas');
  const [focusedPageId, setFocusedPageId] = useState<string | null>(null);
  const [placementPhotoIds, setPlacementPhotoIds] = useState<string[] | null>(null);
  const [inspectorTab, setInspectorTab] = useState<'canvas' | 'frame' | 'project'>('canvas');

  const [canvasZoom, setCanvasZoom] = useState(1);
  const [canvasPan, setCanvasPan] = useState({ x: 0, y: 0 });
  const [snapGuides, setSnapGuides] = useState<SnapGuide[]>([]);
  const [fullscreen, setFullscreen] = useState(false);
  const [activeModal, setActiveModal] = useState<ModalKind>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState>(null);
  const [currentProjectPath, setCurrentProjectPathState] = useState<string | null>(null);
  const currentProjectPathRef = useRef<string | null>(null);
  const setCurrentProjectPath = useCallback((path: string | null) => {
    currentProjectPathRef.current = path;
    setCurrentProjectPathState(path);
  }, []);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const [settings, setSettings] = useState<AppSettings>(() =>
    readStorage(SETTINGS_KEY, DEFAULT_SETTINGS)
  );
  const [agentIds, setAgentIds] = useState<AgentIdState>({});
  const [debugView, setDebugView] = useState(false);
  const toggleDebugView = useCallback(() => setDebugView((v) => !v), []);
  // Agent batch undo: whole-project snapshots keyed to the edit sequence
  // so one Ctrl+Z reverts an entire multi-page agent batch, while normal
  // edits before/after keep their own per-page history steps.
  interface AgentTxSnapshot {
    pages: CollagePage[]; activePageId: string; pageSetup: CanvasConfig; photos: PhotoItem[];
    agentIds: AgentIdState; history: HistoryState<CollageDocument>;
    pageHistories: Map<string, HistoryState<CollageDocument>>;
    selectedFrameIds: string[];
  }
  interface AgentTx { before: AgentTxSnapshot; after: AgentTxSnapshot; seq: number; label: string }
  const [agentUndoStack, setAgentUndoStack] = useState<AgentTx[]>([]);
  const [agentRedoStack, setAgentRedoStack] = useState<AgentTx[]>([]);
  const editSeqRef = useRef(0);
  const [smartDetections, setSmartDetections] = useState<Record<string, SmartDetections>>({});
  const smartDetectionsRef = useRef(smartDetections);
  useEffect(() => { smartDetectionsRef.current = smartDetections; }, [smartDetections]);
  const [smartPins, setSmartPins] = useState<Record<string, boolean[]>>(() => {
    try { return JSON.parse(localStorage.getItem('folio.smartPins.v1') || '{}'); } catch { return {}; }
  });
  const smartPinsRef = useRef(smartPins);
  useEffect(() => {
    smartPinsRef.current = smartPins;
    try { localStorage.setItem('folio.smartPins.v1', JSON.stringify(smartPins)); } catch { /* ignore */ }
  }, [smartPins]);
  const smartIndexedRef = useRef<Set<string>>(new Set());
  const startFolderScanRef = useRef<(folder: string, recursive: boolean, append: boolean, metadataOnly?: boolean) => Promise<boolean>>(async () => false);
  const [filters, setFilters] = useState<MediaFilterState>(() =>
    readStorage(FILTERS_KEY, DEFAULT_FILTERS)
  );
  const [ui, setUi] = useState<UiPersistedState>(() =>
    readStorage(UI_KEY, DEFAULT_UI)
  );

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const inspectorPanelRef = useRef<HTMLElement | null>(null);
  const trayAnchorPhotoIdRef = useRef<string | null>(null);
  const [trayScrollRequest, setTrayScrollRequest] = useState<{ photoId: string; seq: number } | null>(null);
  const requestTrayScrollToPhoto = useCallback((photoId: string) => {
    setTrayScrollRequest((prev) => ({ photoId, seq: (prev?.seq ?? 0) + 1 }));
  }, []);
  const focusedPhotoIdRef = useRef<string | null>(null);
  useEffect(() => { focusedPhotoIdRef.current = focusedPhotoId; }, [focusedPhotoId]);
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
    () => pages.map((pg) => (pg.id === activePageId
      ? { ...pg, document: doc, pageSetupOverride: diffPageSetup(projectPageSetup, doc.canvas) }
      : pg)),
    [pages, activePageId, doc, projectPageSetup]
  );
  const activePageSetupOverride = useMemo(
    () => diffPageSetup(projectPageSetup, doc.canvas),
    [projectPageSetup, doc.canvas]
  );

  // Stable agent short IDs: assign to anything new (frames/pages/photos
  // created in the GUI), persist via autosave/project records.
  useEffect(() => {
    if (agentIdsUpToDate(pagesWithActive, photos, agentIds)) return;
    const nextPages = JSON.parse(JSON.stringify(pagesWithActive)) as CollagePage[];
    const nextPhotos = JSON.parse(JSON.stringify(photos)) as PhotoItem[];
    const nextIds = JSON.parse(JSON.stringify(agentIds)) as AgentIdState;
    if (!ensureAgentIds(nextPages, nextPhotos, nextIds)) return;
    setAgentIds(nextIds);
    setPhotos(nextPhotos);
    setPages(nextPages);
    const active = nextPages.find((pg) => pg.id === activePageId);
    if (active) setHistory((prev) => histUpdateDraft(prev, active.document));
  }, [pagesWithActive, photos, agentIds, activePageId]);

  latestEditorRef.current = {
    pages: pagesWithActive,
    activePageId,
    pageSetup: projectPageSetup,
    photos,
    agentIds,
    sourceFolders,
    title: doc.title,
    historyPast: history.past.length,
  };

  const usageCounts = useMemo(() => computeUsageCounts(pagesWithActive), [pagesWithActive]);

  const missingPhotos = useMemo(
    () => photos.filter((p) => p.missing),
    [photos]
  );

  // Prune stale frame IDs after undo/redo or deletions.
  useEffect(() => {
    setSelectedFrameIdsRaw((prev) => {
      if (prev.length === 0) return prev;
      const alive = new Set(doc.frames.map((f) => f.id));
      const next = prev.filter((id) => alive.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [doc.frames]);

  useEffect(() => {
    const alive = new Set(photos.map((p) => p.id));
    setPhotoSelection((prev) => {
      if (prev.ids.length === 0) return prev;
      const next = prev.ids.filter((id) => alive.has(id));
      return next.length === prev.ids.length ? prev : normalizePhotoSelection(prev.mode, next);
    });
    setFocusedPhotoId((prev) => (prev && !alive.has(prev) ? null : prev));
  }, [photos]);

  const selectedFrames = useMemo(
    () => doc.frames.filter((f) => selectedFrameIds.includes(f.id)),
    [doc.frames, selectedFrameIds]
  );

  const selectedFrameId = useMemo(
    () => (selectedFrameIds.length > 0 ? selectedFrameIds[selectedFrameIds.length - 1] : null),
    [selectedFrameIds]
  );

  const selectedFrame = useMemo(
    () => (selectedFrameId ? doc.frames.find((f) => f.id === selectedFrameId) ?? null : null),
    [doc.frames, selectedFrameId]
  );

  const setSelectedFrameIds = useCallback((ids: string[]) => {
    const unique = Array.from(new Set(ids));
    setSelectedFrameIdsRaw(unique);
    if (unique.length === 0) {
      setEditingFrameId(null);
      setInspectorTab('canvas');
    } else {
      setInspectorTab('frame');
      if (unique.length > 1) {
        setEditingFrameId(null);
      } else {
        setEditingFrameId((prev) => (prev === unique[0] ? prev : null));
      }
    }
  }, []);

  // Sync inspector tab naturally on selection
  const setSelectedFrameId = useCallback(
    (id: string | null) => {
      setSelectedFrameIds(id ? [id] : []);
    },
    [setSelectedFrameIds]
  );

  const toggleFrameSelection = useCallback((id: string) => {
    setSelectedFrameIdsRaw((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
      if (next.length === 0) {
        setEditingFrameId(null);
        setInspectorTab('canvas');
      } else {
        setInspectorTab('frame');
        setEditingFrameId(null);
      }
      return next;
    });
  }, []);

  const selectAllFrames = useCallback(() => {
    const ids = doc.frames.map((f) => f.id);
    if (ids.length === 0) return;
    setSelectedFrameIds(ids);
  }, [doc.frames, setSelectedFrameIds]);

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

  // History primitives. A locked active page rejects all document edits.
  const activePageLocked = pages.find((pg) => pg.id === activePageId)?.locked ?? false;
  const lockedToastAt = useRef(0);
  const guardPageLocked = useCallback((): boolean => {
    if (!activePageLocked) return false;
    const now = Date.now();
    if (now - lockedToastAt.current > 1500) {
      lockedToastAt.current = now;
      pushToast('Page locked. Unlock it in the page strip to edit', 'warn');
    }
    return true;
  }, [activePageLocked, pushToast]);

  const commitDoc = useCallback(
    (updater: (prev: CollageDocument) => CollageDocument, label: string, coalesceKey?: string) => {
      if (guardPageLocked()) return;
      editSeqRef.current += 1;
      setAgentRedoStack([]);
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
    editSeqRef.current += 1;
    setAgentRedoStack([]);
    setHistory((prev) => histCommit(prev, label));
  }, []);

  const cancelTx = useCallback(() => {
    setHistory((prev) => histCancel(prev));
  }, []);

  // --- Smart crop -------------------------------------------------------
  // Background indexing: never blocks open/switch/placement. Detections
  // arrive async; placement patches in when ready (draftDoc, so undo of
  // the placement removes both).
  // Inputs read via ref so tray scrolling (viewport ids) can schedule
  // a scope check without any React state change / app re-render.
  const smartScopeInputsRef = useRef({ photos, pagesWithActive, enabled: settings.smartCropEnabled });
  smartScopeInputsRef.current = { photos, pagesWithActive, enabled: settings.smartCropEnabled };
  const smartScopeTimerRef = useRef<number | null>(null);
  const scheduleSmartScope = useCallback(() => {
    if (!isTauri) return;
    if (smartScopeTimerRef.current !== null) window.clearTimeout(smartScopeTimerRef.current);
    smartScopeTimerRef.current = window.setTimeout(() => {
      smartScopeTimerRef.current = null;
      const { photos: phs, pagesWithActive: pgs, enabled } = smartScopeInputsRef.current;
      if (!enabled) return;
      // Adhoc scope: only placed + viewport-tray photos get ML.
      const placedIds = new Set<string>();
      for (const pg of pgs) for (const f of pg.document.frames) if (f.image) placedIds.add(f.image.photoId);
      const wanted = new Set([...placedIds, ...viewportTrayPhotoIdsRef.current]);
      const todo = phs.filter(
        (ph) => !ph.missing && wanted.has(ph.id)
          && !smartIndexedRef.current.has(ph.id)
          && !smartDetectionsRef.current[ph.id]
      );
      if (todo.length === 0) return;
      todo.forEach((ph) => smartIndexedRef.current.add(ph.id));
      void (async () => {
        try {
          const results = await smartIndex(todo);
          for (const ph of todo) {
            if (!results[ph.id]) smartIndexedRef.current.delete(ph.id);
          }
          for (const ph of todo) {
            const det = results[ph.id];
            if (!det) continue;
            const solved = await smartSolve(det, 1, null); // classes only
            if (solved) det.classes = solved.classes;
          }
          if (Object.keys(results).length > 0) {
            setSmartDetections((prev) => ({ ...prev, ...results }));
          }
        } catch {
          todo.forEach((ph) => smartIndexedRef.current.delete(ph.id));
        }
      })();
    }, 350);
  }, []);
  scheduleSmartScopeRef.current = scheduleSmartScope;
  useEffect(() => { scheduleSmartScope(); }, [photos, settings.smartCropEnabled, pagesWithActive, scheduleSmartScope]);

  const smartAppliedRef = useRef<Map<string, string>>(new Map());
  const applySmartCrop = useCallback(
    (frameId: string) => {
      if (!settings.smartCropEnabled || !isTauri) return;
      const seqAtStart = editSeqRef.current;
      const frame = doc.frames.find((f) => f.id === frameId);
      if (!frame?.image || frame.image.manualOverride) return;
      const photo = photosById[frame.image.photoId];
      if (!photo) return;
      const photoId = photo.id;
      void (async () => {
        let det = smartDetectionsRef.current[photoId];
        if (!det) {
          const results = await smartIndex([photo]).catch((): Record<string, SmartDetections> => ({}));
          det = results[photoId];
          if (det) setSmartDetections((prev) => ({ ...prev, [photoId]: det }));
        }
        if (!det) return;
        const aspect = smartFrameAspect(frame, doc.canvas);
        const pins = smartPinsRef.current[photoId] ?? null;
        // Backend aspect = window w/h in normalized coords = frame/photo aspect.
        const solved = await smartSolve(det, aspect / (photo.width / Math.max(1, photo.height)), pins);
        if (!solved) return;
        const pz = windowToPanZoom(solved.window, photo.width / Math.max(1, photo.height), aspect);
        // Undo/redo (or any newer edit) while solving: the restored
        // document must stay exact, never patched by a stale solve.
        if (editSeqRef.current !== seqAtStart) {
          if (smartAppliedRef.current.get(frameId) === `${photoId}@${aspect.toFixed(3)}`) {
            smartAppliedRef.current.delete(frameId);
          }
          return;
        }
        draftDoc((prev) => ({
          ...prev,
          frames: prev.frames.map((f) => {
            if (f.id !== frameId || !f.image || f.image.photoId !== photoId) return f;
            if (f.image.manualOverride) return f;
            const next: Frame = {
              ...f,
              image: { ...f.image, panX: pz.panX, panY: pz.panY, zoom: pz.zoom, smartReason: solved.reason },
            };
            return clampFrameImage(next, prev.canvas, photo.width, photo.height);
          }),
        }));
      })();
    },
    [doc, photosById, settings.smartCropEnabled, draftDoc]
  );

  // Apply smart crop whenever a frame gains a photo or its aspect
  // changes (place / auto-arrange / template / resize). Manual crop
  // override always wins.
  useEffect(() => {
    if (!settings.smartCropEnabled) return;
    for (const f of doc.frames) {
      if (!f.image || f.image.manualOverride) continue;
      const aspect = smartFrameAspect(f, doc.canvas);
      const sig = `${f.image.photoId}@${aspect.toFixed(3)}`;
      if (smartAppliedRef.current.get(f.id) === sig) continue;
      if (!smartDetections[f.image.photoId]) continue; // wait for indexing
      smartAppliedRef.current.set(f.id, sig);
      applySmartCrop(f.id);
    }
  }, [doc.frames, doc.canvas, settings.smartCropEnabled, smartDetections, applySmartCrop]);

  const toggleSmartPin = useCallback(
    (photoId: string, faceIndex: number) => {
      const det = smartDetectionsRef.current[photoId];
      if (!det) return;
      setSmartPins((prev) => {
        const cur = prev[photoId] ?? det.faces.map((_, i) => det.classes?.[i] === 'Subject');
        const next = [...cur];
        next[faceIndex] = !next[faceIndex];
        return { ...prev, [photoId]: next };
      });
      // Re-solve frames showing this photo (pinsRef updates via effect;
      // small delay lets it land).
      window.setTimeout(() => {
        doc.frames
          .filter((f) => f.image?.photoId === photoId && !f.image.manualOverride)
          .forEach((f) => applySmartCrop(f.id));
      }, 30);
    },
    [doc.frames, applySmartCrop]
  );

  // After undo/redo the restored crops are exact by definition: mark
  // their smart-crop signatures applied so the effect does not re-solve
  // (and mutate) the restored document.
  const seedSmartApplied = useCallback((restored: CollageDocument) => {
    for (const f of restored.frames) {
      if (!f.image) continue;
      const aspect = smartFrameAspect(f, restored.canvas);
      smartAppliedRef.current.set(f.id, `${f.image.photoId}@${aspect.toFixed(3)}`);
    }
  }, []);

  // --- Agent interface (live IPC) -------------------------------------
  // One agent edit batch = one undo transaction across all pages.
  const agentSnapshot = useCallback((): AgentTxSnapshot => ({
    pages: JSON.parse(JSON.stringify(pagesWithActive)) as CollagePage[],
    activePageId,
    pageSetup: { ...projectPageSetup },
    photos: JSON.parse(JSON.stringify(photos)) as PhotoItem[],
    agentIds: JSON.parse(JSON.stringify(agentIds)) as AgentIdState,
    history,
    pageHistories: new Map(pageHistories.current),
    selectedFrameIds: [...selectedFrameIds],
  }), [pagesWithActive, activePageId, projectPageSetup, photos, agentIds, history, selectedFrameIds]);

  const restoreAgentSnapshot = useCallback((snap: AgentTxSnapshot) => {
    seedSmartApplied(snap.history.present);
    pageHistories.current = new Map(snap.pageHistories);
    setProjectPageSetup(snap.pageSetup);
    setPages(snap.pages);
    setActivePageId(snap.activePageId);
    setPhotos(snap.photos);
    setAgentIds(snap.agentIds);
    setHistory(snap.history);
    setSelectedFrameIdsRaw(snap.selectedFrameIds);
  }, [seedSmartApplied]);

  const applyAgentProject = useCallback((
    next: { pages: CollagePage[]; photos: PhotoItem[]; agentIds: AgentIdState; activePageId?: string; pageSetup?: CanvasConfig },
    label = 'Agent edit'
  ) => {
    const before = agentSnapshot();
    const keepActive = next.pages.some((pg) => pg.id === activePageId)
      ? activePageId
      : (next.activePageId && next.pages.some((pg) => pg.id === next.activePageId)
        ? next.activePageId : next.pages[0]?.id);
    const activeDoc = next.pages.find((pg) => pg.id === keepActive)?.document ?? doc;
    const nextHistory = pushHistory(history, activeDoc, label);
    const after: AgentTxSnapshot = {
      pages: next.pages, activePageId: keepActive, pageSetup: next.pageSetup ?? projectPageSetup, photos: next.photos,
      agentIds: next.agentIds, history: nextHistory,
      pageHistories: new Map(), selectedFrameIds: [...selectedFrameIds],
    };
    pendingWriterRef.current = 'agent-live';
    setAgentUndoStack((prev) => [...prev.slice(-49),
      { before, after, seq: editSeqRef.current, label }]);
    setAgentRedoStack([]);
    // Other pages' per-page histories are stale after a batch; the batch
    // itself is the single undo step for them (documented trade-off).
    pageHistories.current.clear();
    if (next.pageSetup) setProjectPageSetup(next.pageSetup);
    setPages(next.pages);
    setActivePageId(keepActive);
    setPhotos(next.photos);
    setAgentIds(next.agentIds);
    setHistory(nextHistory);
    pushToast(`${label} applied (Ctrl+Z undoes the whole batch)`, 'success');
  }, [agentSnapshot, activePageId, doc, history, projectPageSetup, selectedFrameIds, pushToast]);

  // Whole-project transaction for mutations that live outside the
  // per-page document history (page add/delete/reorder/lock/rename,
  // library photo removal, relink, project rename). Same snapshot
  // stack + edit-seq interleave as agent batches: one Ctrl+Z reverts
  // the whole action, normal edits before/after keep their own steps.
  const applyProjectTx = useCallback((
    label: string,
    afterPartial: Partial<AgentTxSnapshot>
  ) => {
    const before = agentSnapshot();
    const after: AgentTxSnapshot = { ...before, ...afterPartial };
    setAgentUndoStack((prev) => [...prev.slice(-49),
      { before, after, seq: editSeqRef.current, label }]);
    setAgentRedoStack([]);
    pageHistories.current = new Map(after.pageHistories);
    setPages(after.pages);
    setActivePageId(after.activePageId);
    setPhotos(after.photos);
    setAgentIds(after.agentIds);
    setHistory(after.history);
    setSelectedFrameIdsRaw(after.selectedFrameIds);
  }, [agentSnapshot]);

  const agentUndoTop = agentUndoStack[agentUndoStack.length - 1];
  const agentRedoTop = agentRedoStack[agentRedoStack.length - 1];

  const undo = useCallback(() => {
    if (agentUndoTop && agentUndoTop.seq === editSeqRef.current) {
      setAgentUndoStack((prev) => prev.slice(0, -1));
      setAgentRedoStack((prev) => [...prev, agentUndoTop]);
      restoreAgentSnapshot(agentUndoTop.before);
      pushToast(`Undo: ${agentUndoTop.label}`);
      return;
    }
    if (guardPageLocked()) return;
    const { state, undoneLabel } = undoHistory(history);
    if (!undoneLabel) return;
    editSeqRef.current -= 1;
    seedSmartApplied(state.present);
    setHistory(state);
    pushToast(`Undo: ${undoneLabel}`);
  }, [agentUndoTop, restoreAgentSnapshot, pushToast, guardPageLocked, history, seedSmartApplied]);

  const redo = useCallback(() => {
    if (agentRedoTop && agentRedoTop.seq === editSeqRef.current) {
      setAgentRedoStack((prev) => prev.slice(0, -1));
      setAgentUndoStack((prev) => [...prev, agentRedoTop]);
      restoreAgentSnapshot(agentRedoTop.after);
      pushToast(`Redo: ${agentRedoTop.label}`);
      return;
    }
    if (guardPageLocked()) return;
    const { state, redoneLabel } = redoHistory(history);
    if (!redoneLabel) return;
    editSeqRef.current += 1;
    seedSmartApplied(state.present);
    setHistory(state);
    pushToast(`Redo: ${redoneLabel}`);
  }, [agentRedoTop, restoreAgentSnapshot, pushToast, guardPageLocked, history, seedSmartApplied]);

  // Live IPC sync + request handlers. Snapshot goes to Rust (socket
  // server); edit batches come back as events and apply as one
  // transaction. Revision = FNV-1a over pages/photoRefs/agentIds JSON,
  // identical to the Rust core, for optimistic concurrency.
  const agentRevision = useCallback((): string => {
    const photoRefs = photos.map((ph) => ({
      ...ph,
      ...(smartDetections[ph.id] ? { smartDetections: smartDetections[ph.id] } : {}),
    }));
    const text = `${canonicalJson(pagesWithActive)}|${canonicalJson(photoRefs)}|${canonicalJson(agentIds)}`;
    let hash = 0xcbf29ce484222325n;
    for (const byte of new TextEncoder().encode(text)) {
      hash ^= BigInt(byte);
      hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
    }
    return `r${hash.toString(16).padStart(16, '0')}`;
  }, [pagesWithActive, photos, smartDetections, agentIds]);

  const agentLiveRef = useRef<{
    apply: typeof applyAgentProject;
    undo: () => void;
    revision: () => string;
    project: () => { pages: CollagePage[]; photos: PhotoItem[]; agentIds: AgentIdState; activePageId: string; title: string; pageSetup: CanvasConfig };
    smartPlace: (pg: CollagePage, frame: Frame, photo: PhotoItem) => Promise<{ panX: number; panY: number; zoom: number; why: string } | null>;
  } | null>(null);
  agentLiveRef.current = {
    apply: applyAgentProject,
    undo,
    revision: agentRevision,
    project: () => ({
      pages: JSON.parse(JSON.stringify(pagesWithActive)) as CollagePage[],
      photos: JSON.parse(JSON.stringify(photos)) as PhotoItem[],
      agentIds: JSON.parse(JSON.stringify(agentIds)) as AgentIdState,
      activePageId, title: doc.title, pageSetup: { ...projectPageSetup },
    }),
    smartPlace: async (pg, frame, photo) => {
      // Synchronous inside the transaction: index (await worker) then
      // solve, so undo never races async smart indexing.
      let det = smartDetectionsRef.current[photo.id];
      if (!det && isTauri) {
        const results = await smartIndex([photo]).catch((): Record<string, SmartDetections> => ({}));
        det = results[photo.id];
        if (det) setSmartDetections((prev) => ({ ...prev, [photo.id]: det }));
      }
      if (!det) return null;
      const aspect = smartFrameAspect(frame, pg.document.canvas);
      const solved = await smartSolve(det, aspect / (photo.width / Math.max(1, photo.height)), null);
      if (!solved) return null;
      const pz = windowToPanZoom(solved.window, photo.width / Math.max(1, photo.height), aspect);
      return { panX: pz.panX, panY: pz.panY, zoom: pz.zoom, why: solved.reason };
    },
  };

  useEffect(() => {
    if (!isTauri) return;
    const t = window.setTimeout(() => {
      void (async () => {
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          const activePage = pagesWithActive.find((pg) => pg.id === activePageId);
          await invoke('agent_sync', {
            snapshot: {
              version: 1, title: doc.title, pages: pagesWithActive, activePageId, pageSetup: projectPageSetup,
              document: doc, sourceFolders, agentIds,
              photoRefs: photos.map((ph) => ({
                ...ph,
                ...(smartDetections[ph.id] ? { smartDetections: smartDetections[ph.id] } : {}),
              })),
            },
            selection: activePage
              ? { page: activePage.agentId ?? null, frame: selectedFrame?.agentId ?? null }
              : null,
            allowEdits: settings.allowAgentEdits,
            dpiThreshold: settings.dpiWarnThreshold,
            projectPath: currentProjectPath,
            revision: agentRevision(),
          });
        } catch { /* older backend / not ready */ }
      })();
    }, 150);
    return () => window.clearTimeout(t);
  }, [pagesWithActive, activePageId, doc, photos, smartDetections, agentIds,
    selectedFrame, settings.allowAgentEdits, settings.dpiWarnThreshold,
    currentProjectPath, sourceFolders, agentRevision, projectPageSetup]);

  useEffect(() => {
    if (!isTauri) return;
    let unlisteners: Array<() => void> = [];
    let cancelled = false;
    void (async () => {
      const { listen } = await import('@tauri-apps/api/event');
      const { invoke } = await import('@tauri-apps/api/core');
      const ack = (id: string, result: Record<string, unknown>) =>
        void invoke('agent_ack', { id, result }).catch(() => {});
      const toProject = (raw: Record<string, unknown>) => {
        const pages = raw.pages as CollagePage[];
        const refs = (raw.photoRefs as Array<Record<string, unknown>>) || [];
        const photos: PhotoItem[] = refs.map((r) => {
          const { smartDetections: det, ...rest } = r;
          if (det) {
            setSmartDetections((prev) => ({ ...prev, [String(r.id)]: det as SmartDetections }));
          }
          const width = Number(rest.width) || 0, height = Number(rest.height) || 0;
          const aspectRatio = Number(rest.aspectRatio) || (height ? width / height : 1);
          return {
            ...rest, width, height, aspectRatio,
            orientationType: (rest.orientationType as PhotoItem['orientationType']) ||
              (aspectRatio > 1.08 ? 'landscape' : aspectRatio < 1 / 1.08 ? 'portrait' : 'square'),
          } as PhotoItem;
        });
        return {
          pages, photos,
          agentIds: (raw.agentIds as AgentIdState) || {},
          activePageId: raw.activePageId as string | undefined,
          pageSetup: raw.pageSetup as CanvasConfig | undefined,
        };
      };
      const checkRevision = (base: unknown):
        { error: string; code: string; expected: string; current: string } | null => {
        if (typeof base !== 'string' || !agentLiveRef.current) return null;
        const current = agentLiveRef.current.revision();
        return base === current ? null : {
          error: `revision mismatch: project changed in Folio since the agent read it (expected ${base}, now ${current}); re-run state and retry`,
          code: 'revision_mismatch', expected: base, current,
        };
      };
      const subs = await Promise.all([
        listen<Record<string, unknown>>('agent-apply', (event) => {
          const { id, project, baseRevision } = event.payload;
          const stale = checkRevision(baseRevision);
          if (stale) { ack(String(id), stale); return; }
          const next = toProject(project as Record<string, unknown>);
          agentLiveRef.current?.apply(next);
          ack(String(id), { ok: true, project });
        }),
        listen<Record<string, unknown>>('agent-edit-request', (event) => {
          const { id, ops, baseRevision } = event.payload;
          const stale = checkRevision(baseRevision);
          if (stale) { ack(String(id), stale); return; }
          const live = agentLiveRef.current;
          if (!live) { ack(String(id), { error: 'Folio not ready' }); return; }
          void (async () => {
            try {
              const result = await executeAgentOps(live.project(), ops as AgentOp[], live.smartPlace);
              live.apply(result);
              ack(String(id), { ok: true, project: {
                pages: result.pages, pageSetup: result.pageSetup, photoRefs: result.photos,
                agentIds: result.agentIds, activePageId: result.activePageId,
              } });
            } catch (e) {
              ack(String(id), { error: e instanceof Error ? e.message : String(e) });
            }
          })();
        }),
        listen<Record<string, unknown>>('agent-undo-request', (event) => {
          const { id } = event.payload;
          const live = agentLiveRef.current;
          if (!live) { ack(String(id), { error: 'Folio not ready' }); return; }
          live.undo();
          // Project after undo is read on next sync; ack with current
          // pre-undo shape replaced by a fresh state request from Rust
          // snapshot update — send the live project after a tick.
          window.setTimeout(() => {
            const p = agentLiveRef.current?.project();
            ack(String(id), { ok: true, project: p ? {
              pages: p.pages, pageSetup: p.pageSetup, photoRefs: p.photos, agentIds: p.agentIds,
              activePageId: p.activePageId,
            } : undefined });
          }, 50);
        }),
      ]);
      if (cancelled) subs.forEach((u) => u());
      else unlisteners = subs;
    })();
    return () => { cancelled = true; unlisteners.forEach((u) => u()); };
  }, []);

  const resetSelection = useCallback(() => {
    setSelectedFrameIdsRaw([]);
    setEditingFrameId(null);
    setSwapSourceFrameId(null);
    setPlacementPhotoIds(null);
    setCanvasZoom(1);
    setCanvasPan({ x: 0, y: 0 });
  }, []);

  const replaceProject = useCallback(
    (nextPages: CollagePage[], nextActiveId?: string, nextPageSetup?: CanvasConfig | null) => {
      const raw = nextPages.length
        ? nextPages
        : [{ id: createPageId(), name: 'Page 1', document: createInitialDocument(), pageSetupOverride: null }];
      const { projectSetup, pages: list } = normalizeProjectSetup(raw, nextPageSetup);
      const active = list.find((pg) => pg.id === nextActiveId) ?? list[0];
      pageHistories.current.clear();
      // Replacing the whole project detaches it from the stored record it
      // came from; openProject/createProject re-attach right after calling.
      setCurrentProjectId(null);
      lastPersistedRef.current = null;
      suppressAutosaveRef.current = false;
      setProjectPageSetup(projectSetup);
      setPages(list);
      setActivePageId(active.id);
      setHistory(createHistoryState(active.document));
      resetSelection();
    },
    [resetSelection, setCurrentProjectId]
  );

  const replaceDocument = useCallback(
    (next: CollageDocument) => {
      replaceProject([{ id: createPageId(), name: 'Page 1', document: next }]);
    },
    [replaceProject]
  );

  const switchPage = useCallback(
    (pageId: string) => {
      const target = pagesWithActive.find((pg) => pg.id === pageId);
      if (!target) return;
      // Pages-zone cursor is the open page, whichever path switched it.
      setFocusedPageId(pageId);
      if (pageId === activePageId) return;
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
      canvas: { ...projectPageSetup },
      frames: doc.frames.map((f) => ({ ...f, id: createFrameId(), image: null, locked: false })),
    };
    const nextHistories = new Map(pageHistories.current);
    nextHistories.set(activePageId, history);
    applyProjectTx('Add page', {
      pages: [...pagesWithActive, { id, name: `Page ${pagesWithActive.length + 1}`, document: blank, pageSetupOverride: null }],
      activePageId: id,
      history: createHistoryState(blank),
      pageHistories: nextHistories,
      selectedFrameIds: [],
    });
    resetSelection();
  }, [activePageId, applyProjectTx, doc, history, pagesWithActive, projectPageSetup, resetSelection]);

  const duplicatePage = useCallback(
    (pageId: string) => {
      const src = pagesWithActive.find((pg) => pg.id === pageId);
      if (!src) return;
      const id = createPageId();
      const copy: CollageDocument = JSON.parse(JSON.stringify(src.document)) as CollageDocument;
      copy.frames = copy.frames.map((f) => ({ ...f, id: createFrameId() }));
      const idx = pagesWithActive.findIndex((pg) => pg.id === pageId);
      const next = [...pagesWithActive];
      next.splice(idx + 1, 0, { id, name: `${src.name} copy`, document: copy, pageSetupOverride: src.pageSetupOverride ?? null });
      const nextHistories = new Map(pageHistories.current);
      nextHistories.set(activePageId, history);
      applyProjectTx(`Duplicate ${src.name}`, {
        pages: next,
        activePageId: id,
        history: createHistoryState(copy),
        pageHistories: nextHistories,
        selectedFrameIds: [],
      });
      resetSelection();
    },
    [activePageId, applyProjectTx, history, pagesWithActive, resetSelection]
  );

  const deletePage = useCallback(
    (pageId: string) => {
      if (pagesWithActive.length <= 1) return;
      if (pagesWithActive.find((pg) => pg.id === pageId)?.locked) {
        pushToast('Page locked. Unlock it before deleting', 'warn');
        return;
      }
      const deleted = pagesWithActive.find((pg) => pg.id === pageId);
      const next = pagesWithActive.filter((pg) => pg.id !== pageId);
      const nextHistories = new Map(pageHistories.current);
      nextHistories.delete(pageId);
      const deletingActive = pageId === activePageId;
      applyProjectTx(`Delete ${deleted?.name ?? 'page'}`, {
        pages: next,
        activePageId: deletingActive ? next[0].id : activePageId,
        history: deletingActive
          ? (nextHistories.get(next[0].id) ?? createHistoryState(next[0].document))
          : history,
        pageHistories: nextHistories,
        selectedFrameIds: deletingActive ? [] : selectedFrameIds,
      });
      if (deletingActive) resetSelection();
    },
    [activePageId, applyProjectTx, history, pagesWithActive, resetSelection, pushToast, selectedFrameIds]
  );

  const renamePage = useCallback((pageId: string, name: string) => {
    const target = pagesWithActive.find((pg) => pg.id === pageId);
    if (!target || target.name === name) return;
    applyProjectTx(`Rename ${target.name}`, {
      pages: pagesWithActive.map((pg) => (pg.id === pageId ? { ...pg, name } : pg)),
    });
  }, [applyProjectTx, pagesWithActive]);

  const togglePageLock = useCallback(
    (pageId: string) => {
      const target = pagesWithActive.find((pg) => pg.id === pageId);
      if (!target) return;
      applyProjectTx(target.locked ? `Unlock ${target.name}` : `Lock ${target.name}`, {
        pages: pagesWithActive.map((pg) => (pg.id === pageId ? { ...pg, locked: !pg.locked } : pg)),
      });
      pushToast(target.locked ? 'Page unlocked' : 'Page locked. Edits blocked', 'success');
    },
    [applyProjectTx, pagesWithActive, pushToast]
  );

  const movePage = useCallback(
    (pageId: string, dir: -1 | 1) => {
      const idx = pagesWithActive.findIndex((pg) => pg.id === pageId);
      const swap = idx + dir;
      if (idx < 0 || swap < 0 || swap >= pagesWithActive.length) return;
      const next = [...pagesWithActive];
      [next[idx], next[swap]] = [next[swap], next[idx]];
      applyProjectTx(`Move ${pagesWithActive[idx].name}`, { pages: next });
    },
    [applyProjectTx, pagesWithActive]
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
      applyProjectTx(`Reorder ${moved.name}`, { pages: next });
    },
    [applyProjectTx, pagesWithActive]
  );

  // --- Stored projects -------------------------------------------------
  // Per-project autosave: debounced write of the open project record.
  // A fresh (unstored) editor only becomes a record once the user has
  // actually changed something, so a fresh profile stays project-free
  // (editor + sample photos) until the first real edit.
  const flushAutosave = useCallback(async (): Promise<void> => {
    // Serialize writes: a flush-before-switch must not race the debounced
    // autosave into creating a duplicate record for a fresh editor.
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
    // Pre-write guard (replaces the old 2.5s watcher): if the record
    // on disk is neither our last write nor what's in the editor,
    // something external changed it — warn and refuse to overwrite.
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
    // Claim the signature before awaiting so a concurrent flush-before-switch
    // does not double-write; restored on failure so the next edit retries.
    lastPersistedRef.current = { projectId: record.id, signature };
    // Register as own before the write lands: the watcher may read this
    // exact content (or the previous save) at any point during the write.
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
  }, [clearAutosave, pushToast, rememberOwnSignature, setCurrentProjectId, upsertProjectEntry]);

  useEffect(() => {
    if (!bootDoneRef.current || suppressAutosaveRef.current) return;
    const t = window.setTimeout(() => {
      void flushAutosave().catch(() => {
        // best-effort; signature was rolled back, next change retries
      });
    }, 800);
    return () => window.clearTimeout(t);
  }, [pagesWithActive, activePageId, projectPageSetup, photos, sourceFolders, currentProjectId, flushAutosave]);

  const refreshProjects = useCallback(async () => {
    try {
      const res = await listProjectRecordsWithWarningsApi();
      setProjectEntries(res.entries);
      setCorruptProjects(res.warnings);
    } catch {
      // keep the locally known list
    }
  }, [setProjectEntries]);

  const openPicker = useCallback(() => {
    setPickerOpen(true);
    void (async () => {
      try {
        await flushAutosave();
      } catch { /* list still shows last persisted state */ }
      await refreshProjects();
    })();
  }, [flushAutosave, refreshProjects, setPickerOpen]);

  const closePicker = useCallback(() => {
    // Start screen (projects exist, none open) cannot be dismissed into the
    // placeholder editor; with nothing stored there is nothing to pick.
    if (currentProjectIdRef.current || projectsRef.current.length === 0) {
      setPickerOpen(false);
    }
  }, [setPickerOpen]);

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

  const abortActiveScan = useCallback(() => {
    const id = activeScanIdRef.current;
    if (!id) return;
    activeScanIdRef.current = null;
    void cancelScanApi(id);
    setScanProgress(null);
    setScanErrors([]);
    setLoadingLibrary(false);
  }, []);

  const openProject = useCallback(
    async (id: string): Promise<boolean> => {
      // Same-project reopen reloads external (headless agent) edits,
      // but never clobbers unsaved GUI edits: clean editor + changed
      // disk record -> reload without flushing; dirty editor -> keep
      // GUI state and say so; unchanged disk -> just close picker.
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
        skipFlush = true; // flushing would overwrite the external edit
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
      // Open instantly from stored metadata (thumbs are cache files keyed
      // by photo id). Re-resolving runs in the background and merges in.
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
      setAgentUndoStack([]); setAgentRedoStack([]); editSeqRef.current = 0;
      setSourceFolders(nextFolders);
      setCurrentProjectPath(null);
      setCurrentProjectId(id);
      rememberOwnSignature(id, recordSignature(record));
      lastPersistedRef.current = {
        projectId: id,
        signature: editorSignature({
          pages: normalizeProjectSetup(nextPages, record.state.pageSetup).pages,
          activePageId: nextActiveId,
          pageSetup: normalizeProjectSetup(nextPages, record.state.pageSetup).projectSetup,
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
    [abortActiveScan, flushAutosave, pushToast, refreshProjects, rememberOwnSignature, replaceProject, setCurrentProjectId, setPickerOpen]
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
  }, [openProject, pushToast, refreshProjects]);

  // No disk watcher poll (Mathieu, 2026-12-27): the project file is
  // private to Folio; headless CLI/MCP writes ping the GUI over live
  // IPC ('project-changed-on-disk' below), palette Reload covers the
  // manual case, and flushAutosave checks disk before every write so
  // an external change is never silently overwritten. The 2.5s poll
  // kept misclassifying own writes (template apply, Smart Compose)
  // and reloading mid-edit.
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
          // openProject same-id path: clean editor reloads, dirty
          // editor keeps GUI edits and warns. No silent clobber.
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
    return () => { cancelled = true; unlisten?.(); };
  }, [openProject, pushToast]);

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
    // New projects are genuinely blank: no inherited photos or missing links.
    const nextPhotos: PhotoItem[] = [];
    const nextFolders: Array<{ path: string; recursive: boolean }> = [];
    const now = new Date().toISOString();
    const record: StoredProjectRecord = {
      id: createProjectId(),
      title,
      createdAt: now,
      modifiedAt: now,
      lastWriter: 'gui',
      state: { pages: [page], activePageId: page.id, pageSetup: page.document.canvas, photos: nextPhotos, sourceFolders: nextFolders },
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
    setAgentIds({}); setAgentUndoStack([]); setAgentRedoStack([]); editSeqRef.current = 0;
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
  }, [abortActiveScan, flushAutosave, pushToast, replaceProject, setCurrentProjectId, setPickerOpen, upsertProjectEntry]);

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
          return p
            ? { ...f, image: createDefaultFrameImage(p.id, settings.defaultCoverLock) }
            : f;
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
      setAgentIds({}); setAgentUndoStack([]); setAgentRedoStack([]); editSeqRef.current = 0;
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
  }, [abortActiveScan, flushAutosave, pushToast, replaceProject, setCurrentProjectId, setPickerOpen, settings.defaultCoverLock, upsertProjectEntry]);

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
    [flushAutosave, pushToast, upsertProjectEntry]
  );

  const deleteProject = useCallback(
    async (id: string): Promise<boolean> => {
      const entry = projectsRef.current.find((e) => e.record.id === id);
      if (!entry) return false;
      if (id === currentProjectIdRef.current) {
        try {
          await flushAutosave();
        } catch { /* deleting anyway */ }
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
          // Editor still shows the deleted project behind the picker; block
          // autosave from resurrecting it until another project is opened.
          suppressAutosaveRef.current = true;
          setPickerOpen(true);
        } else {
          replaceProject([
            { id: createPageId(), name: 'Page 1', document: createInitialDocument() },
          ]);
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
      flushAutosave,
      pushToast,
      replaceProject,
      setCurrentProjectId,
      setPickerOpen,
      setProjectEntries,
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
        } catch { /* rename write below may still succeed */ }
        // Rename from the live editor snapshot so pending edits are kept.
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
    [applyProjectTx, flushAutosave, history, pushToast, upsertProjectEntry]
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
        record = currentId
          ? projectsRef.current.find((e) => e.record.id === currentId)?.record
          : undefined;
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
    [flushAutosave, pushToast]
  );

  const importProject = useCallback(async (): Promise<string | null> => {
    let record: StoredProjectRecord | null;
    try {
      record = await importProjectApi();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Import failed', 'error');
      return null;
    }
    if (!record) return null; // user cancelled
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

  // Boot: list stored projects; migrate a legacy autosave into a record when
  // no projects exist yet; picker is the start screen iff projects exist,
  // otherwise seed a real stored example project so users start cleanly.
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
        entries = null; // project storage unavailable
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
          // fall through to restoring the autosave straight into the editor
        }
      }

      if (legacy) {
        // Storage unavailable / migration failed: restore the autosave into
        // the editor (old recovery path) and keep it until a project write
        // succeeds, at which point flushAutosave clears it.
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

      // Fresh profile: seed a stored example project and open it directly.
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


  const setLibrary = useCallback(
    (nextPhotos: PhotoItem[], folders?: Array<{ path: string; recursive: boolean }>, append = false) => {
      // A photo whose content hash changed (file replaced/edited)
      // invalidates its smart detections — that photo only. Unchanged
      // hashes keep detections, so a metadata rescan re-runs no ML.
      const prevById = new Map(photosRef.current.map((p) => [p.id, p]));
      const changedIds = nextPhotos
        .filter((p) => {
          const prev = prevById.get(p.id);
          return prev && prev.hash !== p.hash;
        })
        .map((p) => p.id);
      if (changedIds.length > 0) {
        for (const id of changedIds) smartIndexedRef.current.delete(id);
        setSmartDetections((prev) => {
          const next = { ...prev };
          for (const id of changedIds) delete next[id];
          return next;
        });
      }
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

  const clearScanErrors = useCallback(() => {
    setScanErrors([]);
  }, []);

  /// Unsupported / undecodable import files: count + names in the toast,
  /// full name + reason list in the tray panel. Never a silent skip.
  const reportImportErrors = useCallback(
    (errors: ScanErrorItem[]) => {
      if (errors.length === 0) return;
      setScanErrors((prev) => [...prev, ...errors]);
      const names = errors.slice(0, 3).map((e) => e.file).join(', ');
      const more = errors.length > 3 ? ` +${errors.length - 3} more` : '';
      pushToast(
        `${errors.length} file${errors.length === 1 ? '' : 's'} not imported: ${names}${more} — details in tray`,
        'warn'
      );
    },
    [pushToast]
  );

  const cancelFolderScan = useCallback(() => {
    const id = activeScanIdRef.current;
    if (!id) return;
    setScanProgress((prev) => (prev && prev.scanId === id ? { ...prev, cancelled: true } : prev));
    void cancelScanApi(id);
  }, []);

  // Rescan source folders in append mode, metadata only: EXIF/stars/
  // dates refresh from file headers, placements/used state survive,
  // and unchanged photos keep thumbs + smart detections (no decode,
  // no ML). A file whose bytes changed gets a full inspect; a pure
  // mtime/touch change still skips decode. setLibrary evicts smart
  // detections for hash-changed photos.
  const reindexLibrary = useCallback(async (): Promise<boolean> => {
    if (sourceFolders.length === 0) { pushToast('No source folders to rescan', 'info'); return false; }
    let ok = true;
    for (const f of sourceFolders) {
      const stepOk = await startFolderScanRef.current(f.path, f.recursive, true, true);
      if (!stepOk) {
        ok = false;
        break;
      }
    }
    if (ok) pushToast('Library rescanned (EXIF/stars refreshed)', 'success');
    return ok;
  }, [sourceFolders, pushToast]);

  const startFolderScan = useCallback(
    async (folder: string, recursive: boolean, append: boolean, metadataOnly = false): Promise<boolean> => {
      const prevId = activeScanIdRef.current;
      if (prevId) void cancelScanApi(prevId);

      const scanId = `scan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const session = projectSessionRef.current;
      activeScanIdRef.current = scanId;
      let firstBatch = true;
      let streamedAny = false;

      setLoadingLibrary(true);
      setScanErrors([]);
      setScanProgress({
        scanId,
        phase: 'discovering',
        discovered: 0,
        processed: 0,
        total: 0,
        currentFile: '',
        cancelled: false,
      });

      try {
        const res = await scanFolderStreamApi(folder, recursive, {
          scanId,
          metadataOnly,
          onProgress: (ev) => {
            if (activeScanIdRef.current === scanId && projectSessionRef.current === session) {
              setScanProgress(ev);
            }
          },
          onBatch: (ev) => {
            if (activeScanIdRef.current !== scanId || projectSessionRef.current !== session || ev.photos.length === 0) return;
            streamedAny = true;
            if (!append && firstBatch) {
              firstBatch = false;
              setLibrary(ev.photos, [{ path: folder, recursive }], false);
            } else {
              firstBatch = false;
              setLibrary(ev.photos, undefined, true);
            }
          },
        });
        if (activeScanIdRef.current !== scanId || projectSessionRef.current !== session) return false;
        if (res.errors && res.errors.length > 0) {
          setScanErrors(res.errors);
        }
        if (res.cancelled) {
          if (streamedAny || res.photos.length > 0) {
            setLibrary(res.photos, [{ path: res.folder, recursive: res.recursive }], append);
          }
          pushToast(
            res.photos.length > 0
              ? `Scan cancelled (${res.photos.length} loaded)`
              : 'Scan cancelled',
            'info'
          );
          return false;
        }
        setLibrary(res.photos, [{ path: res.folder, recursive: res.recursive }], append);
        if (!metadataOnly) {
          pushToast(`Loaded ${res.photos.length} photo${res.photos.length === 1 ? '' : 's'}`, 'success');
        }
        if (res.errors.length > 0) {
          const names = res.errors.slice(0, 3).map((e) => e.file).join(', ');
          const more = res.errors.length > 3 ? ` +${res.errors.length - 3} more` : '';
          pushToast(
            `${res.errors.length} file${res.errors.length === 1 ? '' : 's'} not imported: ${names}${more} — details in tray`,
            'warn'
          );
        } else if (res.skipped > 0) {
          pushToast(`Skipped ${res.skipped} unreadable file${res.skipped === 1 ? '' : 's'}`, 'warn');
        }
        return true;
      } catch (err) {
        if (activeScanIdRef.current === scanId && projectSessionRef.current === session) {
          pushToast(err instanceof Error ? err.message : 'Scan failed', 'error');
        }
        return false;
      } finally {
        if (activeScanIdRef.current === scanId && projectSessionRef.current === session) {
          activeScanIdRef.current = null;
          setScanProgress(null);
          setLoadingLibrary(false);
        }
      }
    },
    [pushToast, setLibrary]
  );
  startFolderScanRef.current = startFolderScan;

  const updatePhotoItems = useCallback((items: PhotoItem[]) => {
    if (items.length === 0) return;
    const byId = new Map(items.map((it) => [it.id, it]));
    applyProjectTx(items.length === 1 ? 'Relink photo' : `Relink ${items.length} photos`, {
      photos: photos.map((p) => byId.get(p.id) ?? p),
    });
  }, [applyProjectTx, photos]);

  const updatePhotoItem = useCallback((updated: PhotoItem) => {
    updatePhotoItems([updated]);
  }, [updatePhotoItems]);

  const requestDeletePhotos = useCallback((ids: string[]) => {
    const unique = Array.from(new Set(ids)).filter((id) => Boolean(photosById[id]));
    if (unique.length === 0) return;
    setPendingDeletePhotoIds(unique);
  }, [photosById]);

  const cancelDeletePhotos = useCallback(() => {
    setPendingDeletePhotoIds(null);
  }, []);

  const removePhotosFromLibrary = useCallback(
    (photoIds: string[]) => {
      const targetSet = new Set(photoIds);
      if (targetSet.size === 0) return;
      const label =
        targetSet.size === 1 ? 'Remove photo from library' : `Remove ${targetSet.size} photos from library`;
      // One grouped project transaction: library entries + frame
      // references on every page revert together on a single Ctrl+Z.
      const nextHistories = new Map(pageHistories.current);
      let activeAffected = false;
      const nextPages = pagesWithActive.map((pg) => {
        let changed = false;
        const nextFrames = pg.document.frames.map((f) => {
          if (f.image?.photoId && targetSet.has(f.image.photoId)) {
            changed = true;
            return { ...f, image: null };
          }
          return f;
        });
        if (!changed) return pg;
        if (pg.id === activePageId) activeAffected = true;
        else nextHistories.delete(pg.id);
        return { ...pg, document: { ...pg.document, frames: nextFrames } };
      });
      const activeDoc = nextPages.find((pg) => pg.id === activePageId)?.document ?? doc;
      applyProjectTx(label, {
        pages: nextPages,
        photos: photos.filter((p) => !targetSet.has(p.id)),
        history: activeAffected ? pushHistory(history, activeDoc, label) : history,
        pageHistories: nextHistories,
      });
      if (editingFrameId) {
        const ef = doc.frames.find((f) => f.id === editingFrameId);
        if (ef?.image?.photoId && targetSet.has(ef.image.photoId)) {
          setEditingFrameId(null);
        }
      }
      setPhotoSelection((prev) => normalizePhotoSelection(prev.mode, prev.ids.filter((id) => !targetSet.has(id))));
      setFocusedPhotoId((prev) => (prev && targetSet.has(prev) ? null : prev));
      setPendingDeletePhotoIds(null);
      pushToast(
        `Removed ${targetSet.size} photo${targetSet.size === 1 ? '' : 's'} from library`,
        'info'
      );
    },
    [activePageId, applyProjectTx, doc, editingFrameId, history, pagesWithActive, photos, pushToast]
  );

  const enterImageEdit = useCallback((frameId: string) => {
    const f = doc.frames.find((x) => x.id === frameId);
    if (!f || !f.image) return;
    setSelectedFrameIdsRaw([frameId]);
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
      pushToast('Frame locked. Press P to unlock', 'warn');
      return;
    }
    setEditingFrameId(null);
    setSelectedFrameIdsRaw([frameId]);
    setSwapSourceFrameId(frameId);
    pushToast('Click another frame or press 1–9 to swap photos (Esc to cancel)');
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
        pushToast('Frame locked. Press P to unlock', 'warn');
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
  const reflowForCanvas = useCallback((prev: CollageDocument, nextCanvas: CanvasConfig): CollageDocument => {
    const spacingChanged = prev.canvas.gutterMm !== nextCanvas.gutterMm
      || prev.canvas.outerMarginMm !== nextCanvas.outerMarginMm
      || prev.canvas.linkMargins !== nextCanvas.linkMargins;
    const sizeChanged = prev.canvas.widthMm !== nextCanvas.widthMm
      || prev.canvas.heightMm !== nextCanvas.heightMm;
    let nextFrames = prev.frames;
    if (spacingChanged && prev.activeTemplateId !== 'overlap-stack') {
      // Template pages re-solve from template slots; every other placed
      // layout (Smart Compose, manual, template with frames added/removed)
      // re-solves its existing geometry for the new gutter/margin —
      // previously those pages silently kept the old spacing.
      const tpl = prev.activeTemplateId
        ? LAYOUT_TEMPLATES.find((t) => t.id === prev.activeTemplateId) : undefined;
      const slots = tpl ? buildTemplateSlots(tpl, nextCanvas, ui.autoAdaptTemplates) : null;
      const solved = slots && slots.length === prev.frames.length
        ? prev.frames.map((f, idx) => ({ ...f, x: slots[idx].x, y: slots[idx].y, w: slots[idx].w, h: slots[idx].h }))
        : reflowFramesForSpacing(prev.frames, prev.canvas, nextCanvas);
      nextFrames = solved.map((updated) => {
        const ph = updated.image ? photosById[updated.image.photoId] : undefined;
        return ph && updated.image ? clampFrameImage(updated, nextCanvas, ph.width, ph.height) : updated;
      });
    }
    if (sizeChanged) {
      nextFrames = nextFrames.map((f) => {
        const ph = f.image ? photosById[f.image.photoId] : undefined;
        return ph && f.image ? clampFrameImage(f, nextCanvas, ph.width, ph.height) : f;
      });
    }
    return { ...prev, canvas: nextCanvas, frames: nextFrames };
  }, [photosById, ui.autoAdaptTemplates]);

  /** Page-scope edit: writes an override group on the active page only
   * (override is derived from effective canvas vs project default). */
  const updateCanvas = useCallback(
    (patch: Partial<CanvasConfig>, label = 'Update canvas', coalesceKey?: string) => {
      commitDoc((prev) => reflowForCanvas(prev, applyCanvasPatch(prev.canvas, patch)), label, coalesceKey);
    },
    [commitDoc, reflowForCanvas]
  );

  const resetPageSetup = useCallback(() => {
    commitDoc((prev) => reflowForCanvas(prev, { ...projectPageSetup }), 'Reset page setup to project');
    pushToast('Page setup reset to project', 'success');
  }, [commitDoc, projectPageSetup, pushToast, reflowForCanvas]);

  /** Project-scope change as one undoable multi-page transaction.
   * 'update': inheriting pages follow, overridden groups stay.
   * 'apply-all': overrides custom pages too. Locked pages always keep
   * their effective setup unchanged and are reported. */
  const applyProjectSetup = useCallback((
    nextSetup: CanvasConfig,
    mode: 'update' | 'apply-all',
    label: string,
    coalesceKey?: string,
  ) => {
    const { pages: nextPages, lockedKept } = applyProjectSetupToPages(
      pagesWithActive, nextSetup, mode, reflowForCanvas);
    const activeDoc = nextPages.find((pg) => pg.id === activePageId)?.document ?? doc;
    const before = agentSnapshot();
    const nextHistory = pushHistory(history, activeDoc, label, coalesceKey);
    const after: AgentTxSnapshot = {
      pages: nextPages, activePageId, pageSetup: nextSetup, photos,
      agentIds, history: nextHistory, pageHistories: new Map(), selectedFrameIds: [...selectedFrameIds],
    };
    const top = agentUndoStack[agentUndoStack.length - 1];
    if (coalesceKey && top && top.label === label && top.seq === editSeqRef.current) {
      setAgentUndoStack((prev) => [...prev.slice(0, -1), { ...top, after }]);
    } else {
      editSeqRef.current += 1;
      setAgentUndoStack((prev) => [...prev.slice(-49),
        { before, after, seq: editSeqRef.current, label }]);
    }
    setAgentRedoStack([]);
    pageHistories.current.clear();
    setProjectPageSetup(nextSetup);
    setPages(nextPages);
    setHistory(nextHistory);
    if (lockedKept > 0) {
      pushToast(`${lockedKept} locked page${lockedKept === 1 ? '' : 's'} kept its setup. Unlock to apply project setup`, 'warn');
    }
  }, [activePageId, agentIds, agentSnapshot, agentUndoStack, doc, history, pagesWithActive, photos, pushToast, reflowForCanvas, selectedFrameIds]);

  const updateProjectPageSetup = useCallback(
    (patch: Partial<CanvasConfig>, label = 'Update project page setup', coalesceKey?: string) => {
      applyProjectSetup(applyCanvasPatch(projectPageSetup, patch), 'update', label, coalesceKey);
    },
    [applyProjectSetup, projectPageSetup]
  );

  const applyProjectSetupToAll = useCallback(() => {
    applyProjectSetup({ ...projectPageSetup }, 'apply-all', 'Apply project setup to all pages');
    pushToast('Project setup applied to all unlocked pages', 'success');
  }, [applyProjectSetup, projectPageSetup, pushToast]);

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
      const placedCount = doc.frames.filter((f) => f.image).length;
      const dropped = Math.max(0, placedCount - tpl.frameCount);
      if (dropped > 0)
        pushToast(`Applied "${tpl.name}" — ${dropped} photo${dropped === 1 ? '' : 's'} removed (fewer slots, undo available)`, 'warn');
      else pushToast(`Applied "${tpl.name}" (photos preserved)`, 'success');
    },
    [commitDoc, doc.frames, photosById, pushToast, ui.autoAdaptTemplates, ui.autoMatchOrientation]
  );

  const generateBsp = useCallback(
    (count?: number) => {
      if (count !== undefined && count < doc.frames.length)
        pushToast(`Kept all ${doc.frames.length} frames — shuffle never drops placed photos`, 'warn');
      commitDoc((prev) => {
        const n = resolveShuffleCount(count, prev.frames.length);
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
    [commitDoc, doc.frames.length, photosById, pushToast, ui.autoMatchOrientation]
  );

  const shuffleHarmonious = useCallback(
    (count?: number, allowedRatios?: number[], comboId?: string) => {
      if (count !== undefined && count < doc.frames.length)
        pushToast(`Kept all ${doc.frames.length} frames — shuffle never drops placed photos`, 'warn');
      commitDoc((prev) => {
        const n = resolveShuffleCount(count, prev.frames.length);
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
    [commitDoc, doc.frames.length, photosById, pushToast, ui.autoMatchOrientation]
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
        photosToSmartSpecs(sourcePhotos, settings.smartComposeUseStars),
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
    pushToast(settings.smartComposeUseStars ? 'Smart-composed layout matching photo ratios & ratings' : 'Smart-composed layout matching photo ratios (stars ignored)', 'success');
  }, [commitDoc, photos, photosById, pushToast, settings.defaultCoverLock, settings.smartComposeUseStars]);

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

  const composeFromPhotos = useCallback(
    (photoIds: string[], normX = 0.5, normY = 0.5) => {
      if (guardPageLocked()) return;
      const validPhotos = photoIds
        .map((id) => photosById[id])
        .filter((p): p is PhotoItem => Boolean(p && !p.missing));
      if (validPhotos.length === 0) return;
      if (validPhotos.length === 1) {
        addFrameWithPhoto(validPhotos[0].id, normX, normY);
        return;
      }
      commitDoc((prev) => {
        const nextSeed = prev.layoutSeed + 37;
        const firstRadius = prev.frames[0]?.cornerRadiusMm ?? 0;
        const sharedRadius =
          prev.frames.length > 0 && prev.frames.every((f) => f.cornerRadiusMm === firstRadius)
            ? firstRadius
            : 0;
        const res = generateSmartPhotoLayout(
          photosToSmartSpecs(validPhotos, settings.smartComposeUseStars),
          prev.canvas,
          nextSeed
        );
        const frames: Frame[] = res.slots.map((s, idx) => {
          const pid = s.assignedPhotoId;
          const p = pid ? photosById[pid] : undefined;
          const raw: Frame = {
            id: createFrameId(),
            x: s.x,
            y: s.y,
            w: s.w,
            h: s.h,
            zIndex: idx + 1,
            cornerRadiusMm: sharedRadius,
            aspectLock: 'free',
            image: pid ? createDefaultFrameImage(pid, settings.defaultCoverLock) : null,
          };
          return p && raw.image ? clampFrameImage(raw, prev.canvas, p.width, p.height) : raw;
        });
        return { ...prev, frames, layoutSeed: nextSeed, activeTemplateId: null };
      }, `Auto-arrange ${validPhotos.length} photos`);
      setEditingFrameId(null);
      setSelectedFrameIdsRaw([]);
      pushToast(`Auto-arranged ${validPhotos.length} photos into draft layout`, 'success');
    },
    [addFrameWithPhoto, commitDoc, guardPageLocked, photosById, pushToast, settings.defaultCoverLock]
  );

  const placePhotoInFrame = useCallback(
    (frameId: string, photoId: string) => {
      const target = doc.frames.find((f) => f.id === frameId);
      if (target?.locked) {
        pushToast('Frame locked. Press P to unlock', 'warn');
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

  const setActiveZone = useCallback(
    (zone: WorkspaceZone, opts?: { focusControl?: boolean }) => {
      setActiveZoneRaw(zone);
      if (zone === 'tray') {
        setUi((prev) => (prev.leftCollapsed ? { ...prev, leftCollapsed: false } : prev));
        if (
          opts?.focusControl &&
          document.activeElement instanceof HTMLElement &&
          document.activeElement !== document.body
        ) {
          document.activeElement.blur();
        }
        setFocusedPhotoId((prev) => {
          if (prev && visibleTrayPhotoIds.includes(prev)) return prev;
          return visibleTrayPhotoIds[0] ?? null;
        });
        return;
      }
      if (zone === 'canvas') {
        if (
          opts?.focusControl &&
          document.activeElement instanceof HTMLElement &&
          document.activeElement !== document.body &&
          !document.activeElement.closest('#canvas-workspace')
        ) {
          document.activeElement.blur();
        }
        return;
      }
      if (zone === 'pages') {
        if (
          opts?.focusControl &&
          document.activeElement instanceof HTMLElement &&
          document.activeElement !== document.body
        ) {
          document.activeElement.blur();
        }
        // Cursor is the open page.
        setFocusedPageId(activePageId);
        return;
      }
      if (zone === 'inspector') {
        setUi((prev) => (prev.rightCollapsed ? { ...prev, rightCollapsed: false } : prev));
        if (opts?.focusControl) {
          window.requestAnimationFrame(() => {
            const root = inspectorPanelRef.current;
            if (!root) return;
            const first = root.querySelector<HTMLElement>(
              'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
            );
            first?.focus();
          });
        }
      }
    },
    [visibleTrayPhotoIds, pagesWithActive, activePageId]
  );

  const startPlacementMode = useCallback(
    (photoIds: string[]) => {
      const valid = photoIds.filter((id) => {
        const p = photosById[id];
        return Boolean(p && !p.missing);
      });
      if (valid.length === 0) {
        pushToast('Selected photo is missing on disk', 'warn');
        return;
      }
      if (doc.frames.length === 0) {
        if (valid.length === 1) addFrameWithPhoto(valid[0]);
        else composeFromPhotos(valid);
        return;
      }
      setEditingFrameId(null);
      setSwapSourceFrameId(null);
      setPlacementPhotoIds(valid);
    },
    [addFrameWithPhoto, composeFromPhotos, doc.frames.length, photosById, pushToast]
  );

  const cancelPlacementMode = useCallback(() => {
    setPlacementPhotoIds(null);
  }, []);

  const placeIntoFrameIndex = useCallback(
    (index: number) => {
      if (!placementPhotoIds || placementPhotoIds.length === 0) return;
      if (guardPageLocked()) return;
      const ordered = getOrderedFrames(doc.frames);
      const target = ordered[index];
      if (!target) return;
      if (target.locked) {
        pushToast(`Frame ${frameHintKey(index) ?? index + 1} locked. Press P to unlock`, 'warn');
        return;
      }
      if (placementPhotoIds.length === 1) {
        const photoId = placementPhotoIds[0];
        placePhotoInFrame(target.id, photoId);
        setPlacementPhotoIds(null);
        setActiveZoneRaw('tray');
        const curIdx = visibleTrayPhotoIds.indexOf(photoId);
        if (curIdx !== -1 && curIdx + 1 < visibleTrayPhotoIds.length) {
          const nextId = visibleTrayPhotoIds[curIdx + 1];
          setFocusedPhotoId(nextId);
          trayAnchorPhotoIdRef.current = nextId;
        }
        return;
      }

      const toPlace = placementPhotoIds.filter((id) => photosById[id] && !photosById[id].missing);
      if (toPlace.length === 0) {
        setPlacementPhotoIds(null);
        return;
      }
      commitDoc((prev) => {
        const ord = getOrderedFrames(prev.frames);
        const slotOrder: Frame[] = [];
        for (let i = index; i < ord.length; i++) {
          if (!ord[i].locked) slotOrder.push(ord[i]);
        }
        for (let i = 0; i < index; i++) {
          if (!ord[i].locked) slotOrder.push(ord[i]);
        }
        const assignMap = new Map<string, string>();
        const overflow: string[] = [];
        toPlace.forEach((pid, i) => {
          if (i < slotOrder.length) assignMap.set(slotOrder[i].id, pid);
          else overflow.push(pid);
        });
        let nextFrames = prev.frames.map((f) => {
          const pid = assignMap.get(f.id);
          if (!pid) return f;
          const p = photosById[pid];
          const next: Frame = {
            ...f,
            image: createDefaultFrameImage(pid, settings.defaultCoverLock),
          };
          return p ? clampFrameImage(next, prev.canvas, p.width, p.height) : next;
        });
        let maxZ = nextFrames.reduce((m, f) => Math.max(m, f.zIndex), 0);
        const canvasRatio = prev.canvas.widthMm / Math.max(1, prev.canvas.heightMm);
        overflow.forEach((pid, k) => {
          const p = photosById[pid];
          if (!p) return;
          const photoRatio = p.width / Math.max(1, p.height);
          let w = 0.28;
          let h = (w * canvasRatio) / photoRatio;
          if (h > 0.45) {
            h = 0.45;
            w = (h * photoRatio) / canvasRatio;
          }
          const offset = (k % 5) * 0.04;
          const x = clamp(0.1 + offset, 0, Math.max(0, 1 - w));
          const y = clamp(0.1 + offset, 0, Math.max(0, 1 - h));
          const raw: Frame = {
            id: createFrameId(),
            x,
            y,
            w,
            h,
            zIndex: ++maxZ,
            cornerRadiusMm: 0,
            aspectLock: 'free',
            image: createDefaultFrameImage(pid, settings.defaultCoverLock),
          };
          nextFrames.push(clampFrameImage(raw, prev.canvas, p.width, p.height));
        });
        return { ...prev, frames: nextFrames };
      }, `Place ${toPlace.length} photos`);
      setPlacementPhotoIds(null);
      setPhotoSelection(NO_PHOTO_SELECTION);
      setActiveZoneRaw('canvas');
      pushToast(`Placed ${toPlace.length} photos`, 'success');
    },
    [
      commitDoc,
      doc.frames,
      guardPageLocked,
      photosById,
      placePhotoInFrame,
      placementPhotoIds,
      pushToast,
      settings.defaultCoverLock,
      visibleTrayPhotoIds,
    ]
  );

  const placeAsNewFrame = useCallback(() => {
    if (!placementPhotoIds || placementPhotoIds.length === 0) return;
    if (placementPhotoIds.length === 1) {
      addFrameWithPhoto(placementPhotoIds[0]);
    } else {
      composeFromPhotos(placementPhotoIds);
    }
    setPlacementPhotoIds(null);
  }, [addFrameWithPhoto, composeFromPhotos, placementPhotoIds]);

  const clearFrameImage = useCallback(
    (frameId: string) => {
      const target = doc.frames.find((f) => f.id === frameId);
      if (target?.locked) {
        pushToast('Frame locked. Press P to unlock', 'warn');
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
        pushToast('Frame locked. Press P to unlock', 'warn');
        return;
      }
      commitDoc((prev) => ({
        ...prev,
        frames: prev.frames.filter((f) => f.id !== frameId),
      }), 'Delete frame');
      setSelectedFrameIdsRaw((prev) => prev.filter((id) => id !== frameId));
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

  const frameClipboard = useRef<Frame[]>([]);
  const copySelectedFrames = useCallback(() => {
    const targets = doc.frames.filter((f) => selectedFrameIds.includes(f.id));
    if (targets.length === 0) return;
    frameClipboard.current = JSON.parse(JSON.stringify(targets)) as Frame[];
    pushToast(
      targets.length === 1
        ? 'Frame copied (Ctrl+V to paste)'
        : `${targets.length} frames copied (Ctrl+V to paste)`
    );
  }, [doc.frames, selectedFrameIds, pushToast]);

  const copyFrame = useCallback(
    (frameId: string) => {
      const src = doc.frames.find((f) => f.id === frameId);
      if (!src) return;
      frameClipboard.current = [JSON.parse(JSON.stringify(src)) as Frame];
      pushToast('Frame copied (Ctrl+V to paste)');
    },
    [doc.frames, pushToast]
  );

  const pasteFrames = useCallback(() => {
    const items = frameClipboard.current;
    if (items.length === 0) return;
    const newIds: string[] = [];
    commitDoc((prev) => {
      let maxZ = prev.frames.reduce((mx, f) => Math.max(mx, f.zIndex), 0);
      const dups: Frame[] = items.map((src) => {
        const id = createFrameId();
        newIds.push(id);
        maxZ += 1;
        return {
          ...(JSON.parse(JSON.stringify(src)) as Frame),
          id,
          locked: false,
          x: src.x + 0.03,
          y: src.y + 0.03,
          zIndex: maxZ,
        };
      });
      return { ...prev, frames: [...prev.frames, ...dups] };
    }, items.length === 1 ? 'Paste frame' : `Paste ${items.length} frames`);
    setSelectedFrameIds(newIds);
  }, [commitDoc, setSelectedFrameIds]);

  const pasteFrame = pasteFrames;

  const cutFrame = useCallback(
    (frameId: string) => {
      if (selectedFrameIds.length > 1 && selectedFrameIds.includes(frameId)) {
        copySelectedFrames();
        const ids = new Set(selectedFrameIds);
        commitDoc(
          (prev) => ({
            ...prev,
            frames: prev.frames.filter((f) => !ids.has(f.id) || f.locked),
          }),
          `Cut ${selectedFrameIds.length} frames`
        );
        return;
      }
      copyFrame(frameId);
      commitDoc(
        (prev) => ({ ...prev, frames: prev.frames.filter((f) => f.id !== frameId || f.locked) }),
        'Cut frame'
      );
    },
    [copyFrame, copySelectedFrames, commitDoc, selectedFrameIds]
  );

  const updateSelectedFrames = useCallback(
    (updater: (f: Frame) => Frame, label: string, coalesceKey?: string) => {
      if (selectedFrameIds.length === 0) return;
      const ids = new Set(selectedFrameIds);
      commitDoc((prev) => ({
        ...prev,
        frames: prev.frames.map((f) => {
          if (!ids.has(f.id) || f.locked) return f;
          const next = updater(f);
          const p = next.image ? photosById[next.image.photoId] : undefined;
          return p && next.image ? clampFrameImage(next, prev.canvas, p.width, p.height) : next;
        }),
      }), label, coalesceKey);
    },
    [commitDoc, photosById, selectedFrameIds]
  );

  const deleteSelectedFrames = useCallback(() => {
    if (selectedFrameIds.length === 0) return;
    const ids = new Set(selectedFrameIds);
    const unlockedCount = doc.frames.filter((f) => ids.has(f.id) && !f.locked).length;
    if (unlockedCount === 0) {
      pushToast('Selected frame(s) locked. Press P to unlock', 'warn');
      return;
    }
    commitDoc(
      (prev) => ({
        ...prev,
        frames: prev.frames.filter((f) => !ids.has(f.id) || f.locked),
      }),
      unlockedCount === 1 ? 'Delete frame' : `Delete ${unlockedCount} frames`
    );
    setEditingFrameId((prev) => (prev && ids.has(prev) ? null : prev));
    const remainingLocked = doc.frames.filter((f) => ids.has(f.id) && f.locked).map((f) => f.id);
    setSelectedFrameIdsRaw(remainingLocked);
  }, [commitDoc, doc.frames, pushToast, selectedFrameIds]);

  const clearSelectedFramesImages = useCallback(() => {
    if (selectedFrameIds.length === 0) return;
    const ids = new Set(selectedFrameIds);
    const affected = doc.frames.filter((f) => ids.has(f.id) && !f.locked && f.image).length;
    if (affected === 0) return;
    commitDoc(
      (prev) => ({
        ...prev,
        frames: prev.frames.map((f) => (ids.has(f.id) && !f.locked ? { ...f, image: null } : f)),
      }),
      affected === 1 ? 'Clear frame photo' : `Clear ${affected} frame photos`
    );
    setEditingFrameId((prev) => (prev && ids.has(prev) ? null : prev));
  }, [commitDoc, doc.frames, selectedFrameIds]);

  const toggleSelectedFramesLock = useCallback(() => {
    if (selectedFrameIds.length === 0) return;
    const ids = new Set(selectedFrameIds);
    const targets = doc.frames.filter((f) => ids.has(f.id));
    if (targets.length === 0) return;
    const nextLocked = targets.some((f) => !f.locked);
    commitDoc(
      (prev) => ({
        ...prev,
        frames: prev.frames.map((f) => (ids.has(f.id) ? { ...f, locked: nextLocked } : f)),
      }),
      nextLocked
        ? targets.length === 1 ? 'Lock frame' : `Lock ${targets.length} frames`
        : targets.length === 1 ? 'Unlock frame' : `Unlock ${targets.length} frames`
    );
    pushToast(
      nextLocked
        ? targets.length === 1 ? 'Frame locked (P to unlock)' : `${targets.length} frames locked`
        : targets.length === 1 ? 'Frame unlocked' : `${targets.length} frames unlocked`
    );
  }, [commitDoc, doc.frames, pushToast, selectedFrameIds]);

  const setSelectedFramesAspect = useCallback(
    (preset: AspectPresetId) => {
      if (selectedFrameIds.length === 0) return;
      const ids = new Set(selectedFrameIds);
      const unlocked = doc.frames.filter((f) => ids.has(f.id) && !f.locked);
      if (unlocked.length === 0) {
        pushToast('Selected frame(s) locked. Press P to unlock', 'warn');
        return;
      }
      commitDoc((prev) => ({
        ...prev,
        frames: prev.frames.map((f) => {
          if (!ids.has(f.id) || f.locked) return f;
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
    [commitDoc, doc.frames, photosById, pushToast, selectedFrameIds]
  );

  const duplicateSelectedFrames = useCallback(() => {
    if (selectedFrameIds.length === 0) return;
    const ids = new Set(selectedFrameIds);
    const newIds: string[] = [];
    commitDoc((prev) => {
      const targets = prev.frames.filter((f) => ids.has(f.id));
      if (targets.length === 0) return prev;
      let maxZ = prev.frames.reduce((m, f) => Math.max(m, f.zIndex), 0);
      const dups: Frame[] = targets.map((src) => {
        const id = createFrameId();
        newIds.push(id);
        maxZ += 1;
        return {
          ...src,
          id,
          locked: false,
          x: src.x + 0.03,
          y: src.y + 0.03,
          zIndex: maxZ,
          image: src.image ? { ...src.image } : null,
        };
      });
      return { ...prev, frames: [...prev.frames, ...dups] };
    }, selectedFrameIds.length === 1 ? 'Duplicate frame' : `Duplicate ${selectedFrameIds.length} frames`);
    setSelectedFrameIds(newIds);
  }, [commitDoc, selectedFrameIds, setSelectedFrameIds]);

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
        pushToast('Frame locked. Press P to unlock', 'warn');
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
        pushToast('Frame locked. Press P to unlock', 'warn');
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
              manualOverride: true,
              smartReason: 'Manual',
            },
          };
        }),
      }), 'Reset / Auto-Fit image');
    },
    [commitDoc]
  );

  const nudgeSelected = useCallback(
    (dx: number, dy: number, fine = false) => {
      if (editingFrameId) {
        const step = fine ? 0.005 : 0.025;
        commitDoc((prev) => ({
          ...prev,
          frames: prev.frames.map((f) => {
            if (f.id !== editingFrameId || !f.image) return f;
            const next: Frame = {
              ...f,
              image: {
                ...f.image,
                panX: f.image.panX + dx * step,
                panY: f.image.panY + dy * step,
                manualOverride: true,
                smartReason: 'Manual',
              },
            };
            const p = photosById[next.image!.photoId];
            return p ? clampFrameImage(next, prev.canvas, p.width, p.height) : next;
          }),
        }), 'Nudge image', `pan:${editingFrameId}`);
      } else {
        if (selectedFrameIds.length === 0) return;
        const ids = new Set(selectedFrameIds);
        const stepMm = fine ? 0.5 : 2;
        commitDoc((prev) => ({
          ...prev,
          frames: prev.frames.map((f) => {
            if (!ids.has(f.id) || f.locked) return f;
            const stepX = stepMm / Math.max(1, prev.canvas.widthMm);
            const stepY = stepMm / Math.max(1, prev.canvas.heightMm);
            // Allow bleeding off the page edge (export clips), keeping a grabbable strip on canvas.
            const minVisX = Math.min(f.w, Math.max(0.05, 10 / Math.max(1, prev.canvas.widthMm)));
            const minVisY = Math.min(f.h, Math.max(0.05, 10 / Math.max(1, prev.canvas.heightMm)));
            return {
              ...f,
              x: clamp(f.x + dx * stepX, -f.w + minVisX, 1 - minVisX),
              y: clamp(f.y + dy * stepY, -f.h + minVisY, 1 - minVisY),
            };
          }),
        }), selectedFrameIds.length === 1 ? 'Nudge frame' : 'Nudge frames', `move:${selectedFrameIds.join(',')}`);
      }
    },
    [commitDoc, editingFrameId, photosById, selectedFrameIds]
  );

  const resizeSelectedBy = useCallback(
    (dwMm: number, dhMm: number) => {
      if (!selectedFrameId || selectedFrameIds.length !== 1) return;
      commitDoc((prev) => {
        const canvasRatio = prev.canvas.widthMm / Math.max(0.001, prev.canvas.heightMm);
        return {
          ...prev,
          frames: prev.frames.map((f) => {
            if (f.id !== selectedFrameId || f.locked) return f;
            let nw = Math.max(0.04, f.w + dwMm / Math.max(1, prev.canvas.widthMm));
            let nh = Math.max(0.04, f.h + dhMm / Math.max(1, prev.canvas.heightMm));
            const photo = f.image ? photosById[f.image.photoId] : undefined;
            const pRatio = photo
              ? f.image?.rotation90 === 90 || f.image?.rotation90 === 270
                ? photo.height / Math.max(1, photo.width)
                : photo.width / Math.max(1, photo.height)
              : undefined;
            const lockRatio = f.aspectLock !== 'free' ? getAspectRatioValue(f.aspectLock, pRatio) : null;
            if (lockRatio) {
              const targetNormRatio = lockRatio / canvasRatio;
              if (Math.abs(dwMm) >= Math.abs(dhMm)) nh = Math.max(0.04, nw / targetNormRatio);
              else nw = Math.max(0.04, nh * targetNormRatio);
            }
            const next: Frame = { ...f, w: nw, h: nh };
            return photo && next.image ? clampFrameImage(next, prev.canvas, photo.width, photo.height) : next;
          }),
        };
      }, 'Resize frame', `resize:${selectedFrameId}`);
    },
    [commitDoc, photosById, selectedFrameId, selectedFrameIds.length]
  );

  const clearAllFrames = useCallback(() => {
    commitDoc((prev) => ({ ...prev, frames: [], activeTemplateId: null }), 'Clear canvas');
    setSelectedFrameId(null);
  }, [commitDoc, setSelectedFrameId]);

  const value: CollageContextValue = {
    doc,
    canUndo: history.past.length > 0 || agentUndoStack.length > 0,
    canRedo: history.future.length > 0 || agentRedoStack.length > 0,
    undoLabel:
      agentUndoStack.length > 0 &&
      agentUndoStack[agentUndoStack.length - 1].seq === editSeqRef.current
        ? agentUndoStack[agentUndoStack.length - 1].label
        : (history.past[history.past.length - 1]?.label ?? null),
    redoLabel:
      agentRedoStack.length > 0 &&
      agentRedoStack[agentRedoStack.length - 1].seq === editSeqRef.current
        ? agentRedoStack[agentRedoStack.length - 1].label
        : (history.future[0]?.label ?? null),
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
    projectPageSetup,
    activePageSetupOverride,
    updateProjectPageSetup,
    applyProjectSetupToAll,
    resetPageSetup,
    clearAutosave,
    saveNow,
    projects,
    projectsLoading,
    corruptProjects,
    currentProjectId,
    pickerOpen,
    openPicker,
    closePicker,
    togglePicker,
    createProject,
    createExampleProject,
    openProject,
    duplicateProject,
    deleteProject,
    renameProject,
    exportProjectBundle,
    reloadProjectFromDisk,
    importProject,

    photos,
    photosById,
    usageCounts,
    sourceFolders,
    setLibrary,
    updatePhotoItem,
    updatePhotoItems,
    missingPhotos,
    loadingLibrary,
    setLoadingLibrary,
    scanProgress,
    scanErrors,
    clearScanErrors,
    reportImportErrors,
    startFolderScan,
    cancelFolderScan,
    reindexLibrary,
    selectedPhotoIds,
    photoSelectionMode,
    setSelectedPhotoIds,
    toggleSelectedPhotoId,
    markSelectedPhotoId,
    enterPhotoSelectionMode,
    exitPhotoSelectionMode,
    focusedPhotoId,
    setFocusedPhotoId,
    quickLookPhotoId,
    setQuickLookPhotoId,
    visibleTrayPhotoIds,
    setVisibleTrayPhotoIds,
    setViewportTrayPhotoIds,
    pendingDeletePhotoIds,
    requestDeletePhotos,
    cancelDeletePhotos,
    removePhotosFromLibrary,
    composeFromPhotos,

    selectedFrameId,
    selectedFrameIds,
    selectedFrames,
    setSelectedFrameId,
    setSelectedFrameIds,
    toggleFrameSelection,
    selectAllFrames,
    selectedFrame,
    editingFrameId,
    enterImageEdit,
    exitImageEdit,
    swapSourceFrameId,
    startSwapMode,
    cancelSwapMode,
    swapFrames,
    activeZone,
    focusedPageId,
    setFocusedPageId,
    setActiveZone,
    inspectorPanelRef,
    trayAnchorPhotoIdRef,
    trayScrollRequest,
    requestTrayScrollToPhoto,
    placementPhotoIds,
    startPlacementMode,
    cancelPlacementMode,
    placeIntoFrameIndex,
    placeAsNewFrame,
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
    debugView,
    toggleDebugView,
    smartDetections,
    smartPins,
    toggleSmartPin,
    applySmartCrop,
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
    updateSelectedFrames,
    deleteSelectedFrames,
    clearSelectedFramesImages,
    toggleSelectedFramesLock,
    setSelectedFramesAspect,
    duplicateSelectedFrames,
    copySelectedFrames,
    pasteFrames,
    reorderFrame,
    setFrameAspect,
    flipFrame,
    toggleMirrorPhoto,
    rotateFrameImage90,
    resetFrameImage,
    nudgeSelected,
    resizeSelectedBy,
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
