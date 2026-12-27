// End-of-course tests people share from the app (SharedCourseTest in the
// app's src/shared/market.ts): just the questions, never anyone's goes or
// scores. A test written for particular weeks rides inside those weeks'
// .studyweek files (week.json's courseTests); a test on the whole course is
// kept with the marketplace course (PUT /api/courses/:id/tests), one file per
// test in tests/, with its summary in the database.
//
// Cram papers (kind "cram") and worksheets (kind "worksheet": written questions
// with mark points, done on paper) go the same way. Worksheets are listed
// apart from tests ("worksheets", not "tests" / "courseTests"): versions of the
// app from before them would offer them as tests, and couldn't open them.

import { createHash } from "node:crypto";

// End-of-course tests, cram papers (timed past papers, kind "cram") and worksheets together, per person per course.
export const MAX_TESTS = 100;
const MAX_QUESTIONS = 200;
const MAX_WEEKS = 60;
const KINDS = new Set(["mcq", "explain"]);

const text = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");

const isText = (v) => typeof v === "string" && Boolean(v.trim());
/** A worksheet's question: what it asks, a worked answer, and a mark point for each mark. */
const isWorksheetQuestion = (q) => Boolean(q && typeof q === "object" && isText(q.q) && typeof q.answer === "string" && Array.isArray(q.points) && q.points.length && q.points.length <= 50 && q.points.every(isText));
export const isWorksheet = (t) => t?.kind === "worksheet";

/** One test as sent, or null when it isn't one (left out, rather than refusing what it came with). */
export function cleanTest(t) {
  if (!t || typeof t !== "object") return null;
  if (typeof t.id !== "string" || !t.id.trim() || t.id.length > 100) return null;
  if (typeof t.name !== "string" || !t.name.trim() || t.name.length > 120) return null;
  if (!Array.isArray(t.questions) || !t.questions.length || t.questions.length > MAX_QUESTIONS) return null;
  if (!t.questions.every(isWorksheet(t) ? isWorksheetQuestion : (q) => q && typeof q === "object" && KINDS.has(q.type) && typeof q.q === "string")) return null;
  if (t.weeks !== undefined && t.weeks !== null && (!Array.isArray(t.weeks) || t.weeks.length > MAX_WEEKS || !t.weeks.every((w) => typeof w === "string" && w.length <= 200))) return null;
  return t;
}

/** The tests in a list that are tests, at most MAX_TESTS, each id once (the last copy wins). */
export function cleanTests(list) {
  if (!Array.isArray(list)) return [];
  const byId = new Map();
  for (const t of list) {
    const ok = cleanTest(t);
    if (ok) byId.set(ok.id, ok);
  }
  return [...byId.values()].slice(0, MAX_TESTS);
}

/** A cram paper's sitting in minutes, or null when it doesn't say. */
function cramMinutes(t) {
  const m = Math.round(Number(t.cram?.minutes));
  return Number.isFinite(m) && m > 0 ? Math.min(600, m) : null;
}

/** What the marketplace lists about a test: no questions. */
export function testSummary(t) {
  const setup = t.setup && typeof t.setup === "object" ? t.setup : {};
  const written = typeof t.written_at === "string" && !Number.isNaN(Date.parse(t.written_at)) ? new Date(t.written_at).toISOString() : null;
  return {
    id: t.id,
    name: t.name.replace(/\s+/g, " ").trim(),
    mcq: t.questions.filter((q) => q.type === "mcq").length,
    essay: isWorksheet(t) ? t.questions.length : t.questions.filter((q) => q.type === "explain").length,
    difficulty: text(setup.difficulty, 40) || null,
    weeks: Array.isArray(t.weeks) && t.weeks.length ? t.weeks.map((w) => w.replace(/\s+/g, " ").trim()) : null,
    writtenAt: written ?? new Date(0).toISOString(),
    // A cram paper goes into the course's cram papers in the app, with how long its sitting is.
    ...(t.kind === "cram" ? { kind: "cram", minutes: cramMinutes(t) } : {}),
    // A worksheet says how many marks it's out of.
    ...(isWorksheet(t) ? { kind: "worksheet", marks: t.questions.reduce((n, q) => n + q.points.length, 0) } : {}),
  };
}

/** The marketplace's id for someone's test on a course (two people's tests can share the app's id). */
export const testKey = (courseId, owner, id) => createHash("sha256").update(`${courseId}\0${owner}\0${id}`).digest("hex").slice(0, 16);
