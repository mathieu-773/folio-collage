import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, Settings, Trash2, X } from 'lucide-react';
import type { Unit } from '@shared/types';
import { cacheSizeApi, clearCacheApi } from '../../api/client';
import { useCollage } from '../../state/store';

function Toggle({
  id,
  checked,
  onClick,
  label,
}: {
  id?: string;
  checked: boolean;
  onClick: () => void;
  label: string;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`toggle-switch ${checked ? 'on' : ''}`}
      onClick={onClick}
    />
  );
}

function Row({
  title,
  subtitle,
  children,
  nested,
}: {
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  nested?: React.ReactNode;
}) {
  return (
    <div className="settings-row">
      <div className="settings-row-main">
        <div className="settings-row-text">
          <div className="settings-row-title">{title}</div>
          {subtitle && <div className="settings-row-subtitle">{subtitle}</div>}
        </div>
        <div className="settings-row-control">{children}</div>
      </div>
      {nested}
    </div>
  );
}

function NumberStepper({
  value,
  min,
  max,
  step,
  disabled,
  onChange,
  label,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  disabled?: boolean;
  onChange: (v: number) => void;
  label: string;
}) {
  const clamp = (v: number) => Math.min(max, Math.max(min, v));
  return (
    <span className={`settings-stepper ${disabled ? 'dim' : ''}`}>
      <input
        type="number"
        className="settings-stepper-input mono"
        aria-label={label}
        value={value}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        onChange={(e) => {
          const n = Number(e.target.value);
          if (Number.isFinite(n)) onChange(clamp(n));
        }}
      />
      <span className="settings-stepper-arrows">
        <button
          type="button"
          tabIndex={-1}
          aria-label={`Increase ${label}`}
          disabled={disabled || value >= max}
          onClick={() => onChange(clamp(value + step))}
        >
          <ChevronUp size={10} />
        </button>
        <button
          type="button"
          tabIndex={-1}
          aria-label={`Decrease ${label}`}
          disabled={disabled || value <= min}
          onClick={() => onChange(clamp(value - step))}
        >
          <ChevronDown size={10} />
        </button>
      </span>
    </span>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="settings-section">
      <h4 className="settings-section-title">{title}</h4>
      <div className="settings-card">{children}</div>
    </section>
  );
}

