package com.flighttracker.repository;

import org.junit.jupiter.api.Test;
import org.springframework.core.io.ClassPathResource;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

class AirlinesTest {

    @Test
    void theListIsWellFormed_oneLinePerIcaoCode() throws Exception {
        List<String> lines = new ClassPathResource("airlines.tsv").getContentAsString(StandardCharsets.UTF_8).lines().toList();

        assertThat(lines.getFirst()).isEqualTo("icao_code\tiata_code\tnames");
        assertThat(lines.stream().skip(1)).allMatch(line -> line.matches("[A-Z]{3}\t(?:[A-Z0-9]{2})?\t[^\t|]+(?:\\|[^\t|]+)*"));
        assertThat(lines.stream().skip(1).map(line -> line.substring(0, 3))).doesNotHaveDuplicates();
    }

    /** The flight numbers the schedule boards turned into callsigns before the list existed. */
    @Test
    void theMainCallsignCodeOfAnIataCode() {
        Map<String, String> known = Map.ofEntries(
                Map.entry("BA", "BAW"), Map.entry("SK", "SAS"), Map.entry("DY", "NOZ"), Map.entry("D8", "NSZ"),
                Map.entry("AY", "FIN"), Map.entry("LH", "DLH"), Map.entry("KL", "KLM"), Map.entry("AF", "AFR"),
                Map.entry("FR", "RYR"), Map.entry("U2", "EZY"), Map.entry("W6", "WZZ"), Map.entry("LX", "SWR"),
                Map.entry("OS", "AUA"), Map.entry("LO", "LOT"), Map.entry("TP", "TAP"), Map.entry("IB", "IBE"),
                Map.entry("SN", "BEL"), Map.entry("EI", "EIN"), Map.entry("VY", "VLG"), Map.entry("TK", "THY"),
                Map.entry("EK", "UAE"), Map.entry("QR", "QTR"), Map.entry("FI", "ICE"), Map.entry("EW", "EWG"),
                Map.entry("WF", "WIF"), Map.entry("DL", "DAL"), Map.entry("UA", "UAL"), Map.entry("AA", "AAL"));

        known.forEach((iata, icao) -> assertThat(Airlines.icaoOf(iata)).as(iata).contains(icao));
        assertThat(Airlines.icaoOf("??")).isEmpty();
        assertThat(Airlines.icaoCodesOf("BA")).containsExactlyInAnyOrder("BAW", "SHT", "CFE", "EFW");
    }

    @Test
    void namesMatchFromTheStartOfAWord() {
        assertThat(Airlines.icaoCodesNamed("emirates")).containsExactly("UAE");
        assertThat(Airlines.icaoCodesNamed("Air Lines")).contains("DAL");
        assertThat(Airlines.icaoCodesNamed("Widerøe")).containsExactly("WIF");
        assertThat(Airlines.icaoCodesNamed("mirates")).isEmpty();
        assertThat(Airlines.nameOf("UAE")).contains("Emirates");
        assertThat(Airlines.nameOf("ZZZ")).isEmpty();
    }

    @Test
    void theOperatorIsTheCallsignsAirlineAndOtherwiseTheRegisteredOne() {
        String sas = Airlines.nameOf("SAS").orElseThrow();
        assertThat(Airlines.operatorOf("SAS532 ", null)).isEqualTo(sas);
        assertThat(Airlines.operatorOf("SAS532", "A leasing company")).isEqualTo(sas);
        assertThat(Airlines.operatorOf("ZZZ1", "A leasing company")).isEqualTo("A leasing company");
        assertThat(Airlines.operatorOf("SEKPC", "A flying club")).isEqualTo("A flying club");
        assertThat(Airlines.operatorOf(null, "A flying club")).isEqualTo("A flying club");
        assertThat(Airlines.operatorOf(null, null)).isNull();
    }
}
