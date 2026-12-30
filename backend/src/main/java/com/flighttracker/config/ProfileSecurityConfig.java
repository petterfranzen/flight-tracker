package com.flighttracker.config;

import com.flighttracker.profile.ProfileResolver;
import com.flighttracker.profile.ProfileSessions;
import com.flighttracker.service.ClientIpResolver;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.web.server.Cookie.SameSite;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.dao.DataAccessException;
import org.springframework.http.HttpStatus;
import org.springframework.security.config.annotation.web.configuration.WebSecurityCustomizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configurers.AbstractHttpConfigurer;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.authentication.AuthenticationFailureHandler;
import org.springframework.security.web.authentication.AuthenticationSuccessHandler;
import org.springframework.security.web.authentication.HttpStatusEntryPoint;
import org.springframework.security.oauth2.client.registration.ClientRegistration;
import org.springframework.security.oauth2.client.registration.ClientRegistrationRepository;
import org.springframework.security.oauth2.core.endpoint.OAuth2AuthorizationRequest;
import org.springframework.security.oauth2.client.web.OAuth2AuthorizationRequestResolver;
import org.springframework.security.oauth2.client.web.OAuth2AuthorizationRequestRedirectFilter;
import org.springframework.security.oauth2.client.web.DefaultOAuth2AuthorizationRequestResolver;
import org.springframework.security.oauth2.client.userinfo.OAuth2UserRequest;
import org.springframework.security.oauth2.client.userinfo.OAuth2UserService;
import org.springframework.security.oauth2.core.user.OAuth2User;
import org.springframework.security.oauth2.jwt.JwtDecoderFactory;
import org.springframework.security.web.RedirectStrategy;
import org.springframework.security.web.authentication.SimpleUrlAuthenticationFailureHandler;
import org.springframework.security.web.authentication.SimpleUrlAuthenticationSuccessHandler;
import org.springframework.security.web.csrf.CookieCsrfTokenRepository;
import org.springframework.security.web.firewall.DefaultHttpFirewall;
import org.springframework.security.web.servlet.util.matcher.PathPatternRequestMatcher;
import org.springframework.security.web.util.matcher.AndRequestMatcher;
import org.springframework.security.web.util.matcher.OrRequestMatcher;
import org.springframework.security.web.util.matcher.RequestMatcher;
import org.springframework.transaction.TransactionException;

import jakarta.servlet.http.HttpServletRequest;

import java.util.List;
import java.util.Set;

