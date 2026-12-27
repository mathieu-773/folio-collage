import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Copy,
  FileDown,
  FolderOpen,
  Import,
  Info,
  LayoutGrid,
  Package,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type { CollagePage } from '@shared/types';
import { getImageUrl } from '../api/client';
import { usedPhotoIds } from '@shared/projectExport';
import { useCollage, type ProjectListEntry } from '../state/store';

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function formatRelative(iso: string): string {
  const then = Date.parse(iso || '');
  if (Number.isNaN(then)) return 'unknown';
  const diffMs = Date.now() - then;
  const minutes = Math.floor(diffMs / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(then).toLocaleDateString();
}

function formatDateTime(iso: string): string {
  const then = Date.parse(iso || '');
  return Number.isNaN(then) ? '—' : new Date(then).toLocaleString();
}

/**
 * Picker fan geometry (Mathieu, 2026-12-27): constant total fan at any
 * page count, sheets capped at 7 — the per-sheet step adapts so a
 * 3-page project fans as wide as a 13-page one. Returns the CSS vars
 * consumed by .picker-card-page / .picker-fan-page in components.css.
 */
function fanVars(pageCount: number, pos: number): React.CSSProperties {
  const total = Math.min(pageCount, 7);
  // Per-step spread/rotation so the outermost sheets land on the
  // total: 2 pages ±26px/±4°, 3 pages ±40px/±6°, 4+ ±44px/±7°.
  const [step, rot] =
    pageCount <= 1
      ? [0, 0]
      : pageCount === 2
        ? [52, 8]
        : pageCount === 3
          ? [40, 6]
          : [88 / (total - 1), 14 / (total - 1)];
  return {
    '--fan-pos': pos,
    '--fan-total': total,
    '--fan-step': `${step}px`,
    '--fan-rot': `${rot}deg`,
  } as React.CSSProperties;
}

/** Real page preview: frames absolutely positioned over the page sheet. */
const PagePreview: React.FC<{
  page: CollagePage;
  className?: string;
  style?: React.CSSProperties;
}> = ({ page, className, style }) => {
  const { canvas, frames } = page.document;
  const ratio = canvas.widthMm / Math.max(1, canvas.heightMm);
  return (
    <div
      className={`picker-page-preview ${className ?? ''}`}
      style={
        {
          '--ratio': ratio,
          aspectRatio: `${canvas.widthMm} / ${canvas.heightMm}`,
          background: canvas.backgroundColor,
          ...style,
        } as React.CSSProperties
      }
      aria-hidden="true"
    >
      {[...frames]
        .sort((a, b) => a.zIndex - b.zIndex)
        .map((frame) => (
          <div
            key={frame.id}
            className="picker-preview-frame"
            style={{
              left: `${frame.x * 100}%`,
              top: `${frame.y * 100}%`,
              width: `${frame.w * 100}%`,
              height: `${frame.h * 100}%`,
            }}
          >
            {frame.image ? (
              <img
                src={getImageUrl(frame.image.photoId, 'thumb')}
                alt=""
                draggable={false}
                loading="lazy"
                onError={(e) => {
                  (e.currentTarget as HTMLImageElement).style.visibility = 'hidden';
                }}
              />
            ) : null}
          </div>
        ))}
    </div>
  );
};

export const ProjectPicker: React.FC = () => {
  const {
    pickerOpen,
    projects,
    projectsLoading,
    corruptProjects,
    currentProjectId,
    closePicker,
    createProject,
    createExampleProject,
    openProject,
    duplicateProject,
    deleteProject,
    renameProject,
    exportProjectBundle,
    importProject,
    setActiveModal,
  } = useCollage();

  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Selection the user drove themselves (keyboard nav / click). Only this
  // fans the card: the initial auto-select on open stays stacked
  // (ring + Open pill only), hover always fans regardless.
  const [userSelectedId, setUserSelectedId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [corruptOpen, setCorruptOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportMode, setExportMode] = useState<'bundle' | 'project-file'>('bundle');
  const [exportAllLibrary, setExportAllLibrary] = useState(false);
  const [iconOk, setIconOk] = useState(true);

  const searchRef = useRef<HTMLInputElement | null>(null);
  const renameRef = useRef<HTMLInputElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const cardRefs = useRef(new Map<string, HTMLDivElement>());
  const renameDoneRef = useRef(false);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const sorted = [...projects].sort(
      (a, b) => Date.parse(b.record.modifiedAt || '') - Date.parse(a.record.modifiedAt || '')
    );
    return q ? sorted.filter((e) => e.record.title.toLowerCase().includes(q)) : sorted;
  }, [projects, query]);

  const selected: ProjectListEntry | null =
    filtered.find((e) => e.record.id === selectedId) ?? null;
  const canClose = currentProjectId !== null || projects.length === 0;
  const totalBytes = projects.reduce((sum, e) => sum + (e.bytes || 0), 0);

  // Fresh state each time the picker opens; preselect the open project.
  useEffect(() => {
    if (!pickerOpen) return;
    setQuery('');
    setRenaming(false);
    setConfirmDelete(false);
    setBusy(null);
    setExportOpen(false);
    setSelectedId(
      currentProjectId && projects.some((e) => e.record.id === currentProjectId)
        ? currentProjectId
        : (projects[0]?.record.id ?? null)
    );
    setUserSelectedId(null);
    (document.activeElement as HTMLElement | null)?.blur?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickerOpen]);

  // Keep the selection inside the filtered list.
  useEffect(() => {
    if (!pickerOpen) return;
    if (filtered.length === 0) {
      if (selectedId !== null) setSelectedId(null);
    } else if (!filtered.some((e) => e.record.id === selectedId)) {
      setSelectedId(filtered[0].record.id);
    }
  }, [pickerOpen, filtered, selectedId]);

  useEffect(() => {
    if (selectedId) {
      cardRefs.current.get(selectedId)?.scrollIntoView({ block: 'nearest' });
    }
  }, [selectedId]);

  useEffect(() => {
    if (renaming) renameRef.current?.select();
  }, [renaming]);

  const runBusy = useCallback(async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try {
      await fn();
    } finally {
      setBusy(null);
    }
  }, []);

  const openSelected = useCallback(
    async (id: string | null) => {
      if (!id || busy) return;
      await runBusy(`open:${id}`, async () => {
        await openProject(id);
      });
    },
    [busy, openProject, runBusy]
  );

  const moveSelection = useCallback(
    (delta: number) => {
      if (filtered.length === 0) return;
      const idx = filtered.findIndex((e) => e.record.id === selectedId);
      const next = Math.max(0, Math.min(filtered.length - 1, (idx < 0 ? 0 : idx) + delta));
      setSelectedId(filtered[next].record.id);
      // Even when clamped to the same card: the user navigated, so fan it.
      setUserSelectedId(filtered[next].record.id);
      setConfirmDelete(false);
    },
    [filtered, selectedId]
  );

  const gridColumns = useCallback((): number => {
    const grid = gridRef.current;
    if (!grid) return 1;
    const cols = getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length;
    return Math.max(1, cols);
  }, []);

  const startRename = useCallback(() => {
    if (!selected) return;
    renameDoneRef.current = false;
    setRenameDraft(selected.record.title);
    setRenaming(true);
  }, [selected]);

  const commitRename = useCallback(async () => {
    if (!selected || renameDoneRef.current) return;
    renameDoneRef.current = true;
    const title = renameDraft.trim();
    setRenaming(false);
    if (!title || title === selected.record.title) return;
    await runBusy('rename', async () => {
      await renameProject(selected.record.id, title);
    });
  }, [renameDraft, renameProject, runBusy, selected]);

  const doDelete = useCallback(async () => {
    if (!selected || busy) return;
    const id = selected.record.id;
    setConfirmDelete(false);
    await runBusy(`delete:${id}`, async () => {
      await deleteProject(id);
    });
  }, [busy, deleteProject, runBusy, selected]);

  // Picker keyboard: hjkl + arrows move, / search, Enter open, Esc close.
  useEffect(() => {
    if (!pickerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return; // Ctrl+P handled globally
      const target = e.target as HTMLElement | null;
      const inSearch = target === searchRef.current;
      const inRename = target === renameRef.current;
      if (inRename) return; // rename input handles Enter/Esc itself

      if (confirmDelete) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setConfirmDelete(false);
        } else if (e.key === 'Enter') {
          e.preventDefault();
          void doDelete();
        }
        return;
      }

      if (e.key === 'Escape') {
        e.preventDefault();
        if (canClose) closePicker();
        else if (inSearch) {
          setQuery('');
          searchRef.current?.blur();
        }
        return;
      }
      if (e.key === 'Enter' && selectedId) {
        e.preventDefault();
        void openSelected(selectedId);
        return;
      }
      if (inSearch) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          moveSelection(gridColumns());
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          moveSelection(-gridColumns());
        }
        return; // everything else types into the search
      }
      if (target instanceof HTMLElement && /^(input|textarea|select)$/i.test(target.tagName)) {
        return;
      }
      const key = e.key.toLowerCase();
      if (e.key === '/') {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      } else if (key === 'h' || e.key === 'ArrowLeft') {
        e.preventDefault();
        moveSelection(-1);
      } else if (key === 'l' || e.key === 'ArrowRight') {
        e.preventDefault();
        moveSelection(1);
      } else if (key === 'j' || e.key === 'ArrowDown') {
        e.preventDefault();
        moveSelection(gridColumns());
      } else if (key === 'k' || e.key === 'ArrowUp') {
        e.preventDefault();
        moveSelection(-gridColumns());
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    pickerOpen,
    confirmDelete,
    canClose,
    closePicker,
    doDelete,
    gridColumns,
    moveSelection,
    openSelected,
    selectedId,
  ]);

  if (!pickerOpen) return null;

  const selectedFirstPage = selected?.record.state.pages?.[0];
  const selectedCanvas = selectedFirstPage?.document.canvas;

  const exportPages = async () => {
    if (!selected || busy) return;
    const id = selected.record.id;
    await runBusy('export-pages', async () => {
      if (id === currentProjectId) {
        closePicker();
        setActiveModal('export');
      } else if (await openProject(id)) {
        setActiveModal('export');
      }
    });
  };

  return (
    <div className="project-picker" role="dialog" aria-modal="true" aria-label="Projects">
      <aside className="picker-sidebar">
        <div className="picker-brand">
          {iconOk ? (
            <img
              className="picker-brand-icon"
              src="/folio-icon.svg"
              alt=""
              onError={() => setIconOk(false)}
            />
          ) : (
            <span className="picker-brand-icon picker-brand-fallback" aria-hidden="true">
              <LayoutGrid size={20} strokeWidth={2.2} />
            </span>
          )}
          <span className="picker-brand-title">Folio Collage</span>
        </div>

        <button
          className="btn btn-primary btn-full picker-side-btn"
          disabled={busy !== null}
          onClick={() => void runBusy('new', async () => { await createProject(); })}
        >
          <Plus size={15} />
          New project
        </button>
        <button
          className="btn btn-full picker-side-btn"
          disabled={busy !== null}
          onClick={() => void runBusy('import', async () => { await importProject(); })}
        >
          <Import size={15} />
          Import project
        </button>

        <div className="picker-sidebar-footer">
          <div>
            {projects.length} project{projects.length === 1 ? '' : 's'}
            {totalBytes > 0 ? ` · ${formatBytes(totalBytes)}` : ''}
          </div>
          <div className="picker-hints">
            <span><kbd>h</kbd><kbd>j</kbd><kbd>k</kbd><kbd>l</kbd> navigate</span>
            <span><kbd>/</kbd> search</span>
            <span><kbd>Enter</kbd> open</span>
            <span><kbd>Ctrl</kbd>+<kbd>P</kbd> projects</span>
          </div>
        </div>
      </aside>

      <main className="picker-main">
        <div className="picker-toolbar">
          <div className="input-with-icon picker-search">
            <Search size={14} />
            <input
              ref={searchRef}
              className="input"
              type="text"
              placeholder="Search projects…  ( / )"
              aria-label="Search projects"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button
                className="input-clear-btn"
                aria-label="Clear search"
                onClick={() => {
                  setQuery('');
                  searchRef.current?.focus();
                }}
              >
                <X size={13} />
              </button>
            )}
          </div>
          {canClose && (
            <button className="btn btn-ghost btn-icon" title="Close (Esc)" onClick={closePicker}>
              <X size={16} />
            </button>
          )}
        </div>

        <div className="picker-content">
          <div className="picker-grid-scroll">
            {corruptProjects.length > 0 && (
              <div id="picker-corrupt-banner" className="picker-corrupt-banner" role="alert">
                <button
                  type="button"
                  className="picker-corrupt-toggle"
                  aria-expanded={corruptOpen}
                  onClick={() => setCorruptOpen((v) => !v)}
                >
                  <AlertTriangle size={13} color="var(--warn)" style={{ flexShrink: 0 }} />
                  {corruptOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <span>
                    {corruptProjects.length} project file{corruptProjects.length === 1 ? '' : 's'} could not be opened (preserved on disk) · Details
                  </span>
                </button>
                {corruptOpen && (
                  <div className="picker-corrupt-list mono">
                    {corruptProjects.map((w) => (
                      <div key={w.path} title={w.path}>
                        {w.filename}: {w.error} ({w.path})
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
            {projectsLoading ? (
              <div className="picker-empty">Loading projects…</div>
            ) : projects.length === 0 ? (
              <div className="picker-empty">
                <p>No projects yet.</p>
                <div className="picker-empty-actions">
                  <button
                    className="btn btn-primary"
                    disabled={busy !== null}
                    onClick={() => void runBusy('new', async () => { await createProject(); })}
                  >
                    <Plus size={14} /> New project
                  </button>
                  <button
                    className="btn"
                    disabled={busy !== null}
                    onClick={() => void runBusy('import', async () => { await importProject(); })}
                  >
                    <Import size={14} /> Import project
                  </button>
                  <button
                    className="btn"
                    disabled={busy !== null}
                    onClick={() => void runBusy('example', async () => { await createExampleProject(); })}
                  >
                    Open example project
                  </button>
                </div>
              </div>
            ) : filtered.length === 0 ? (
              <div className="picker-empty">
                <p>No projects match “{query}”.</p>
                <button className="btn" onClick={() => setQuery('')}>
                  Clear search
                </button>
              </div>
            ) : (
              <div className="picker-grid" ref={gridRef} role="listbox" aria-label="Projects">
                {filtered.map((entry) => {
                  const { record } = entry;
                  const pages = record.state.pages ?? [];
                  const first = pages[0];
                  const canvas = first?.document.canvas;
                  const isSelected = record.id === selectedId;
                  const isCurrent = record.id === currentProjectId;
                  const isMulti = pages.length > 1;
                  const fanPages = isMulti ? pages.slice(1, 7) : [];
                  return (
                    <div
                      key={record.id}
                      ref={(el) => {
                        if (el) cardRefs.current.set(record.id, el);
                        else cardRefs.current.delete(record.id);
                      }}
                      className={`picker-card ${isSelected ? 'selected' : ''} ${isSelected && userSelectedId === record.id ? 'user-selected' : ''} ${isMulti ? 'is-multi' : 'is-solo'}`}
                      role="option"
                      aria-selected={isSelected}
                      aria-label={record.title || 'Untitled project'}
                      onClick={() => {
                        setSelectedId(record.id);
                        setUserSelectedId(record.id);
                        setConfirmDelete(false);
                        setRenaming(false);
                      }}
                      onDoubleClick={() => void openSelected(record.id)}
                    >
                      <div className="picker-card-preview">
                        {pages.length >= 3 && (
                          <div
                            className="picker-sheet picker-sheet-back-2"
                            style={{ background: pages[2]?.document.canvas.backgroundColor || undefined }}
                            aria-hidden="true"
                          />
                        )}
                        {pages.length >= 2 && (
                          <div
                            className="picker-sheet picker-sheet-back-1"
                            style={{ background: pages[1]?.document.canvas.backgroundColor || undefined }}
                            aria-hidden="true"
                          />
                        )}
                        {first ? (
                          <PagePreview
                            page={first}
                            className="picker-card-page"
                            style={fanVars(pages.length, 0)}
                          />
                        ) : (
                          <div className="picker-card-page picker-page-empty" aria-hidden="true" />
                        )}
                        {fanPages.length > 0 && (
                          <div className="picker-fan" aria-hidden="true">
                            {fanPages.map((page, i) => (
                              <PagePreview
                                key={page.id}
                                page={page}
                                className="picker-fan-page"
                                style={
                                  {
                                    '--fan-i': i,
                                    '--fan-n': fanPages.length,
                                    ...fanVars(pages.length, i + 1),
                                  } as React.CSSProperties
                                }
                              />
                            ))}
                          </div>
                        )}
                        {isCurrent && <span className="picker-current-badge">Open</span>}
                        <button
                          className="btn btn-primary btn-sm picker-card-open"
                          disabled={busy !== null}
                          onClick={(e) => {
                            e.stopPropagation();
                            void openSelected(record.id);
                          }}
                          onDoubleClick={(e) => e.stopPropagation()}
                        >
                          <FolderOpen size={13} />
                          Open
                        </button>
                      </div>
                      <div className="picker-card-title" title={record.title}>
                        {record.title || 'Untitled project'}
                      </div>
                      <div
                        className="picker-card-meta"
                        title={`Modified ${formatDateTime(record.modifiedAt)}`}
                      >
                        {pages.length} page{pages.length === 1 ? '' : 's'}
                        {canvas
                          ? ` · ${Math.round(canvas.widthMm)}×${Math.round(canvas.heightMm)} mm`
                          : ''}
                        {` · modified ${formatRelative(record.modifiedAt)}`}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {selected && (
            <aside className="picker-inspector" aria-label="Project details">
              <div className="picker-inspector-preview">
                {selectedFirstPage ? (
                  <PagePreview page={selectedFirstPage} className="picker-inspector-page" />
                ) : (
                  <div className="picker-inspector-page picker-page-empty" aria-hidden="true" />
                )}
              </div>

              {renaming ? (
                <input
                  ref={renameRef}
                  className="input picker-rename-input"
                  aria-label="Project title"
                  value={renameDraft}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onBlur={() => void commitRename()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void commitRename();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      renameDoneRef.current = true;
                      setRenaming(false);
                    }
                    e.stopPropagation();
                  }}
                />
              ) : (
                <h2
                  className="picker-inspector-title"
                  title="Double-click to rename"
                  onDoubleClick={startRename}
                >
                  {selected.record.title || 'Untitled project'}
                </h2>
              )}
              {selected.record.id === currentProjectId && (
                <div className="picker-inspector-current">Currently open</div>
              )}

              <dl className="picker-inspector-rows">
                <div>
                  <dt>Pages</dt>
                  <dd>{selected.record.state.pages?.length ?? 0}</dd>
                </div>
                <div>
                  <dt>Format</dt>
                  <dd>{selectedCanvas ? selectedCanvas.name : '—'}</dd>
                </div>
                <div>
                  <dt>Size</dt>
                  <dd>
                    {selectedCanvas
                      ? `${Math.round(selectedCanvas.widthMm)} × ${Math.round(selectedCanvas.heightMm)} mm · ${selectedCanvas.dpi} dpi`
                      : '—'}
                  </dd>
                </div>
                <div>
                  <dt>Modified</dt>
                  <dd>{formatDateTime(selected.record.modifiedAt)}</dd>
                </div>
                <div>
                  <dt>Created</dt>
                  <dd>{formatDateTime(selected.record.createdAt)}</dd>
                </div>
                <div>
                  <dt>Storage</dt>
                  <dd>{formatBytes(selected.bytes)}</dd>
                </div>
              </dl>

              <div className="picker-inspector-actions">
                <button
                  className="btn btn-primary btn-full"
                  disabled={busy !== null}
                  onClick={() => void openSelected(selected.record.id)}
                >
                  <FolderOpen size={14} />
                  Open Project
                </button>
                <button
                  className="btn btn-full"
                  disabled={busy !== null}
                  onClick={() =>
                    void runBusy('duplicate', async () => {
                      const newId = await duplicateProject(selected.record.id);
                      if (newId) setSelectedId(newId);
                    })
                  }
                >
                  <Copy size={14} />
                  Duplicate
                </button>
                <button
                  className="btn btn-full"
                  disabled={busy !== null}
                  onClick={() => {
                    setExportMode('bundle');
                    setExportAllLibrary(false);
                    setExportOpen(true);
                  }}
                >
                  <Package size={14} />
                  Export project…
                </button>
                <button
                  className="btn btn-full"
                  disabled={busy !== null}
                  onClick={() => void exportPages()}
                >
                  <FileDown size={14} />
                  Export pages…
                </button>
                <button
                  className="btn btn-full"
                  disabled={busy !== null}
                  onClick={startRename}
                >
                  <Pencil size={14} />
                  Rename
                </button>
                {!confirmDelete ? (
                  <button
                    className="btn btn-danger btn-full"
                    disabled={busy !== null}
                    onClick={() => setConfirmDelete(true)}
                  >
                    <Trash2 size={14} />
                    Delete
                  </button>
                ) : (
                  <div className="picker-delete-confirm" role="alertdialog" aria-label="Confirm delete">
                    <p>
                      Delete “{selected.record.title || 'Untitled project'}”? This cannot be
                      undone.
                    </p>
                    <div className="picker-delete-confirm-actions">
                      <button className="btn btn-sm" onClick={() => setConfirmDelete(false)}>
                        Cancel
                      </button>
                      <button
                        className="btn btn-danger btn-sm"
                        disabled={busy !== null}
                        onClick={() => void doDelete()}
                      >
                        <Trash2 size={13} />
                        Delete
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </aside>
          )}
        </div>

      {exportOpen && selected && (
        <div className="modal-backdrop" onClick={() => setExportOpen(false)}>
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-label="Export project"
            style={{ width: 440 }}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setExportOpen(false); }
            }}
          >
            <div className="modal-header">
              <h2 className="modal-title">Export project</h2>
              <button className="btn btn-sm" onClick={() => setExportOpen(false)} aria-label="Close">
                <X size={14} />
              </button>
            </div>
            <div className="modal-body">
              <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', cursor: 'pointer' }}>
                <input
                  type="radio"
                  name="export-mode"
                  checked={exportMode === 'bundle'}
                  onChange={() => setExportMode('bundle')}
                  style={{ marginTop: 3 }}
                />
                <span>
                  <strong>Bundle (.folio.zip)</strong>
                  <br />
                  <span style={{ color: 'var(--text-muted)' }}>
                    Project + original images, self-contained.
                    {' '}{usedPhotoIds(selected.record.state.pages).size} used photo(s)
                    {' '}of {selected.record.state.photos?.length ?? 0} in library.
                  </span>
                </span>
              </label>
              <label
                style={{
                  display: 'flex', gap: 10, alignItems: 'center', marginLeft: 28,
                  cursor: exportMode === 'bundle' ? 'pointer' : 'default',
                  opacity: exportMode === 'bundle' ? 1 : 0.45,
                }}
              >
                <input
                  type="checkbox"
                  checked={exportAllLibrary}
                  disabled={exportMode !== 'bundle'}
                  onChange={(e) => setExportAllLibrary(e.target.checked)}
                />
                <span>Include all library images (not just used)</span>
              </label>
              <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', cursor: 'pointer' }}>
                <input
                  type="radio"
                  name="export-mode"
                  checked={exportMode === 'project-file'}
                  onChange={() => setExportMode('project-file')}
                  style={{ marginTop: 3 }}
                />
                <span>
                  <strong>Project file only (.folio.json)</strong>{' '}
                  <span
                    title="Stores pages, frames, crops, page setup and photo file paths — no image data. Restoring only works while the original photo files still exist at the same paths; if the photos are gone, frames point at missing files and need relinking."
                    style={{ display: 'inline-flex', verticalAlign: 'middle', color: 'var(--text-muted)' }}
                  >
                    <Info size={14} />
                  </span>
                  <br />
                  <span style={{ color: 'var(--text-muted)' }}>
                    Small backup of the work; images stay where they are.
                  </span>
                </span>
              </label>
            </div>
            <div className="modal-footer">
              <button className="btn" onClick={() => setExportOpen(false)}>Cancel</button>
              <button
                className="btn btn-primary"
                disabled={busy !== null}
                onClick={() =>
                  void runBusy('export-project', async () => {
                    const ok = await exportProjectBundle(selected.record.id, {
                      projectFileOnly: exportMode === 'project-file',
                      includeAllLibrary: exportMode === 'bundle' && exportAllLibrary,
                    });
                    if (ok) setExportOpen(false);
                  })
                }
              >
                Export
              </button>
            </div>
          </div>
        </div>
      )}
      </main>
    </div>
  );
};
