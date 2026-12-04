// The terms of use (public/terms.html). Bump TERMS_VERSION when they change in a way
// people should accept again: until they do, their account only reaches the routes in
// TERMS_FREE (on the site and from the app alike), and everything else answers 403 with
// `terms` in the body, so the app can show them.

export const TERMS_VERSION = "2026-12-04";

/** Everyone, admins too. */
export const needsTerms = (user) => user.termsAccepted?.version !== TERMS_VERSION;

/** What works before accepting: reading and accepting them, who you are (on the site and in the app, so connecting works and the app can ask), leaving, your password and keys. */
const TERMS_FREE = new Set(["GET /api/me", "GET /api/app/me", "GET /api/terms", "POST /api/terms", "POST /api/logout", "POST /api/password", "GET /api/keys", "POST /api/keys"]);
export const termsFree = (method, p) => TERMS_FREE.has(`${method} ${p}`) || (method === "DELETE" && /^\/api\/keys\/[0-9a-f]{16}$/.test(p));
