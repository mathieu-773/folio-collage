import React, { useEffect, useState } from 'react';
import { ArrowUp, Folder, FolderOpen, Sparkles, X } from 'lucide-react';
import { isTauri, listFs, loadSamplePhotosApi, pickFolder, type DirectoryListing } from '../../api/client';
import { useCollage } from '../../state/store';

const RECURSIVE_PREF_KEY = 'folio_import_recursive';
const APPEND_PREF_KEY = 'folio_import_append';

function readBoolPref(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    return raw === 'true';
  } catch {
    return fallback;
  }
}

function writeBoolPref(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? 'true' : 'false');
  } catch {
    // ignore storage quota errors
  }
}

export const FolderBrowserModal: React.FC = () => {
  const { activeModal, setActiveModal, setLibrary, setLoadingLibrary, startFolderScan, pushToast } = useCollage();
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [manualPath, setManualPath] = useState('');
  const [pickedFolder, setPickedFolder] = useState<string | null>(null);
  const [recursive, setRecursive] = useState(() => readBoolPref(RECURSIVE_PREF_KEY, true));
  const [append, setAppend] = useState(() => readBoolPref(APPEND_PREF_KEY, false));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggleRecursive = () => {
    setRecursive((prev) => {
      const next = !prev;
      writeBoolPref(RECURSIVE_PREF_KEY, next);
      return next;
    });
  };

  const toggleAppend = () => {
    setAppend((prev) => {
      const next = !prev;
      writeBoolPref(APPEND_PREF_KEY, next);
      return next;
    });
  };

  const loadDir = async (target?: string) => {
    setError(null);
    try {
      const res = await listFs(target);
      setListing(res);
      setManualPath(res.currentPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to open directory');
    }
  };

  useEffect(() => {
    if (activeModal !== 'folder') {
      setPickedFolder(null);
      setError(null);
      return;
    }
    if (isTauri) {
      // Open native folder picker first; show confirmation modal only after a folder is chosen.
      let cancelled = false;
      setPickedFolder(null);
      setError(null);
      void (async () => {
        try {
          const folder = await pickFolder();
          if (cancelled) return;
          if (folder) {
            setPickedFolder(folder);
            setManualPath(folder);
          } else {
            setActiveModal(null);
          }
        } catch {
          if (!cancelled) setActiveModal(null);
        }
      })();
      return () => {
        cancelled = true;
      };
    }
    void loadDir();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeModal]);

  if (activeModal !== 'folder') return null;
  if (isTauri && !pickedFolder) return null;

  const handleChangeFolder = async () => {
    try {
      const folder = await pickFolder();
      if (folder) {
        setPickedFolder(folder);
        setManualPath(folder);
        setError(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to open folder dialog');
    }
  };

  const handleConfirmImport = (targetPath: string) => {
    if (!targetPath) return;
    setActiveModal(null);
    void startFolderScan(targetPath, recursive, append);
  };

  const handleSample = async () => {
    setBusy(true);
    setLoadingLibrary(true);
    try {
      const res = await loadSamplePhotosApi();
      setLibrary(res.photos, [{ path: res.folder, recursive: res.recursive }], false);
      pushToast(`Loaded ${res.photos.length} sample photos`, 'success');
      setActiveModal(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load samples');
    } finally {
      setBusy(false);
      setLoadingLibrary(false);
    }
  };

  if (isTauri) {
    return (
      <div className="modal-backdrop" onClick={() => setActiveModal(null)}>
        <div
          className="modal"
          style={{ maxWidth: 440 }}
          onClick={(e) => e.stopPropagation()}
          role="dialog"
          aria-label="Import Photo Folder"
        >
          <div className="modal-header">
            <h3 className="modal-title">
              <FolderOpen size={17} />
              Import Photo Folder
            </h3>
            <button className="btn btn-ghost btn-icon btn-sm" onClick={() => setActiveModal(null)} aria-label="Close">
              <X size={15} />
            </button>
          </div>

          <div className="modal-body">
            <div className="folder-picked-row">
              <Folder size={14} color="var(--accent)" style={{ flexShrink: 0 }} />
              <span className="mono folder-picked-path" title={pickedFolder ?? ''}>
                {pickedFolder}
              </span>
              <button
                id="btn-change-picked-folder"
                type="button"
                className="btn btn-sm"
                onClick={() => void handleChangeFolder()}
              >
                Change…
              </button>
            </div>

            {error && <div className="callout danger">{error}</div>}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <label className="toggle-row">
                <span>Include subfolders</span>
                <button
                  id="toggle-recursive-scan"
                  type="button"
                  role="switch"
                  aria-checked={recursive}
                  className={`toggle-switch ${recursive ? 'on' : ''}`}
                  onClick={toggleRecursive}
                />
              </label>
              <label className="toggle-row">
                <span>Add to existing tray</span>
                <button
                  id="toggle-append-scan"
                  type="button"
                  role="switch"
                  aria-checked={append}
                  className={`toggle-switch ${append ? 'on' : ''}`}
                  onClick={toggleAppend}
                />
              </label>
            </div>
          </div>

          <div className="modal-footer" style={{ justifyContent: 'flex-end' }}>
            <button className="btn btn-sm" onClick={() => setActiveModal(null)}>
              Cancel
            </button>
            <button
              id="btn-scan-selected-folder"
              className="btn btn-sm btn-primary"
              disabled={!pickedFolder}
              onClick={() => handleConfirmImport(pickedFolder!)}
            >
              Import Folder
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="modal-backdrop" onClick={() => setActiveModal(null)}>
      <div className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Open Photo Folder">
        <div className="modal-header">
          <h3 className="modal-title">
            <FolderOpen size={17} />
            Open Local Photo Folder
          </h3>
          <button className="btn btn-ghost btn-icon btn-sm" onClick={() => setActiveModal(null)}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-body">
          {listing?.shortcuts && listing.shortcuts.length > 0 && (
            <div className="chip-row">
              {listing.shortcuts.map((s) => (
                <button
                  key={s.path}
                  className="chip"
                  onClick={() => void loadDir(s.path)}
                >
                  {s.label === 'Sample Library' && <Sparkles size={11} style={{ marginRight: 4, verticalAlign: '-1px' }} />}
                  {s.label}
                </button>
              ))}
            </div>
          )}

          <form
            style={{ display: 'flex', gap: 6 }}
            onSubmit={(e) => {
              e.preventDefault();
              void loadDir(manualPath);
            }}
          >
            <input
              id="folder-path-input"
              className="input mono"
              style={{ flex: 1 }}
              value={manualPath}
              onChange={(e) => setManualPath(e.target.value)}
              placeholder="/path/to/photos"
            />
            <button type="submit" className="btn btn-sm">
              Go
            </button>
            {listing?.parentPath && (
              <button
                type="button"
                className="btn btn-sm btn-icon"
                title="Parent directory"
                onClick={() => void loadDir(listing.parentPath!)}
              >
                <ArrowUp size={13} />
              </button>
            )}
          </form>

          {error && <div className="callout danger">{error}</div>}

          <div className="fs-list">
            {listing?.directories.length === 0 ? (
              <div style={{ padding: 14, color: 'var(--text-muted)', fontSize: 'var(--text-body)' }}>
                No subfolders here. {listing.imageCountHere} supported image{listing.imageCountHere === 1 ? '' : 's'} in this folder.
              </div>
            ) : (
              listing?.directories.map((d) => (
                <button
                  key={d.path}
                  className="fs-row"
                  onClick={() => void loadDir(d.path)}
                >
                  <Folder size={14} color="var(--accent)" />
                  <span style={{ flex: 1 }}>{d.name}</span>
                </button>
              ))
            )}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <label className="toggle-row">
              <span>Include subfolders</span>
              <button
                id="toggle-recursive-scan"
                type="button"
                role="switch"
                aria-checked={recursive}
                className={`toggle-switch ${recursive ? 'on' : ''}`}
                onClick={toggleRecursive}
              />
            </label>
            <label className="toggle-row">
              <span>Add to existing tray</span>
              <button
                id="toggle-append-scan"
                type="button"
                role="switch"
                aria-checked={append}
                className={`toggle-switch ${append ? 'on' : ''}`}
                onClick={toggleAppend}
              />
            </label>
          </div>
        </div>

        <div className="modal-footer" style={{ justifyContent: 'space-between' }}>
          <button
            id="btn-load-samples-modal"
            className="btn btn-sm btn-ghost"
            disabled={busy}
            onClick={() => void handleSample()}
          >
            Load Sample Library
          </button>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-sm" onClick={() => setActiveModal(null)}>
              Cancel
            </button>
            <button
              id="btn-scan-selected-folder"
              className="btn btn-sm btn-primary"
              disabled={busy || !manualPath}
              onClick={() => handleConfirmImport(manualPath)}
            >
              Import Folder
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
