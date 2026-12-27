import { useCallback } from 'react';
import { clampFrameImage } from '@shared/geometry';
import { applyCanvasPatch, applyProjectSetupToPages, normalizeProjectSetup } from '@shared/pageSetup';
import { reflowFramesForSpacing } from '@shared/spacingReflow';
import { LAYOUT_TEMPLATES, buildTemplateSlots, createFrameId } from '@shared/templates';
import type {
  AgentIdState,
  CanvasConfig,
  CollageDocument,
  CollagePage,
  PhotoItem,
} from '@shared/types';
import { createHistoryState, pushHistory, type HistoryState } from '../history';
import {
  createInitialDocument,
  createPageId,
  type AgentTx,
  type AgentTxSnapshot,
  type ToastItem,
} from './types';

interface UseDocumentPagesArgs {
  doc: CollageDocument;
  history: HistoryState<CollageDocument>;
  setHistory: React.Dispatch<React.SetStateAction<HistoryState<CollageDocument>>>;
  pagesWithActive: CollagePage[];
  setPages: React.Dispatch<React.SetStateAction<CollagePage[]>>;
  activePageId: string;
  setActivePageId: React.Dispatch<React.SetStateAction<string>>;
  projectPageSetup: CanvasConfig;
  setProjectPageSetup: React.Dispatch<React.SetStateAction<CanvasConfig>>;
  pageHistories: React.MutableRefObject<Map<string, HistoryState<CollageDocument>>>;
  photos: PhotoItem[];
  photosById: Record<string, PhotoItem>;
  agentIds: AgentIdState;
  autoAdaptTemplates: boolean;
  selectedFrameIds: string[];
  agentUndoStack: AgentTx[];
  setAgentUndoStack: React.Dispatch<React.SetStateAction<AgentTx[]>>;
  setAgentRedoStack: React.Dispatch<React.SetStateAction<AgentTx[]>>;
  editSeqRef: React.MutableRefObject<number>;
  commitDoc: (updater: (prev: CollageDocument) => CollageDocument, label: string, coalesceKey?: string) => void;
  agentSnapshot: () => AgentTxSnapshot;
  applyProjectTx: (label: string, afterPartial: Partial<AgentTxSnapshot>) => void;
  resetSelection: () => void;
  setFocusedPageId: React.Dispatch<React.SetStateAction<string | null>>;
  setCurrentProjectId: (id: string | null) => void;
  lastPersistedRef: React.MutableRefObject<{ projectId: string; signature: string } | null>;
  suppressAutosaveRef: React.MutableRefObject<boolean>;
  pushToast: (message: string, tone?: ToastItem['tone']) => void;
}