/**
 * The one thing optional social login changes in the request pipeline
 * (design: section9-hq #84, step 2 spike — §1.2 "the permitAll-default chain").
 *
 * <p>This is the <b>first Spring Security filter chain in the app</b>, and the
 * default is deny-by-default, so the chain here exists to <em>invert</em> that
 * default: every path that exists today stays open, and only
 * {@code /api/profile/**} is authenticated. A wrong matcher would silently lock
 * an endpoint (the map, {@code /ws/live}, {@code /api/flights/**}), which is
 * exactly the risk this slice pins with tests.
 *
 * <p>Everything is gated on {@code flighttracker.profile.enabled} (design §7,
 * default <b>false</b>):
 *
 * <ul>
 *   <li><b>Flag on</b> — the OAuth2-client chain below: permitAll everywhere,
 *       {@code /api/profile/**} authenticated from a stored session
 *       ({@link StoredSessionContextRepository}), CSRF on but scoped so the existing
 *       anonymous {@code POST /api/agents/restart} is untouched, Google + GitHub
 *       from the env-supplied registrations in {@link OAuthClientConfig}.</li>
 *   <li><b>Flag off</b> (the production default) — a no-op chain that permits
 *       everything and creates no session, which also stops Spring Boot's own
 *       deny-all default chain from ever being built. An anonymous visit is
 *       unchanged: no cookie, no 401, nothing.</li>
 * </ul>
 *
 * <p><b>Flag-on hardening (step 3b-2, section9-hq #324)</b> — the reviewer's
 * should-fix list for the flag-on path, now applied:
 *
 * <ul>
 *   <li>One owner for the response headers: the flag-on chain disables Spring
 *       Security's header writer, so the app's own {@link SecurityHeadersFilter}
 *       owns every header (CSP included) exactly as it does with the flag off,
 *       and nothing adds a second {@code Cache-Control}, {@code Pragma},
 *       {@code X-XSS-Protection} or {@code X-Frame-Options} on top.</li>
 *   <li>The header filter is ordered <em>ahead</em> of the chain
 *       ({@link SecurityHeadersFilter#ORDER}, before Spring Security's
 *       {@code -100}), so the responses the chain itself writes — the 401, the
 *       CSRF 403, the {@code /oauth2/authorization/*} and
 *       {@code /login/oauth2/code/*} 302s, the StrictHttpFirewall 400 and an
 *       failed-login 302 — carry the app headers too.
 *       {@link SecurityHeadersFilter} also re-adds {@code Cache-Control:
 *       no-store} on the feature's own paths ({@code /api/profile/**},
 *       {@code /api/auth/**}, the two OAuth redirects), the value Spring's header
 *       writer used to supply. The ordering change is only observable with the
 *       flag on: it covers responses the chain writes itself, and the flag-off
 *       chain writes none that its container did not already write with the app
 *       headers present.</li>
 *   <li>No generated {@code GET /login} page: {@code oauth2Login} is told the
 *       login page is {@link #LOGIN_PAGE} ({@code /}, the SPA, which offers
 *       sign-in itself), which stops Spring installing its default page and its
 *       {@code /login?error} redirect. An anonymous profile read is still a
 *       plain 401.</li>
 *   <li>A failed login redirects to a <b>relative</b> {@code /?error} instead of
 *       the default absolute {@code http://<Host>/?error}, so the internal
 *       host/port does not reach a {@code Location} header the browser follows
 *       (section9-hq #326, optional).</li>
 *   <li>The CSRF matcher is the authorize matcher: both rules are built from
 *       {@link #AUTHENTICATED_PATHS} and {@link #CSRF_PROTECTED_PATHS}, so a
 *       write to {@code /api/profileX} is no longer token-checked. It matches the
 *       <em>decoded</em> path MVC routes on (a
 *       {@link PathPatternRequestMatcher}), so an encoded spelling of a protected
 *       path is token-checked too, where the old raw-URI
 *       {@code AntPathMatcher} let it through.</li>
 *   <li>No anonymous path creates a session (section9-hq #404). The chain disables the
 *       request cache, so the 401 the entry point writes is not saved into a fresh
 *       session, a pending OAuth authorization request is held in the bounded
 *       {@link BoundedAuthorizationRequestRepository} instead of the session, and
 *       {@link #loginFailureRedirect()} keeps a failed login from stashing its exception
 *       in one — so a bare {@code /oauth2/authorization/*}, a refused callback and an
 *       anonymous profile read all set no session. A session appears only once a login
 *       succeeds.</li>
 *   <li>A successful login redirects to a <b>relative</b> {@code /}, like a failed one,
 *       never to an absolute URL built from the request's scheme and host.</li>
 *   <li>The provider's access token is not kept: the login hands it to
 *       {@link DiscardingAuthorizedClientRepository}, because the app never calls a
 *       provider API after sign-in.</li>
 *   <li>The readable {@code XSRF-TOKEN} cookie is {@code SameSite=Strict}, and
 *       {@code Secure} whenever the session cookie is.</li>
 * </ul>
 *
 * <p><b>Still open before the flag is enabled</b> (not part of this slice):
 * no test drives a WebSocket handshake or an {@code Origin} rejection with the flag on.
 */
@Configuration
public class ProfileSecurityConfig {

    private static final Logger log = LoggerFactory.getLogger(ProfileSecurityConfig.class);

