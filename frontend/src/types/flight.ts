/** A lat/lon bounding box — the current map viewport. */
export interface Bounds {
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
}

/**
 * One grid cell's worth of aggregated live traffic — FlightController.
 * liveClusters's own summary tier for a viewport too wide to usefully
 * render individual aircraft (a continent or the whole world can mean
 * tens of thousands of them: confirmed to freeze rendering entirely, not
 * just feel slow, on a real deploy). See CLUSTER_FETCH_MAX_ZOOM in
 * FlightMap.tsx for where the map switches over.
 */
export interface ClusterPoint {
  lat: number;
  lon: number;
  count: number;
}

/** Zoomed-out payload: the most active aircraft drawn individually, everything else as clusters. */
export interface LiveOverview {
  planes: LiveMarker[];
  clusters: ClusterPoint[];
}

export interface FlightPosition {
  id: number;
  icao24: string;
  callsign: string | null;
  observedAt: string; // ISO instant
  latitude: number;
  longitude: number;
  altitudeM: number | null;
  velocityMs: number | null;
  headingDeg: number | null;
  verticalRateMs: number | null;
  onGround: boolean;
  agentSource: string;
}

/**
 * What the map's bulk viewport fetch (fetchLivePositions) actually returns
 * — see FlightController.live's javadoc on the backend. Everything needed
 * to draw and select a marker (identity, position, heading, the observedAt
 * FlightMap.tsx's merge logic orders updates by) and nothing else: at a
 * continent or world-sized viewport this can be tens of thousands of rows,
 * and every field FlightPosition carries beyond this is only ever read
 * once an aircraft is actually selected — fetchFlightLive/fetchAircraftDossier
 * fetch that full detail directly by icao24 at that point instead. A
 * FlightPosition always structurally satisfies this (it's a superset), so
 * the two interoperate freely — nothing needs an explicit conversion.
 */
export interface LiveMarker {
  icao24: string;
  callsign: string | null;
  observedAt: string; // ISO instant
  latitude: number;
  longitude: number;
  headingDeg: number | null;
  /** Sent by the bulk /live response (LiveMarker.java); absent on markers built from older or partial sources. */
  onGround?: boolean;
  /**
   * Where the aircraft stands in the coverage-gap lifecycle, from the live
   * snapshot (LiveMarker.java's state, derived from the live row: on ground,
   * or the estimator's gap state). Lets the map apply the landed-display rule
   * to every drawn plane, not only the selected one. Absent on markers built
   * from partial sources (e.g. a WebSocket frame, whose wire format is
   * unchanged) — map/landed.ts falls back to onGround there.
   */
  state?: TrackState;
}

/**
 * The details panel's selectedPos: a LiveMarker plus the extra fields the
 * panel reads directly (altitude, speed, vertical rate — everything else
 * it shows comes from the separate AircraftDossier fetch). Populated
 * instantly from whatever LiveMarker triggered the selection (these all
 * start null, exactly like the dossier fields' own "—" until loaded
 * convention), then upgraded to the real values moments later by the
 * dedicated priority fetchFlightLive poll or a WebSocket push, both of
 * which return a full FlightPosition — again a structural superset, so no
 * conversion needed.
 */
export type SelectedPosition = LiveMarker & {
  altitudeM: number | null;
  velocityMs: number | null;
  verticalRateMs: number | null;
  /** The phase of the same report, once /live has answered; the dossier's until then. */
  flightPhase?: string | null;
  /** Present once upgraded from a full FlightPosition; absent on the marker-only initial selection. */
  onGround?: boolean;
};

export interface AircraftDossier {
  icao24: string;
  registration: string | null;
  model: string | null;
  operator: string | null;
  originAirport: string | null;
  originAirportName: string | null;
  originAirportIata: string | null;
  destinationAirport: string | null;
  destinationAirportName: string | null;
  destinationAirportIata: string | null;
  // All computed server-side from live/historic position data, not stored
  // — see AircraftDossier.java's javadoc for exactly when each is null.
  flightMinutes: number | null;
  etaMinutes: number | null;
  cruisingAltitudeM: number | null;
  /** "ON_GROUND" | "TAKING_OFF" | "CLIMBING" | "LEVEL" | "CRUISING" | "DESCENDING" | "LANDING" */
  flightPhase: string | null;
  /** Human-readable guess at what a since-gone-quiet aircraft is doing — only meaningful once the frontend's own staleness check says to show it. */
  staleExplanation: string | null;
  /** ISO instant this leg took off, or null with no airborne history for it at all — see FlightMap.tsx's trail-trimming use. */
  legStartAt: string | null;
}

