import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export interface ToggleSelectionOptions {
  /** Extend the selection from the last anchor to this task across `orderedVisibleIds`. */
  shiftKey?: boolean;
  /** Visible task order used to resolve Shift ranges (sidebar order or filtered table order). */
  orderedVisibleIds?: readonly string[];
  /** Force the resulting state instead of toggling (used by checkboxes). */
  selected?: boolean;
}

export interface TaskSelectionController {
  selectionMode: boolean;
  selectedTaskIds: ReadonlySet<string>;
  setSelectionMode: (enabled: boolean) => void;
  toggleSelectionMode: () => void;
  toggleTask: (taskId: string, opts?: ToggleSelectionOptions) => void;
  /** Replaces the whole selection (and enters selection mode when non-empty). */
  setSelection: (taskIds: Iterable<string>) => void;
  /** Adds or removes many tasks at once without touching the rest of the selection. */
  setMany: (taskIds: Iterable<string>, selected: boolean) => void;
  clearSelection: () => void;
  exitSelection: () => void;
}

/**
 * Shared multi-select state for the sidebar, the Campaign Cockpit worker table, and the batch bar.
 * Selected IDs that disappear from `validTaskIds` are pruned automatically.
 */
export function useTaskSelection(validTaskIds: readonly string[]): TaskSelectionController {
  const [selectionMode, setSelectionModeState] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const anchorRef = useRef<string | null>(null);
  const modeRef = useRef(selectionMode);
  modeRef.current = selectionMode;
  const validKey = validTaskIds.join('\u0000');
  const valid = useMemo(() => new Set(validKey ? validKey.split('\u0000') : []), [validKey]);

  useEffect(() => {
    setSelected((previous) => {
      if ([...previous].every((id) => valid.has(id))) return previous;
      return new Set([...previous].filter((id) => valid.has(id)));
    });
    if (anchorRef.current && !valid.has(anchorRef.current)) anchorRef.current = null;
  }, [valid]);

  const setSelectionMode = useCallback((enabled: boolean) => {
    setSelectionModeState(enabled);
    if (!enabled) {
      setSelected(new Set());
      anchorRef.current = null;
    }
  }, []);

  const toggleSelectionMode = useCallback(() => setSelectionMode(!modeRef.current), [setSelectionMode]);

  const toggleTask = useCallback((taskId: string, opts: ToggleSelectionOptions = {}) => {
    setSelectionModeState(true);
    const order = opts.orderedVisibleIds ?? [];
    const anchor = anchorRef.current;
    if (opts.shiftKey && anchor && anchor !== taskId && order.includes(anchor) && order.includes(taskId)) {
      const from = order.indexOf(anchor);
      const to = order.indexOf(taskId);
      const range = order.slice(Math.min(from, to), Math.max(from, to) + 1);
      setSelected((previous) => new Set([...previous, ...range]));
      anchorRef.current = taskId;
      return;
    }
    setSelected((previous) => {
      const next = new Set(previous);
      const shouldSelect = opts.selected ?? !next.has(taskId);
      if (shouldSelect) next.add(taskId);
      else next.delete(taskId);
      return next;
    });
    anchorRef.current = taskId;
  }, []);

  const setSelection = useCallback((taskIds: Iterable<string>) => {
    const next = new Set(taskIds);
    setSelected(next);
    if (next.size > 0) setSelectionModeState(true);
    anchorRef.current = null;
  }, []);

  const setMany = useCallback((taskIds: Iterable<string>, shouldSelect: boolean) => {
    const ids = [...taskIds];
    if (shouldSelect && ids.length > 0) setSelectionModeState(true);
    setSelected((previous) => {
      const next = new Set(previous);
      for (const id of ids) {
        if (shouldSelect) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }, []);

  const clearSelection = useCallback(() => {
    setSelected(new Set());
    anchorRef.current = null;
  }, []);

  const exitSelection = useCallback(() => setSelectionMode(false), [setSelectionMode]);

  return {
    selectionMode,
    selectedTaskIds: selected,
    setSelectionMode,
    toggleSelectionMode,
    toggleTask,
    setSelection,
    setMany,
    clearSelection,
    exitSelection,
  };
}
