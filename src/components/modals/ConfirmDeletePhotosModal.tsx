import React from 'react';
import { AlertTriangle, Trash2, X } from 'lucide-react';
import { useCollage } from '../../state/store';

export const ConfirmDeletePhotosModal: React.FC = () => {
  const {
    pendingDeletePhotoIds,
    cancelDeletePhotos,
    removePhotosFromLibrary,
    photosById,
    pages,
  } = useCollage();

  if (!pendingDeletePhotoIds || pendingDeletePhotoIds.length === 0) return null;

  const targetIds = new Set(pendingDeletePhotoIds);
  const usedPhotoIds = new Set<string>();
  let affectedFramesCount = 0;
  const affectedPageNames: string[] = [];

  for (const pg of pages) {
    let pageHits = 0;
    for (const f of pg.document.frames) {
      if (f.image?.photoId && targetIds.has(f.image.photoId)) {
        usedPhotoIds.add(f.image.photoId);
        pageHits++;
      }
    }
    if (pageHits > 0) {
      affectedFramesCount += pageHits;
      affectedPageNames.push(pg.locked ? `${pg.name} (locked)` : pg.name);
    }
  }

  const count = pendingDeletePhotoIds.length;
  const singlePhoto = count === 1 ? photosById[pendingDeletePhotoIds[0]] : undefined;
  const usedCount = usedPhotoIds.size;

  return (
    <div className="modal-backdrop" onClick={cancelDeletePhotos}>
      <div
        id="confirm-delete-photos-modal"
        className="modal"
        style={{ maxWidth: 460 }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Remove Photos from Library"
      >
        <div className="modal-header">
          <h3 className="modal-title">
            <Trash2 size={16} />
            Remove {count === 1 ? 'Photo' : 'Photos'} from Library
          </h3>
          <button
            className="btn btn-ghost btn-icon btn-sm"
            onClick={cancelDeletePhotos}
            aria-label="Cancel"
          >
            <X size={15} />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <p style={{ margin: 0, fontSize: 'var(--text-body)', color: 'var(--text-primary)', lineHeight: 1.5 }}>
            {singlePhoto ? (
              <>
                Remove <strong>{singlePhoto.filename}</strong> from this project&apos;s library?
              </>
            ) : (
              <>
                Remove <strong>{count}</strong> selected photos from this project&apos;s library?
              </>
            )}
          </p>

          {affectedFramesCount > 0 && (
            <div
              role="alert"
              style={{
                display: 'flex',
                gap: 10,
                padding: '10px 12px',
                borderRadius: 'var(--radius-sm)',
                border: '1px solid rgba(245, 158, 11, 0.45)',
                background: 'rgba(245, 158, 11, 0.12)',
                fontSize: 'var(--text-body)',
                lineHeight: 1.45,
                color: 'var(--text-primary)',
              }}
            >
              <AlertTriangle size={16} color="var(--warn)" style={{ flexShrink: 0, marginTop: 2 }} />
              <div>
                <strong>
                  {usedCount} of {count} photo{count === 1 ? ' is' : 's are'} currently in use
                </strong>{' '}
                across <strong>{affectedFramesCount}</strong> frame
                {affectedFramesCount === 1 ? '' : 's'} on{' '}
                <strong>{affectedPageNames.join(', ')}</strong>. Those frames will become{' '}
                <strong>empty frames</strong>.
              </div>
            </div>
          )}

          <p style={{ margin: 0, fontSize: 'var(--text-body)', color: 'var(--text-muted)', lineHeight: 1.45 }}>
            Original files on disk are never deleted or modified.
          </p>
        </div>

        <div className="modal-footer">
          <button
            id="btn-cancel-delete-photos"
            className="btn btn-sm"
            onClick={cancelDeletePhotos}
          >
            Cancel
          </button>
          <button
            id="btn-confirm-delete-photos"
            className="btn btn-sm btn-danger"
            onClick={() => removePhotosFromLibrary(pendingDeletePhotoIds)}
          >
            <Trash2 size={13} />
            Remove from Library
          </button>
        </div>
      </div>
    </div>
  );
};
