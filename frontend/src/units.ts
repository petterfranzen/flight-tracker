/**
 * The units the aircraft details are shown in: metric (the default) or
 * aviation. The choice is made in the legend and kept in this browser's
 * localStorage only; without storage it lasts for the visit.
 */
export type Units = "metric" | "aviation";

export const UNITS_KEY = "flighttracker:units";

export const UNIT_CHOICES: readonly { units: Units; label: string }[] = [
  { units: "metric", label: "Metres, km/h" },
  { units: "aviation", label: "Feet, knots" },
];

const FEET_PER_METRE = 1 / 0.3048;
const KNOTS_PER_MS = 3600 / 1852;

export function loadUnits(): Units {
  try {
    return localStorage.getItem(UNITS_KEY) === "aviation" ? "aviation" : "metric";
  } catch {
    return "metric";
  }
}

export function saveUnits(units: Units): void {
  try {
    localStorage.setItem(UNITS_KEY, units);
  } catch {
    // no storage: the choice lasts for this visit
  }
}

export function formatAltitude(metres: number, units: Units): string {
  return units === "aviation" ? `${Math.round(metres * FEET_PER_METRE)} ft` : `${Math.round(metres)} m`;
}

export function formatSpeed(ms: number, units: Units): string {
  return units === "aviation" ? `${Math.round(ms * KNOTS_PER_MS)} kt` : `${Math.round(ms * 3.6)} km/h`;
}

/** Signed: "+0.0 m/s", or in feet per minute to the nearest ten, as instruments read. */
export function formatVerticalRate(ms: number, units: Units): string {
  const aviation = units === "aviation";
  const rounded = aviation ? Math.round((ms * FEET_PER_METRE * 60) / 10) * 10 : Math.round(ms * 10) / 10;
  // Normalise -0 (e.g. -0.04 rounds to -0) so level flight reads "+0.0".
  const value = rounded === 0 ? 0 : rounded;
  const sign = value >= 0 ? "+" : "";
  return aviation ? `${sign}${value} ft/min` : `${sign}${value.toFixed(1)} m/s`;
}
