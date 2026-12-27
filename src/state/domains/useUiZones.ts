import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppSettings, MediaFilterState, SnapGuide } from '@shared/types';
import {
  DEFAULT_FILTERS,
  DEFAULT_SETTINGS,
  DEFAULT_UI,
  FILTERS_KEY,
  SETTINGS_KEY,
  UI_KEY,
  readStorage,
  type ContextMenuState,
  type ModalKind,
  type ToastItem,
  type UiPersistedState,
  type WorkspaceZone,
} from './types';

export function useUiZones(zoneTargetsRef: React.MutableRefObject<{ visibleTrayPhotoIds: string[]; activePageId: string }>) {
  const [activeZone, setActiveZoneRaw] = useState<WorkspaceZone>('canvas');
  const [focusedPhotoId, setFocusedPhotoId] = useState<string | null>(null);
  const [focusedPageId, setFocusedPageId] = useState<string | null>(null);
  const [quickLookPhotoId, setQuickLookPhotoId] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<'canvas' | 'frame' | 'project'>('canvas');

  const [canvasZoom, setCanvasZoom] = useState(1);
  const [canvasPan, setCanvasPan] = useState({ x: 0, y: 0 });
  const [snapGuides, setSnapGuides] = useState<SnapGuide[]>([]);
  const [fullscreen, setFullscreen] = useState(false);
  const [activeModal, setActiveModal] = useState<ModalKind>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState>(null);
  const [renamingPageId, setRenamingPageId] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const [settings, setSettings] = useState<AppSettings>(() =>
    readStorage(SETTINGS_KEY, DEFAULT_SETTINGS)
  );
  const [debugView, setDebugView] = useState(false);
  const toggleDebugView = useCallback(() => setDebugView((v) => !v), []);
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
        const visibleIds = zoneTargetsRef.current.visibleTrayPhotoIds;
        setFocusedPhotoId((prev) => {
          if (prev && visibleIds.includes(prev)) return prev;
          return visibleIds[0] ?? null;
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
        setFocusedPageId(zoneTargetsRef.current.activePageId);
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
    [zoneTargetsRef]
  );

  return {
    activeZone,
    setActiveZoneRaw,
    setActiveZone,
    focusedPhotoId,
    setFocusedPhotoId,
    focusedPhotoIdRef,
    focusedPageId,
    setFocusedPageId,
    quickLookPhotoId,
    setQuickLookPhotoId,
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
    activeModal,
    setActiveModal,
    contextMenu,
    setContextMenu,
    renamingPageId,
    setRenamingPageId,
    toasts,
    pushToast,
    settings,
    updateSettings,
    debugView,
    toggleDebugView,
    filters,
    updateFilters,
    resetFilters,
    ui,
    updateUi,
    toggleDisclosure,
    searchInputRef,
    inspectorPanelRef,
    trayAnchorPhotoIdRef,
    trayScrollRequest,
    requestTrayScrollToPhoto,
  };
}
