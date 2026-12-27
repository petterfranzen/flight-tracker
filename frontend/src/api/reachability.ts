/**
 * Whether the app can reach its server. `request` is the fetch every API call
 * goes through: a failure there, or a dropped live feed, is only a suspicion,
 * settled by asking /api/health. ui/offlineBanner.ts shows the answer.
 */
export type Reachability =
  | "online"
  /** The device has no network. */
  | "offline"
  /** It has one, but the server doesn't answer. */
  | "unreachable";

/** What a lookup the user asked for says instead of the browser's "Failed to fetch". */
export const UNREACHABLE_TEXT = "Can't reach the flight server. Check your connection and try again.";

// One lost request, or a page being left, is no outage: look again after a moment.
const SUSPICION_MS = 3_000;
const RECHECK_MS = 10_000;
const HEALTH_TIMEOUT_MS = 8_000;

let state: Reachability = "online";
let reached = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let checking = false;
const listeners: ((state: Reachability) => void)[] = [];

export function reachability(): Reachability {
  return state;
}

/** False until the server has answered once: the page opened from its kept copy and has no data at all. */
export function everReached(): boolean {
  return reached;
}

export function onReachabilityChange(fn: (state: Reachability) => void): void {
  listeners.push(fn);
}

function setState(next: Reachability): void {
  if (next === state) return;
  state = next;
  for (const fn of listeners) fn(next);
}

/** Cloudflare, or the proxy in front of the app, saying it can't reach it. (The app's own 503s mean other things.) */
function isGatewayError(status: number): boolean {
  return status === 502 || status === 504 || (status >= 520 && status <= 530);
}

/** `fetch`, with a failure to get through put in words a person can use. An aborted request still rejects as one. */
export async function request(url: string, init?: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err) {
    if (init?.signal?.aborted) throw err;
    suspectOutage();
    throw new Error(UNREACHABLE_TEXT);
  }
  if (isGatewayError(res.status)) {
    suspectOutage();
    throw new Error(UNREACHABLE_TEXT);
  }
  reached = true;
  if (state !== "online") checkSoon(0);
  return res;
}

/** Something failed to get through: find out whether the server can be reached at all. */
export function suspectOutage(): void {
  if (!navigator.onLine) setState("offline");
  if (timer === null && !checking) checkSoon(SUSPICION_MS);
}

function checkSoon(delayMs: number): void {
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(() => void check(), delayMs);
}

async function check(): Promise<void> {
  timer = null;
  if (checking) return;
  checking = true;
  const ok = await serverAnswers();
  checking = false;
  if (ok) {
    setState("online");
    return;
  }
  setState(navigator.onLine ? "unreachable" : "offline");
  if (timer === null) checkSoon(RECHECK_MS);
}

async function serverAnswers(): Promise<boolean> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const res = await fetch("/api/health", { cache: "no-store", signal: controller.signal });
    return !isGatewayError(res.status) && res.status !== 503;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

/** Follows the device's own word on its network, and starts from it. */
export function watchNetwork(): void {
  window.addEventListener("offline", () => {
    setState("offline");
    checkSoon(RECHECK_MS);
  });
  window.addEventListener("online", () => checkSoon(0));
  if (!navigator.onLine) {
    setState("offline");
    checkSoon(RECHECK_MS);
  }
}
