// The terms of use (public/terms.html), off until an admin turns them on (Admin →
// Settings, `requireTerms`). Then everyone, admins too, accepts the current
// TERMS_VERSION before their account does anything else: on the site they're sent
// to /terms, and the app's calls answer 403 with `terms` in the body, so the app
// shows them (studywise-courses: components/TermsGate.tsx). Bump TERMS_VERSION when
// the terms change in a way people should accept again.

export const TERMS_VERSION = "2026-12-04";

/** Whether the terms are switched on (the server's settings). */
export const termsRequired = (data) => data.settings?.requireTerms === true;

/** `user` comes from authenticate(), which notes whether the terms are on (`termsRequired`). */
export const needsTerms = (user) => Boolean(user.termsRequired) && user.termsAccepted?.version !== TERMS_VERSION;

/** What works before accepting: reading and accepting them, who you are (on the site and in the app, so connecting works and the app can ask), leaving, your password and keys. */
const TERMS_FREE = new Set(["GET /api/me", "GET /api/app/me", "GET /api/terms", "POST /api/terms", "POST /api/logout", "POST /api/password", "GET /api/keys", "POST /api/keys"]);
export const termsFree = (method, p) => TERMS_FREE.has(`${method} ${p}`) || (method === "DELETE" && /^\/api\/keys\/[0-9a-f]{16}$/.test(p));
