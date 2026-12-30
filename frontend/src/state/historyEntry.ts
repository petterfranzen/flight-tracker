/** On a history entry: how many layers were open above the map when it was made (ui/panelHistory.ts). */
export const DEPTH = "openLayers";
/** On a history entry: the page had something open on it or above it, so its address is the page's own and no link someone sent. */
export const OWN = "own";

const entry = (): Record<string, unknown> => (history.state as Record<string, unknown> | null) ?? {};

export function entryDepth(): number {
  const depth = entry()[DEPTH];
  return typeof depth === "number" ? depth : 0;
}

/** Outlives a reload, as the entry does; a link that is opened starts a new entry. */
export const isOwnEntry = (): boolean => entry()[OWN] === true;
