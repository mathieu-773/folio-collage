import { useCallback, useMemo, useRef, useState } from 'react';
import { diffPageSetup } from '@shared/pageSetup';
import { canonicalJson } from '@shared/canonical';
import type { ProjectWriter } from '@shared/projectWatch';
import type {
  AgentIdState,
  CanvasConfig,
  CollageDocument,
  CollagePage,
  PhotoItem,
} from '@shared/types';
import {
  beginTransaction as histBegin,
  cancelTransaction as histCancel,
  commitTransaction as histCommit,
  pushHistory,
  redoHistory,
  undoHistory,
  updateDraft as histUpdateDraft,
  type HistoryState,
} from '../history';
import type { SmartDetections } from '../smartCrop';
import type { AgentTx, AgentTxSnapshot, ToastItem } from './types';

interface UseHistoryTxArgs {
  history: HistoryState<CollageDocument>;
  setHistory: React.Dispatch<React.SetStateAction<HistoryState<CollageDocument>>>;
  pages: CollagePage[];
  setPages: React.Dispatch<React.SetStateAction<CollagePage[]>>;
  activePageId: string;
  setActivePageId: React.Dispatch<React.SetStateAction<string>>;
  projectPageSetup: CanvasConfig;
  setProjectPageSetup: React.Dispatch<React.SetStateAction<CanvasConfig>>;
  pageHistories: React.MutableRefObject<Map<string, HistoryState<CollageDocument>>>;
  photos: PhotoItem[];
  setPhotos: React.Dispatch<React.SetStateAction<PhotoItem[]>>;
  agentIds: AgentIdState;
  setAgentIds: React.Dispatch<React.SetStateAction<AgentIdState>>;
  smartDetections: Record<string, SmartDetections>;
  selectedFrameIds: string[];
  setSelectedFrameIdsRaw: React.Dispatch<React.SetStateAction<string[]>>;
  editSeqRef: React.MutableRefObject<number>;
  pendingWriterRef: React.MutableRefObject<ProjectWriter | null>;
  seedSmartAppliedRef: React.MutableRefObject<(restored: CollageDocument) => void>;
  pushToast: (message: string, tone?: ToastItem['tone']) => void;
}

