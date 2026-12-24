import { h, clear } from "./h";
import { activateModal, closeOnEscape, isPhone, type ModalHandle } from "./a11y";
import { closeControlPanels } from "./controlStack";
import type { AppStore, ProfileState } from "../state/appState";
import {
  deleteAccount,
  fetchProviders,
  hasMerged,
  hasSession,
  hasUnmerged,
  initProfile,
  isSignedIn,
  leftoverCount,
  onProfileChange,
  resumeSession,
  signedInProvider,
  shownAccount,
  signOutRemote,
  suspendSession,
  takeLeftovers,
} from "../profile";
import "../components/ProfileMenu.css";

/**
 * Optional sign-in, the UI (section9-hq #261 step 7, design #84 §6).
 *
 * mount() asks GET /api/auth/providers first. With the profile flag off it
 * answers {"enabled":false}: nothing renders and nothing else is sent, and the
 * favourite and watch controls stay hidden (section9-hq #575). With providers
 * listed it runs initProfile() (GET /api/profile) and renders the control. The
 * same menu is the prompt a favourite or watch control opens when signed out.
 *
 * - ≥ 768 px: a "Sign in" button in the header card; it opens the menu as a
 *   card right under the header.
 * - Compact layout: a 48 px circle at the end of the control stack; the same
 *   menu opens as a bottom sheet (modal: focus trapped, Escape closes).
 *
 * Signed out the menu offers the configured providers: plain links to Spring
 * Security's /oauth2/authorization/{id}, a server-side redirect with no
 * provider script on the page.
 */

const PROVIDERS = [
  { id: "google", name: "Google" },
  { id: "github", name: "GitHub" },
];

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

/**
 * `header` is the .app-header card (hidden in the compact layout), `stack` the
 * control column. `onState` runs whenever the state changed or the stored
 * lists were replaced, so the app can reload them into its store. Returns the
 * action that opens the sign-in menu for another control.
 */
