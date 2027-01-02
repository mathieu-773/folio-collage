import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_CANVAS } from '@shared/presets';
import type { ProjectWriter } from '@shared/projectWatch';
import type {
  AgentIdState,
  CanvasConfig,
  CollageDocument,
  CollagePage,
  PhotoItem,
} from '@shared/types';
import { createHistoryState, type HistoryState } from './history';
import type { SmartDetections } from './smartCrop';
import {
  DEFAULT_FILTERS,
  DEFAULT_SETTINGS,
  createInitialDocument,
  frameHintKey,
  getOrderedFrames,
  parseHintKey,
  type AutosaveState,
  type CollageContextValue,
  type ContextMenuState,
  type EditorSnapshot,
  type ModalKind,
  type PhotoSelectionMode,
  type ProjectListEntry,
  type StoredProjectRecord,
  type ToastItem,
  type UiPersistedState,
  type WorkspaceZone,
} from './domains/types';
import { useUiZones } from './domains/useUiZones';
import { useHistoryTx } from './domains/useHistoryTx';
import { useSmartCrop } from './domains/useSmartCrop';
import { useSelectionFocus } from './domains/useSelectionFocus';
import { useDocumentPages } from './domains/useDocumentPages';
import { useTrayLibrary } from './domains/useTrayLibrary';
import { useFrameActions } from './domains/useFrameActions';
import { usePersistence } from './domains/usePersistence';
import { useAgentBridge } from './domains/useAgentBridge';

export {
  DEFAULT_FILTERS,
  DEFAULT_SETTINGS,
  frameHintKey,
  getOrderedFrames,
  parseHintKey,
  type AutosaveState,
  type ContextMenuState,
  type ModalKind,
  type PhotoSelectionMode,
  type ProjectListEntry,
  type StoredProjectRecord,
  type ToastItem,
  type UiPersistedState,
  type WorkspaceZone,
};

const CollageContext = createContext<CollageContextValue | null>(null);