    /** The only paths that require a session; everything else permits anonymous use. */
    static final String PROFILE_PATHS = "/api/profile/**";

    /** Sign-out (step 3b-1): a state-changing POST that must carry a token like a profile write. */
    static final String LOGOUT_PATH = "/api/auth/logout";

    /**
     * The single source of truth for "requires a session": the set the authorize rule
     * protects, and the set its tests read back, so the CSRF rule cannot silently drift
     * from it. Adding a path here adds it to both rules.
     */
    static final List<String> AUTHENTICATED_PATHS = List.of(PROFILE_PATHS);

    /**
     * The paths CSRF guards a state-changing request on: exactly the authorize set, plus
     * the sign-out POST (step 3b-1). Nothing else is ever token-checked, so CSRF on cannot
     * 403 an endpoint that works today (notably {@code POST /api/health}, which keeps its
     * 405 rather than becoming a 403).
     */
    static final List<String> CSRF_PROTECTED_PATHS = List.of(PROFILE_PATHS, LOGOUT_PATH);

    /**
     * The URL Spring Security is told the login page lives at. There is no server-rendered
     * login page (design §5: account enumeration) — {@code /} is the SPA, which offers
     * sign-in itself — and naming any URL here stops {@code oauth2Login} from installing
     * its generated {@code GET /login} page. Unauthenticated API calls are the plain 401
     * below, never a redirect.
     */
    static final String LOGIN_PAGE = "/";

    /** What a browser gets when a login ends in it that another browser started (frontend/sign-in-elsewhere.html). */
    private static final String STARTED_ELSEWHERE_PAGE = "/sign-in-elsewhere";

    /** The methods a state-changing request can use; every other method is safe. */
    private static final Set<String> UNSAFE_METHODS = Set.of("POST", "PUT", "DELETE", "PATCH");

    /**
     * The CSRF rule's matcher: {@link #CSRF_PROTECTED_PATHS} matched with Spring Security's
     * {@link PathPatternRequestMatcher} — the <em>same</em> mechanism, on the <em>same</em>
     * patterns, the authorize rule's {@code requestMatchers} uses — ANDed with "the method is
     * unsafe".
     *
     * <p>{@code PathPatternRequestMatcher} reads the decoded path (what MVC routes on), where
     * the old code matched the raw {@code request.getRequestURI()}: a request whose URI spells
     * a protected path with an encoded letter matched neither pattern, so the CSRF check was
     * skipped while authentication still applied. Matching the decoded path closes that gap and
     * keeps the two rules from drifting, because both are now built from the same constants.
     * Built once; the matcher is immutable and thread-safe.
     */
    private static final RequestMatcher CSRF_PROTECTED_WRITE = csrfProtectedWriteMatcher();

    /** {@link #AUTHENTICATED_PATHS} as a matcher: where a stored session is looked up. */
    private static final RequestMatcher SIGNED_IN_PATHS = anyOf(AUTHENTICATED_PATHS);

    private static RequestMatcher csrfProtectedWriteMatcher() {
        return new AndRequestMatcher(anyOf(CSRF_PROTECTED_PATHS), ProfileSecurityConfig::isUnsafeMethod);
    }

    private static RequestMatcher anyOf(List<String> patterns) {
        PathPatternRequestMatcher.Builder paths = PathPatternRequestMatcher.withDefaults();
        return new OrRequestMatcher(patterns.stream().map(paths::matcher).toList());
    }

    private static boolean isUnsafeMethod(HttpServletRequest request) {
        return UNSAFE_METHODS.contains(request.getMethod());
    }