export function mount(stack: HTMLElement, header: HTMLElement, onState: (state: ProfileState) => void): () => void {
  // null until the server has said which providers it has.
  let configured: string[] | null = null;
  let open = false;
  let confirming = false;
  // Signing out was stopped by unsent changes: the next try drops them, as long as the same account (null: an ended session) is shown.
  let discardUnsent: { account: string | null } | null = null;
  // Sent back from a sign-in that failed, and not said so yet.
  let signInFailed = false;
  // Whether this visit has asked about what an ended session left (it stays in the menu).
  let askedLeftovers = false;
  // One live region, kept across renders so a change of its text is announced.
  const status = h("p", { className: "profile-menu-status", role: "status" });
  // The same for what "Sign out" answered, shown where the button was.
  const answer = h("p", { className: "profile-menu-status", role: "status" });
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

  function profileState(): ProfileState {
    if (configured?.length === 0) return "unavailable";
    if (isSignedIn()) return "signedIn";
    return configured ? "signedOut" : "unavailable";
  }

  /** Shows what the session now is. */
  function sync(): void {
    const state = profileState();
    if (discardUnsent && discardUnsent.account !== shownAccount()) {
      discardUnsent = null;
      clearAnswer();
    }
    if (state === "unavailable") {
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
    if (signInFailed && state !== "unavailable") {
      signInFailed = false;
      if (state === "signedOut") {
        if (!open) toggle(isPhone() ? fab : headerButton);
        say("Sign-in did not finish. Please try again.");
      }
    }
    if (state === "signedIn" && !askedLeftovers && leftoverCount() > 0) {
      askedLeftovers = true;
      if (!open) openMenu();
    }
  }

  async function connect(): Promise<void> {
    configured ??= await fetchProviders();
    if (configured?.length === 0) suspendSession();
    // With no answer and no session known there is nothing to ask for. initProfile() ends in onProfileChange().
    else if (configured || hasSession()) return void (await initProfile());
    sync();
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
    confirming = false;
    discardUnsent = null;
    clearAnswer();
    render();
    status.textContent =
      next && hasUnmerged()
        ? "Some favourites or watched flights here are not saved to your account yet. They stay in this browser and are tried again the next time you open the app."
        : "";
    if (next) {
      document.addEventListener("pointerdown", onPointerDown, true);
      const first = menu.querySelector<HTMLElement>(asking() ? ".profile-menu-close" : ".profile-menu-item");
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

  async function run(action: () => Promise<boolean>, failure: string): Promise<void> {
    if (await action()) {
      close();
      render();
      (isPhone() ? fab : headerButton).focus();
    } else {
      say(failure);
    }
  }

  async function signOut(): Promise<void> {
    const pressed = menu.querySelector(".profile-menu-sign-out")?.getBoundingClientRect();
    const height = menu.offsetHeight;
    const result = await signOutRemote(discardUnsent !== null && discardUnsent.account === shownAccount());
    if (result === "done") {
      close();
      render();
      (isPhone() ? fab : headerButton).focus();
      return;
    }
    // What was agreed to be dropped was the other account's.
    if (result === "changed") discardUnsent = null;
    if (result === "unsaved") {
      discardUnsent = { account: shownAccount() };
      render();
      menu.querySelector<HTMLElement>(".profile-menu-sign-out")?.focus({ preventScroll: true });
    }
    const text = {
      changed: "Somebody else has signed in here since, so nobody was signed out. This page now shows their account.",
      failed: "Could not sign out. Try again.",
      unsaved: isSignedIn()
        ? "Some changes are not saved to your account yet. Try again later, or sign out again to lose them."
        : "Your session had ended before some changes were saved. Sign in to add what is kept here, or sign out again to lose it.",
    }[result];
    if (open && pressed) answerAt(pressed, height, text);
  }

  /**
   * Shows what "Sign out" answered exactly where the button was pressed, so a
   * quick second press lands on the text and not on a button that drops
   * something. The menu keeps its height meanwhile: what does not fit scrolls.
   */
  function answerAt(pressed: DOMRect, height: number, text: string): void {
    clearAnswer();
    status.textContent = "";
    answer.textContent = text;
    answer.style.minHeight = `${pressed.height}px`;
    menu.style.height = `${height}px`;
    // Higher up if its last lines would be cut off: it still covers the button's place.
    const lowest = menu.getBoundingClientRect().bottom - answer.offsetHeight - 1;
    keepAnswerAt(Math.min(pressed.top, lowest));
  }

  /** Scrolls the menu until the answer is at `top` in the window, with space added where there is too little to scroll. */
  function keepAnswerAt(top: number): void {
    answer.style.marginTop = menu.style.paddingBottom = "";
    const missing = () => top - answer.getBoundingClientRect().top;
    menu.scrollTop -= missing();
    if (missing() < -1) {
      menu.style.paddingBottom = `${parseFloat(getComputedStyle(menu).paddingBottom) - missing()}px`;
      menu.scrollTop -= missing();
    }
    answer.style.marginTop = `${Math.max(0, missing())}px`;
  }

  function clearAnswer(): void {
    answer.textContent = "";
    answer.removeAttribute("style");
    menu.removeAttribute("style");
  }

  function signOutButton(): HTMLElement {
    return h("button", { type: "button", className: "profile-menu-item profile-menu-sign-out", onClick: () => void signOut() }, "Sign out");
  }

  /** Whether the menu asks about what an earlier session left. */
  function asking(): boolean {
    return isSignedIn() && leftoverCount() > 0;
  }

  /** Shows a message under the menu's title, and scrolls the menu up to it: its buttons may be further down. */
  function say(text: string): void {
    clearAnswer();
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

  function leftoverItems(): HTMLElement[] {
    const left = leftoverCount();
    const one = left === 1;
    return [
      h(
        "p",
        { className: "profile-menu-confirm" },
        `This browser has ${left} ${one ? "favourite or watched flight" : "favourites or watched flights"} left from an earlier sign-in, never saved to an account. ${one ? "It" : "They"} may be someone else's. Add ${one ? "it" : "them"} to this account?`,
      ),
      h("button", { type: "button", className: "profile-menu-item", onClick: () => void answerLeftovers(true) }, "Add to this account"),
      h("button", { type: "button", className: "profile-menu-item", onClick: () => void answerLeftovers(false) }, "No, remove from this browser"),
    ];
  }

  function signedInItems(provider: string | null): HTMLElement[] {
    if (confirming) {
      return [
        answer,
        h(
          "p",
          { className: "profile-menu-confirm", id: "profile-confirm-text" },
          "Delete your account and the favourites and watched flights saved in it? This cannot be undone.",
        ),
        h(
          "button",
          {
            type: "button",
            className: "profile-menu-item profile-menu-item--danger",
            "aria-describedby": "profile-confirm-text",
            onClick: () => void run(deleteAccount, "Could not delete the account. Try again."),
          },
          "Yes, delete my account",
        ),
        h("button", { type: "button", className: "profile-menu-item", onClick: () => { confirming = false; render(); } }, "Cancel"),
      ];
    }
    return [
      ...(asking() ? leftoverItems() : []),
      ...(hasMerged() ? [h("p", { className: "profile-menu-sub" }, `Synced to your ${providerName(provider)} account.`)] : []),
      h("a", { className: "profile-menu-item", href: "/api/profile/export", download: "flight-tracker-profile.json" }, "Export my data"),
      answer,
      signOutButton(),
      h(
        "button",
        {
          type: "button",
          className: "profile-menu-item profile-menu-item--danger",
          onClick: () => {
            confirming = true;
            render();
            menu.querySelector<HTMLElement>(".profile-menu-item--danger")?.focus();
          },
        },
        "Delete account",
      ),
    ];
  }

  function signedOutItems(): HTMLElement[] {
    return [
      h("p", { className: "profile-menu-sub" }, "Sign in to save favourites and watch flights, on all your devices. The map works without it."),
      ...PROVIDERS.filter((p) => configured?.includes(p.id)).map((p) => h("a", { className: "profile-menu-item", href: `/oauth2/authorization/${p.id}` }, `Continue with ${p.name}`)),
      // The session had ended before "Sign out" could send everything.
      answer,
      ...(discardUnsent ? [signOutButton()] : []),
    ];
  }

  function render(): void {
    const provider = signedInProvider();
    const signedIn = isSignedIn();
    const label = signedIn ? providerName(provider) : "Sign in";
    headerButton.textContent = label;
    headerButton.setAttribute("aria-label", signedIn ? `Account: signed in with ${label}` : "Sign in");
    fab.setAttribute("aria-label", signedIn ? `Account: signed in with ${label}` : "Sign in");
    fab.classList.toggle("profile-fab--signed-in", signedIn);
    headerButton.setAttribute("aria-expanded", String(open));
    fab.setAttribute("aria-expanded", String(open));

    menu.hidden = !open;
    menu.classList.toggle("profile-menu--open", open);
    // Rebuilding the menu drops the focus to the body: it goes back to the same control, or the close button.
    const focused = open && menu.contains(document.activeElement) ? document.activeElement : null;
    const scrolled = menu.scrollTop;
    const answered = open && answer.isConnected && answer.textContent ? answer.getBoundingClientRect().top : null;
    clear(menu);
    if (!open) return;
    menu.append(
      h(
        "div",
        { className: "profile-menu-head" },
        h("h2", { id: "profile-menu-title", className: "profile-menu-title" }, signedIn ? `Signed in with ${label}` : "Sign in"),
        h("button", { type: "button", className: "profile-menu-close", "aria-label": "Close", onClick: close }, "✕"),
      ),
      status,
      ...(signedIn ? signedInItems(provider) : signedOutItems()),
      h("p", { className: "profile-menu-note" }, PRIVACY_NOTE, signedIn ? "Signing out here does not sign you out of the provider. " : "", h("a", { href: "/privacy" }, "Privacy")),
    );
    menu.scrollTop = scrolled;
    if (answered !== null) keepAnswerAt(answered);
    if (focused) {
      const same = [...menu.querySelectorAll<HTMLElement>("a, button")].find((el) => el.textContent === focused.textContent);
      // The same control is where it was: scrolling to it could take a message out of view.
      (same ?? menu.querySelector<HTMLElement>(".profile-menu-close"))?.focus({ preventScroll: same !== undefined || answered !== null });
    }
  }

  onProfileChange(() => {
    // The session ended before the providers were ever known: ask again, to offer the way back in.
    if (configured === null && !isSignedIn()) void connect();
    sync();
  });
  window.addEventListener("online", () => {
    if (configured === null) void connect();
  });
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
