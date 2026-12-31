import { h } from "./h";

/**
 * A link to The OpenSky Network, where the aircraft positions come from and
 * whose terms ask to be named: on the loading screen and in the Active/Seen chip.
 */
export function openSkyLink(className: string, text: string): HTMLElement {
  return h("a", { className, href: "https://opensky-network.org", target: "_blank", rel: "noopener noreferrer" }, text);
}
