package com.flighttracker.config;

import org.springframework.boot.EnvironmentPostProcessor;
import org.springframework.boot.SpringApplication;
import org.springframework.core.env.ConfigurableEnvironment;
import org.springframework.core.env.MapPropertySource;

import java.util.Locale;
import java.util.Map;

/**
 * Reads the sign-in flag strictly, before anything is built from it. The beans behind
 * {@code flighttracker.profile.enabled} compare it with {@code true} and {@code false}, so
 * any other spelling would match neither and leave the app half configured. Blank counts as
 * off; anything else stops start-up with the reason. Registered in
 * {@code META-INF/spring.factories}.
 */
public class ProfileFlagCheck implements EnvironmentPostProcessor {

    static final String FLAG = "flighttracker.profile.enabled";

    @Override
    public void postProcessEnvironment(ConfigurableEnvironment environment, SpringApplication application) {
        String value = environment.getProperty(FLAG);
        if (value == null) {
            return;
        }
        String flag = value.isBlank() ? "false" : value.trim().toLowerCase(Locale.ROOT);
        if (!flag.equals("true") && !flag.equals("false")) {
            throw new IllegalStateException(FLAG + " (FLIGHTTRACKER_PROFILE_ENABLED) must be true or false, "
                    + "or left empty for false; it is \"" + value + "\"");
        }
        if (!flag.equals(value)) {
            environment.getPropertySources().addFirst(new MapPropertySource("profileFlag", Map.of(FLAG, flag)));
        }
    }
}
