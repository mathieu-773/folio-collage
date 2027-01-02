import React, { useEffect } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { useCollage } from '../../state/store';

export const BlockedActionModal: React.FC = () => {
  const { blockedAction, resolveBlockedAction } = useCollage();

  useEffect(() => {
    if (!blockedAction) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        void resolveBlockedAction('stay');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [blockedAction, resolveBlockedAction]);

  if (!blockedAction) return null;

  const isClose = blockedAction.kind === 'close';
  const isConflict = blockedAction.reason === 'conflict';
  const actionLabel = isClose ? 'closing Folio' : 'switching projects';

  return (
    <div
      className="modal-backdrop"
      style={{ zIndex: 300 }}
      onClick={() => void resolveBlockedAction('stay')}
    >
      <div
        id="blocked-action-modal"
        className="modal"
        style={{ maxWidth: 480 }}
        onClick={(e) => e.stopPropagation()}
        role="alertdialog"
        aria-modal="true"
        aria-label={isConflict ? 'Project changed on disk' : 'Could not save project'}
      >
        <div className="modal-header">
          <h3 className="modal-title">
            <AlertTriangle size={16} color="var(--warn)" />
            {isConflict ? 'Project changed on disk' : 'Could not save project'}
          </h3>
          <button
            className="btn btn-ghost btn-icon btn-sm"
            onClick={() => void resolveBlockedAction('stay')}
            aria-label="Stay on this project"
          >
            <X size={15} />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <p style={{ margin: 0, fontSize: 'var(--text-body)', color: 'var(--text-primary)', lineHeight: 1.5 }}>
            Autosave stopped before {actionLabel}, so your latest edits are not safely saved yet.
          </p>
          <p style={{ margin: 0, fontSize: 'var(--text-body)', color: 'var(--text-muted)', lineHeight: 1.45 }}>
            {blockedAction.message}
          </p>
        </div>

        <div className="modal-footer" style={{ flexWrap: 'wrap', gap: 8 }}>
          <button className="btn btn-sm" onClick={() => void resolveBlockedAction('stay')}>
            Stay here
          </button>
          {isConflict && (
            <button className="btn btn-sm" onClick={() => void resolveBlockedAction('reload')}>
              Reload from disk
            </button>
          )}
          <button className="btn btn-sm btn-danger" onClick={() => void resolveBlockedAction('discard')}>
            Discard edits &amp; {isClose ? 'close' : 'switch'}
          </button>
          <button className="btn btn-sm btn-primary" onClick={() => void resolveBlockedAction('overwrite')}>
            {isConflict ? 'Overwrite & ' : 'Retry save & '}
            {isClose ? 'close' : 'switch'}
          </button>
        </div>
      </div>
    </div>
  );
};
