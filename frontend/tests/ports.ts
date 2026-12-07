// The ports Playwright's servers listen on (playwright.config.ts) and the
// specs that address them directly. PW_PORT moves both, so several checkouts
// on one machine don't silently test each other's server: the dev server
// goes to PW_PORT and the production preview to PW_PORT + 1. Unset (CI),
// they stay on 5174 and 4173.
const custom = process.env.PW_PORT;
export const DEV_PORT = custom ? Number(custom) : 5174;
export const PREVIEW_PORT = custom ? DEV_PORT + 1 : 4173;
export const DEV_URL = `http://localhost:${DEV_PORT}`;
export const PREVIEW_URL = `http://localhost:${PREVIEW_PORT}`;
