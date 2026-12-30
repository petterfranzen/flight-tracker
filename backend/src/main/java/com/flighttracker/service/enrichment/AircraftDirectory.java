package com.flighttracker.service.enrichment;

import org.springframework.stereotype.Component;

/**
 * Type and registration by 24-bit address, from the aircraft file that
 * {@link AircraftFileUpdater} keeps up to date. Read when somebody asks and
 * never written to the {@code aircraft} table, so switching the file off
 * leaves nothing behind.
 */
@Component
public class AircraftDirectory {

    private static final AircraftInfo NOTHING = new AircraftInfo(null, null, null);

    private volatile AircraftBook book = AircraftBook.EMPTY;

    void use(AircraftBook newBook) {
        book = newBook;
    }

    int size() {
        return book.size();
    }

    /** True when the file has both the type and the registration, so nobody else need be asked for them. */
    public boolean knows(String icao24) {
        AircraftInfo own = book.find(icao24);
        return own != null && own.model() != null;
    }

    /**
     * What the file says of this aircraft, with {@code saved} (what adsbdb answered earlier, or null)
     * for whatever the file leaves out. No field is known for an aircraft neither has.
     */
    public AircraftInfo complete(String icao24, AircraftInfo saved) {
        AircraftInfo own = book.find(icao24);
        AircraftInfo other = saved == null ? NOTHING : saved;
        if (own == null) return other;
        return new AircraftInfo(own.model() != null ? own.model() : other.model(),
                own.registration(), other.operator(), own.typeCode());
    }
}
