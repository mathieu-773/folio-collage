import { useEffect, useRef } from 'react';
import { agentIdsUpToDate, ensureAgentIds, executeAgentOps, type AgentOp } from '@shared/agent';
import type {
  AgentIdState,
  CanvasConfig,
  CollageDocument,
  CollagePage,
  Frame,
  PhotoItem,
} from '@shared/types';
import { isTauri } from '../../api/client';
import { updateDraft as histUpdateDraft, type HistoryState } from '../history';
import {
  frameAspect as smartFrameAspect,
  smartIndex,
  smartSolve,
  windowToPanZoom,
  type SmartDetections,
} from '../smartCrop';

interface UseAgentBridgeArgs {
  doc: CollageDocument;
  pagesWithActive: CollagePage[];
  setPages: React.Dispatch<React.SetStateAction<CollagePage[]>>;
  activePageId: string;
  projectPageSetup: CanvasConfig;
  setHistory: React.Dispatch<React.SetStateAction<HistoryState<CollageDocument>>>;
  photos: PhotoItem[];
  setPhotos: React.Dispatch<React.SetStateAction<PhotoItem[]>>;
  sourceFolders: Array<{ path: string; recursive: boolean }>;
  agentIds: AgentIdState;
  setAgentIds: React.Dispatch<React.SetStateAction<AgentIdState>>;
  selectedFrame: Frame | null;
  smartDetections: Record<string, SmartDetections>;
  setSmartDetections: React.Dispatch<React.SetStateAction<Record<string, SmartDetections>>>;
  smartDetectionsRef: React.MutableRefObject<Record<string, SmartDetections>>;
  allowAgentEdits: boolean;
  dpiWarnThreshold: number;
  currentProjectPath: string | null;
  agentRevision: () => string;
  applyAgentProject: (
    next: {
      pages: CollagePage[];
      photos: PhotoItem[];
      agentIds: AgentIdState;
      activePageId?: string;
      pageSetup?: CanvasConfig;
    },
    label?: string
  ) => void;
  undo: () => void;
}

