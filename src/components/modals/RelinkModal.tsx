import React, { useRef, useState } from 'react';
import { FolderSearch, Link2, Upload, X } from 'lucide-react';
import { relinkFolderApi, relinkSingleFileApi } from '../../api/client';
import { useCollage } from '../../state/store';

export const RelinkModal: React.FC = () => {
  const { activeModal, setActiveModal, missingPhotos, updatePhotoItem, updatePhotoItems, pushToast } = useCollage();
  const [searchFolder, setSearchFolder] = useState('');
  const [busy, setBusy] = useState(false);
  const [singleTargetId, setSingleTargetId] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  if (activeModal !== 'relink') return null;

  const handleBatchRelink = async () => {
    if (!searchFolder.trim()) return;
    setBusy(true);
    try {
      const res = await relinkFolderApi(
        missingPhotos.map((p) => ({ id: p.id, filename: p.filename })),
        searchFolder.trim()
      );
      updatePhotoItems(res.relinked.map((r) => r.item));
      pushToast(`Relinked ${res.relinked.length} of ${missingPhotos.length} photo(s)`, 'success');
      if (res.relinked.length === missingPhotos.length) setActiveModal(null);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Relink failed', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleSingleFile = async (file: File) => {
    if (!singleTargetId) return;
    try {
      const updated = await relinkSingleFileApi(singleTargetId, file);
      updatePhotoItem(updated);
      pushToast(`Relinked ${updated.filename}`, 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Failed to relink file', 'error');
    } finally {
      setSingleTargetId(null);
    }
  };

  return (
    <div className="modal-backdrop" onClick={() => setActiveModal(null)}>
      <div className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Relink Missing Photos">
        <div className="modal-header">
          <h3 className="modal-title">
            <Link2 size={17} />
            Relink Missing Photos ({missingPhotos.length})
          </h3>
          <button className="btn btn-ghost btn-icon btn-sm" onClick={() => setActiveModal(null)}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-body">
          <div className="field">
            <span className="field-label">Search a folder to batch-relink by filename</span>
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                className="input mono"
                style={{ flex: 1 }}
                placeholder="/path/to/moved/photos"
                value={searchFolder}
                onChange={(e) => setSearchFolder(e.target.value)}
              />
              <button
                className="btn btn-sm btn-primary"
                disabled={busy || !searchFolder.trim() || missingPhotos.length === 0}
                onClick={() => void handleBatchRelink()}
              >
                <FolderSearch size={13} />
                {busy ? 'Searching…' : 'Scan & Relink'}
              </button>
            </div>
          </div>

          <input
            ref={fileRef}
            type="file"
            hidden
            accept=".jpg,.jpeg,.png,.webp,.tif,.tiff,.heic,.heif,.avif,image/*"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleSingleFile(f);
              e.target.value = '';
            }}
          />

          <div className="fs-list">
            {missingPhotos.length === 0 ? (
              <div style={{ padding: 14, color: 'var(--success)' }}>All photos are linked.</div>
            ) : (
              missingPhotos.map((p) => (
                <div key={p.id} className="fs-row" style={{ justifyContent: 'space-between' }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 500 }}>{p.filename}</div>
                    <div className="mono" style={{ fontSize: 'var(--text-micro)', color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      Last known: {p.relativePath || p.absolutePath}
                    </div>
                  </div>
                  <button
                    className="btn btn-sm"
                    onClick={() => {
                      setSingleTargetId(p.id);
                      fileRef.current?.click();
                    }}
                  >
                    <Upload size={12} />
                    Locate
                  </button>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="modal-footer">
          <button className="btn btn-sm btn-primary" onClick={() => setActiveModal(null)}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