export function useDocumentPages({
  doc,
  history,
  setHistory,
  pagesWithActive,
  setPages,
  activePageId,
  setActivePageId,
  projectPageSetup,
  setProjectPageSetup,
  pageHistories,
  photos,
  photosById,
  agentIds,
  autoAdaptTemplates,
  selectedFrameIds,
  agentUndoStack,
  setAgentUndoStack,
  setAgentRedoStack,
  editSeqRef,
  commitDoc,
  agentSnapshot,
  applyProjectTx,
  resetSelection,
  setFocusedPageId,
  setCurrentProjectId,
  lastPersistedRef,
  suppressAutosaveRef,
  pushToast,
}: UseDocumentPagesArgs) {
  const replaceProject = useCallback(
    (nextPages: CollagePage[], nextActiveId?: string, nextPageSetup?: CanvasConfig | null) => {
      const raw = nextPages.length
        ? nextPages
        : [{ id: createPageId(), name: 'Page 1', document: createInitialDocument(), pageSetupOverride: null }];
      const { projectSetup, pages: list } = normalizeProjectSetup(raw, nextPageSetup);
      const active = list.find((pg) => pg.id === nextActiveId) ?? list[0];
      pageHistories.current.clear();
      setCurrentProjectId(null);
      lastPersistedRef.current = null;
      suppressAutosaveRef.current = false;
      setProjectPageSetup(projectSetup);
      setPages(list);
      setActivePageId(active.id);
      setHistory(createHistoryState(active.document));
      resetSelection();
    },
    [
      lastPersistedRef,
      pageHistories,
      resetSelection,
      setActivePageId,
      setCurrentProjectId,
      setHistory,
      setPages,
      setProjectPageSetup,
      suppressAutosaveRef,
    ]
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
      setFocusedPageId(pageId);
      if (pageId === activePageId) return;
      pageHistories.current.set(activePageId, history);
      setPages(pagesWithActive);
      setActivePageId(pageId);
      setHistory(pageHistories.current.get(pageId) ?? createHistoryState(target.document));
      resetSelection();
    },
    [activePageId, history, pageHistories, pagesWithActive, resetSelection, setActivePageId, setFocusedPageId, setHistory, setPages]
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
      pages: [
        ...pagesWithActive,
        { id, name: `Page ${pagesWithActive.length + 1}`, document: blank, pageSetupOverride: null },
      ],
      activePageId: id,
      history: createHistoryState(blank),
      pageHistories: nextHistories,
      selectedFrameIds: [],
    });
    resetSelection();
  }, [activePageId, applyProjectTx, doc, history, pageHistories, pagesWithActive, projectPageSetup, resetSelection]);

  const duplicatePage = useCallback(
    (pageId: string) => {
      const src = pagesWithActive.find((pg) => pg.id === pageId);
      if (!src) return;
      const id = createPageId();
      const copy: CollageDocument = JSON.parse(JSON.stringify(src.document)) as CollageDocument;
      copy.frames = copy.frames.map((f) => ({ ...f, id: createFrameId() }));
      const idx = pagesWithActive.findIndex((pg) => pg.id === pageId);
      const next = [...pagesWithActive];
      next.splice(idx + 1, 0, {
        id,
        name: `${src.name} copy`,
        document: copy,
        pageSetupOverride: src.pageSetupOverride ?? null,
      });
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
    [activePageId, applyProjectTx, history, pageHistories, pagesWithActive, resetSelection]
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
    [activePageId, applyProjectTx, history, pageHistories, pagesWithActive, pushToast, resetSelection, selectedFrameIds]
  );

  const renamePage = useCallback(
    (pageId: string, name: string) => {
      const target = pagesWithActive.find((pg) => pg.id === pageId);
      if (!target || target.name === name) return;
      applyProjectTx(`Rename ${target.name}`, {
        pages: pagesWithActive.map((pg) => (pg.id === pageId ? { ...pg, name } : pg)),
      });
    },
    [applyProjectTx, pagesWithActive]
  );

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

  const reflowForCanvas = useCallback(
    (prev: CollageDocument, nextCanvas: CanvasConfig): CollageDocument => {
      const spacingChanged =
        prev.canvas.gutterMm !== nextCanvas.gutterMm ||
        prev.canvas.outerMarginMm !== nextCanvas.outerMarginMm ||
        prev.canvas.linkMargins !== nextCanvas.linkMargins;
      const sizeChanged =
        prev.canvas.widthMm !== nextCanvas.widthMm || prev.canvas.heightMm !== nextCanvas.heightMm;
      let nextFrames = prev.frames;
      if (spacingChanged && prev.activeTemplateId !== 'overlap-stack') {
        const tpl = prev.activeTemplateId
          ? LAYOUT_TEMPLATES.find((t) => t.id === prev.activeTemplateId)
          : undefined;
        const slots = tpl ? buildTemplateSlots(tpl, nextCanvas, autoAdaptTemplates) : null;
        const solved =
          slots && slots.length === prev.frames.length
            ? prev.frames.map((f, idx) => ({
                ...f,
                x: slots[idx].x,
                y: slots[idx].y,
                w: slots[idx].w,
                h: slots[idx].h,
              }))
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
    },
    [autoAdaptTemplates, photosById]
  );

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

  const applyProjectSetup = useCallback(
    (nextSetup: CanvasConfig, mode: 'update' | 'apply-all', label: string, coalesceKey?: string) => {
      const { pages: nextPages, lockedKept } = applyProjectSetupToPages(
        pagesWithActive,
        nextSetup,
        mode,
        reflowForCanvas
      );
      const activeDoc = nextPages.find((pg) => pg.id === activePageId)?.document ?? doc;
      const before = agentSnapshot();
      const nextHistory = pushHistory(history, activeDoc, label, coalesceKey);
      const after: AgentTxSnapshot = {
        pages: nextPages,
        activePageId,
        pageSetup: nextSetup,
        photos,
        agentIds,
        history: nextHistory,
        pageHistories: new Map(),
        selectedFrameIds: [...selectedFrameIds],
      };
      const top = agentUndoStack[agentUndoStack.length - 1];
      if (coalesceKey && top && top.label === label && top.seq === editSeqRef.current) {
        setAgentUndoStack((prev) => [...prev.slice(0, -1), { ...top, after }]);
      } else {
        editSeqRef.current += 1;
        setAgentUndoStack((prev) => [...prev.slice(-49), { before, after, seq: editSeqRef.current, label }]);
      }
      setAgentRedoStack([]);
      pageHistories.current.clear();
      setProjectPageSetup(nextSetup);
      setPages(nextPages);
      setHistory(nextHistory);
      if (lockedKept > 0) {
        pushToast(
          `${lockedKept} locked page${lockedKept === 1 ? '' : 's'} kept its setup. Unlock to apply project setup`,
          'warn'
        );
      }
    },
    [
      activePageId,
      agentIds,
      agentSnapshot,
      agentUndoStack,
      doc,
      editSeqRef,
      history,
      pageHistories,
      pagesWithActive,
      photos,
      pushToast,
      reflowForCanvas,
      selectedFrameIds,
      setAgentRedoStack,
      setAgentUndoStack,
      setHistory,
      setPages,
      setProjectPageSetup,
    ]
  );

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

  return {
    replaceProject,
    replaceDocument,
    switchPage,
    addPage,
    duplicatePage,
    deletePage,
    renamePage,
    togglePageLock,
    movePage,
    reorderPage,
    reflowForCanvas,
    updateCanvas,
    resetPageSetup,
    applyProjectSetup,
    updateProjectPageSetup,
    applyProjectSetupToAll,
  };
}
