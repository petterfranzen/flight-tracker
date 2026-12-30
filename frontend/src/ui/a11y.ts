/**
 * Keyboard behaviour shared by the phone UI's modal overlays and the resume
 * dialog: move focus into a panel when it opens, keep Tab inside it while it
 * is modal, close it on Escape, and hand focus back to the control that
 * opened it. A desktop side card is *not* modal, so callers must only use
 * `activateModal` for the full-screen phone overlays and the dialog — see each
 * call site's own phone check.
 *
 * The focusable query mirrors what a browser treats as reachable: anything
 * natively focusable that is not disabled, plus an explicit tabindex. Elements
 * hidden by CSS are filtered out by the layout check below, so a control the
 * media query has hidden (the FAB under an open overlay, say) can never be a
 * Tab stop while the panel is open.
 */
const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface ModalHandle {
  release(): void;
}

/** The open modals, oldest first: the last one is on top. */
const openModals: ModalOptions[] = [];
const modalListeners: (() => void)[] = [];

/** Whether any modal is open — a non-modal panel's Escape handler bails out when one is. */
export function modalOpen(): boolean {
  return openModals.length > 0;
}

/** How many modals are open, one above the other. */
export function modalCount(): number {
  return openModals.length;
}

const topModal = (): ModalOptions | undefined => openModals[openModals.length - 1];

/** Closes the modal on top, the way Escape does. */
export function closeTopModal(): void {
  topModal()?.onEscape?.();
}

/** Calls `fn` whenever a modal has opened or closed (ui/panelHistory.ts). */
export function onModalsChange(fn: () => void): void {
  modalListeners.push(fn);
}

function modalsChanged(): void {
  for (const fn of modalListeners) fn();
}

export interface ModalOptions {
  /** Called on Escape. */
  onEscape?: () => void;
  /** Element to hand focus back to on release; defaults to whatever had it when the trap was created. */
  returnTo?: HTMLElement | null;
  /** Element to focus when the trap opens; defaults to the panel's first focusable. */
  initial?: HTMLElement | null;
}

/**
 * The one "compact" layout condition: a narrow viewport (a phone in portrait)
 * OR a short one (a phone in landscape, where the width never dips below the
 * phone breakpoint but the desktop chrome — a 423px-tall stack in a 390px
 * viewport — simply does not fit). Every component's phone media query and
 * every JS layout check uses this exact string, so portrait and landscape
 * agree on one layout.
 */
export const COMPACT_QUERY = "(max-width: 768px), (max-height: 500px)";

/** Whether the compact (phone) layout is in force — the same literal as every component's own media query. */
export function isPhone(): boolean {
  return window.matchMedia(COMPACT_QUERY).matches;
}

function focusable(container: HTMLElement): HTMLElement[] {
  const all = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  // getClientRects (not offsetParent) because the overlays are position:fixed,
  // where offsetParent is always null even for a visible element.
  return all.filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden");
}

function activeElement(): HTMLElement | null {
  return document.activeElement instanceof HTMLElement ? document.activeElement : null;
}

/** Swallows a key the trap handles itself. */
function consume(e: KeyboardEvent): void {
  e.preventDefault();
  e.stopPropagation();
}

/**
 * Where Tab (or Shift+Tab) must wrap to so focus stays in `container`, or null
 * to let the browser move it: wrapping happens at either end, and from outside.
 */
function wrapTarget(container: HTMLElement, items: HTMLElement[], backwards: boolean): HTMLElement | null {
  const active = activeElement();
  const inside = active != null && container.contains(active);
  const edge = backwards ? items[0] : items[items.length - 1];
  if (inside && active !== edge) return null;
  return backwards ? items[items.length - 1] : items[0];
}

function trapTab(container: HTMLElement, e: KeyboardEvent): void {
  const items = focusable(container);
  if (items.length === 0) {
    e.preventDefault();
    return;
  }
  const target = wrapTarget(container, items, e.shiftKey);
  if (!target) return;
  e.preventDefault();
  target.focus();
}

/**
 * Traps Tab within `container`, calls `onEscape` on Escape, moves focus in on
 * creation and back to `returnTo` on `release`. The keys belong to the topmost
 * modal: one lying under another (the resume dialog over a phone drawer)
 * leaves them alone.
 */
export function activateModal(container: HTMLElement, opts: ModalOptions = {}): ModalHandle {
  const previous = activeElement();
  let released = false;
  const modal = { ...opts };

  function onKeydown(e: KeyboardEvent): void {
    if (topModal() !== modal) return;
    const onEscape = opts.onEscape;
    if (e.key === "Escape" && onEscape) {
      consume(e);
      onEscape();
    } else if (e.key === "Tab") {
      trapTab(container, e);
    }
  }

  document.addEventListener("keydown", onKeydown, true);
  openModals.push(modal);
  modalsChanged();

  const items = focusable(container);
  const target = opts.initial ?? items[0] ?? null;
  if (target && !container.contains(document.activeElement)) target.focus();

  return {
    release(): void {
      if (released) return;
      released = true;
      openModals.splice(openModals.indexOf(modal), 1);
      modalsChanged();
      document.removeEventListener("keydown", onKeydown, true);
      // Synchronous: callers toggle the panel's own visibility class *before*
      // releasing, so a returnTo the media query had hidden is visible again
      // by the time focus() runs.
      returnFocus(container, opts.returnTo ?? previous);
    },
  };
}

function returnFocus(container: HTMLElement, back: HTMLElement | null): void {
  if (!back?.isConnected) return;
  if (!container.contains(back)) back.focus();
}

/** The field's listbox is in the document only while it is open (searchBox.ts). */
function hasOpenList(field: EventTarget | null): boolean {
  const listId = field instanceof HTMLInputElement ? field.getAttribute("aria-controls") : null;
  return listId !== null && document.getElementById(listId) !== null;
}

/**
 * Escape closes a non-modal panel (a desktop side card). Returns a function
 * that detaches the listener. A panel that can open over another one listens
 * on `window`, which hears the key first and keeps it from the one below. While
 * the focused field has its list of options open, the key is the field's: it
 * closes the list first.
 */
export function closeOnEscape(onEscape: () => void, target: Document | Window = document): () => void {
  function onKeydown(e: KeyboardEvent): void {
    if (e.key !== "Escape" || hasOpenList(e.target)) return;
    consume(e);
    onEscape();
  }
  target.addEventListener("keydown", onKeydown as EventListener, true);
  return () => target.removeEventListener("keydown", onKeydown as EventListener, true);
}