export function useHistoryTx({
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
  pushToast,
}: UseHistoryTxArgs) {
  const [agentUndoStack, setAgentUndoStack] = useState<AgentTx[]>([]);
  const [agentRedoStack, setAgentRedoStack] = useState<AgentTx[]>([]);
  const doc = history.present;

  // Active page's live document is history.present; other pages are stored.
  const pagesWithActive = useMemo(
    () =>
      pages.map((pg) =>
        pg.id === activePageId
          ? { ...pg, document: doc, pageSetupOverride: diffPageSetup(projectPageSetup, doc.canvas) }
          : pg
      ),
    [pages, activePageId, doc, projectPageSetup]
  );

  const activePageSetupOverride = useMemo(
    () => diffPageSetup(projectPageSetup, doc.canvas),
    [projectPageSetup, doc.canvas]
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
    [editSeqRef, guardPageLocked, setHistory]
  );

  const beginTx = useCallback(
    (label: string) => {
      if (guardPageLocked()) return;
      setHistory((prev) => histBegin(prev, label));
    },
    [guardPageLocked, setHistory]
  );

  const draftDoc = useCallback(
    (updater: (prev: CollageDocument) => CollageDocument) => {
      if (activePageLocked) return;
      setHistory((prev) => histUpdateDraft(prev, updater(prev.present)));
    },
    [activePageLocked, setHistory]
  );

  const commitTx = useCallback(
    (label?: string) => {
      editSeqRef.current += 1;
      setAgentRedoStack([]);
      setHistory((prev) => histCommit(prev, label));
    },
    [editSeqRef, setHistory]
  );

  const cancelTx = useCallback(() => {
    setHistory((prev) => histCancel(prev));
  }, [setHistory]);

  // One agent edit batch = one undo transaction across all pages.
  const agentSnapshot = useCallback(
    (): AgentTxSnapshot => ({
      pages: JSON.parse(JSON.stringify(pagesWithActive)) as CollagePage[],
      activePageId,
      pageSetup: { ...projectPageSetup },
      photos: JSON.parse(JSON.stringify(photos)) as PhotoItem[],
      agentIds: JSON.parse(JSON.stringify(agentIds)) as AgentIdState,
      history,
      pageHistories: new Map(pageHistories.current),
      selectedFrameIds: [...selectedFrameIds],
    }),
    [pagesWithActive, activePageId, projectPageSetup, photos, agentIds, history, pageHistories, selectedFrameIds]
  );

  const restoreAgentSnapshot = useCallback(
    (snap: AgentTxSnapshot) => {
      seedSmartAppliedRef.current(snap.history.present);
      pageHistories.current = new Map(snap.pageHistories);
      setProjectPageSetup(snap.pageSetup);
      setPages(snap.pages);
      setActivePageId(snap.activePageId);
      setPhotos(snap.photos);
      setAgentIds(snap.agentIds);
      setHistory(snap.history);
      setSelectedFrameIdsRaw(snap.selectedFrameIds);
    },
    [
      pageHistories,
      seedSmartAppliedRef,
      setActivePageId,
      setAgentIds,
      setHistory,
      setPages,
      setPhotos,
      setProjectPageSetup,
      setSelectedFrameIdsRaw,
    ]
  );

  const applyAgentProject = useCallback(
    (
      next: {
        pages: CollagePage[];
        photos: PhotoItem[];
        agentIds: AgentIdState;
        activePageId?: string;
        pageSetup?: CanvasConfig;
      },
      label = 'Agent edit'
    ) => {
      const before = agentSnapshot();
      const keepActive = next.pages.some((pg) => pg.id === activePageId)
        ? activePageId
        : next.activePageId && next.pages.some((pg) => pg.id === next.activePageId)
          ? next.activePageId
          : next.pages[0]?.id;
      const activeDoc = next.pages.find((pg) => pg.id === keepActive)?.document ?? doc;
      const nextHistory = pushHistory(history, activeDoc, label);
      const after: AgentTxSnapshot = {
        pages: next.pages,
        activePageId: keepActive,
        pageSetup: next.pageSetup ?? projectPageSetup,
        photos: next.photos,
        agentIds: next.agentIds,
        history: nextHistory,
        pageHistories: new Map(),
        selectedFrameIds: [...selectedFrameIds],
      };
      pendingWriterRef.current = 'agent-live';
      setAgentUndoStack((prev) => [...prev.slice(-49), { before, after, seq: editSeqRef.current, label }]);
      setAgentRedoStack([]);
      pageHistories.current.clear();
      if (next.pageSetup) setProjectPageSetup(next.pageSetup);
      setPages(next.pages);
      setActivePageId(keepActive);
      setPhotos(next.photos);
      setAgentIds(next.agentIds);
      setHistory(nextHistory);
      pushToast(`${label} applied (Ctrl+Z undoes the whole batch)`, 'success');
    },
    [
      activePageId,
      agentSnapshot,
      doc,
      editSeqRef,
      history,
      pageHistories,
      pendingWriterRef,
      projectPageSetup,
      pushToast,
      selectedFrameIds,
      setActivePageId,
      setAgentIds,
      setHistory,
      setPages,
      setPhotos,
      setProjectPageSetup,
    ]
  );

  // Whole-project transaction for mutations outside per-page document history.
  const applyProjectTx = useCallback(
    (label: string, afterPartial: Partial<AgentTxSnapshot>) => {
      const before = agentSnapshot();
      const after: AgentTxSnapshot = { ...before, ...afterPartial };
      setAgentUndoStack((prev) => [...prev.slice(-49), { before, after, seq: editSeqRef.current, label }]);
      setAgentRedoStack([]);
      pageHistories.current = new Map(after.pageHistories);
      setPages(after.pages);
      setActivePageId(after.activePageId);
      setPhotos(after.photos);
      setAgentIds(after.agentIds);
      setHistory(after.history);
      setSelectedFrameIdsRaw(after.selectedFrameIds);
    },
    [
      agentSnapshot,
      editSeqRef,
      pageHistories,
      setActivePageId,
      setAgentIds,
      setHistory,
      setPages,
      setPhotos,
      setSelectedFrameIdsRaw,
    ]
  );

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
    seedSmartAppliedRef.current(state.present);
    setHistory(state);
    pushToast(`Undo: ${undoneLabel}`);
  }, [agentUndoTop, editSeqRef, guardPageLocked, history, pushToast, restoreAgentSnapshot, seedSmartAppliedRef, setHistory]);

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
    seedSmartAppliedRef.current(state.present);
    setHistory(state);
    pushToast(`Redo: ${redoneLabel}`);
  }, [agentRedoTop, editSeqRef, guardPageLocked, history, pushToast, restoreAgentSnapshot, seedSmartAppliedRef, setHistory]);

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

  const canUndo = history.past.length > 0 || agentUndoStack.length > 0;
  const canRedo = history.future.length > 0 || agentRedoStack.length > 0;
  const undoLabel =
    agentUndoStack.length > 0 && agentUndoStack[agentUndoStack.length - 1].seq === editSeqRef.current
      ? agentUndoStack[agentUndoStack.length - 1].label
      : (history.past[history.past.length - 1]?.label ?? null);
  const redoLabel =
    agentRedoStack.length > 0 && agentRedoStack[agentRedoStack.length - 1].seq === editSeqRef.current
      ? agentRedoStack[agentRedoStack.length - 1].label
      : (history.future[0]?.label ?? null);

  return {
    doc,
    pagesWithActive,
    activePageSetupOverride,
    activePageLocked,
    guardPageLocked,
    commitDoc,
    beginTx,
    draftDoc,
    commitTx,
    cancelTx,
    agentUndoStack,
    setAgentUndoStack,
    agentRedoStack,
    setAgentRedoStack,
    agentSnapshot,
    restoreAgentSnapshot,
    applyAgentProject,
    applyProjectTx,
    undo,
    redo,
    canUndo,
    canRedo,
    undoLabel,
    redoLabel,
    agentRevision,
  };
}
