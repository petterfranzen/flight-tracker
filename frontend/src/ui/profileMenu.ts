import { h, clear } from "./h";
import { activateModal, closeOnEscape, isPhone, type ModalHandle } from "./a11y";
import { closeControlPanels } from "./controlStack";
import { isIosHomeScreenApp } from "./installPrompt";
import type { AppStore, ProfileState } from "../state/appState";
import {
  claimSignIn,
  deleteAccount,
  fetchProviders,
  followOtherTabs,
  hasLeftovers,
  initProfile,
  isSignedIn,
  isUnavailable,
  leftoverCounts,
  onProfileChange,
  profileState,
  resumeSession,
  signedInProvider,
  shownAccount,
  signInProviders,
  signInStarted,
  signOutRemote,
  startSignIn,
  takeLeftovers,
} from "../profile";
import "../components/ProfileMenu.css";

/**
 * Optional sign-in, the UI (section9-hq #261 step 7, design #84 §6).
 *
 * mount() asks GET /api/auth/providers first. With the profile flag off it
 * answers {"enabled":false}: nothing renders and nothing else is sent, and
 * favourites and watched flights are kept in the browser, for everyone. With
 * providers listed it runs initProfile() (GET /api/profile) and renders the
 * control; signed out, the favourite and watch controls open the same menu
 * (section9-hq #575). Until it answers, or if it does not, its last answer holds.
 *
 * - ≥ 768 px: a "Sign in" button in the header card; it opens the menu as a
 *   card right under the header.
 * - Compact layout: a 48 px circle at the end of the control stack; the same
 *   menu opens as a bottom sheet (modal: focus trapped, Escape closes).
 *
 * Signed out the menu offers the configured providers: plain links to Spring
 * Security's /oauth2/authorization/{id}, a server-side redirect with no
 * provider script on the page.
 *
 * The iOS home-screen app has its own cookies, and a sign-in started there can
 * end in Safari. Its links say so (`?app`): Safari then shows a code, which the
 * menu asks for on return, for as long as the sign-in may be waiting.
 */

const PROVIDERS = [
  { id: "google", name: "Google" },
  { id: "github", name: "GitHub" },
];

/** Digits in the code of a sign-in that ended in another browser. */
const CODE_LENGTH = 8;

const PRIVACY_NOTE =
  "We store a hashed provider id, your favourites and watched flights, and when you signed in: no name or email. ";

function providerName(id: string | null): string {
  return PROVIDERS.find((p) => p.id === id)?.name ?? "your account";
}

function personIcon(): SVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", "profile-fab-icon");
  svg.innerHTML = '<circle cx="12" cy="8.5" r="4" /><path d="M4.5 20.5c1.2-4 4.1-6 7.5-6s6.3 2 7.5 6" />';
  return svg;
}

/** The "Sign in" button inside a panel that needs a profile. */
export function signInButton(store: AppStore): HTMLElement {
  return h("button", { type: "button", className: "profile-sign-in", onClick: () => store.get("requestSignIn")() }, "Sign in");
}

/** What the confirm view asks about, and whose it is (shownAccount()): nothing agreed for one account counts for another. */
interface Confirming {
  what: "delete" | "unsaved";
  account: string | null;
}

/**
 * `header` is the .app-header card (hidden in the compact layout), `stack` the
 * control column. `onState` runs whenever the state changed or the stored
 * lists were replaced, so the app can reload them into its store. Returns the
 * action that opens the sign-in menu for another control.
 */
