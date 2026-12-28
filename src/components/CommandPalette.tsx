import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useCollage } from '../state/store';
import { fuzzyMatch } from '@shared/fuzzy';

/** Hidden command palette: Ctrl+Shift+P (or ':' outside text inputs).
 *  Home for rare actions (library rescan etc.) so the UI stays uncluttered. */
export const CommandPalette: React.FC = () => {
  const ctx = useCollage();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.shiftKey && e.key.toLowerCase() === 'p') {
        e.preventDefault(); setOpen((v) => !v); setQuery(''); setSel(0); return;
      }
      if (open && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        return;
      }
      const t = e.target as HTMLElement | null;
      const editable = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
      if (e.key === ':' && !editable && !mod && !ctx.pickerOpen && !ctx.activeModal && !ctx.pendingDeletePhotoIds) {
        e.preventDefault(); setOpen(true); setQuery(''); setSel(0);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, ctx.pickerOpen, ctx.activeModal, ctx.pendingDeletePhotoIds]);

  useEffect(() => { if (open) inputRef.current?.focus(); }, [open]);

  const actions = useMemo(() => [
    { id: 'reindex', label: 'Rescan Library (EXIF / Stars)', hint: `${ctx.photos.length} photos`, run: () => void ctx.reindexLibrary() },
    { id: 'picker', label: 'Open project picker', hint: 'Ctrl+P', run: () => ctx.togglePicker() },
    ...(ctx.diskConflict
      ? [{ id: 'force-save-disk', label: 'Keep My Edits (Overwrite Disk Version)', hint: '', run: () => void ctx.forceSaveOverDisk() }]
      : []),
    { id: 'reload-disk', label: 'Reload Project From Disk', hint: '', run: () => void ctx.reloadProjectFromDisk({ force: true }) },
    { id: 'export', label: 'Export collage', hint: 'Ctrl+E', run: () => ctx.setActiveModal('export') },
    { id: 'settings', label: 'Settings', hint: '', run: () => ctx.setActiveModal('settings') },
    { id: 'shortcuts', label: 'Keyboard shortcuts', hint: '?', run: () => ctx.setActiveModal('shortcuts') },
    { id: 'smart', label: `Smart crop: ${ctx.settings.smartCropEnabled ? 'on' : 'off'} (toggle)`, hint: '', run: () => ctx.updateSettings({ smartCropEnabled: !ctx.settings.smartCropEnabled }) },
    { id: 'debug', label: `Smart debug overlay: ${ctx.settings.smartDebugOverlay ? 'on' : 'off'} (toggle)`, hint: '', run: () => ctx.updateSettings({ smartDebugOverlay: !ctx.settings.smartDebugOverlay }) },
    { id: 'smartstars', label: `Toggle Smart Compose Stars: ${ctx.settings.smartComposeUseStars ? 'on' : 'off'}`, hint: '', run: () => ctx.updateSettings({ smartComposeUseStars: !ctx.settings.smartComposeUseStars }) },
    { id: 'debugview', label: 'Toggle debug view (agent IDs + smart crop)', hint: 'Alt+I', run: () => ctx.toggleDebugView() },
    { id: 'resetfilters', label: 'Reset tray filters', hint: '', run: () => ctx.resetFilters() },
    { id: 'projectsetup', label: 'Project page setup', hint: '', run: () => ctx.setInspectorTab('project') },
    { id: 'applyallsetup', label: 'Apply project setup to all pages', hint: '', run: () => ctx.applyProjectSetupToAll() },
    { id: 'resetpagesetup', label: 'Reset page setup to project', hint: '', run: () => ctx.resetPageSetup() },
    { id: 'resetview', label: 'Reset canvas view', hint: '', run: () => ctx.resetView() },
  ], [ctx]);

  // Fuzzy like tray search: subsequence + multi-token, best score first.
  const filtered = actions
    .map((a) => ({ a, m: fuzzyMatch(query, a.label) }))
    .filter((x) => x.m.matches)
    .sort((x, y) => y.m.score - x.m.score)
    .map((x) => x.a);
  if (!open) return null;
  const runSel = (i: number) => { const a = filtered[i]; if (a) { setOpen(false); a.run(); } };

  return (
    <div className="modal-backdrop" onClick={() => setOpen(false)}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label="Command Palette"
        style={{ width: 460, alignSelf: 'flex-start', marginTop: '12vh' }}
        onClick={(e) => e.stopPropagation()}
      >
        <input
          ref={inputRef} value={query} placeholder="Type a command…"
          onChange={(e) => { setQuery(e.target.value); setSel(0); }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              setOpen(false);
            } else if (e.key === 'ArrowDown') {
              e.preventDefault();
              setSel((s) => (filtered.length === 0 ? 0 : Math.min(s + 1, filtered.length - 1)));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setSel((s) => Math.max(s - 1, 0));
            } else if (e.key === 'Enter') {
              runSel(sel);
            }
          }}
          style={{ width: '100%', boxSizing: 'border-box', padding: '10px 12px', background: 'transparent', border: 'none', borderBottom: '1px solid var(--border-default)', color: 'var(--text-primary)', outline: 'none', fontSize: 'var(--text-body)' }}
        />
        <div style={{ maxHeight: 320, overflowY: 'auto', padding: 6 }}>
          {filtered.map((a, i) => (
            <button key={a.id} className="ctx-item" style={{ width: '100%', background: i === sel ? 'var(--bg-panel-hover)' : undefined }}
              onMouseEnter={() => setSel(i)} onClick={() => runSel(i)}>
              <span className="ctx-left">{a.label}</span>
              {a.hint && <span className="ctx-shortcut">{a.hint}</span>}
            </button>
          ))}
          {filtered.length === 0 && <div style={{ padding: '8px 10px', color: 'var(--text-muted)' }}>No matching command</div>}
        </div>
      </div>
    </div>
  );
};
