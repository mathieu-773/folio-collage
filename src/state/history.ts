export interface HistoryState<T> {
  past: Array<{ doc: T; label: string }>;
  present: T;
  future: Array<{ doc: T; label: string }>;
  draftBase: { doc: T; label: string } | null;
  lastCoalesceKey: string | null;
  lastCoalesceAt: number;
}

export const MAX_HISTORY_STEPS = 150;
export const COALESCE_WINDOW_MS = 400;

export function createHistoryState<T>(initial: T): HistoryState<T> {
  return {
    past: [],
    present: initial,
    future: [],
    draftBase: null,
    lastCoalesceKey: null,
    lastCoalesceAt: 0,
  };
}

export function pushHistory<T>(
  state: HistoryState<T>,
  next: T,
  label: string,
  coalesceKey?: string,
  now = Date.now()
): HistoryState<T> {
  if (Object.is(state.present, next)) return state;

  // Coalesce rapid repeated actions with the same key (e.g., nudge, wheel zoom, slider drag)
  if (
    coalesceKey &&
    state.lastCoalesceKey === coalesceKey &&
    now - state.lastCoalesceAt <= COALESCE_WINDOW_MS &&
    state.past.length > 0
  ) {
    return {
      ...state,
      present: next,
      future: [],
      lastCoalesceAt: now,
    };
  }

  const past = [...state.past, { doc: state.present, label }];
  if (past.length > MAX_HISTORY_STEPS) {
    past.splice(0, past.length - MAX_HISTORY_STEPS);
  }
  return {
    past,
    present: next,
    future: [],
    draftBase: null,
    lastCoalesceKey: coalesceKey ?? null,
    lastCoalesceAt: now,
  };
}

export function beginTransaction<T>(
  state: HistoryState<T>,
  label: string
): HistoryState<T> {
  return {
    ...state,
    draftBase: state.draftBase ?? { doc: state.present, label },
    lastCoalesceKey: null,
    lastCoalesceAt: 0,
  };
}

export function updateDraft<T>(state: HistoryState<T>, next: T): HistoryState<T> {
  return {
    ...state,
    present: next,
  };
}

export function commitTransaction<T>(
  state: HistoryState<T>,
  overrideLabel?: string
): HistoryState<T> {
  if (!state.draftBase) return state;
  if (JSON.stringify(state.draftBase.doc) === JSON.stringify(state.present)) {
    return { ...state, draftBase: null };
  }
  const past = [
    ...state.past,
    { doc: state.draftBase.doc, label: overrideLabel ?? state.draftBase.label },
  ];
  if (past.length > MAX_HISTORY_STEPS) {
    past.splice(0, past.length - MAX_HISTORY_STEPS);
  }
  return {
    past,
    present: state.present,
    future: [],
    draftBase: null,
    lastCoalesceKey: null,
    lastCoalesceAt: 0,
  };
}

export function cancelTransaction<T>(state: HistoryState<T>): HistoryState<T> {
  if (!state.draftBase) return state;
  return {
    ...state,
    present: state.draftBase.doc,
    draftBase: null,
  };
}

export function undoHistory<T>(state: HistoryState<T>): {
  state: HistoryState<T>;
  undoneLabel: string | null;
} {
  if (state.draftBase) {
    return {
      state: cancelTransaction(state),
      undoneLabel: state.draftBase.label,
    };
  }
  if (state.past.length === 0) return { state, undoneLabel: null };
  const last = state.past[state.past.length - 1];
  const past = state.past.slice(0, -1);
  return {
    state: {
      past,
      present: last.doc,
      future: [{ doc: state.present, label: last.label }, ...state.future],
      draftBase: null,
      lastCoalesceKey: null,
      lastCoalesceAt: 0,
    },
    undoneLabel: last.label,
  };
}

export function redoHistory<T>(state: HistoryState<T>): {
  state: HistoryState<T>;
  redoneLabel: string | null;
} {
  if (state.future.length === 0) return { state, redoneLabel: null };
  const next = state.future[0];
  const future = state.future.slice(1);
  return {
    state: {
      past: [...state.past, { doc: state.present, label: next.label }],
      present: next.doc,
      future,
      draftBase: null,
      lastCoalesceKey: null,
      lastCoalesceAt: 0,
    },
    redoneLabel: next.label,
  };
}
