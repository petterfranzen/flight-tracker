import { shareUrl, type Link } from "../selection/link";
import type { AppStore } from "../state/appState";
import { h } from "./h";
import { isTouchDevice } from "./touchDevice";

async function copy(store: AppStore, url: string): Promise<void> {
  const copied = await navigator.clipboard.writeText(url).then(
    () => true,
    () => false,
  );
  store.set("linkNotice", { text: copied ? "Link copied" : "The link couldn't be copied." });
}

/**
 * The panel's Share button: the phone's own share sheet, or on a computer a
 * copy of the link. Null where the browser offers neither. `currentLink` is
 * asked when it is pressed, as a flight's link says when it was shared.
 */
export function shareButton(store: AppStore, currentLink: () => Link | null, title: string): HTMLElement | null {
  const sheet = isTouchDevice() && typeof navigator.share === "function";
  if (!currentLink() || !(sheet || navigator.clipboard)) return null;
  const share = (): void => {
    const url = shareUrl(currentLink()!);
    // Asked for in the click itself: the browser refuses the sheet later. A closed sheet rejects too, and needs no word.
    if (sheet) navigator.share({ title, url }).catch(() => {});
    else void copy(store, url);
  };
  return h(
    "button",
    { type: "button", className: "details-panel-share details-panel-favorite-toggle", onClick: share, "aria-label": `Share a link to ${title}` },
    "Share",
  );
}
