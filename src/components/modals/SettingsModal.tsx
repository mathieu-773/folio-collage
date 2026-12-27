import React, { useEffect, useState } from 'react';
import { Minus, Plus, Trash2, X } from 'lucide-react';
import type { Unit } from '@shared/types';
import { cacheSizeApi, clearCacheApi } from '../../api/client';
import { useCollage } from '../../state/store';

function Toggle({ id, checked, onClick, label }: {
  id?: string; checked: boolean; onClick: () => void; label: string;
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

function Row({ title, subtitle, badge, plain, children }: {
  title: string; subtitle?: string; badge?: string; plain?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={`settings-row ${plain ? '' : 'settings-card'}`}>
      <div className="settings-row-text">
        <div className="settings-row-title">
          {title}
          {badge && <span className="settings-kbd-badge">{badge}</span>}
        </div>
        {subtitle && <div className="settings-row-subtitle">{subtitle}</div>}
      </div>
      {children}
    </div>
  );
}

function GroupCard({ children }: { children: React.ReactNode }) {
  return <div className="settings-card settings-group">{children}</div>;
}

function Stepper({ value, min, max, step, unit, disabled, onChange, label }: {
  value: number; min: number; max: number; step: number; unit: string;
  disabled?: boolean; onChange: (v: number) => void; label: string;
}) {
  const clamp = (v: number) => Math.min(max, Math.max(min, v));
  return (
    <span className={`settings-stepper ${disabled ? 'dim' : ''}`}>
      <button type="button" aria-label={`Decrease ${label}`} disabled={disabled || value <= min}
        onClick={() => onChange(clamp(value - step))}><Minus size={12} /></button>
      <span className="settings-stepper-value">{value} {unit}</span>
      <button type="button" aria-label={`Increase ${label}`} disabled={disabled || value >= max}
        onClick={() => onChange(clamp(value + step))}><Plus size={12} /></button>
    </span>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="settings-section">
      <h4 className="settings-section-title">{title}</h4>
      {children}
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
      .then((res) => { if (alive) setCacheBytes(res?.bytes ?? null); })
      .catch(() => { if (alive) setCacheBytes(null); });
    return () => { alive = false; };
  }, [activeModal]);

  if (activeModal !== 'settings') return null;

  const handleClearCache = async () => {
    setClearing(true);
    try {
      const res = await clearCacheApi();
      const mb = (res.clearedBytes / (1024 * 1024)).toFixed(1);
      setCacheBytes(0);
      pushToast(`Cleared ${mb} MB thumbnail and decode cache`, 'success');
    } catch {
      pushToast('Failed to clear cache', 'error');
    } finally {
      setClearing(false);
    }
  };

  const cacheLabel = cacheBytes === null
    ? 'Decoded HEIC and cached thumbnails stored locally on disk'
    : `${(cacheBytes / (1024 * 1024)).toFixed(1)} MB of decoded HEIC and cached thumbnails on disk`;

  return (
    <div className="modal-backdrop" onClick={() => setActiveModal(null)}>
      <div className="modal settings-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Settings">
        <div className="modal-header settings-header">
          <div>
            <h3 className="modal-title">Settings</h3>
            <div className="settings-subtitle">Preferences apply immediately.</div>
          </div>
          <button className="btn btn-ghost btn-icon btn-sm" aria-label="Close settings"
            onClick={() => setActiveModal(null)}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-body settings-body">
          <Section title="General">
            <Row title="Appearance" subtitle="Dark or light interface">
              <div className="segmented">
                <button id="settings-theme-dark"
                  className={`seg-btn ${settings.theme === 'dark' ? 'active' : ''}`}
                  onClick={() => updateSettings({ theme: 'dark' })}>Dark</button>
                <button id="settings-theme-light"
                  className={`seg-btn ${settings.theme === 'light' ? 'active' : ''}`}
                  onClick={() => updateSettings({ theme: 'light' })}>Light</button>
              </div>
            </Row>
            <Row title="Measurement units" subtitle="Units for page and frame sizes">
              <div className="segmented">
                {(['mm', 'cm', 'in', 'px'] as Unit[]).map((u) => (
                  <button key={u}
                    className={`seg-btn ${settings.units === u ? 'active' : ''}`}
                    onClick={() => updateSettings({ units: u })}>{u}</button>
                ))}
              </div>
            </Row>
          </Section>

          <Section title="Canvas & Print">
            <GroupCard>
            <Row plain title="Low-DPI warnings" subtitle="Flag frames that fall below print resolution thresholds">
              <Toggle id="settings-toggle-dpi" label="Low-DPI warnings"
                checked={settings.showDpiWarnings}
                onClick={() => updateSettings({ showDpiWarnings: !settings.showDpiWarnings })} />
            </Row>
            <div className={`settings-nested ${settings.showDpiWarnings ? '' : 'dim'}`}>
              <Row plain title="Warning below">
                <Stepper label="DPI warning threshold" value={settings.dpiWarnThreshold}
                  min={72} max={250} step={5} unit="DPI" disabled={!settings.showDpiWarnings}
                  onChange={(v) => updateSettings({ dpiWarnThreshold: v })} />
              </Row>
              <Row plain title="Info below">
                <Stepper label="DPI info threshold" value={settings.dpiInfoThreshold}
                  min={100} max={300} step={5} unit="DPI" disabled={!settings.showDpiWarnings}
                  onChange={(v) => updateSettings({ dpiInfoThreshold: v })} />
              </Row>
            </div>
            </GroupCard>
            <GroupCard>
            <Row plain title="Magnetic snapping" subtitle="Snap frames to margins, centers, and neighbors">
              <Toggle label="Magnetic snapping" checked={settings.snapEnabled}
                onClick={() => updateSettings({ snapEnabled: !settings.snapEnabled })} />
            </Row>
            <div className={`settings-nested ${settings.snapEnabled ? '' : 'dim'}`}>
              <Row plain title="Snap threshold">
                <Stepper label="Snap threshold" value={settings.snapThresholdPx}
                  min={2} max={16} step={1} unit="px" disabled={!settings.snapEnabled}
                  onChange={(v) => updateSettings({ snapThresholdPx: v })} />
              </Row>
            </div>
            </GroupCard>
            <Row title="Cover-Lock new photos" subtitle="Prevent empty corners when dropping or resizing">
              <Toggle label="Cover-Lock new photos" checked={settings.defaultCoverLock}
                onClick={() => updateSettings({ defaultCoverLock: !settings.defaultCoverLock })} />
            </Row>
            <Row title="Rule-of-thirds grid" subtitle="Show composition guides while cropping">
              <Toggle label="Rule-of-thirds grid" checked={settings.showRuleOfThirds}
                onClick={() => updateSettings({ showRuleOfThirds: !settings.showRuleOfThirds })} />
            </Row>
          </Section>

          <Section title="Smart">
            <Row title="Smart crop" subtitle="Prioritize faces, then the main subject, then center">
              <Toggle id="settings-toggle-smart-crop" label="Smart crop"
                checked={settings.smartCropEnabled}
                onClick={() => updateSettings({ smartCropEnabled: !settings.smartCropEnabled })} />
            </Row>
            <Row title="Weight hero slots by star rating" subtitle="Give higher-rated photos larger frames in Smart Compose">
              <Toggle id="settings-toggle-smart-compose-stars" label="Smart Compose uses stars"
                checked={settings.smartComposeUseStars}
                onClick={() => updateSettings({ smartComposeUseStars: !settings.smartComposeUseStars })} />
            </Row>
          </Section>

          <Section title="Developer">
            <Row title="Allow live agent edits"
              subtitle="Let external CLI/MCP agents edit the open project. Read-only commands always work, and edits batch into a single Ctrl+Z undo step.">
              <Toggle id="settings-toggle-agent-edits" label="Allow Agent Edits"
                checked={settings.allowAgentEdits}
                onClick={() => updateSettings({ allowAgentEdits: !settings.allowAgentEdits })} />
            </Row>
            <Row title="Debug overlay" badge="Alt + I"
              subtitle="Show agent frame/photo IDs alongside smart-crop detection boxes and eye markers.">
              <Toggle id="settings-toggle-smart-debug" label="Debug overlay"
                checked={settings.smartDebugOverlay}
                onClick={() => updateSettings({ smartDebugOverlay: !settings.smartDebugOverlay })} />
            </Row>
            <Row title="Preview & thumbnail cache" subtitle={cacheLabel}>
              <button className="btn btn-sm" disabled={clearing || cacheBytes === 0}
                onClick={() => void handleClearCache()}>
                <Trash2 size={13} />
                {clearing ? 'Clearing…' : 'Clear Cache'}
              </button>
            </Row>
          </Section>
        </div>
      </div>
    </div>
  );
};
