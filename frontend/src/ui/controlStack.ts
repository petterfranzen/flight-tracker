import { COMPACT_QUERY, isPhone } from "./a11y";

/**
 * Opening and closing for the control stack's panels (search, favourites and
 * info). Each panel registers its own open/close callbacks plus the panel
 * element and its stack button; this module decides which are open.
 *
 * Phone (compact) layout: one at a time; the same button toggles, another
 * switches, and tapping outside closes. Desktop: the panels are cards in the
 * left column, so each stays open until its own header closes it, and the
 * map beside them can be clicked and panned.
 */

export type ControlPanelId = "search" | "favorites" | "info";

export interface ControlPanelEntry {
  panel: HTMLElement;
  button: HTMLElement;
  open(): void;
  close(): void;
}

const entries = new Map<ControlPanelId, ControlPanelEntry>();
/** Open panels, in the order opened. */
const opened = new Set<ControlPanelId>();
let listening = false;

/**
 * Phones only: tapping anywhere outside the open panel and its own button
 * closes it: the map, the tracked chip, or another stack button (whose click
 * then opens its own panel). Pointerdown, before the tap's click, so a button
 * switch never leaves the first panel open for a frame.
 */
function onPointerDown(e: PointerEvent): void {
  if (!isPhone()) return;
  const target = e.target as Node | null;
  for (const id of [...opened]) {
    const entry = entries.get(id);
    if (!entry || (target && (entry.panel.contains(target) || entry.button.contains(target)))) continue;
    closeControlPanel(id);
  }
}

/**
 * A turned tablet or a resized window crossed between the layouts. A phone
 * keeps only the panel opened last. A panel decides between dialog and card as
 * it opens, so the open ones are reopened. The search card is always there on
 * desktop, so it is simply closed.
 */
function onLayoutChange(): void {
  const phone = isPhone();
  if (phone) for (const id of [...opened].slice(0, -1)) closeControlPanel(id);
  else if (opened.has("search")) closeControlPanel("search");
  for (const id of opened) {
    entries.get(id)?.close();
    entries.get(id)?.open();
  }
}

function setListening(next: boolean): void {
  if (next === listening) return;
  listening = next;
  const compact = window.matchMedia(COMPACT_QUERY);
  if (next) {
    document.addEventListener("pointerdown", onPointerDown, true);
    compact.addEventListener("change", onLayoutChange);
  } else {
    document.removeEventListener("pointerdown", onPointerDown, true);
    compact.removeEventListener("change", onLayoutChange);
  }
}

export function registerControlPanel(id: ControlPanelId, entry: ControlPanelEntry): () => void {
  entries.set(id, entry);
  setListening(true);
  return () => {
    if (entries.get(id) !== entry) return;
    entries.delete(id);
    opened.delete(id);
    if (entries.size === 0) setListening(false);
  };
}

export function toggleControlPanel(id: ControlPanelId): void {
  if (opened.has(id)) {
    closeControlPanel(id);
    return;
  }
  if (isPhone()) for (const other of [...opened]) closeControlPanel(other);
  opened.add(id);
  entries.get(id)?.open();
}

/** Closes every open panel, for a dialog that takes its place. */
export function closeControlPanels(): void {
  for (const id of [...opened]) closeControlPanel(id);
}

export function closeControlPanel(id: ControlPanelId): void {
  opened.delete(id);
  // Close it even when the stack has already moved on: a component that
  // closes itself after a selection must never linger open underneath.
  entries.get(id)?.close();
}