export const SettingsModal: React.FC = () => {
  const { activeModal, setActiveModal, settings, updateSettings, pushToast } = useCollage();
  const [clearing, setClearing] = useState(false);
  const [cacheBytes, setCacheBytes] = useState<number | null>(null);

  useEffect(() => {
    if (activeModal !== 'settings') return;
    let alive = true;
    cacheSizeApi()
      .then((res) => {
        if (alive) setCacheBytes(res?.bytes ?? null);
      })
      .catch(() => {
        if (alive) setCacheBytes(null);
      });
    return () => {
      alive = false;
    };
  }, [activeModal]);

  if (activeModal !== 'settings') return null;

  const handleClearCache = async () => {
    setClearing(true);
    try {
      const res = await clearCacheApi();
      const mb = (res.clearedBytes / (1024 * 1024)).toFixed(1);
      setCacheBytes(0);
      pushToast(`Cleared ${mb} MB thumbnail cache`, 'success');
    } catch {
      pushToast('Failed to clear cache', 'error');
    } finally {
      setClearing(false);
    }
  };

  const cacheSubtitle =
    cacheBytes === null
      ? 'Local thumbnail and decoded preview cache'
      : `${(cacheBytes / (1024 * 1024)).toFixed(1)} MB on disk`;

  return (
    <div className="modal-backdrop" onClick={() => setActiveModal(null)}>
      <div
        className="modal settings-modal"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Studio Settings"
      >
        <div className="modal-header settings-header">
          <h3 className="modal-title">
            <Settings size={16} />
            Studio Settings
          </h3>
          <button
            className="btn btn-ghost btn-icon btn-sm"
            aria-label="Close settings"
            onClick={() => setActiveModal(null)}
          >
            <X size={15} />
          </button>
        </div>

        <div className="modal-body settings-body">
          <Section title="General">
            <Row title="Appearance">
              <div className="segmented">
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
            </Row>
            <Row title="Measurement units">
              <div className="segmented">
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
            </Row>
          </Section>

          <Section title="Canvas & Print">
            <Row
              title="Low-DPI warnings"
              subtitle="Flag frames below print resolution thresholds"
              nested={
                <div className={`settings-subwell settings-subwell-inline ${settings.showDpiWarnings ? '' : 'dim'}`}>
                  <label className="settings-inline-metric">
                    <span className="settings-dot warn" aria-hidden="true" />
                    <span>Warning &lt;</span>
                    <NumberStepper
                      label="DPI warning threshold"
                      value={settings.dpiWarnThreshold}
                      min={72}
                      max={250}
                      step={5}
                      disabled={!settings.showDpiWarnings}
                      onChange={(v) => updateSettings({ dpiWarnThreshold: v })}
                    />
                    <span className="settings-unit">DPI</span>
                  </label>
                  <label className="settings-inline-metric">
                    <span className="settings-dot info" aria-hidden="true" />
                    <span>Info &lt;</span>
                    <NumberStepper
                      label="DPI info threshold"
                      value={settings.dpiInfoThreshold}
                      min={100}
                      max={300}
                      step={5}
                      disabled={!settings.showDpiWarnings}
                      onChange={(v) => updateSettings({ dpiInfoThreshold: v })}
                    />
                    <span className="settings-unit">DPI</span>
                  </label>
                </div>
              }
            >
              <Toggle
                id="settings-toggle-dpi"
                label="Low-DPI warnings"
                checked={settings.showDpiWarnings}
                onClick={() => updateSettings({ showDpiWarnings: !settings.showDpiWarnings })}
              />
            </Row>

            <Row
              title="Magnetic snapping"
              subtitle="Snap frames to margins, centers, and neighbors"
              nested={
                <div className={`settings-subwell settings-subwell-between ${settings.snapEnabled ? '' : 'dim'}`}>
                  <span className="settings-subwell-label">Snap threshold</span>
                  <span className="settings-inline-metric">
                    <NumberStepper
                      label="Snap threshold"
                      value={settings.snapThresholdPx}
                      min={2}
                      max={16}
                      step={1}
                      disabled={!settings.snapEnabled}
                      onChange={(v) => updateSettings({ snapThresholdPx: v })}
                    />
                    <span className="settings-unit">px</span>
                  </span>
                </div>
              }
            >
              <Toggle
                label="Magnetic snapping"
                checked={settings.snapEnabled}
                onClick={() => updateSettings({ snapEnabled: !settings.snapEnabled })}
              />
            </Row>

            <Row
              title="Cover-Lock new photos"
              subtitle="Prevent empty corners when dropping or resizing"
            >
              <Toggle
                label="Cover-Lock new photos"
                checked={settings.defaultCoverLock}
                onClick={() => updateSettings({ defaultCoverLock: !settings.defaultCoverLock })}
              />
            </Row>

            <Row
              title="Rule-of-thirds grid"
              subtitle="Show composition guides while cropping"
            >
              <Toggle
                label="Rule-of-thirds grid"
                checked={settings.showRuleOfThirds}
                onClick={() => updateSettings({ showRuleOfThirds: !settings.showRuleOfThirds })}
              />
            </Row>
          </Section>

          <Section title="Smart Features">
            <Row
              title="Smart crop"
              subtitle="Prioritize faces, then main subject, then center"
            >
              <Toggle
                id="settings-toggle-smart-crop"
                label="Smart crop"
                checked={settings.smartCropEnabled}
                onClick={() => updateSettings({ smartCropEnabled: !settings.smartCropEnabled })}
              />
            </Row>
            <Row
              title="Weight hero slots by star rating"
              subtitle="Give higher-rated photos larger frames in Smart Compose"
            >
              <Toggle
                id="settings-toggle-smart-compose-stars"
                label="Smart Compose uses stars"
                checked={settings.smartComposeUseStars}
                onClick={() => updateSettings({ smartComposeUseStars: !settings.smartComposeUseStars })}
              />
            </Row>
          </Section>

          <Section title="Developer & Agents">
            <Row
              title="Allow live agent edits"
              subtitle="Let external CLI/MCP agents modify the open project"
            >
              <Toggle
                id="settings-toggle-agent-edits"
                label="Allow Agent Edits"
                checked={settings.allowAgentEdits}
                onClick={() => updateSettings({ allowAgentEdits: !settings.allowAgentEdits })}
              />
            </Row>
            <Row
              title="Debug overlay"
              subtitle="Display bounding boxes, facial features, and agent IDs"
            >
              <span className="settings-kbd-pair" aria-hidden="true">
                <kbd>Alt</kbd>
                <kbd>I</kbd>
              </span>
              <Toggle
                id="settings-toggle-smart-debug"
                label="Debug overlay"
                checked={settings.smartDebugOverlay}
                onClick={() => updateSettings({ smartDebugOverlay: !settings.smartDebugOverlay })}
              />
            </Row>
          </Section>
        </div>

        <div className="settings-footer">
          <div className="settings-footer-info">
            <div className="settings-row-title">Thumbnail cache</div>
            <div className="settings-row-subtitle">{cacheSubtitle}</div>
          </div>
          <button
            className="btn btn-sm"
            disabled={clearing || cacheBytes === 0}
            onClick={() => void handleClearCache()}
          >
            <Trash2 size={13} />
            {clearing ? 'Clearing...' : 'Clear Cache'}
          </button>
        </div>
      </div>
    </div>
  );
};