export function useAgentBridge({
  doc,
  pagesWithActive,
  setPages,
  activePageId,
  projectPageSetup,
  setHistory,
  photos,
  setPhotos,
  sourceFolders,
  agentIds,
  setAgentIds,
  selectedFrame,
  smartDetections,
  setSmartDetections,
  smartDetectionsRef,
  allowAgentEdits,
  dpiWarnThreshold,
  currentProjectPath,
  agentRevision,
  applyAgentProject,
  undo,
}: UseAgentBridgeArgs) {
  // Stable agent short IDs: assign to anything new created in the GUI.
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
  }, [pagesWithActive, photos, agentIds, activePageId, setAgentIds, setHistory, setPages, setPhotos]);

  const agentLiveRef = useRef<{
    apply: typeof applyAgentProject;
    undo: () => void;
    revision: () => string;
    project: () => {
      pages: CollagePage[];
      photos: PhotoItem[];
      agentIds: AgentIdState;
      activePageId: string;
      title: string;
      pageSetup: CanvasConfig;
    };
    smartPlace: (
      pg: CollagePage,
      frame: Frame,
      photo: PhotoItem
    ) => Promise<{ panX: number; panY: number; zoom: number; why: string } | null>;
  } | null>(null);

  agentLiveRef.current = {
    apply: applyAgentProject,
    undo,
    revision: agentRevision,
    project: () => ({
      pages: JSON.parse(JSON.stringify(pagesWithActive)) as CollagePage[],
      photos: JSON.parse(JSON.stringify(photos)) as PhotoItem[],
      agentIds: JSON.parse(JSON.stringify(agentIds)) as AgentIdState,
      activePageId,
      title: doc.title,
      pageSetup: { ...projectPageSetup },
    }),
    smartPlace: async (pg, frame, photo) => {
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
              version: 1,
              title: doc.title,
              pages: pagesWithActive,
              activePageId,
              pageSetup: projectPageSetup,
              document: doc,
              sourceFolders,
              agentIds,
              photoRefs: photos.map((ph) => ({
                ...ph,
                ...(smartDetections[ph.id] ? { smartDetections: smartDetections[ph.id] } : {}),
              })),
            },
            selection: activePage
              ? { page: activePage.agentId ?? null, frame: selectedFrame?.agentId ?? null }
              : null,
            allowEdits: allowAgentEdits,
            dpiThreshold: dpiWarnThreshold,
            projectPath: currentProjectPath,
            revision: agentRevision(),
          });
        } catch {
          // older backend / not ready
        }
      })();
    }, 150);
    return () => window.clearTimeout(t);
  }, [
    pagesWithActive,
    activePageId,
    doc,
    photos,
    smartDetections,
    agentIds,
    selectedFrame,
    allowAgentEdits,
    dpiWarnThreshold,
    currentProjectPath,
    sourceFolders,
    agentRevision,
    projectPageSetup,
  ]);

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
        const nextPages = raw.pages as CollagePage[];
        const refs = (raw.photoRefs as Array<Record<string, unknown>>) || [];
        const nextPhotos: PhotoItem[] = refs.map((r) => {
          const { smartDetections: det, ...rest } = r;
          if (det) {
            setSmartDetections((prev) => ({ ...prev, [String(r.id)]: det as SmartDetections }));
          }
          const width = Number(rest.width) || 0;
          const height = Number(rest.height) || 0;
          const aspectRatio = Number(rest.aspectRatio) || (height ? width / height : 1);
          return {
            ...rest,
            width,
            height,
            aspectRatio,
            orientationType:
              (rest.orientationType as PhotoItem['orientationType']) ||
              (aspectRatio > 1.08 ? 'landscape' : aspectRatio < 1 / 1.08 ? 'portrait' : 'square'),
          } as PhotoItem;
        });
        return {
          pages: nextPages,
          photos: nextPhotos,
          agentIds: (raw.agentIds as AgentIdState) || {},
          activePageId: raw.activePageId as string | undefined,
          pageSetup: raw.pageSetup as CanvasConfig | undefined,
        };
      };
      const checkRevision = (
        base: unknown
      ): { error: string; code: string; expected: string; current: string } | null => {
        if (typeof base !== 'string' || !agentLiveRef.current) return null;
        const current = agentLiveRef.current.revision();
        return base === current
          ? null
          : {
              error: `revision mismatch: project changed in Folio since the agent read it (expected ${base}, now ${current}); re-run state and retry`,
              code: 'revision_mismatch',
              expected: base,
              current,
            };
      };
      const subs = await Promise.all([
        listen<Record<string, unknown>>('agent-apply', (event) => {
          const { id, project, baseRevision } = event.payload;
          const stale = checkRevision(baseRevision);
          if (stale) {
            ack(String(id), stale);
            return;
          }
          const next = toProject(project as Record<string, unknown>);
          agentLiveRef.current?.apply(next);
          ack(String(id), { ok: true, project });
        }),
        listen<Record<string, unknown>>('agent-edit-request', (event) => {
          const { id, ops, baseRevision } = event.payload;
          const stale = checkRevision(baseRevision);
          if (stale) {
            ack(String(id), stale);
            return;
          }
          const live = agentLiveRef.current;
          if (!live) {
            ack(String(id), { error: 'Folio not ready' });
            return;
          }
          void (async () => {
            try {
              const result = await executeAgentOps(live.project(), ops as AgentOp[], live.smartPlace);
              live.apply(result);
              ack(String(id), {
                ok: true,
                project: {
                  pages: result.pages,
                  pageSetup: result.pageSetup,
                  photoRefs: result.photos,
                  agentIds: result.agentIds,
                  activePageId: result.activePageId,
                },
              });
            } catch (e) {
              ack(String(id), { error: e instanceof Error ? e.message : String(e) });
            }
          })();
        }),
        listen<Record<string, unknown>>('agent-undo-request', (event) => {
          const { id } = event.payload;
          const live = agentLiveRef.current;
          if (!live) {
            ack(String(id), { error: 'Folio not ready' });
            return;
          }
          live.undo();
          window.setTimeout(() => {
            const p = agentLiveRef.current?.project();
            ack(String(id), {
              ok: true,
              project: p
                ? {
                    pages: p.pages,
                    pageSetup: p.pageSetup,
                    photoRefs: p.photos,
                    agentIds: p.agentIds,
                    activePageId: p.activePageId,
                  }
                : undefined,
            });
          }, 50);
        }),
      ]);
      if (cancelled) subs.forEach((u) => u());
      else unlisteners = subs;
    })();
    return () => {
      cancelled = true;
      unlisteners.forEach((u) => u());
    };
  }, [setSmartDetections]);
}