export type TrackState = "LIVE" | "COVERAGE_LOST" | "LANDED_INFERRED" | "ON_GROUND" | "LANDED_CONFIRMED" | "AT_GATE";
export type TrackSourceKind = "observed" | "inferred" | "confirmed";

/** Where a silent aircraft probably is: a point and its ~95% horizontal radius. */
export interface TrackEstimate {
  lat: number;
  lon: number;
  radiusM: number;
  /** ISO instant the estimate was computed. */
  at: string;
  landingProbability: number;
}

/** The runway an aircraft is predicted (COVERAGE_LOST) or inferred (LANDED_INFERRED) to have landed on. */
export interface TrackLanding {
  airportIcao: string;
  runway: string | null;
  /** ISO instant: predicted while COVERAGE_LOST, inferred once LANDED_INFERRED. */
  touchdownAt: string;
}

/** What a flight is doing, decided by the server (FlightStates.java); the words are in ui/flightStateText.ts. */
export interface FlightStatus {
  state: "NOT_LEFT" | "ON_GROUND" | "IN_AIR" | "QUIET" | "SHOULD_BE_LANDING" | "LANDED" | "UNKNOWN";
  /** Code of the airport the last report was at; null when it was at none. */
  airport: string | null;
  /** Null when no aircraft is known for the flight. */
  lastHeardAt: string | null;
}

/** GET /api/flights/{icao24}/status — what the tracker believes about an aircraft beyond its last report. */
export interface TrackStatus {
  icao24: string;
  state: TrackState;
  /** Confidence in `state`, 0..1; null for LIVE. */
  confidence: number | null;
  /** "adsb" | "physics" | "model" | a provider id. */
  source: string;
  sourceKind: TrackSourceKind;
  lastSeenAt: string;
  lastSeenLat: number;
  lastSeenLon: number;
  estimate: TrackEstimate | null;
  landing: TrackLanding | null;
  gate: string | null;
  terminal: string | null;
  confirmedAt: string | null;
  /** Code of the airport the last report was at (on the ground or low over it); absent or null when it was at none. */
  lastSeenAirport?: string | null;
  flightStatus?: FlightStatus | null;
}

/** Static reference details for one airport — see AirportInfo.java. */
export interface AirportInfo {
  icaoCode: string | null;
  iataCode: string | null;
  name: string | null;
  municipality: string | null;
  country: string | null;
  latitude: number | null;
  longitude: number | null;
}

/** Both ends of a flight as far as they are known: ICAO code, IATA code and name (see LiveFlight.java, AirportFlights.java). */
export interface KnownRoute {
  originAirport: string | null;
  originAirportIata: string | null;
  originAirportName: string | null;
  destinationAirport: string | null;
  destinationAirportIata: string | null;
  destinationAirportName: string | null;
}

/** One search result: the aircraft's position, its known route and what is known of the aircraft. */
export interface LiveFlight extends FlightPosition, KnownRoute {
  registration?: string | null;
  model?: string | null;
  /** The airline by its name, or whoever else operates the aircraft. */
  operator?: string | null;
  flightStatus?: FlightStatus | null;
}

/**
 * A flight on an airport's sheet. `atAirport`: within a few kilometres of that airport. `landed`: known or
 * inferred to be down though last heard from in the air. `etaMinutes`: to landing, for an arrival when it is known.
 */
export interface AirportFlight extends LiveMarker, KnownRoute {
  onGround: boolean;
  atAirport: boolean;
  landed: boolean;
  etaMinutes: number | null;
  /** Nothing heard lately, and by the estimate already at the airport. */
  due: boolean;
  flightStatus?: FlightStatus | null;
}

/** The tracked flights to and from one airport, arrivals soonest first and departures nearest first (AirportFlights.java). The lists are capped, the counts are not. */
export interface AirportFlights {
  departures: AirportFlight[];
  departureCount: number;
  arrivals: AirportFlight[];
  arrivalCount: number;
}

export interface PollingStatus {
  active: boolean;
  secondsRemaining: number;
}

export interface AircraftUsage {
  icao24: string;
  registration: string | null;
  positionReports: number;
  distanceFlownKm: number;
  airborneHours: number;
  averageGroundSpeedKmh: number;
}

/**
 * One airport as the map hands it to the dossier panel — code/name/
 * position all come straight off the bundled AIRPORTS entry that was
 * clicked, so the panel can populate instantly with no fetch; the
 * reference-table fields (ICAO, municipality, country) arrive moments
 * later via fetchAirportInfo. Lived in VectorBasemap.tsx until that
 * renderer was replaced by MaplibreBasemap.
 */
export interface AirportSelection {
  code: string;
  name: string;
  lat: number;
  lon: number;
}