export const CollageProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // Lifted core state and cross-domain ref bridges (keeps domain hooks acyclic).
  const [history, setHistory] = useState<HistoryState<CollageDocument>>(() =>
    createHistoryState(createInitialDocument())
  );
  const [pages, setPages] = useState<CollagePage[]>(() => [
    { id: 'page-1', name: 'Page 1', document: history.present, pageSetupOverride: null },
  ]);
  const [projectPageSetup, setProjectPageSetup] = useState<CanvasConfig>({ ...DEFAULT_CANVAS });
  const [activePageId, setActivePageId] = useState('page-1');
  const pageHistories = useRef(new Map<string, HistoryState<CollageDocument>>());

  const [photos, setPhotos] = useState<PhotoItem[]>([]);
  const photosRef = useRef<PhotoItem[]>([]);
  useEffect(() => {
    photosRef.current = photos;
  }, [photos]);
  const photosById = useMemo(() => {
    const map: Record<string, PhotoItem> = {};
    for (const p of photos) map[p.id] = p;
    return map;
  }, [photos]);

  const [sourceFolders, setSourceFolders] = useState<Array<{ path: string; recursive: boolean }>>([]);
  const [agentIds, setAgentIds] = useState<AgentIdState>({});
  const [smartDetections, setSmartDetections] = useState<Record<string, SmartDetections>>({});
  const smartDetectionsRef = useRef(smartDetections);
  const smartIndexedRef = useRef<Set<string>>(new Set());

  const [selectedFrameIds, setSelectedFrameIdsRaw] = useState<string[]>([]);
  const [editingFrameId, setEditingFrameId] = useState<string | null>(null);

  const [currentProjectId, setCurrentProjectIdState] = useState<string | null>(null);
  const currentProjectIdRef = useRef<string | null>(null);
  const setCurrentProjectId = useCallback((id: string | null) => {
    currentProjectIdRef.current = id;
    setCurrentProjectIdState(id);
  }, []);

  const [currentProjectPath, setCurrentProjectPathState] = useState<string | null>(null);
  const currentProjectPathRef = useRef<string | null>(null);
  const setCurrentProjectPath = useCallback((path: string | null) => {
    currentProjectPathRef.current = path;
    setCurrentProjectPathState(path);
  }, []);

  const editSeqRef = useRef(0);
  const pendingWriterRef = useRef<ProjectWriter | null>(null);
  const projectSessionRef = useRef(0);
  const lastPersistedRef = useRef<{ projectId: string; signature: string } | null>(null);
  const suppressAutosaveRef = useRef(true);
  const latestEditorRef = useRef<EditorSnapshot | null>(null);
  const seedSmartAppliedRef = useRef<(restored: CollageDocument) => void>(() => {});
  const scheduleSmartScopeRef = useRef<(() => void) | null>(null);
  const zoneTargetsRef = useRef({ visibleTrayPhotoIds: [] as string[], activePageId: 'page-1' });

  const uiZones = useUiZones(zoneTargetsRef);

  const historyTx = useHistoryTx({
    history,
    setHistory,
    pages,
    setPages,
    activePageId,
    setActivePageId,
    projectPageSetup,
    setProjectPageSetup,
    pageHistories,
    photos,
    setPhotos,
    agentIds,
    setAgentIds,
    smartDetections,
    selectedFrameIds,
    setSelectedFrameIdsRaw,
    editSeqRef,
    pendingWriterRef,
    seedSmartAppliedRef,
    pushToast: uiZones.pushToast,
  });

  latestEditorRef.current = {
    pages: historyTx.pagesWithActive,
    activePageId,
    pageSetup: projectPageSetup,
    photos,
    agentIds,
    sourceFolders,
    title: historyTx.doc.title,
    historyPast: history.past.length,
  };

  const selection = useSelectionFocus({
    doc: historyTx.doc,
    photos,
    focusedPhotoIdRef: uiZones.focusedPhotoIdRef,
    setFocusedPhotoId: uiZones.setFocusedPhotoId,
    setInspectorTab: uiZones.setInspectorTab,
    setCanvasZoom: uiZones.setCanvasZoom,
    setCanvasPan: uiZones.setCanvasPan,
    selectedFrameIds,
    setSelectedFrameIdsRaw,
    editingFrameId,
    setEditingFrameId,
    scheduleSmartScopeRef,
  });

  zoneTargetsRef.current = {
    visibleTrayPhotoIds: selection.visibleTrayPhotoIds,
    activePageId,
  };

  const smart = useSmartCrop({
    doc: historyTx.doc,
    pagesWithActive: historyTx.pagesWithActive,
    photos,
    photosById,
    smartCropEnabled: uiZones.settings.smartCropEnabled,
    smartDetections,
    setSmartDetections,
    smartDetectionsRef,
    smartIndexedRef,
    viewportTrayPhotoIdsRef: selection.viewportTrayPhotoIdsRef,
    scheduleSmartScopeRef,
    seedSmartAppliedRef,
    editSeqRef,
    draftDoc: historyTx.draftDoc,
  });

  const docPages = useDocumentPages({
    doc: historyTx.doc,
    history,
    setHistory,
    pagesWithActive: historyTx.pagesWithActive,
    setPages,
    activePageId,
    setActivePageId,
    projectPageSetup,
    setProjectPageSetup,
    pageHistories,
    photos,
    photosById,
    agentIds,
    autoAdaptTemplates: uiZones.ui.autoAdaptTemplates,
    selectedFrameIds,
    agentUndoStack: historyTx.agentUndoStack,
    setAgentUndoStack: historyTx.setAgentUndoStack,
    setAgentRedoStack: historyTx.setAgentRedoStack,
    editSeqRef,
    commitDoc: historyTx.commitDoc,
    agentSnapshot: historyTx.agentSnapshot,
    applyProjectTx: historyTx.applyProjectTx,
    resetSelection: selection.resetSelection,
    setFocusedPageId: uiZones.setFocusedPageId,
    setCurrentProjectId,
    lastPersistedRef,
    suppressAutosaveRef,
    pushToast: uiZones.pushToast,
  });

  const tray = useTrayLibrary({
    photos,
    setPhotos,
    photosRef,
    photosById,
    sourceFolders,
    setSourceFolders,
    pagesWithActive: historyTx.pagesWithActive,
    activePageId,
    doc: historyTx.doc,
    history,
    setHistory,
    pageHistories,
    applyProjectTx: historyTx.applyProjectTx,
    editingFrameId,
    setEditingFrameId,
    setPhotoSelection: selection.setPhotoSelection,
    setFocusedPhotoId: uiZones.setFocusedPhotoId,
    setSmartDetections,
    smartIndexedRef,
    projectSessionRef,
    defaultCoverLock: uiZones.settings.defaultCoverLock,
    pushToast: uiZones.pushToast,
  });

  const frameActions = useFrameActions({
    doc: historyTx.doc,
    photos,
    photosById,
    commitDoc: historyTx.commitDoc,
    guardPageLocked: historyTx.guardPageLocked,
    selectedFrameId: selection.selectedFrameId,
    selectedFrameIds,
    setSelectedFrameId: selection.setSelectedFrameId,
    setSelectedFrameIds: selection.setSelectedFrameIds,
    setSelectedFrameIdsRaw,
    editingFrameId,
    setEditingFrameId,
    setSwapSourceFrameId: selection.setSwapSourceFrameId,
    setInspectorTab: uiZones.setInspectorTab,
    placementPhotoIds: selection.placementPhotoIds,
    setPlacementPhotoIds: selection.setPlacementPhotoIds,
    visibleTrayPhotoIds: selection.visibleTrayPhotoIds,
    setActiveZoneRaw: uiZones.setActiveZoneRaw,
    setFocusedPhotoId: uiZones.setFocusedPhotoId,
    setPhotoSelection: selection.setPhotoSelection,
    trayAnchorPhotoIdRef: uiZones.trayAnchorPhotoIdRef,
    autoAdaptTemplates: uiZones.ui.autoAdaptTemplates,
    autoMatchOrientation: uiZones.ui.autoMatchOrientation,
    defaultCoverLock: uiZones.settings.defaultCoverLock,
    smartComposeUseStars: uiZones.settings.smartComposeUseStars,
    pushToast: uiZones.pushToast,
  });

  const persistence = usePersistence({
    pagesWithActive: historyTx.pagesWithActive,
    activePageId,
    projectPageSetup,
    photos,
    setPhotos,
    sourceFolders,
    setSourceFolders,
    agentIds,
    setAgentIds,
    setAgentUndoStack: historyTx.setAgentUndoStack,
    setAgentRedoStack: historyTx.setAgentRedoStack,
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
    currentProjectPath,
    setCurrentProjectPath,
    currentProjectPathRef,
    replaceProject: docPages.replaceProject,
    applyProjectTx: historyTx.applyProjectTx,
    abortActiveScan: tray.abortActiveScan,
    loadInitialSampleLibrary: tray.loadInitialSampleLibrary,
    setLoadingLibrary: tray.setLoadingLibrary,
    defaultCoverLock: uiZones.settings.defaultCoverLock,
    pushToast: uiZones.pushToast,
  });

  useAgentBridge({
    doc: historyTx.doc,
    pagesWithActive: historyTx.pagesWithActive,
    setPages,
    activePageId,
    projectPageSetup,
    setHistory,
    photos,
    setPhotos,
    sourceFolders,
    agentIds,
    setAgentIds,
    selectedFrame: selection.selectedFrame,
    smartDetections,
    setSmartDetections,
    smartDetectionsRef,
    allowAgentEdits: uiZones.settings.allowAgentEdits,
    dpiWarnThreshold: uiZones.settings.dpiWarnThreshold,
    currentProjectPath,
    agentRevision: historyTx.agentRevision,
    applyAgentProject: historyTx.applyAgentProject,
    undo: historyTx.undo,
  });

  const value: CollageContextValue = {
    doc: historyTx.doc,
    canUndo: historyTx.canUndo,
    canRedo: historyTx.canRedo,
    undoLabel: historyTx.undoLabel,
    redoLabel: historyTx.redoLabel,
    commitDoc: historyTx.commitDoc,
    beginTx: historyTx.beginTx,
    draftDoc: historyTx.draftDoc,
    commitTx: historyTx.commitTx,
    cancelTx: historyTx.cancelTx,
    undo: historyTx.undo,
    redo: historyTx.redo,
    replaceDocument: docPages.replaceDocument,
    pages: historyTx.pagesWithActive,
    activePageId,
    switchPage: docPages.switchPage,
    addPage: docPages.addPage,
    duplicatePage: docPages.duplicatePage,
    deletePage: docPages.deletePage,
    renamePage: docPages.renamePage,
    movePage: docPages.movePage,
    reorderPage: docPages.reorderPage,
    togglePageLock: docPages.togglePageLock,
    activePageLocked: historyTx.activePageLocked,
    replaceProject: docPages.replaceProject,
    projectPageSetup,
    activePageSetupOverride: historyTx.activePageSetupOverride,
    updateProjectPageSetup: docPages.updateProjectPageSetup,
    applyProjectSetupToAll: docPages.applyProjectSetupToAll,
    resetPageSetup: docPages.resetPageSetup,
    clearAutosave: persistence.clearAutosave,
    saveNow: persistence.saveNow,

    projects: persistence.projects,
    projectsLoading: persistence.projectsLoading,
    corruptProjects: persistence.corruptProjects,
    diskConflict: persistence.diskConflict,
    saveError: persistence.saveError,
    blockedAction: persistence.blockedAction,
    resolveBlockedAction: persistence.resolveBlockedAction,
    currentProjectId,
    pickerOpen: persistence.pickerOpen,
    openPicker: persistence.openPicker,
    closePicker: persistence.closePicker,
    togglePicker: persistence.togglePicker,
    createProject: persistence.createProject,
    createExampleProject: persistence.createExampleProject,
    openProject: persistence.openProject,
    duplicateProject: persistence.duplicateProject,
    deleteProject: persistence.deleteProject,
    renameProject: persistence.renameProject,
    exportProjectBundle: persistence.exportProjectBundle,
    forceSaveOverDisk: persistence.forceSaveOverDisk,
    reloadProjectFromDisk: persistence.reloadProjectFromDisk,
    importProject: persistence.importProject,

    photos,
    photosById,
    usageCounts: tray.usageCounts,
    sourceFolders,
    setLibrary: tray.setLibrary,
    updatePhotoItem: tray.updatePhotoItem,
    updatePhotoItems: tray.updatePhotoItems,
    missingPhotos: tray.missingPhotos,
    loadingLibrary: tray.loadingLibrary,
    setLoadingLibrary: tray.setLoadingLibrary,
    scanProgress: tray.scanProgress,
    scanErrors: tray.scanErrors,
    clearScanErrors: tray.clearScanErrors,
    reportImportErrors: tray.reportImportErrors,
    startFolderScan: tray.startFolderScan,
    cancelFolderScan: tray.cancelFolderScan,
    reindexLibrary: tray.reindexLibrary,
    selectedPhotoIds: selection.selectedPhotoIds,
    photoSelectionMode: selection.photoSelectionMode,
    setSelectedPhotoIds: selection.setSelectedPhotoIds,
    toggleSelectedPhotoId: selection.toggleSelectedPhotoId,
    markSelectedPhotoId: selection.markSelectedPhotoId,
    enterPhotoSelectionMode: selection.enterPhotoSelectionMode,
    exitPhotoSelectionMode: selection.exitPhotoSelectionMode,
    focusedPhotoId: uiZones.focusedPhotoId,
    setFocusedPhotoId: uiZones.setFocusedPhotoId,
    quickLookPhotoId: uiZones.quickLookPhotoId,
    setQuickLookPhotoId: uiZones.setQuickLookPhotoId,
    visibleTrayPhotoIds: selection.visibleTrayPhotoIds,
    setVisibleTrayPhotoIds: selection.setVisibleTrayPhotoIds,
    setViewportTrayPhotoIds: selection.setViewportTrayPhotoIds,
    pendingDeletePhotoIds: tray.pendingDeletePhotoIds,
    requestDeletePhotos: tray.requestDeletePhotos,
    cancelDeletePhotos: tray.cancelDeletePhotos,
    removePhotosFromLibrary: tray.removePhotosFromLibrary,
    composeFromPhotos: frameActions.composeFromPhotos,

    selectedFrameId: selection.selectedFrameId,
    selectedFrameIds,
    selectedFrames: selection.selectedFrames,
    setSelectedFrameId: selection.setSelectedFrameId,
    setSelectedFrameIds: selection.setSelectedFrameIds,
    toggleFrameSelection: selection.toggleFrameSelection,
    selectAllFrames: selection.selectAllFrames,
    selectedFrame: selection.selectedFrame,
    editingFrameId,
    enterImageEdit: frameActions.enterImageEdit,
    exitImageEdit: frameActions.exitImageEdit,
    swapSourceFrameId: selection.swapSourceFrameId,
    startSwapMode: frameActions.startSwapMode,
    cancelSwapMode: frameActions.cancelSwapMode,
    swapFrames: frameActions.swapFrames,
    activeZone: uiZones.activeZone,
    focusedPageId: uiZones.focusedPageId,
    setFocusedPageId: uiZones.setFocusedPageId,
    setActiveZone: uiZones.setActiveZone,
    inspectorPanelRef: uiZones.inspectorPanelRef,
    trayAnchorPhotoIdRef: uiZones.trayAnchorPhotoIdRef,
    trayScrollRequest: uiZones.trayScrollRequest,
    requestTrayScrollToPhoto: uiZones.requestTrayScrollToPhoto,
    placementPhotoIds: selection.placementPhotoIds,
    startPlacementMode: frameActions.startPlacementMode,
    cancelPlacementMode: frameActions.cancelPlacementMode,
    placeIntoFrameIndex: frameActions.placeIntoFrameIndex,
    placeAsNewFrame: frameActions.placeAsNewFrame,
    inspectorTab: uiZones.inspectorTab,
    setInspectorTab: uiZones.setInspectorTab,

    canvasZoom: uiZones.canvasZoom,
    setCanvasZoom: uiZones.setCanvasZoom,
    canvasPan: uiZones.canvasPan,
    setCanvasPan: uiZones.setCanvasPan,
    resetView: uiZones.resetView,
    snapGuides: uiZones.snapGuides,
    setSnapGuides: uiZones.setSnapGuides,

    fullscreen: uiZones.fullscreen,
    toggleFullscreen: uiZones.toggleFullscreen,
    ui: uiZones.ui,
    updateUi: uiZones.updateUi,
    toggleDisclosure: uiZones.toggleDisclosure,

    settings: uiZones.settings,
    updateSettings: uiZones.updateSettings,
    debugView: uiZones.debugView,
    toggleDebugView: uiZones.toggleDebugView,
    smartDetections,
    smartPins: smart.smartPins,
    toggleSmartPin: smart.toggleSmartPin,
    applySmartCrop: smart.applySmartCrop,
    filters: uiZones.filters,
    updateFilters: uiZones.updateFilters,
    resetFilters: uiZones.resetFilters,

    updateCanvas: docPages.updateCanvas,
    applyTemplate: frameActions.applyTemplate,
    generateBsp: frameActions.generateBsp,
    shuffleHarmonious: frameActions.shuffleHarmonious,
    smartCompose: frameActions.smartCompose,
    addEmptyFrame: frameActions.addEmptyFrame,
    addFrameWithPhoto: frameActions.addFrameWithPhoto,
    placePhotoInFrame: frameActions.placePhotoInFrame,
    clearFrameImage: frameActions.clearFrameImage,
    deleteFrame: frameActions.deleteFrame,
    toggleFrameLock: frameActions.toggleFrameLock,
    duplicateFrame: frameActions.duplicateFrame,
    copyFrame: frameActions.copyFrame,
    pasteFrame: frameActions.pasteFrame,
    cutFrame: frameActions.cutFrame,
    updateSelectedFrames: frameActions.updateSelectedFrames,
    deleteSelectedFrames: frameActions.deleteSelectedFrames,
    clearSelectedFramesImages: frameActions.clearSelectedFramesImages,
    toggleSelectedFramesLock: frameActions.toggleSelectedFramesLock,
    setSelectedFramesAspect: frameActions.setSelectedFramesAspect,
    duplicateSelectedFrames: frameActions.duplicateSelectedFrames,
    copySelectedFrames: frameActions.copySelectedFrames,
    pasteFrames: frameActions.pasteFrames,
    reorderFrame: frameActions.reorderFrame,
    setFrameAspect: frameActions.setFrameAspect,
    flipFrame: frameActions.flipFrame,
    toggleMirrorPhoto: frameActions.toggleMirrorPhoto,
    rotateFrameImage90: frameActions.rotateFrameImage90,
    resetFrameImage: frameActions.resetFrameImage,
    nudgeSelected: frameActions.nudgeSelected,
    resizeSelectedBy: frameActions.resizeSelectedBy,
    clearAllFrames: frameActions.clearAllFrames,

    activeModal: uiZones.activeModal,
    setActiveModal: uiZones.setActiveModal,
    contextMenu: uiZones.contextMenu,
    setContextMenu: uiZones.setContextMenu,
    renamingPageId: uiZones.renamingPageId,
    setRenamingPageId: uiZones.setRenamingPageId,
    toasts: uiZones.toasts,
    pushToast: uiZones.pushToast,
    currentProjectPath,
    setCurrentProjectPath,
    searchInputRef: uiZones.searchInputRef,
  };

  return <CollageContext.Provider value={value}>{children}</CollageContext.Provider>;
};

export function useCollage(): CollageContextValue {
  const ctx = useContext(CollageContext);
  if (!ctx) throw new Error('useCollage must be used inside CollageProvider');
  return ctx;
}
