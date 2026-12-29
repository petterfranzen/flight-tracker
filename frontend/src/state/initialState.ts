import type { AppState } from "./appState";
import { loadFavoriteAircraft, loadFavoriteRoutes } from "../favorites";
import { hasSession } from "../profile";
import { loadUnits } from "../units";
import { loadWatched } from "../watchlist";

/** The initial shared AppState, before boot() replaces the placeholder actions. */
export function createInitialState(): AppState {
  // A known session shows its cached lists at once; ui/profileMenu.ts settles the state once the server answers.
  const signedIn = hasSession();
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

    profileState: signedIn ? "signedIn" : "unavailable",
    favoriteRoutes: signedIn ? loadFavoriteRoutes() : [],
    favoriteAircraft: signedIn ? loadFavoriteAircraft() : [],

    watchedFlights: signedIn ? loadWatched() : [],
    watchedStatus: {},
    watchedDetails: {},
    departureToast: null,
    watchNotice: null,

    // Placeholders — replaced with real closures below once every module
    // they need (map, layers) exists. Never called before that happens:
    // nothing synchronous between here and the store.set() calls below
    // reaches user interaction.
    selectAircraft: () => {},
    selectAirport: () => {},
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
