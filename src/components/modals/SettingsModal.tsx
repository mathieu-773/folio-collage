import React, { useState } from 'react';
import { Settings, Trash2, X } from 'lucide-react';
import type { Unit } from '@shared/types';
import { clearCacheApi } from '../../api/client';
import { useCollage } from '../../state/store';

export const SettingsModal: React.FC = () => {
  const { activeModal, setActiveModal, settings, updateSettings, pushToast } = useCollage();
  const [clearing, setClearing] = useState(false);

  if (activeModal !== 'settings') return null;

  const handleClearCache = async () => {
    setClearing(true);
    try {
      const res = await clearCacheApi();
      const mb = (res.clearedBytes / (1024 * 1024)).toFixed(1);
      pushToast(`Cleared ${mb} MB thumbnail & decode cache`, 'success');
    } catch {
      pushToast('Failed to clear cache', 'error');
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={() => setActiveModal(null)}>
      <div className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Settings">
        <div className="modal-header">
          <h3 className="modal-title">
            <Settings size={17} />
            Studio Settings
          </h3>
          <button className="btn btn-ghost btn-icon btn-sm" onClick={() => setActiveModal(null)}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-body">
          <div className="field">
            <span className="field-label">Appearance</span>
            <div className="segmented full">
              <button
                id="settings-theme-dark"
                className={`seg-btn ${settings.theme === 'dark' ? 'active' : ''}`}
                onClick={() => updateSettings({ theme: 'dark' })}
              >
                Studio Dark
              </button>
              <button
                id="settings-theme-light"
                className={`seg-btn ${settings.theme === 'light' ? 'active' : ''}`}
                onClick={() => updateSettings({ theme: 'light' })}
              >
                Studio Light
              </button>
            </div>
          </div>

          <div className="field">
            <span className="field-label">Measurement Units</span>
            <div className="segmented full">
              {(['mm', 'cm', 'in', 'px'] as Unit[]).map((u) => (
                <button
                  key={u}
                  className={`seg-btn ${settings.units === u ? 'active' : ''}`}
                  onClick={() => updateSettings({ units: u })}
                >
                  {u}
                </button>
              ))}
            </div>
          </div>

          <div className="ctx-sep" />

          <label className="toggle-row">
            <span>Show low-DPI resolution warnings on frames</span>
            <button
              id="settings-toggle-dpi"
              type="button"
              role="switch"
              aria-checked={settings.showDpiWarnings}
              className={`toggle-switch ${settings.showDpiWarnings ? 'on' : ''}`}
              onClick={() => updateSettings({ showDpiWarnings: !settings.showDpiWarnings })}
            />
          </label>

          {settings.showDpiWarnings && (
            <div className="field-grid-2">
              <div className="field">
                <span className="field-label">
                  <span>Warning threshold</span>
                  <span className="mono">&lt;{settings.dpiWarnThreshold}</span>
                </span>
                <input
                  className="range"
                  type="range"
                  min={72}
                  max={250}
                  step={5}
                  value={settings.dpiWarnThreshold}
                  onChange={(e) => updateSettings({ dpiWarnThreshold: Number(e.target.value) })}
                />
              </div>
              <div className="field">
                <span className="field-label">
                  <span>Info threshold</span>
                  <span className="mono">&lt;{settings.dpiInfoThreshold}</span>
                </span>
                <input
                  className="range"
                  type="range"
                  min={100}
                  max={300}
                  step={5}
                  value={settings.dpiInfoThreshold}
                  onChange={(e) => updateSettings({ dpiInfoThreshold: Number(e.target.value) })}
                />
              </div>
            </div>
          )}

          <div className="ctx-sep" />

          <label className="toggle-row">
            <span>Enable magnetic snapping</span>
            <button
              type="button"
              role="switch"
              aria-checked={settings.snapEnabled}
              className={`toggle-switch ${settings.snapEnabled ? 'on' : ''}`}
              onClick={() => updateSettings({ snapEnabled: !settings.snapEnabled })}
            />
          </label>

          <div className="field">
            <div className="field-label">
              <span>Snap threshold</span>
              <span className="mono">{settings.snapThresholdPx} px</span>
            </div>
            <input
              className="range"
              type="range"
              min={2}
              max={16}
              step={1}
              value={settings.snapThresholdPx}
              onChange={(e) => updateSettings({ snapThresholdPx: Number(e.target.value) })}
            />
          </div>

          <label className="toggle-row">
            <span>Default new photos to Cover-Lock (no empty corners)</span>
            <button
              type="button"
              role="switch"
              aria-checked={settings.defaultCoverLock}
              className={`toggle-switch ${settings.defaultCoverLock ? 'on' : ''}`}
              onClick={() => updateSettings({ defaultCoverLock: !settings.defaultCoverLock })}
            />
          </label>

          <label className="toggle-row">
            <span>Show rule-of-thirds grid in Image Crop Mode</span>
            <button
              type="button"
              role="switch"
              aria-checked={settings.showRuleOfThirds}
              className={`toggle-switch ${settings.showRuleOfThirds ? 'on' : ''}`}
              onClick={() => updateSettings({ showRuleOfThirds: !settings.showRuleOfThirds })}
            />
          </label>

          <div className="ctx-sep" />

          <label className="toggle-row">
            <span>Smart crop (faces, then subject, else centre)</span>
            <button
              id="settings-toggle-smart-crop"
              type="button"
              role="switch"
              aria-checked={settings.smartCropEnabled}
              className={`toggle-switch ${settings.smartCropEnabled ? 'on' : ''}`}
              onClick={() => updateSettings({ smartCropEnabled: !settings.smartCropEnabled })}
            />
          </label>

          <label className="toggle-row">
            <span>Smart Compose uses star ratings for hero size</span>
            <button
              id="settings-toggle-smart-compose-stars"
              type="button"
              role="switch"
              aria-checked={settings.smartComposeUseStars}
              className={`toggle-switch ${settings.smartComposeUseStars ? 'on' : ''}`}
              onClick={() => updateSettings({ smartComposeUseStars: !settings.smartComposeUseStars })}
            />
          </label>

          <label className="toggle-row">
            <span>Smart crop debug overlay (boxes + eyes, click to pin)</span>
            <button
              id="settings-toggle-smart-debug"
              type="button"
              role="switch"
              aria-checked={settings.smartDebugOverlay}
              className={`toggle-switch ${settings.smartDebugOverlay ? 'on' : ''}`}
              onClick={() => updateSettings({ smartDebugOverlay: !settings.smartDebugOverlay })}
            />
          </label>

          <div className="ctx-sep" />

          <label className="toggle-row">
            <span>Allow Agent Edits (external agents via CLI/MCP may edit this live project; read-only verbs always work)</span>
            <button
              id="settings-toggle-agent-edits"
              type="button"
              role="switch"
              aria-checked={settings.allowAgentEdits}
              className={`toggle-switch ${settings.allowAgentEdits ? 'on' : ''}`}
              onClick={() => updateSettings({ allowAgentEdits: !settings.allowAgentEdits })}
            />
          </label>
          <div style={{ fontSize: 'var(--text-label)', color: 'var(--text-muted)' }}>
            Agent batches undo as one step (Ctrl+Z). Press Alt+I for debug view: agent frame/photo IDs plus the smart-crop overlay (Esc turns it off).
          </div>

          <div className="ctx-sep" />

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div>
              <div style={{ fontWeight: 500 }}>Preview & Thumbnail Cache</div>
              <div style={{ fontSize: 'var(--text-label)', color: 'var(--text-muted)' }}>
                Decoded HEIC and cached WebP thumbnails stored locally on disk
              </div>
            </div>
            <button
              className="btn btn-sm"
              disabled={clearing}
              onClick={() => void handleClearCache()}
            >
              <Trash2 size={13} />
              {clearing ? 'Clearing…' : 'Clear Cache'}
            </button>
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