export function mount(stack: HTMLElement, header: HTMLElement, onState: (state: ProfileState) => void): () => void {
  // The server has said on this visit whether it offers sign-in.
  let answered = false;
  let open = false;
  // Set while the confirm view stands in for the menu.
  let confirming: Confirming | null = null;
  // A sign-out or an account deletion is waiting for its answer.
  let leaving = false;
  // Sent back from a sign-in that failed, and not said so yet.
  let signInFailed = false;
  // Whether this visit has asked about the lists no account has (the question stays in the menu).
  let askedLeftovers = false;
  // One live region, kept across renders so a change of its text is announced.
  const status = h("p", { className: "profile-menu-status", role: "status" });
  // Kept across renders too, with what was typed.
  const codeInput = h("input", {
    id: "profile-code",
    className: "profile-code-input",
    type: "text",
    inputmode: "numeric",
    autocomplete: "one-time-code",
    placeholder: "1234 5678",
    maxlength: "12",
  });
  // The code is with the server.
  let claiming = false;
  // Whether this visit has opened the menu for the code.
  let askedCode = false;
  let trap: ModalHandle | null = null;
  let detachEscape: (() => void) | null = null;
  let opener: HTMLElement | null = null;

  const headerButton = h("button", {
    type: "button",
    className: "profile-header-button",
    "aria-haspopup": "dialog",
    "aria-controls": "profile-menu",
    onClick: () => toggle(headerButton),
  });
  const fab = h(
    "button",
    {
      type: "button",
      className: "profile-fab control-stack-button",
      "aria-haspopup": "dialog",
      "aria-controls": "profile-menu",
      onClick: () => toggle(fab),
    },
    personIcon(),
  );
  const menu = h("div", { id: "profile-menu", className: "profile-menu", role: "dialog", "aria-labelledby": "profile-menu-title" });
  menu.hidden = true;
  // One press is one answer: the rest of a double-click or of a held Enter must not reach what the first one opened.
  for (const type of ["mousedown", "click"] as const) {
    menu.addEventListener(type, (e) => {
      if (e.detail < 2) return;
      e.preventDefault();
      e.stopPropagation();
    }, true);
  }
  menu.addEventListener("keydown", (e) => {
    if (e.repeat && e.key === "Enter") e.preventDefault();
  });

  /** Shows what the session now is. */
  function sync(): void {
    const state = profileState();
    const offered = signInProviders().length > 0;
    if (confirming && confirming.account !== shownAccount()) {
      confirming = null;
      menu.scrollTop = 0;
    }
    if (!offered) {
      close();
      for (const el of [headerButton, menu, fab]) el.remove();
    } else {
      if (!fab.isConnected) {
        header.appendChild(headerButton);
        header.after(menu);
        stack.appendChild(fab);
      }
      render();
    }
    onState(state);
    if (signInFailed && offered) {
      signInFailed = false;
      if (state === "signedOut") {
        if (!open) toggle(isPhone() ? fab : headerButton);
        say("Sign-in did not finish. Please try again.");
      }
    }
    if (offered && !askedLeftovers && asking()) {
      askedLeftovers = true;
      if (!open) openMenu();
    }
    if (!askedCode && awaitingCode()) {
      askedCode = true;
      if (!open) openMenu();
    }
  }

  /** Whether a sign-in started in this app may have ended in Safari, with a code. */
  function awaitingCode(): boolean {
    return isIosHomeScreenApp() && profileState() === "signedOut" && signInStarted();
  }

  /** Back in the app from a sign-in: it may be finished here, or have a code. */
  function onReturn(): void {
    if (document.visibilityState === "visible" && awaitingCode()) void initProfile();
  }

  async function connect(): Promise<void> {
    answered = (await fetchProviders()) !== null;
    // Not offered, now or as last heard: there is no session to ask for. initProfile() ends in onProfileChange().
    if (signInProviders().length > 0) await initProfile();
    else sync();
  }

  function requestSignIn(): void {
    if (profileState() === "signedOut") openMenu();
  }

  /** Opens the menu for something other than its own button. */
  function openMenu(): void {
    // The phone's panels are modal: only one at a time. Closing hands focus to its button.
    if (isPhone()) closeControlPanels();
    close();
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setOpen(true);
  }

  /** The control the menu was opened from, looked up again if its panel was rebuilt; else the menu's own button. */
  function returnTarget(): HTMLElement {
    const label = opener?.getAttribute("aria-label");
    const again = opener?.isConnected ? opener : label ? document.querySelector<HTMLElement>(`[aria-label="${CSS.escape(label)}"]`) : null;
    return again && again !== document.body ? again : isPhone() ? fab : headerButton;
  }

  function onPointerDown(e: PointerEvent): void {
    const target = e.target as Node | null;
    if (target && (menu.contains(target) || headerButton.contains(target) || fab.contains(target))) return;
    close();
  }

  function toggle(from: HTMLElement): void {
    if (open) close();
    else {
      opener = from;
      setOpen(true);
    }
  }

  function close(): void {
    if (!open) return;
    setOpen(false);
  }

  function setOpen(next: boolean): void {
    // Read before render() empties the menu and focus falls to the body.
    const focusInside = menu.contains(document.activeElement);
    open = next;
    confirming = null;
    render();
    status.textContent = "";
    if (next) {
      document.addEventListener("pointerdown", onPointerDown, true);
      const first = menu.querySelector<HTMLElement>(asking() ? ".profile-menu-close" : ".profile-code-input, .profile-menu-item");
      if (isPhone()) {
        menu.setAttribute("aria-modal", "true");
        trap = activateModal(menu, { onEscape: close, returnTo: opener, initial: first });
      } else {
        // On window: the menu can be opened over the dossier, which has its own Escape.
        detachEscape = closeOnEscape(close, window);
        first?.focus();
      }
    } else {
      document.removeEventListener("pointerdown", onPointerDown, true);
      menu.removeAttribute("aria-modal");
      detachEscape?.();
      detachEscape = null;
      if (trap) {
        trap.release();
        trap = null;
        if (document.activeElement === document.body) returnTarget().focus();
      } else if (focusInside) {
        returnTarget().focus();
      }
    }
  }

  /** Swaps the menu for the confirm view, or back (null), from the top. */
  function confirm(what: Confirming["what"] | null): void {
    confirming = what && { what, account: shownAccount() };
    status.textContent = "";
    render();
    menu.scrollTop = 0;
    menu.querySelector<HTMLElement>(what ? ".profile-menu-item" : ".profile-menu-close")?.focus();
  }

  /** Signs out or deletes the account. What would be lost is dropped only from the confirm view. */
  async function leave(what: "signOut" | Confirming["what"]): Promise<void> {
    if (leaving) return;
    leaving = true;
    const stale = confirming !== null && confirming.account !== shownAccount();
    const result = stale ? "changed" : await (what === "delete" ? deleteAccount() : signOutRemote(what === "unsaved"));
    leaving = false;
    if (result === "done") {
      close();
      render();
      (isPhone() ? fab : headerButton).focus();
    } else if (!open) {
      return;
    } else if (result === "unsaved") {
      if (!confirming) confirm("unsaved");
    } else if (result === "changed") {
      confirm(null);
      say("Somebody else has signed in here since, so nothing was done. This page now shows their account.");
    } else {
      say(what === "delete" ? "Could not delete the account. Try again." : "Could not sign out. Try again.");
    }
  }

  /** Whether the menu asks about the lists here that no account has. */
  function asking(): boolean {
    return isSignedIn() && hasLeftovers();
  }

  /** Shows a message under the menu's title, and scrolls the menu up to it: its buttons may be further down. */
  function say(text: string): void {
    status.textContent = text;
    menu.scrollTop = 0;
  }

  /** Closes the menu at once, and opens it again only to say that the account did not take them. */
  async function answerLeftovers(add: boolean): Promise<void> {
    const answered = takeLeftovers(add);
    close();
    if (await answered) return;
    openMenu();
    say(
      isSignedIn()
        ? "They could not be added to your account: it may be full, or the server did not answer. They stay in this browser, and you can try again."
        : "Your session had ended. Sign in to add what is kept here.",
    );
  }

  /**
   * Two answers side by side. The one that loses something is always in the
   * right half, and the buttons that lead to it or back from it are in the
   * left half, so a second tap in the same place cannot reach it at any size
   * (a touch screen may report two taps as two single clicks).
   */
  function answers(keep: HTMLElement, lose: HTMLElement): HTMLElement {
    return h("div", { className: "profile-menu-answers" }, keep, lose);
  }

  function leftoverItems(): HTMLElement[] {
    const { aircraft, routes, watched } = leftoverCounts();
    const count = (n: number, one: string, more: string) => (n > 0 ? [`${n} ${n === 1 ? one : more}`] : []);
    const what = [...count(aircraft, "aircraft", "aircraft"), ...count(routes, "route", "routes"), ...count(watched, "watched flight", "watched flights")];
    const one = aircraft + routes + watched === 1;
    return [
      h(
        "p",
        { className: "profile-menu-confirm" },
        `Saved in this browser, but not in any account: ${what.join(", ")}. ${one ? "It" : "They"} may be someone else's. Add ${one ? "it" : "them"} to this account?`,
      ),
      answers(
        h("button", { type: "button", className: "profile-menu-item", onClick: () => void answerLeftovers(true) }, "Add to this account"),
        h("button", { type: "button", className: "profile-menu-item", onClick: () => void answerLeftovers(false) }, "No, remove from this browser"),
      ),
    ];
  }

  function signedInItems(provider: string | null): HTMLElement[] {
    return [
      ...(asking() ? leftoverItems() : []),
      ...(isUnavailable()
        ? unavailableItems("Your account could not be loaded. Changes are kept in this browser until it can be.")
        : [h("p", { className: "profile-menu-sub" }, `Synced to your ${providerName(provider)} account.`)]),
      h("a", { className: "profile-menu-item", href: "/api/profile/export", download: "flight-tracker-profile.json" }, "Export my data"),
      h("button", { type: "button", className: "profile-menu-item profile-menu-item--left", onClick: () => void leave("signOut") }, "Sign out"),
      h(
        "button",
        { type: "button", className: "profile-menu-item profile-menu-item--left profile-menu-item--danger", onClick: () => confirm("delete") },
        "Delete account",
      ),
    ];
  }

  function unavailableItems(text: string): HTMLElement[] {
    return [
      h("p", { className: "profile-menu-sub" }, text),
      h("button", { type: "button", className: "profile-menu-item", onClick: () => void retry() }, "Try again"),
    ];
  }

  async function retry(): Promise<void> {
    say("Loading…");
    await initProfile();
    if (open) say(isUnavailable() ? "Still could not load your account." : "");
  }

  function providerLinks(): HTMLElement[] {
    return PROVIDERS.filter((p) => signInProviders().includes(p.id)).map((p) =>
      isIosHomeScreenApp()
        ? h("a", { className: "profile-menu-item", href: `/oauth2/authorization/${p.id}?app`, onClick: leaveForSignIn }, `Continue with ${p.name}`)
        : h("a", { className: "profile-menu-item", href: `/oauth2/authorization/${p.id}` }, `Continue with ${p.name}`),
    );
  }

  /** The page may stay as it is under the provider's: the code field is there when it closes. */
  function leaveForSignIn(): void {
    startSignIn();
    askedCode = false;
    codeInput.value = "";
    // Not during the click, which still has to follow its link.
    setTimeout(() => {
      confirming = null;
      render();
    });
  }

  function codeForm(): HTMLElement {
    return h(
      "form",
      { className: "profile-code", onSubmit: (e: Event) => void submitCode(e) },
      h("label", { for: "profile-code" }, "Did signing in end with a code in Safari? Type it here:"),
      h("div", { className: "profile-code-row" }, codeInput, h("button", { type: "submit", className: "profile-menu-item" }, "Sign in")),
    );
  }

  async function submitCode(e: Event): Promise<void> {
    e.preventDefault();
    if (claiming) return;
    const code = codeInput.value.replace(/\D/g, "");
    if (code.length !== CODE_LENGTH) {
      say(`The code has ${CODE_LENGTH} digits.`);
      codeInput.focus();
      return;
    }
    claiming = true;
    say("Signing in…");
    const result = await claimSignIn(code);
    claiming = false;
    if (result === "done" || result === "gone") codeInput.value = "";
    if (result === "gone") render();
    if (!open) return;
    if (result === "done") {
      say("");
      if (isSignedIn() && !asking()) close();
      return;
    }
    say(
      {
        wrong: "That is not the code. Check it and try again.",
        gone: "That code no longer works. Please sign in again.",
        busy: "Too many tries. Wait a minute and try again.",
        failed: "Could not sign in. Try again.",
      }[result],
    );
  }

  function signedOutItems(): HTMLElement[] {
    return [
      h("p", { className: "profile-menu-sub" }, "Sign in to save favourites and watch flights, on all your devices. The map works without it."),
      ...(awaitingCode() ? [codeForm()] : []),
      ...providerLinks(),
    ];
  }

  /** The confirm view, in place of the menu: the safe ways out first, then the button that loses something. */
  function confirmItems({ what }: Confirming): HTMLElement[] {
    const ended = what === "unsaved" && !isSignedIn();
    const [question, cancel, lose] =
      what === "delete"
        ? ["Delete your account and the favourites and watched flights saved in it? This cannot be undone.", "Cancel", "Yes, delete my account"]
        : ended
          ? ["Session ended, some changes not saved. Sign in to keep them?", "Cancel", "Lose changes"]
          : ["Some changes are not saved to your account yet. Sign out and lose them?", "Stay signed in", "Sign out and lose changes"];
    return [
      h("p", { className: "profile-menu-confirm", id: "profile-confirm-text" }, question),
      ...(ended ? providerLinks() : []),
      answers(
        h("button", { type: "button", className: "profile-menu-item", "aria-describedby": "profile-confirm-text", onClick: () => confirm(null) }, cancel),
        h("button", { type: "button", className: "profile-menu-item profile-menu-item--danger", "aria-describedby": "profile-confirm-text", onClick: () => void leave(what) }, lose),
      ),
    ];
  }

  function render(): void {
    const provider = signedInProvider();
    const signedIn = isSignedIn();
    // Somebody may be signed in; the server did not say.
    const unknown = !signedIn && isUnavailable();
    const label = signedIn ? providerName(provider) : unknown ? "Account" : "Sign in";
    const name = signedIn ? `Account: signed in with ${label}` : unknown ? "Account: could not be loaded" : "Sign in";
    headerButton.textContent = label;
    headerButton.setAttribute("aria-label", name);
    fab.setAttribute("aria-label", name);
    fab.classList.toggle("profile-fab--signed-in", signedIn);
    headerButton.setAttribute("aria-expanded", String(open));
    fab.setAttribute("aria-expanded", String(open));

    menu.hidden = !open;
    menu.classList.toggle("profile-menu--open", open);
    menu.classList.toggle("profile-menu--confirm", confirming !== null);
    // Rebuilding the menu drops the focus to the body: it goes back to the same control, or the close button.
    const focused = open && menu.contains(document.activeElement) ? document.activeElement : null;
    const scrolled = menu.scrollTop;
    clear(menu);
    if (!open) return;
    const title = confirming ? (confirming.what === "delete" ? "Delete account?" : "Unsaved changes") : signedIn ? `Signed in with ${label}` : unknown ? "Account not loaded" : "Sign in";
    menu.append(
      h(
        "div",
        { className: "profile-menu-head" },
        h("h2", { id: "profile-menu-title", className: "profile-menu-title" }, title),
        h("button", { type: "button", className: "profile-menu-close", "aria-label": "Close", onClick: close }, "✕"),
      ),
      status,
      ...(confirming
        ? confirmItems(confirming)
        : [
            ...(signedIn ? signedInItems(provider) : unknown ? unavailableItems("Your account could not be loaded.") : signedOutItems()),
            h("p", { className: "profile-menu-note" }, PRIVACY_NOTE, signedIn ? "Signing out here does not sign you out of the provider. " : "", h("a", { href: "/privacy" }, "Privacy")),
          ]),
    );
    menu.scrollTop = scrolled;
    if (focused) {
      const same = focused === codeInput && codeInput.isConnected
        ? codeInput
        : [...menu.querySelectorAll<HTMLElement>("a, button")].find((el) => el.textContent === focused.textContent);
      // The same control is where it was: scrolling to it could take a message out of view.
      (same ?? menu.querySelector<HTMLElement>(".profile-menu-close"))?.focus({ preventScroll: same !== undefined });
    }
  }

  onProfileChange(sync);
  followOtherTabs();
  window.addEventListener("online", () => {
    if (!answered) void connect();
  });
  document.addEventListener("visibilitychange", onReturn);
  window.addEventListener("pageshow", onReturn);
  signInFailed = takeSignInError();
  resumeSession();
  sync();
  void connect();
  return requestSignIn;
}

/** Whether the server sent the browser back from a failed sign-in (`/?error`). Drops the mark, so a reload is quiet. */
function takeSignInError(): boolean {
  const url = new URL(location.href);
  if (!url.searchParams.has("error")) return false;
  url.searchParams.delete("error");
  history.replaceState(history.state, "", url);
  return true;
}
