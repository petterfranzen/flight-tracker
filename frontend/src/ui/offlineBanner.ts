import { onReachabilityChange, reachability, type Reachability } from "../api/reachability";
import { h } from "./h";
import "../components/OfflineBanner.css";

const TEXT: Record<Exclude<Reachability, "online">, [string, string]> = {
  offline: ["You're offline.", "Planes aren't updating. They'll be back when you are."],
  unreachable: ["Can't reach the flight server.", "Planes aren't updating. Trying again by itself."],
};

/** The strip that says the map has stopped updating, for as long as it has. Nothing to press: it goes away by itself. */
export function mount(root: HTMLElement): void {
  // Always there, so that a screen reader announces the text when it comes.
  const el = h("div", { className: "offline-banner", role: "status" });
  root.appendChild(el);

  function render(state: Reachability): void {
    if (state === "online") {
      el.replaceChildren();
      return;
    }
    const [what, then] = TEXT[state];
    el.replaceChildren(h("strong", null, what), ` ${then}`);
  }
  onReachabilityChange(render);
  render(reachability());
}
