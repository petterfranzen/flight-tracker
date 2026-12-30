import type { AppStore } from "../state/appState";
import { h, clear } from "./h";
import "../components/WatchToast.css";

const AUTO_HIDE_MS = 15_000;

/**
 * What became of a link, in the watched-flight banner's place and style: the
 * linked flight is over, isn't there now or has another plane, or a link was
 * copied. Gives way to that banner, and to whatever is opened next. One that
 * offers something to open stays until it is answered.
 */
export function mount(root: HTMLElement, store: AppStore): void {
  // The live region stays, so what is put in it is read out.
  const region = h("div", { role: "status", "aria-live": "polite" });
  let timer: ReturnType<typeof setTimeout> | undefined;

  const dismiss = (): void => store.set("linkNotice", null);
  // As watchToast.ts: never out from under a keyboard user.
  const restartCountdown = (): void => {
    clearTimeout(timer);
    const notice = store.get("linkNotice");
    if (notice && !notice.action) timer = setTimeout(dismiss, AUTO_HIDE_MS);
  };
  region.addEventListener("focusin", () => clearTimeout(timer));
  region.addEventListener("focusout", restartCountdown);

  function render(): void {
    const notice = store.get("linkNotice");
    clear(region);
    if (notice) {
      const { action } = notice;
      region.append(
        h(
          "div",
          { className: "watch-toast link-notice" },
          h("span", { className: "watch-toast-text" }, notice.text),
          action && h("button", { type: "button", className: "watch-toast-go", onClick: action.run }, action.label),
          h("button", { type: "button", className: "watch-toast-close", "aria-label": "Dismiss", onClick: dismiss }, "✕"),
        ),
      );
    }
    restartCountdown();
  }

  store.subscribe("linkNotice", render);
  store.subscribeMany(["selectedId", "airportDossier", "watchNotice", "departureToast"], dismiss);
  root.appendChild(region);
  render();
}
