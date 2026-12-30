import type { Units } from "../units";
import type { AircraftDossier, AirportFlights, AirportInfo, AirportSelection, LiveMarker, SelectedPosition, TrackStatus } from "../types/flight";
import type { FavoriteAircraft, FavoriteRoute } from "../favorites";
import type { WatchedFlight } from "../watchlist";
import type { ScheduledFlight } from "../api/flightApi";
import type { Link } from "../selection/link";
import type { Store } from "./store";

/**
 * Whose favourites and watched flights these are. "local": the server offers no
 * sign-in, so they are everyone's and kept in the browser. "signedIn": the
 * account's. "signedOut": there are none, and their controls ask to sign in.
 */
export type ProfileState = "local" | "signedOut" | "signedIn";

/**
 * The whole app's shared, observable slots — one flat shape every UI module
 * reads from and writes to via the same Store instance. Action fields
 * (selectAircraft, …) are set once in main.ts and never
 * reassigned; they exist here so a UI module needs nothing beyond the
 * store to both render and act, matching every module's
 * `mount(root, store)` contract.
 */
export interface AppState extends Record<string, unknown> {
  zoom: number;
  /** Aircraft in the air and heard from recently (the chip's "Active"). */
  trackedCount: number;
  /** Every aircraft the server still holds, parked or silent included (the chip's "Seen"). */
  seenCount: number;
  firstLoadDone: boolean;
  /** What altitude, speed and climb are shown in (units.ts); chosen in the legend, kept on the device. */
  units: Units;
  /** The basemap has drawn its first view . The boot screen waits on it. */
  basemapReady: boolean;
  showResumeDialog: boolean;

  selectedId: string | null;
  selectedPos: SelectedPosition | null;
  /**
   * selectedPos came from the server after the current selection was made.
   * A selection can start from a stale position (a favourites or search
   * list entry fetched seconds ago); the map only flies to it once this is
   * true — see handleSelectAircraft.
   */
  selectedPosFresh: boolean;
  dossier: AircraftDossier | null;
  /** Coverage-gap status of the selected aircraft; null while unknown or unavailable. */
  trackStatus: TrackStatus | null;
  /**
   * The selected plane is drawn at a guessed gate point (the ref is in neither
   * the index nor a loaded tile), so the dossier's gate line says so.
   */
  gateApproximate: boolean;
  dossierExpanded: boolean;
  planeOffScreen: boolean;
  focusRequest: number;
  nowMs: number;

  airportDossier: AirportSelection | null;
  airportInfo: AirportInfo | null;
  /** The open airport's tracked flights (selection/airportFlights.ts): null while loading, "failed" when there is nothing to show. */
  airportFlights: AirportFlights | "failed" | null;

  /** When "signedOut", the favourite and watched lists below are empty. */
  profileState: ProfileState;
  favoriteRoutes: FavoriteRoute[];
  favoriteAircraft: FavoriteAircraft[];

  /** Watched flights (part of the profile, like favorites) and the last schedule row seen for each, keyed by watchKey. */
  watchedFlights: WatchedFlight[];
  watchedStatus: Record<string, ScheduledFlight | null>;
  /** FlightDetails for each watched flight, keyed by watchKey.  Null means the fetch returned 204 or failed. */
  watchedDetails: Record<string, import("../api/flightApi").FlightDetails | null>;
  /** Set while a watched flight has just gone airborne; the toast offers to go to it. */
  departureToast: WatchedFlight | null;
  /** General watched-flight event banner (#82): take-off or landing, with Go to. */
  watchNotice: { flight: WatchedFlight; text: string; kind: "takeoff" | "landed" } | null;
  /** What the page's address linked to, until it is open or given up (ui/openLink.ts). */
  pendingLink: Link | null;
  /** That address is the page's own, from before a reload, and not a link someone sent. */
  pendingLinkIsOwn: boolean;
  /** A word about a link: copied, or the linked flight isn't there now (ui/linkNotice.ts). */
  linkNotice: { text: string; action?: { label: string; run: () => void } } | null;

  selectAircraft: (p: LiveMarker) => void;
  /** Opens an airport picked by name (search): its sheet, and the map moves there. */
  goToAirport: (ap: AirportSelection) => void;
  closeAircraftPanel: () => void;
  closeAirportPanel: () => void;
  toggleDossierExpanded: () => void;
  requestFocusPlane: () => void;
  toggleAircraftFavorite: () => void;
  toggleRouteFavorite: () => void;
  removeFavoriteAircraft: (entry: FavoriteAircraft) => void;
  removeFavoriteRoute: (route: FavoriteRoute) => void;
  /** Opens the sign-in menu, for a control that needs a profile. */
  requestSignIn: () => void;
  resumeTracking: () => void;
  /** Hide the resume dialog without resuming (Escape / dismiss). */
  dismissResumeDialog: () => void;

  /** Watched-flight actions, set once at boot like the others. */
  watchFlight: (w: WatchedFlight) => void;
  unwatchFlight: (w: WatchedFlight) => void;
  /** Select the watched flight's plane and fly to it (no-op until it is airborne). */
  goToWatched: (w: WatchedFlight) => void;
  /** Select a schedule row's plane and fly to it (no-op unless it is airborne); the row need not be watched. */
  goToFlight: (row: ScheduledFlight | null) => void;
  dismissDepartureToast: () => void;
  dismissWatchNotice: () => void;
}

export type AppStore = Store<AppState>;
