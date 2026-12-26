import React, { useEffect, useState } from 'react';
import { ArrowUp, Folder, FolderOpen, Sparkles, X } from 'lucide-react';
import { isTauri, listFs, loadSamplePhotosApi, pickFolder, scanFolderApi, type DirectoryListing } from '../../api/client';
import { useCollage } from '../../state/store';

export const FolderBrowserModal: React.FC = () => {
  const { activeModal, setActiveModal, setLibrary, setLoadingLibrary, pushToast } = useCollage();
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [manualPath, setManualPath] = useState('');
  const [recursive, setRecursive] = useState(true);
  const [append, setAppend] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
    if (activeModal === 'folder') {
      if (isTauri) {
        // Native folder dialog instead of the in-app browser.
        void (async () => {
          const folder = await pickFolder();
          if (folder) {
            setManualPath(folder);
            await handleScan(folder);
          } else {
            setActiveModal(null);
          }
        })();
      } else {
        void loadDir();
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeModal]);

  if (activeModal !== 'folder') return null;

  const handleScan = async (targetPath: string) => {
    setBusy(true);
    setError(null);
    setLoadingLibrary(true);
    try {
      const res = await scanFolderApi(targetPath, recursive);
      setLibrary(res.photos, [{ path: res.folder, recursive: res.recursive }], append);
      pushToast(`Loaded ${res.photos.length} photo${res.photos.length === 1 ? '' : 's'}`, 'success');
      if (res.skipped > 0) {
        pushToast(`Skipped ${res.skipped} unreadable file(s)`, 'warn');
      }
      setActiveModal(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Scan failed');
    } finally {
      setBusy(false);
      setLoadingLibrary(false);
    }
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
              <span>Recursively scan subfolders</span>
              <button
                id="toggle-recursive-scan"
                type="button"
                role="switch"
                aria-checked={recursive}
                className={`toggle-switch ${recursive ? 'on' : ''}`}
                onClick={() => setRecursive(!recursive)}
              />
            </label>
            <label className="toggle-row">
              <span>Append to existing tray (instead of replacing)</span>
              <button
                type="button"
                role="switch"
                aria-checked={append}
                className={`toggle-switch ${append ? 'on' : ''}`}
                onClick={() => setAppend(!append)}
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
              onClick={() => void handleScan(manualPath)}
            >
              {busy ? 'Scanning…' : 'Import Folder'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
