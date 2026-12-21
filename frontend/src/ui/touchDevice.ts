/**
 * A phone or tablet: the primary pointer is touch. Decided by input, not
 * window width, so a narrow desktop window is still desktop and a phone in
 * landscape is still a phone. Layout is COMPACT_QUERY's job (a11y.ts); this is
 * for features and wording that only make sense on a handheld.
 */
export const TOUCH_DEVICE_QUERY = "(hover: none) and (pointer: coarse)";

export const isTouchDevice = (): boolean => window.matchMedia(TOUCH_DEVICE_QUERY).matches;
