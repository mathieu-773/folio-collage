import { invoke } from '@tauri-apps/api/core';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const isTauriEnv =
  typeof window !== 'undefined' &&
  Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);

let installed = false;

/** Fire-and-forget structured log to `<appData>/logs/folio.log` in Tauri. */
export function logEvent(
  level: LogLevel,
  area: string,
  message: string,
  data?: Record<string, unknown>
): void {
  if (!isTauriEnv) return;
  try {
    void invoke('log_event', {
      level,
      area,
      message,
      data: data ?? null,
    }).catch(() => {});
  } catch {
    // never let logging break app flows
  }
}

export function installGlobalErrorLogging(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  window.addEventListener('error', (event) => {
    logEvent('error', 'ui.error', event.message || 'Unhandled window error', {
      filename: event.filename || undefined,
      lineno: event.lineno || undefined,
      colno: event.colno || undefined,
      stack: event.error instanceof Error ? event.error.stack?.slice(0, 2000) : undefined,
    });
  });
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    const message =
      reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : String(reason);
    logEvent('error', 'ui.rejection', message, {
      stack: reason instanceof Error ? reason.stack?.slice(0, 2000) : undefined,
    });
  });
}

/** Fast non-cryptographic 64-bit hash (two independent 32-bit lanes) so we can
 * store compact fixed-size digests instead of 24 full 300KB JSON strings. */
export function hashSignature(str: string): string {
  let h1 = 0xdeadbeef ^ str.length;
  let h2 = 0x41c6ce57 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}:${str.length}`;
}

export interface JsonDiff {
  path: string;
  local: string;
  disk: string;
}

function previewValue(v: unknown): string {
  if (v === undefined) return 'undefined';
  try {
    const s = JSON.stringify(v);
    return s.length > 160 ? `${s.slice(0, 160)}…` : s;
  } catch {
    return String(v);
  }
}

/** Find the first differing JSON path between two values (bounded depth) for diagnostics. */
export function firstJsonDiff(
  local: unknown,
  disk: unknown,
  path = '$',
  depth = 0
): JsonDiff | null {
  if (Object.is(local, disk)) return null;
  if (depth > 16 || local === null || disk === null || typeof local !== 'object' || typeof disk !== 'object') {
    return { path, local: previewValue(local), disk: previewValue(disk) };
  }
  const lArr = Array.isArray(local);
  const dArr = Array.isArray(disk);
  if (lArr !== dArr) {
    return { path, local: previewValue(local), disk: previewValue(disk) };
  }
  if (lArr && dArr) {
    const max = Math.max(local.length, disk.length);
    if (local.length !== disk.length) {
      return {
        path: `${path}.length`,
        local: String(local.length),
        disk: String(disk.length),
      };
    }
    for (let i = 0; i < max; i++) {
      const diff = firstJsonDiff(local[i], disk[i], `${path}[${i}]`, depth + 1);
      if (diff) return diff;
    }
    return null;
  }
  const lObj = local as Record<string, unknown>;
  const dObj = disk as Record<string, unknown>;
  const keys = Array.from(new Set([...Object.keys(lObj), ...Object.keys(dObj)])).sort();
  for (const k of keys) {
    const lv = lObj[k];
    const dv = dObj[k];
    if (lv === undefined && dv === undefined) continue;
    const diff = firstJsonDiff(lv, dv, `${path}.${k}`, depth + 1);
    if (diff) return diff;
  }
  return null;
}
