package com.flighttracker.config;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.boot.EnvironmentPostProcessor;
import org.springframework.boot.SpringApplication;
import org.springframework.core.io.support.SpringFactoriesLoader;
import org.springframework.mock.env.MockEnvironment;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/** The sign-in flag is true, false or blank (off); anything else stops start-up. */
class ProfileFlagCheckTest {

    private static String check(String value) {
        MockEnvironment environment = new MockEnvironment();
        if (value != null) {
            environment.setProperty(ProfileFlagCheck.FLAG, value);
        }
        new ProfileFlagCheck().postProcessEnvironment(environment, new SpringApplication());
        return environment.getProperty(ProfileFlagCheck.FLAG);
    }

    @ParameterizedTest
    @CsvSource({"true,true", "false,false", "TRUE,true", "False,false", "' true ',true", "'',false", "'  ',false"})
    void readsTrueFalseAndBlank(String value, String flag) {
        assertThat(check(value)).isEqualTo(flag);
    }

    @Test
    void leavesAnUnsetFlagAlone() {
        assertThat(check(null)).isNull();
    }

    @ParameterizedTest
    @ValueSource(strings = {"yes", "on", "1", "no", "ture"})
    void refusesAnythingElseByName(String value) {
        assertThatThrownBy(() -> check(value))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("FLIGHTTRACKER_PROFILE_ENABLED")
                .hasMessageContaining("true or false")
                .hasMessageContaining(value);
    }

    @Test
    void runsAtStartUp() {
        assertThat(SpringFactoriesLoader.forDefaultResourceLocation().load(EnvironmentPostProcessor.class,
                SpringFactoriesLoader.ArgumentResolver.none(), (type, name, failure) -> { }))
                .hasAtLeastOneElementOfType(ProfileFlagCheck.class);
    }
}