    /**
     * True only for a state-changing request the feature owns: a profile write, or
     * {@code POST /api/auth/logout}. A safe method is never token-checked (so a
     * {@code GET /api/profile} still reads), and no other path is touched, so CSRF
     * on cannot 403 an endpoint that works today (notably {@code POST /api/health},
     * which must keep its 405 rather than become a 403). The verdict comes from
     * {@link #CSRF_PROTECTED_WRITE}, the very matcher the chain is configured with, so a
     * test of this method and the runtime rule cannot disagree.
     */
    static boolean isCsrfProtectedWrite(HttpServletRequest request) {
        return CSRF_PROTECTED_WRITE.matches(request);
    }

    @Bean
    @ConditionalOnProperty(prefix = "flighttracker.profile", name = "enabled", havingValue = "true")
    SecurityFilterChain profileSecurityFilterChain(
            HttpSecurity http,
            ObjectProvider<ClientRegistrationRepository> registrations,
            ObjectProvider<OAuth2UserService<OAuth2UserRequest, OAuth2User>> oauth2UserService,
            ProfileSessions sessions,
            ProfileResolver profiles,
            SessionCookie sessionCookie,
            ObjectProvider<ClientIpResolver> clientIpResolver)
            throws Exception {
        http
                // One owner for the response headers: the app's own SecurityHeadersFilter.
                // Spring Security's header writer would otherwise add its defaults on top
                // of that (Cache-Control, Pragma, Expires, X-XSS-Protection, and a second
                // X-Frame-Options), so the chain leaves every header to the app filter.
                .headers(AbstractHttpConfigurer::disable)
                // CSRF on, but SCOPED to the profile write API. A blanket CSRF config
                // silently changes every other anonymous POST: the blackbox suite caught
                // `POST /api/health` flipping from 405 (method not allowed) to 403, which
                // is a client-visible behaviour change for a route the feature does not
                // own. The matcher below therefore requires a token only for a state-
                // changing request under /api/profile, so /api/agents/** and every other
                // existing route behave exactly as before. `.spa()` is Spring Security 7's
                // built-in SPA handler (readable XSRF-TOKEN cookie the frontend echoes).
                // .spa() installs its own plain cookie repository, so the hardened one
                // must be set after it.
                .csrf(csrf -> csrf
                        .spa()
                        .csrfTokenRepository(csrfCookie(sessionCookie.secure()))
                        .requireCsrfProtectionMatcher(CSRF_PROTECTED_WRITE))
                .authorizeHttpRequests(auth -> auth
                        .requestMatchers(AUTHENTICATED_PATHS.toArray(String[]::new)).authenticated()
                        .anyRequest().permitAll())
                // No request cache (section9-hq #404): saving the 401's request would need a
                // session, and a request that only reads /api/profile must not get one.
                .requestCache(AbstractHttpConfigurer::disable)
                // Sign-ins are rows in profile_session (section9-hq #577), written only when a
                // login succeeds; Spring Security never creates or reads a container session,
                // so neither a map-only visit nor a bare /oauth2/authorization/* start sets one.
                .securityContext(context -> context.securityContextRepository(
                        new StoredSessionContextRepository(sessions, sessionCookie, SIGNED_IN_PATHS)))
                .sessionManagement(session -> session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                // No login page and no redirect for the API: an anonymous profile read is a
                // plain 401 (design §5, account enumeration).
                .exceptionHandling(entry -> entry.authenticationEntryPoint(new HttpStatusEntryPoint(HttpStatus.UNAUTHORIZED)))
                // Sign-out is the app's own POST /api/auth/logout (AuthController); Spring
                // Security's LogoutFilter and its generated GET /logout page stay off, so no
                // extra unauthenticated route appears.
                .logout(AbstractHttpConfigurer::disable);
        // A provider is "off" when no registration exists for it (design §4/§7): with no
        // client-id and secret supplied there is no ClientRegistrationRepository bean, so
        // the login filter is simply not installed — no sign-in offered, not a broken app.
        ClientRegistrationRepository providers = registrations.getIfAvailable();
        if (providers != null) {
            OAuth2UserService<OAuth2UserRequest, OAuth2User> idOnly = oauth2UserService.getIfAvailable();
            // The pending authorization request lives here, not in a session (section9-hq
            // #404): the redirect and the callback that returns read the same instance. A
            // nonce cookie binds each pending request to the browser that started it. A test
            // context may supply no resolver; then a client is its peer address.
            ClientIpResolver clients = clientIpResolver.getIfAvailable(() -> new ClientIpResolver(""));
            BoundedAuthorizationRequestRepository authorizationRequests =
                    new BoundedAuthorizationRequestRepository(sessionCookie.secure(),
                            request -> ClientIpResolver.rateLimitKey(clients.resolve(request)));
            http.oauth2Login(oauth2 -> {
                oauth2.loginPage(LOGIN_PAGE)
                        .authorizationEndpoint(endpoint ->
                                endpoint.authorizationRequestRepository(authorizationRequests)
                                        .authorizationRequestResolver(knownProvidersOnly(providers)))
                        .tokenEndpoint(token ->
                                token.accessTokenResponseClient(SignInProviderCalls.tokenClient()))
                        .authorizedClientRepository(new DiscardingAuthorizedClientRepository())
                        .successHandler(startSession(sessions, profiles, sessionCookie))
                        .failureHandler(loginFailureRedirect(authorizationRequests));
                // GitHub is plain OAuth2 and its /user returns a login, a name, an avatar
                // and an email even at no scope; keep only the account id (design §1.5).
                // Google is OIDC and reads its id_token, so this never runs for it. A test
                // context may supply no user service.
                if (idOnly != null) {
                    oauth2.userInfoEndpoint(userInfo -> userInfo.userService(idOnly));
                }
            });
        }
        return http.build();
    }

    /**
     * Starts a login only for a provider that is set up. For any other name the request goes
     * on through the chain and is answered like every other unknown path.
     */
    private static OAuth2AuthorizationRequestResolver knownProvidersOnly(ClientRegistrationRepository providers) {
        DefaultOAuth2AuthorizationRequestResolver resolver = new DefaultOAuth2AuthorizationRequestResolver(providers);
        RequestMatcher start = PathPatternRequestMatcher.withDefaults()
                .matcher(OAuth2AuthorizationRequestRedirectFilter.DEFAULT_AUTHORIZATION_REQUEST_BASE_URI + "/{provider}");
        return new OAuth2AuthorizationRequestResolver() {
            @Override
            public OAuth2AuthorizationRequest resolve(HttpServletRequest request) {
                String provider = start.matcher(request).getVariables().get("provider");
                return known(provider) ? resolver.resolve(request) : null;
            }

            @Override
            public OAuth2AuthorizationRequest resolve(HttpServletRequest request, String provider) {
                return known(provider) ? resolver.resolve(request, provider) : null;
            }

            private boolean known(String provider) {
                return provider != null && !provider.isBlank() && providers.findByRegistrationId(provider) != null;
            }
        };
    }

    /**
     * The readable CSRF cookie the SPA echoes, {@code SameSite=Strict} (only the app's own
     * pages ever need to send it) and {@code Secure} whenever the session cookie is, so local
     * http dev and the http test harness keep working exactly as the session cookie does.
     */
    static CookieCsrfTokenRepository csrfCookie(boolean secure) {
        CookieCsrfTokenRepository tokens = CookieCsrfTokenRepository.withHttpOnlyFalse();
        tokens.setCookieCustomizer(cookie -> cookie.secure(secure).sameSite("Strict"));
        return tokens;
    }

    /**
     * A {@code 302} with the URL as given: a root-relative {@code Location} stays relative,
     * where the container would otherwise make it absolute from the request's own scheme and
     * host ({@code http} behind the tunnel).
     */
    private static RedirectStrategy relativeRedirect() {
        return (request, response, url) -> {
            response.setStatus(HttpStatus.FOUND.value());
            response.setHeader(org.springframework.http.HttpHeaders.LOCATION, url);
        };
    }

    /**
     * A completed login starts a stored session. Its id is always new, and whatever
     * session the browser came with is ended, so a planted cookie is never adopted
     * (session fixation). If the new session cannot be stored the browser keeps the one it
     * came with, and goes back to the SPA's sign-in error like any other failed login.
     */
    private static AuthenticationSuccessHandler startSession(
            ProfileSessions sessions, ProfileResolver profiles, SessionCookie cookie) {
        AuthenticationSuccessHandler toTheMap = loginSuccessRedirect();
        return (request, response, login) -> {
            String token;
            try {
                token = sessions.replace(cookie.read(request), profiles.resolve(login));
            } catch (DataAccessException | TransactionException e) {
                log.warn("sign-in: could not store the session", e);
                relativeRedirect().sendRedirect(request, response, LOGIN_PAGE + "?error");
                return;
            }
            cookie.write(response, token, ProfileSessions.ABSOLUTE_LIMIT);
            toTheMap.onAuthenticationSuccess(request, response, login);
        };
    }

    /**
     * A completed login always lands on the SPA at a relative {@code /}: there is no saved
     * request to return to (the request cache is off) and no {@code continue} parameter is
     * honoured, so the only redirect target is the map itself.
     */
    private static SimpleUrlAuthenticationSuccessHandler loginSuccessRedirect() {
        SimpleUrlAuthenticationSuccessHandler success = new SimpleUrlAuthenticationSuccessHandler(LOGIN_PAGE);
        success.setAlwaysUseDefaultTargetUrl(true);
        success.setRedirectStrategy(relativeRedirect());
        return success;
    }

    /**
     * A failed login (a callback with no {@code state}, a provider that refused the code)
     * sends the browser back to the SPA's sign-in with {@code ?error}, as a <b>relative</b>
     * {@code Location}. The default handler redirects to the absolute
     * {@code http://<Host>/?error}, which leaks the internal host/port in a header the browser
     * then follows; a root-relative {@code /?error} is all the SPA needs. The status is a plain
     * {@code 302}, the same the default strategy writes.
     *
     * <p>A login that ends in a browser that did not start it signs nobody in either. That
     * browser gets a page that says so, because trying again there would not help.
     */
    private static AuthenticationFailureHandler loginFailureRedirect(BoundedAuthorizationRequestRepository pending) {
        SimpleUrlAuthenticationFailureHandler failure = failureRedirect(LOGIN_PAGE + "?error");
        SimpleUrlAuthenticationFailureHandler elsewhere = failureRedirect(STARTED_ELSEWHERE_PAGE);
        return (request, response, exception) ->
                (pending.startedElsewhere(request) ? elsewhere : failure)
                        .onAuthenticationFailure(request, response, exception);
    }

    private static SimpleUrlAuthenticationFailureHandler failureRedirect(String location) {
        SimpleUrlAuthenticationFailureHandler failure = new SimpleUrlAuthenticationFailureHandler(location);
        failure.setRedirectStrategy(relativeRedirect());
        // A failed login must not stash its exception in a fresh session (section9-hq
        // #404): with the request cache off, that would be the last way an anonymous
        // request creates one, and nothing reads it back — there is no server-rendered
        // login page (the SPA shows its own error from the ?error it is sent to).
        failure.setAllowSessionCreation(false);
        return failure;
    }

    /** The session cookie, from the container's own cookie settings. */
    @Bean
    @ConditionalOnProperty(prefix = "flighttracker.profile", name = "enabled", havingValue = "true")
    SessionCookie sessionCookie(
            @Value("${server.servlet.session.cookie.name:FT_SESSION}") String name,
            @Value("${server.servlet.session.cookie.secure:true}") boolean secure,
            @Value("${server.servlet.session.cookie.same-site:lax}") SameSite sameSite) {
        return SessionCookie.named(name, secure, sameSite);
    }

    /**
     * The request-body cap for the feature's own writes (finding M4, section9-hq #403):
     * a profile write or the sign-out POST may not carry more than
     * {@link ProfileWriteBodyLimitFilter#MAX_BODY_BYTES}. Ordered ahead of the security
     * chain, so an oversized body is answered {@code 413} before the firewall or the CSRF
     * check sees it, and installed only with the flag on — the flag-off path has no such
     * route and stays untouched.
     */
    @Bean
    @ConditionalOnProperty(prefix = "flighttracker.profile", name = "enabled", havingValue = "true")
    FilterRegistrationBean<ProfileWriteBodyLimitFilter> profileWriteBodyLimitFilter() {
        FilterRegistrationBean<ProfileWriteBodyLimitFilter> registration =
                new FilterRegistrationBean<>(new ProfileWriteBodyLimitFilter());
        registration.addUrlPatterns("/*");
        registration.setOrder(-105);
        return registration;
    }

    /** Caps the callbacks in progress; after the body cap, ahead of the security chain. */
    @Bean
    @ConditionalOnProperty(prefix = "flighttracker.profile", name = "enabled", havingValue = "true")
    FilterRegistrationBean<SignInCallbackLimitFilter> signInCallbackLimitFilter() {
        FilterRegistrationBean<SignInCallbackLimitFilter> registration =
                new FilterRegistrationBean<>(new SignInCallbackLimitFilter());
        registration.addUrlPatterns("/login/oauth2/code/*");
        registration.setOrder(-104);
        return registration;
    }

    /** {@code oauth2Login} takes this one from the context; it has no setting for it. */
    @Bean
    @ConditionalOnProperty(prefix = "flighttracker.profile", name = "enabled", havingValue = "true")
    JwtDecoderFactory<ClientRegistration> idTokenDecoderFactory() {
        return SignInProviderCalls.idTokenDecoders();
    }

    @Bean
    @ConditionalOnProperty(prefix = "flighttracker.profile", name = "enabled", havingValue = "false", matchIfMissing = true)
    SecurityFilterChain anonymousSecurityFilterChain(HttpSecurity http) throws Exception {
        http
                .csrf(AbstractHttpConfigurer::disable)
                // The app's own SecurityHeadersFilter owns every response header; Spring
                // Security must not add a second set on the off path.
                .headers(AbstractHttpConfigurer::disable)
                .requestCache(AbstractHttpConfigurer::disable)
                .logout(AbstractHttpConfigurer::disable)
                .sessionManagement(session -> session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .authorizeHttpRequests(auth -> auth.anyRequest().permitAll());
        return http.build();
    }

    /**
     * With the flag off the app must be byte-identical to the pre-Spring-Security
     * build. The one thing a bare chain still does to a request is front it with a
     * firewall, and the default
     * {@link org.springframework.security.web.firewall.StrictHttpFirewall} rejects
     * {@code //}, {@code ;}, {@code %2e}/{@code %25}, backslashes and control
     * characters with a {@code 400} that carries none of the app's headers, where
     * Tomcat/MVC used to answer them itself ({@code 404}, or {@code 200} for a path
     * parameter). That would be a real change to the production default, so with the
     * flag off we install {@link DefaultHttpFirewall} — the firewall Spring Security
     * shipped before Strict: it sanitizes rather than rejects, and it is still at
     * least as strict as the container on its own, which is all that fronted these
     * paths before this slice. The flag-on chain keeps Strict.
     *
     * <p>This is why the off path also needs a chain at all: Spring Boot only skips
     * its own deny-all default chain when one {@code SecurityFilterChain} bean
     * exists, so removing the chain would lock the app rather than free it.
     */
    @Bean
    @ConditionalOnProperty(prefix = "flighttracker.profile", name = "enabled", havingValue = "false", matchIfMissing = true)
    WebSecurityCustomizer flagOffLeavesRequestsToTheContainer() {
        return web -> web.httpFirewall(new DefaultHttpFirewall());
    }
}
