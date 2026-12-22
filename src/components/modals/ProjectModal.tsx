import React, { useRef, useState } from 'react';
import { FolderOpen, Save, Upload, X } from 'lucide-react';
import type { ProjectFile } from '@shared/types';
import { openProjectApi, saveProjectApi } from '../../api/client';
import { useCollage } from '../../state/store';

export const ProjectModal: React.FC = () => {
  const {
    activeModal,
    setActiveModal,
    doc,
    photos,
    sourceFolders,
    replaceDocument,
    replaceProject,
    pages,
    activePageId,
    setLibrary,
    currentProjectPath,
    setCurrentProjectPath,
    clearAutosave,
    pushToast,
  } = useCollage();

  const [filePath, setFilePath] = useState(
    currentProjectPath || `/home/antigravity/collage-editor/${(doc.title || 'collage').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.folio.json`
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const uploadRef = useRef<HTMLInputElement | null>(null);

  if (activeModal !== 'project-save' && activeModal !== 'project-open') return null;

  const isSave = activeModal === 'project-save';

  const handleSaveDisk = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await saveProjectApi({
        document: doc,
        pages,
        activePageId,
        photos,
        sourceFolders,
        filePath: filePath.trim() || undefined,
      });
      if (res.savedPath) {
        setCurrentProjectPath(res.savedPath);
        clearAutosave();
        pushToast(`Saved project to ${res.savedPath}`, 'success');
      }
      setActiveModal(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadJson = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await saveProjectApi({
        document: doc,
        pages,
        activePageId,
        photos,
        sourceFolders,
      });
      const blob = new Blob([JSON.stringify(res.project, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(doc.title || 'collage').replace(/[^a-zA-Z0-9._-]+/g, '_')}.folio.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
      clearAutosave();
      pushToast('Downloaded project file', 'success');
      setActiveModal(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Download failed');
    } finally {
      setBusy(false);
    }
  };

  const handleOpenDisk = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await openProjectApi({ filePath: filePath.trim() });
      if (res.pages?.length) replaceProject(res.pages, res.activePageId);
      else replaceDocument(res.document);
      setLibrary(res.photos, res.sourceFolders, false);
      setCurrentProjectPath(res.filePath || filePath.trim());
      pushToast(
        res.missingCount > 0
          ? `Opened project (${res.missingCount} missing photo(s))`
          : 'Project opened',
        res.missingCount > 0 ? 'warn' : 'success'
      );
      setActiveModal(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to open project');
    } finally {
      setBusy(false);
    }
  };

  const handleUploadJson = async (file: File) => {
    setBusy(true);
    setError(null);
    try {
      const parsed = JSON.parse(await file.text()) as ProjectFile;
      const res = await openProjectApi({ project: parsed });
      if (res.pages?.length) replaceProject(res.pages, res.activePageId);
      else replaceDocument(res.document);
      setLibrary(res.photos, res.sourceFolders, false);
      pushToast(
        res.missingCount > 0
          ? `Opened project (${res.missingCount} missing photo(s))`
          : 'Project opened',
        res.missingCount > 0 ? 'warn' : 'success'
      );
      setActiveModal(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid project file');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={() => setActiveModal(null)}>
      <div className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label={isSave ? 'Save Project' : 'Open Project'}>
        <div className="modal-header">
          <h3 className="modal-title">
            {isSave ? <Save size={17} /> : <FolderOpen size={17} />}
            {isSave ? 'Save Collage Project' : 'Open Collage Project'}
          </h3>
          <button className="btn btn-ghost btn-icon btn-sm" onClick={() => setActiveModal(null)}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-body">
          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            {isSave
              ? 'Saves canvas layout, frame crops, rotations, and photo links (relative + absolute paths) as a .folio.json file.'
              : 'Load a .folio.json project from disk or upload one. Missing photos are flagged cleanly for relinking.'}
          </div>

          {error && <div className="callout danger">{error}</div>}

          <div className="field">
            <span className="field-label">Project file path (.folio.json)</span>
            <input
              id="project-path-input"
              className="input mono"
              value={filePath}
              onChange={(e) => setFilePath(e.target.value)}
            />
          </div>

          {!isSave && (
            <>
              <input
                ref={uploadRef}
                type="file"
                accept=".json,.folio.json"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleUploadJson(f);
                  e.target.value = '';
                }}
              />
              <button className="btn btn-sm" onClick={() => uploadRef.current?.click()}>
                <Upload size={13} />
                Choose .folio.json File…
              </button>
            </>
          )}
        </div>

        <div className="modal-footer" style={{ justifyContent: 'space-between' }}>
          {isSave ? (
            <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void handleDownloadJson()}>
              Download .folio.json
            </button>
          ) : (
            <span />
          )}
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-sm" onClick={() => setActiveModal(null)}>
              Cancel
            </button>
            <button
              id="btn-confirm-project"
              className="btn btn-sm btn-primary"
              disabled={busy || !filePath.trim()}
              onClick={() => (isSave ? void handleSaveDisk() : void handleOpenDisk())}
            >
              {busy ? 'Working…' : isSave ? 'Save to Disk' : 'Open from Disk'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
