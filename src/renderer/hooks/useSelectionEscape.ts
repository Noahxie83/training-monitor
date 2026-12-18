import { useEffect, useRef } from 'react';

/** Input types that toggle or click rather than accept typed text: Esc is not theirs to consume. */
const NON_TEXT_INPUT_TYPES = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'color', 'range']);

/** True for elements where Escape belongs to the user's editing (text fields, selects, rich text). */
export function isEditableElement(element: Element | null | undefined): boolean {
  if (!element) return false;
  if (element instanceof HTMLInputElement) return !NON_TEXT_INPUT_TYPES.has(element.type.toLowerCase());
  if (element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) return true;
  const html = element as HTMLElement;
  if (html.isContentEditable === true || html.contentEditable === 'true') return true;
  // Rich-text hosts and their descendants (an editable ancestor makes the whole subtree editable).
  return Boolean(html.closest?.('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]'));
}

/**
 * Whether an Escape keydown should leave multi-select mode: not while composing (IME), not from an
 * editable control, and not while a dialog or menu is open (Esc closes those first).
 */
export function isSelectionExitEscape(event: KeyboardEvent): boolean {
  if (event.key !== 'Escape' || event.defaultPrevented) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  if (isEditableElement(document.activeElement) || isEditableElement(event.target as Element | null)) return false;
  return !document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]');
}

/**
 * Shared Esc-to-exit-selection shortcut for the main window and the pop-out group window. Works
 * from a focused selection checkbox; `blocked` covers app state the DOM cannot show (e.g. editors).
 */
export function useSelectionEscape(options: { active: boolean; blocked?: boolean; onExit: () => void }): void {
  const state = useRef(options);
  state.current = options;
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const { active, blocked, onExit } = state.current;
      if (!active || blocked || !isSelectionExitEscape(event)) return;
      event.preventDefault();
      onExit();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);
}
