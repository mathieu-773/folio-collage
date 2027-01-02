import { DEFAULT_CANVAS, RATIO_COMBO_PRESETS } from '@shared/presets';
import type { ProjectWriter } from '@shared/projectWatch';
import { LAYOUT_TEMPLATES, slotsToFrames } from '@shared/templates';
import type {
  AgentIdState,
  AppSettings,
  AspectPresetId,
  CanvasConfig,
  CollageDocument,
  CollagePage,
  Frame,
  MediaFilterState,
  PageSetupOverride,
  PhotoItem,
  SnapGuide,
} from '@shared/types';
import {
  autosaveReadApi,
  isTauri,
  type CorruptProjectFile,
  type ProjectExportOptions,
  type ScanErrorItem,
  type ScanProgressEvent,
  type StoredProjectRecord,
} from '../../api/client';
import type { HistoryState } from '../history';
import type { PhotoSelectionMode } from '../photoSelection';
import type { SmartDetections } from '../smartCrop';

export type { StoredProjectRecord, PhotoSelectionMode };

export const SETTINGS_KEY = 'folio.settings.v1';
export const FILTERS_KEY = 'folio.filters.v1';
export const UI_KEY = 'folio.ui.v1';
export const AUTOSAVE_KEY = 'folio.autosave.v1';
export const SMART_PINS_KEY = 'folio.smartPins.v1';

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

export function readAutosave(): AutosaveState | null {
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
  totalPhotoCount?: number;
}

export interface BlockedActionState {
  kind: 'switch' | 'close';
  reason: 'conflict' | 'error';
  message: string;
  targetProjectId?: string;
}

export interface EditorSnapshot {
  pages: CollagePage[];
  activePageId: string;
  pageSetup: CanvasConfig;
  photos: PhotoItem[];
  agentIds?: AgentIdState;
  sourceFolders: Array<{ path: string; recursive: boolean }>;
  title: string;
  historyPast: number;
}

// Agent batch undo: whole-project snapshots keyed to the edit sequence
// so one Ctrl+Z reverts an entire multi-page agent batch, while normal
// edits before/after keep their own per-page history steps.
export interface AgentTxSnapshot {
  pages: CollagePage[];
  activePageId: string;
  pageSetup: CanvasConfig;
  photos: PhotoItem[];
  agentIds: AgentIdState;
  history: HistoryState<CollageDocument>;
  pageHistories: Map<string, HistoryState<CollageDocument>>;
  selectedFrameIds: string[];
}

export interface AgentTx {
  before: AgentTxSnapshot;
  after: AgentTxSnapshot;
  seq: number;
  label: string;
}

let projectSeq = 1;
export function createProjectId(): string {
  return `project-${Date.now().toString(36)}-${projectSeq++}-${Math.random().toString(36).slice(2, 8)}`;
}

export function estimateRecordBytes(record: StoredProjectRecord): number {
  try {
    return JSON.stringify(record).length;
  } catch {
    return 0;
  }
}

export function sortProjectEntries(entries: ProjectListEntry[]): ProjectListEntry[] {
  return [...entries].sort(
    (a, b) => Date.parse(b.record.modifiedAt || '') - Date.parse(a.record.modifiedAt || '')
  );
}

export function withProjectTitle(pages: CollagePage[], title: string): CollagePage[] {
  return pages.map((pg) =>
    pg.document.title === title ? pg : { ...pg, document: { ...pg.document, title } }
  );
}

/** Legacy single-autosave (pre project picker): localStorage, Tauri file wins. */
export async function readLegacyAutosave(): Promise<AutosaveState | null> {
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
export function createPageId(): string {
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

export const DEFAULT_UI: UiPersistedState = {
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
  | { kind: 'photo'; x: number; y: number; photoId: string }
  | { kind: 'page'; x: number; y: number; pageId: string };

export interface ToastItem {
  id: number;
  message: string;
  tone: 'info' | 'success' | 'warn' | 'error';
}

export function readStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return { ...fallback, ...JSON.parse(raw) };
  } catch {
    return fallback;
  }
}

export function createInitialDocument(): CollageDocument {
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

export interface CollageContextValue {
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
  diskConflict: { projectId: string; writer: ProjectWriter | 'unknown'; modifiedAt: string } | null;
  saveError: string | null;
  blockedAction: BlockedActionState | null;
  resolveBlockedAction: (choice: 'stay' | 'overwrite' | 'reload' | 'discard') => Promise<void>;
  currentProjectId: string | null;
  pickerOpen: boolean;
  openPicker: () => void;
  closePicker: () => void;
  togglePicker: () => void;
  createProject: () => Promise<string | null>;
  createExampleProject: () => Promise<string | null>;
  openProject: (id: string, opts?: { force?: boolean }) => Promise<boolean>;
  duplicateProject: (id: string) => Promise<string | null>;
  deleteProject: (id: string) => Promise<boolean>;
  renameProject: (id: string, title: string) => Promise<boolean>;
  exportProjectBundle: (id?: string, options?: ProjectExportOptions) => Promise<boolean>;
  forceSaveOverDisk: () => Promise<boolean>;
  reloadProjectFromDisk: (opts?: { force?: boolean }) => Promise<boolean>;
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
  setSelectedPhotoIds: (ids: string[]) => void;
  toggleSelectedPhotoId: (id: string) => void;
  markSelectedPhotoId: (id: string) => void;
  enterPhotoSelectionMode: () => void;
  exitPhotoSelectionMode: () => void;
  focusedPhotoId: string | null;
  setFocusedPhotoId: React.Dispatch<React.SetStateAction<string | null>>;
  quickLookPhotoId: string | null;
  setQuickLookPhotoId: React.Dispatch<React.SetStateAction<string | null>>;
  visibleTrayPhotoIds: string[];
  setVisibleTrayPhotoIds: React.Dispatch<React.SetStateAction<string[]>>;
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
  focusedPageId: string | null;
  setFocusedPageId: React.Dispatch<React.SetStateAction<string | null>>;
  setActiveZone: (zone: WorkspaceZone, opts?: { focusControl?: boolean }) => void;
  inspectorPanelRef: React.RefObject<HTMLElement | null>;
  trayAnchorPhotoIdRef: React.MutableRefObject<string | null>;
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
  renamingPageId: string | null;
  setRenamingPageId: (id: string | null) => void;
  toasts: ToastItem[];
  pushToast: (message: string, tone?: ToastItem['tone']) => void;
  currentProjectPath: string | null;
  setCurrentProjectPath: (p: string | null) => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
}
