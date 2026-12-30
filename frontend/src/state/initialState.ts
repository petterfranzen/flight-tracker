import type { AppState } from "./appState";
import { loadFavoriteAircraft, loadFavoriteRoutes } from "../favorites";
import { profileState } from "../profile";
import { readLink } from "../selection/link";
import { isOwnEntry } from "./historyEntry";
import { loadUnits } from "../units";
import { loadWatched } from "../watchlist";

/** The initial shared AppState, before boot() replaces the placeholder actions. */
export function createInitialState(): AppState {
  // By what this browser last heard; ui/profileMenu.ts settles it once the server answers.
  const state = profileState();
  const lists = state !== "signedOut";
  return {
    zoom: 6,
    trackedCount: 0,
    seenCount: 0,
    firstLoadDone: false,
    units: loadUnits(),
    basemapReady: false,
    showResumeDialog: false,

    selectedId: null,
    selectedPos: null,
    gateApproximate: false,
    selectedPosFresh: false,
    dossier: null,
    trackStatus: null,
    dossierExpanded: false,
    planeOffScreen: false,
    focusRequest: 0,
    nowMs: Date.now(),

    airportDossier: null,
    airportInfo: null,
    airportFlights: null,

    profileState: state,
    favoriteRoutes: lists ? loadFavoriteRoutes() : [],
    favoriteAircraft: lists ? loadFavoriteAircraft() : [],

    watchedFlights: lists ? loadWatched() : [],
    watchedStatus: {},
    watchedDetails: {},
    departureToast: null,
    watchNotice: null,
    pendingLink: readLink(location.search),
    pendingLinkIsOwn: isOwnEntry(),
    linkNotice: null,

    // Placeholders — replaced with real closures below once every module
    // they need (map, layers) exists. Never called before that happens:
    // nothing synchronous between here and the store.set() calls below
    // reaches user interaction.
    selectAircraft: () => {},
    goToAirport: () => {},
    closeAircraftPanel: () => {},
    closeAirportPanel: () => {},
    toggleDossierExpanded: () => {},
    requestFocusPlane: () => {},
    toggleAircraftFavorite: () => {},
    toggleRouteFavorite: () => {},
    removeFavoriteAircraft: () => {},
    removeFavoriteRoute: () => {},
    requestSignIn: () => {},
    resumeTracking: () => {},
    dismissResumeDialog: () => {},

    watchFlight: () => {},
    unwatchFlight: () => {},
    goToWatched: () => {},
    goToFlight: () => {},
    dismissDepartureToast: () => {},
    dismissWatchNotice: () => {},
  };
}
