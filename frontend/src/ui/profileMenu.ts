import { h, clear } from "./h";
import { activateModal, closeOnEscape, isPhone, type ModalHandle } from "./a11y";
import { deleteAccount, fetchProviders, initProfile, isUnavailable, onProfileChange, signedInProvider, signOutRemote } from "../profile";
import "../components/ProfileMenu.css";

/**
 * Optional sign-in, the UI (section9-hq #261 step 7, design #84 §6).
 *
 * mount() asks GET /api/auth/providers first. With the profile flag off it
 * answers {"enabled":false}: nothing renders and nothing else is sent, so the
 * app looks and behaves exactly as before. With providers listed it runs
 * initProfile() (GET /api/profile) and renders the control.
 *
 * - ≥ 768 px: a "Sign in" button in the header card; it opens the menu as a
 *   card right under the header.
 * - Compact layout: a 48 px circle at the end of the control stack; the same
 *   menu opens as a bottom sheet (modal: focus trapped, Escape closes).
 *
 * When the profile could not be read the control says so and offers to try
 * again; it does not look signed out.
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

/**
 * `header` is the .app-header card (hidden in the compact layout), `stack` the
 * control column. `onSignedIn` runs whenever the local lists may have been replaced,
 * so the app can reload them into its store.
 */
export async function mount(stack: HTMLElement, header: HTMLElement, onSignedIn: () => void): Promise<void> {
  const configured = await fetchProviders();
  if (configured.length === 0) return;
  if (await initProfile()) onSignedIn();

  let open = false;
  let confirming = false;
  // One live region, kept across renders so a change of its text is announced.
  const status = h("p", { className: "profile-menu-status", role: "status" });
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

  header.appendChild(headerButton);
  header.after(menu);
  stack.appendChild(fab);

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
    status.textContent = "";
    render();
    if (next) {
      document.addEventListener("pointerdown", onPointerDown, true);
      const first = menu.querySelector<HTMLElement>(".profile-menu-item");
      if (isPhone()) {
        menu.setAttribute("aria-modal", "true");
        trap = activateModal(menu, { onEscape: close, returnTo: opener, initial: first });
      } else {
        detachEscape = closeOnEscape(close);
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
      } else if (focusInside && opener?.isConnected) {
        opener.focus();
      }
    }
  }

  async function run(action: () => Promise<boolean>, failure: string): Promise<void> {
    if (await action()) {
      close();
      render();
      (isPhone() ? fab : headerButton).focus();
    } else {
      status.textContent = failure;
    }
  }

  function signedInItems(provider: string | null): HTMLElement[] {
    if (confirming) {
      return [
        h(
          "p",
          { className: "profile-menu-confirm", id: "profile-confirm-text" },
          "Delete your account and the favourites synced to it? This cannot be undone. Your favourites saved in this browser stay.",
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
      h("p", { className: "profile-menu-sub" }, `Synced to your ${providerName(provider)} account.`),
      h("a", { className: "profile-menu-item", href: "/api/profile/export", download: "flight-tracker-profile.json" }, "Export my data"),
      h(
        "button",
        { type: "button", className: "profile-menu-item", onClick: () => void run(signOutRemote, "Could not sign out. Try again.") },
        "Sign out",
      ),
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
      h("p", { className: "profile-menu-sub" }, "Keep your favourites and watched flights across devices. Optional: the map works without it."),
      ...PROVIDERS.filter((p) => configured.includes(p.id)).map((p) => h("a", { className: "profile-menu-item", href: `/oauth2/authorization/${p.id}` }, `Continue with ${p.name}`)),
    ];
  }

  function unavailableItems(): HTMLElement[] {
    return [
      h("p", { className: "profile-menu-sub" }, "Your account could not be loaded. Changes are kept in this browser until it can be."),
      h("button", { type: "button", className: "profile-menu-item", onClick: () => void retry() }, "Try again"),
    ];
  }

  async function retry(): Promise<void> {
    status.textContent = "Loading…";
    await initProfile();
    status.textContent = isUnavailable() ? "Still could not load your account." : "";
  }

  function render(): void {
    const provider = signedInProvider();
    const signedIn = provider !== null;
    const failed = isUnavailable();
    const label = signedIn ? providerName(provider) : failed ? "Account" : "Sign in";
    const name = signedIn ? `Account: signed in with ${label}` : failed ? "Account: could not be loaded" : "Sign in";
    const title = signedIn ? `Signed in with ${label}` : failed ? "Account not loaded" : "Sign in";
    headerButton.textContent = label;
    headerButton.setAttribute("aria-label", name);
    fab.setAttribute("aria-label", name);
    fab.classList.toggle("profile-fab--signed-in", signedIn);
    headerButton.setAttribute("aria-expanded", String(open));
    fab.setAttribute("aria-expanded", String(open));

    menu.hidden = !open;
    menu.classList.toggle("profile-menu--open", open);
    clear(menu);
    if (!open) return;
    menu.append(
      h(
        "div",
        { className: "profile-menu-head" },
        h("h2", { id: "profile-menu-title", className: "profile-menu-title" }, title),
        h("button", { type: "button", className: "profile-menu-close", "aria-label": "Close", onClick: close }, "✕"),
      ),
      ...(signedIn ? signedInItems(provider) : failed ? unavailableItems() : signedOutItems()),
      status,
      h("p", { className: "profile-menu-note" }, PRIVACY_NOTE, signedIn ? "Signing out here does not sign you out of the provider. " : "", h("a", { href: "/privacy" }, "Privacy")),
    );
  }

  onProfileChange(() => {
    onSignedIn();
    // A question asked about the account shown before is not carried over.
    confirming = false;
    const focusInside = menu.contains(document.activeElement);
    render();
    if (open && focusInside) menu.querySelector<HTMLElement>(".profile-menu-item")?.focus();
  });

  render();
  if (takeSignInError() && signedInProvider() === null) {
    toggle(isPhone() ? fab : headerButton);
    status.textContent = "Sign-in did not finish. Please try again.";
  }
}

/** Whether the server sent the browser back from a failed sign-in (`/?error`). Drops the mark, so a reload is quiet. */
function takeSignInError(): boolean {
  const url = new URL(location.href);
  if (!url.searchParams.has("error")) return false;
  url.searchParams.delete("error");
  history.replaceState(history.state, "", url);
  return true;
}
