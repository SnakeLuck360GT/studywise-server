// The Studywise course marketplace: the site's pages (public/) and its API
// (/api/*). Run it behind a proxy that does HTTPS (Caddy on a server, or
// anything you like in front of the Docker image).
//
// People sign up on the site and make API keys on their account page. The
// app sends a key with every request: to browse courses, publish a week, add
// someone's week, and ask whether a week it's about to plan has already been
// made from the same slides.

import { createReadStream } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  HttpError, KEY_PREFIX, generatePassword, hashPassword, hashToken, loginBlocked, newApiKey, newId, newToken,
  parseCookies, recordLoginFailure, validPassword, validUsername, verifyPassword,
} from "./lib/auth.js";
import { config } from "./lib/config.js";
import { TERMS_VERSION, needsTerms, termsFree, termsRequired } from "./lib/terms.js";
import { openDb } from "./lib/db.js";
import { FINGERPRINT_VERSION, MAX_HANDOUT, checkSourceFile, inspectWeek, keepHandouts, sameTopic, signatureOf, similarity, weekCourseTestsOf, walkthroughTextOf, weekTestOf, weekWalkthroughOf, withHandout, withWalkthrough } from "./lib/studyweek.js";
import { MAX_TESTS, cleanTests, isWorksheet, testKey, testSummary as courseTestSummary } from "./lib/courseTests.js";
import { betterName, courseKey, likelySameCourse, sameCourse, weekNumber } from "./lib/courses.js";
import { openCloud } from "./lib/cloud.js";
import { MAX_DROP_FILE, openDrops } from "./lib/drops.js";
import { REPORT_REASONS, openEvents } from "./lib/events.js";
import { WEEKS_PER_MODULE, checkWeekNumber, findRequest, listRequests, noContent, noContentOf, requestCourse, requestState, requestView, takeRequest, taskFor, taskView, unwrittenOf } from "./lib/requests.js";

const db = openDb(config.dbFile);
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
// Below this share of the same material, a match is just the same subject.
const SIMILAR_AT = 0.35;
const MAX_MATCHES = 5;
// A week this much the same as one already published goes in that week's
// course, even when the names don't match ("AI" and "Introduction to AI").
const SAME_COURSE_AT = 0.7;
// A wrong username takes as long as a wrong password.
const DUMMY_HASH = await hashPassword(newToken());

const SECURE = Boolean(config.publicUrl?.startsWith("https://"));
const COOKIE = SECURE ? "__Host-session" : "session";

await mkdir(config.weeksDir, { recursive: true });
await mkdir(config.requestsDir, { recursive: true });
await mkdir(config.avatarsDir, { recursive: true });
await mkdir(config.bannersDir, { recursive: true });
await mkdir(config.testsDir, { recursive: true });
const cloud = openCloud(config.cloudDir);
const drops = await openDrops(config.dropsDir, config.printsDir, config.awayMs);
const events = openEvents(config.dataDir);
const quotaOf = (u) => (typeof u?.cloudQuota === "number" ? u.cloudQuota : config.cloudQuotaBytes);

// Helpers

function send(res, status, body, type, headers = {}) {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", ...headers });
  res.end(body);
}

const json = (res, status, data, headers) => send(res, status, JSON.stringify(data), "application/json", headers);

function clientIp(req) {
  return (config.trustProxy && req.headers["x-forwarded-for"]?.split(",")[0].trim()) || req.socket.remoteAddress;
}

// JSON bodies only: browsers can't send them cross-site without CORS, which
// is one of the layers that stops other sites acting for a logged-in person.
async function readJson(req, limit = 16 * 1024) {
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new HttpError(415, "Expected JSON");
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limit) throw new HttpError(413, "Request too large");
  }
  try {
    return JSON.parse(body || "{}");
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
}

async function readBody(req, limit, what = "Weeks") {
  const declared = Number(req.headers["content-length"] || 0);
  if (declared > limit) throw new HttpError(413, `${what} can be at most ${Math.round(limit / 1e6)} MB`);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, `${what} can be at most ${Math.round(limit / 1e6)} MB`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function sessionCookie(token, maxAgeMs) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${SECURE ? "; Secure" : ""}`;
}

const weekFile = (id) => path.join(config.weeksDir, `${id}.studyweek`);
const testFile = (key) => path.join(config.testsDir, `${key}.json`);
const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim().toLowerCase();

// Profile leaderboards

/** The ISO week (UTC, starting Monday) a time is in, like 2026-W49. The app names weeks the same way. */
function weekKey(d) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const year = t.getUTCFullYear();
  const week = Math.ceil(((t.getTime() - Date.UTC(year, 0, 1)) / DAY_MS + 1) / 7);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

const RARITIES = ["common", "rare", "epic", "legendary", "mythical"];

// Profile pictures: a file per account (usernames are already safe file names), only real pictures.
const avatarFile = (name) => path.join(config.avatarsDir, name);
const bannerFile = (name) => path.join(config.bannersDir, name);

/** What kind of picture these bytes are (by their first bytes, not what the sender says), or null. */
function imageType(b) {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

/** What the app reports for the leaderboards, checked. */
function cleanProfile(body) {
  const int = (v, max, what) => {
    const x = Number(v);
    if (!Number.isInteger(x) || x < 0 || x > max) throw new HttpError(400, `${what} isn't a sensible number`);
    return x;
  };
  const id = (v, fallback) => (typeof v === "string" && /^[a-z]{1,30}$/.test(v) ? v : fallback);
  const avatar = typeof body.avatar === "string" && /^(pet:)?[a-z]{1,30}$/.test(body.avatar) ? body.avatar : "owl";
  const pet = body.pet && typeof body.pet === "object" && /^[a-z]{1,30}$/.test(body.pet.species) && RARITIES.includes(body.pet.rarity) ? { species: body.pet.species, rarity: body.pet.rarity } : null;
  const weeks = {};
  for (const [k, v] of Object.entries(body.weeks && typeof body.weeks === "object" ? body.weeks : {}).slice(0, 4)) {
    if (/^\d{4}-W\d{2}$/.test(k)) weeks[k] = int(v, 1_000_000, "This week's experience");
  }
  return {
    profile: {
      visible: body.visible !== false,
      xp: int(body.xp, 100_000_000, "Experience"),
      level: Math.max(1, int(body.level, 10_000, "Level")),
      avatar,
      banner: id(body.banner, "plain"),
      nameStyle: id(body.nameStyle, "plain"),
      pet,
      ...(body.stats && typeof body.stats === "object" ? { stats: cleanStats(body.stats, int) } : {}),
    },
    weeks,
  };
}

/** The summary of someone's studying that others see on their profile: counts, achievements, pets found, the last 12 weeks. */
function cleanStats(b, int) {
  const n = (k, max = 10_000_000) => (b[k] === undefined ? 0 : int(b[k], max, k));
  const list = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);
  return {
    topics: n("topics"),
    weeks: n("weeks"),
    decks: n("decks"),
    reviews: n("reviews"),
    bestStreak: n("bestStreak", 100_000),
    weeklyWins: n("weeklyWins", 100_000),
    shares: n("shares"),
    downloads: n("downloads"),
    achievements: [...new Set(list(b.achievements, 200).filter((a) => typeof a === "string" && /^[a-z0-9_]{1,40}$/.test(a)))],
    pets: list(b.pets, 100)
      .filter((p) => p && typeof p === "object" && /^[a-z]{1,30}$/.test(p.species) && RARITIES.includes(p.rarity))
      .map((p) => ({ species: p.species, rarity: p.rarity, count: Math.max(1, Math.min(10_000, Math.floor(Number(p.count) || 1))) })),
    history: list(b.history, 12)
      .filter((h) => h && typeof h === "object" && /^\d{4}-W\d{2}$/.test(h.week))
      .map((h) => ({ week: h.week, start: typeof h.start === "string" && !Number.isNaN(Date.parse(h.start)) ? new Date(h.start).toISOString() : null, xp: int(h.xp, 1_000_000, "A week's experience"), reviews: int(h.reviews, 1_000_000, "A week's reviews") })),
  };
}

/** Whether `u` shows on the leaderboards, and so has a profile others can open (always to themselves). */
const onBoards = (u, me) => Boolean(u && (u.name === me.name || (u.profile?.visible !== false && !u.hideFromLeaderboard && !u.suspended)));

// Views: what the app and the account page see.

function weekView(w, me) {
  return {
    id: w.id,
    courseId: w.courseId,
    label: w.label,
    number: w.number,
    author: w.owner,
    // Everyone whose work is in it: one person, or several for a merged week.
    authors: authorsOfWeek(w),
    merged: Boolean(w.mergedFrom?.length),
    topics: w.topics,
    topicCount: w.topicCount,
    writtenCount: w.writtenCount,
    cardCount: w.cardCount,
    // Its end-of-week test ({ questions, difficulty }), which comes with the week when it's added.
    test: w.test ?? null,
    // Its coding walkthroughs ({ steps, language, topics }: the week's own, and how many topics have one), which come with the week.
    walkthrough: w.walkthrough ?? null,
    // End-of-course tests that come with it (written for this week, or a whole-course test riding in it).
    courseTests: (w.courseTests ?? []).filter((t) => !isWorksheet(t)).map((t) => ({ ...t, author: w.owner })),
    // Worksheets that come with it, listed apart (see lib/courseTests.js).
    worksheets: (w.courseTests ?? []).filter(isWorksheet).map((t) => ({ ...t, author: w.owner })),
    files: w.files,
    size: w.size,
    plannedWith: w.plannedWith,
    writtenWith: w.writtenWith,
    downloads: w.downloads,
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
    mine: Boolean(me && w.owner === me.name),
  };
}

// Courses belong to nobody: everyone's weeks for a course with the same name
// go in the same course. Weeks belong to whoever published them.
const courseWeeks = (data, c) =>
  data.weeks
    .filter((w) => w.courseId === c.id)
    .sort((a, b) => a.number - b.number || a.label.localeCompare(b.label, undefined, { numeric: true }) || a.owner.localeCompare(b.owner));

/** Whose work a week holds: whoever published it, or everyone whose copies were merged into it. */
const authorsOfWeek = (w) => (w.authors?.length ? w.authors : [w.owner]);

/** Everyone who has published a week of the course, most weeks first. */
function authorsOf(weeks) {
  const n = new Map();
  for (const w of weeks) for (const a of authorsOfWeek(w)) n.set(a, (n.get(a) ?? 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name);
}

function mergeModels(lists) {
  const m = new Map();
  for (const x of lists.flat()) {
    const k = `${x.provider}|${x.model}|${x.effort}`;
    m.set(k, { ...x, count: (m.get(k)?.count ?? 0) + x.count });
  }
  return [...m.values()].sort((a, b) => b.count - a.count);
}

function courseView(data, c, me) {
  const weeks = courseWeeks(data, c);
  return {
    id: c.id,
    name: c.name,
    module: c.module,
    level: c.level,
    authors: authorsOf(weeks),
    weekCount: weeks.length,
    topicCount: weeks.reduce((n, w) => n + w.topicCount, 0),
    cardCount: weeks.reduce((n, w) => n + w.cardCount, 0),
    models: mergeModels(weeks.map((w) => w.writtenWith)),
    downloads: weeks.reduce((n, w) => n + w.downloads, 0),
    updatedAt: c.updatedAt,
    // Week numbers an admin marked as having no content (no lectures), like reading week.
    noContent: noContentOf(c),
    // An admin wants a handout for every topic of it: they're given out as tasks.
    handouts: Boolean(c.handouts),
    // Whole-course tests kept with it.
    testCount: (data.courseTests ?? []).filter((t) => t.courseId === c.id && !isWorksheet(t)).length,
    // You've published a week of it.
    mine: Boolean(me && weeks.some((w) => w.owner === me.name)),
  };
}

function findWeek(data, id) {
  const w = data.weeks.find((x) => x.id === id);
  if (!w) throw new HttpError(404, "That week isn't on the marketplace any more");
  return w;
}

const canChange = (w, me) => w.owner === me.name || me.owner;

// A course with no weeks left goes too.
function dropEmptyCourses(data) {
  data.courses = data.courses.filter((c) => data.weeks.some((w) => w.courseId === c.id));
  // Their tests go with them (the files go in tidyTestFiles).
  data.courseTests = (data.courseTests ?? []).filter((t) => data.courses.some((c) => c.id === t.courseId));
}

/** Test files nothing lists any more (a course or account deleted, a test replaced). */
async function tidyTestFiles() {
  const known = new Set(((await db.read()).courseTests ?? []).map((t) => `${t.key}.json`));
  let count = 0;
  for (const f of await readdir(config.testsDir).catch(() => [])) {
    if (known.has(f)) continue;
    // One being saved right now (written before it's listed) stays.
    const st = await stat(path.join(config.testsDir, f)).catch(() => null);
    if (!st || Date.now() - st.mtimeMs < HOUR_MS) continue;
    await rm(path.join(config.testsDir, f), { force: true });
    count++;
  }
  return count;
}
const tidyTests = () => tidyTestFiles().catch((err) => console.error("Tidying test files failed:", err));

/** A whole-course test as the app lists it. */
const courseTestView = (t) => ({ id: t.key, name: t.name, author: t.owner, mcq: t.mcq, essay: t.essay, difficulty: t.difficulty, weeks: t.weeks ?? null, writtenAt: t.writtenAt, updatedAt: t.updatedAt, downloads: t.downloads ?? 0, ...(t.kind === "cram" ? { kind: "cram", minutes: t.minutes ?? null } : {}), ...(isWorksheet(t) ? { kind: "worksheet", marks: t.marks ?? 0 } : {}) });

// Who's asking: a session cookie (the site) or an API key (the app).

async function authenticate(req) {
  const auth = req.headers.authorization ?? "";
  if (auth.startsWith("Bearer ")) {
    const token = auth.slice(7).trim();
    if (!token.startsWith(KEY_PREFIX)) return null;
    const hash = hashToken(token);
    const data = await db.read();
    const key = data.keys.find((k) => k.hash === hash);
    const user = key && data.users.find((u) => u.name === key.user);
    if (!user) return null;
    // Last used, to the hour: enough to spot an old key, without a write per request.
    if (!key.lastUsed || Date.now() - Date.parse(key.lastUsed) > HOUR_MS) {
      await db.update((d) => {
        const k = d.keys.find((x) => x.id === key.id);
        if (k) k.lastUsed = new Date().toISOString();
      });
    }
    return { ...user, via: "key", termsRequired: termsRequired(data) };
  }
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return null;
  const hash = hashToken(token);
  const data = await db.read();
  const session = data.sessions.find((s) => s.hash === hash && s.expires > Date.now());
  const user = session && data.users.find((u) => u.name === session.user);
  return user ? { ...user, via: "session", sessionHash: hash, termsRequired: termsRequired(data) } : null;
}

/** Where the terms are, for the message that sends people to them. */
const termsUrl = (req) => `${config.publicUrl || `http://${req.headers.host ?? "localhost"}`}/terms`;

async function requireUser(req) {
  const me = await authenticate(req);
  if (!me) throw new HttpError(401, "Log in, or send an API key");
  if (me.suspended) throw new HttpError(403, "This account is suspended. Ask the site's admin if you think that's a mistake.");
  events.active(me.name);
  return me;
}

/** Who can sign up: anyone, people with an invite code, or nobody. */
const signupMode = (data) => data.settings?.signups ?? "open";

async function requireSession(req) {
  const me = await requireUser(req);
  if (me.via !== "session") throw new HttpError(403, "Do this on the site");
  return me;
}

// Accounts

async function signup(req, res) {
  const body = await readJson(req);
  const name = validUsername(body.name);
  const password = validPassword(body.password);
  const hash = await hashPassword(password);
  const ip = clientIp(req);
  const token = newToken();
  await db.update((data) => {
    data.signups = data.signups.filter((s) => s.at > Date.now() - DAY_MS);
    if (data.signups.filter((s) => s.ip === ip).length >= config.signupsPerDay) throw new HttpError(429, "Too many new accounts from here today. Try again tomorrow.");
    if (data.users.some((u) => u.name === name)) throw new HttpError(409, "That username is taken");
    const mode = signupMode(data);
    if (mode === "closed") throw new HttpError(403, "Sign-ups are closed on this site.");
    if (mode === "invite") {
      const code = String(body.invite ?? "").trim().toLowerCase();
      const inv = (data.invites ?? []).find((i) => i.code === code && !i.usedBy && (!i.expires || i.expires > new Date().toISOString()));
      if (!inv) throw new HttpError(403, code ? "That invite code doesn't work (it may have been used or expired)." : "You need an invite code to sign up here.");
      inv.usedBy = name;
      inv.usedAt = new Date().toISOString();
    }
    if (termsRequired(data) && body.acceptTerms !== true) throw new HttpError(400, "To make an account, accept the terms of use");
    data.signups.push({ ip, at: Date.now() });
    data.users.push({ name, hash, createdAt: new Date().toISOString(), ip, ...(body.acceptTerms === true ? { termsAccepted: { version: TERMS_VERSION, at: new Date().toISOString(), ip, via: "signup" } } : {}) });
    data.sessions.push({ hash: hashToken(token), user: name, expires: Date.now() + config.sessionMs });
  });
  events.log(name, "signup");
  json(res, 200, { user: { name } }, { "set-cookie": sessionCookie(token, config.sessionMs) });
}

async function login(req, res) {
  const ip = clientIp(req);
  if (loginBlocked(ip)) throw new HttpError(429, "Too many tries. Wait a few minutes.");
  const body = await readJson(req);
  const name = String(body.name ?? "").trim().toLowerCase();
  const data = await db.read();
  const user = data.users.find((u) => u.name === name);
  const ok = await verifyPassword(String(body.password ?? ""), user?.hash ?? DUMMY_HASH);
  if (!user || !ok) {
    recordLoginFailure(ip);
    throw new HttpError(401, "Wrong username or password");
  }
  if (user.suspended) throw new HttpError(403, "This account is suspended. Ask the site's admin if you think that's a mistake.");
  const token = newToken();
  await db.update((d) => {
    d.sessions = d.sessions.filter((s) => s.expires > Date.now());
    d.sessions.push({ hash: hashToken(token), user: user.name, expires: Date.now() + config.sessionMs });
    // For the admin page: when each person last logged in.
    const u = d.users.find((x) => x.name === user.name);
    if (u) u.lastLogin = new Date().toISOString();
  });
  events.log(user.name, "login");
  json(res, 200, { user: { name: user.name } }, { "set-cookie": sessionCookie(token, config.sessionMs) });
}

// Publishing

async function publishWeek(req, res, url, me) {
  if (!req.headers["content-type"]?.startsWith("application/zip")) throw new HttpError(415, "Send the week as application/zip");
  const replaceId = url.searchParams.get("replace");
  const since = Date.now() - DAY_MS;
  const before = await db.read();
  if (replaceId) {
    // Merged into another week since: the app merges its copy into that one (POST /api/weeks/merge) instead.
    const into = mergedTarget(before, replaceId);
    if (into) throw mergedError(into);
    const w = findWeek(before, replaceId);
    // A merged week holds several people's work: it only changes by merging more into it.
    if (w.mergedFrom?.length && authorsOfWeek(w).includes(me.name)) throw mergedError(w.id);
    if (w.owner !== me.name) throw new HttpError(404, "That week isn't on the marketplace any more");
  }
  if (before.weeks.filter((w) => w.owner === me.name && Date.parse(w.updatedAt) > since).length >= config.uploadsPerDay) {
    throw new HttpError(429, "That's a lot of weeks for one day. Try again tomorrow.");
  }

  let buf = await readBody(req, config.maxUploadBytes);
  let meta = await inspectWeek(buf);
  // Someone else wrote this week's coding walkthrough (asked for), and your copy doesn't have it: it stays.
  const prior = replaceId ? before.weeks.find((w) => w.id === replaceId) : before.weeks.find((w) => w.owner === me.name && w.walkthroughBy && norm(w.label) === norm(meta.label));
  let keptWalk = null;
  if (prior?.walkthroughBy && prior.walkthroughBy !== me.name && !meta.walkthrough?.steps) {
    const text = await walkthroughTextOf(await readFile(weekFile(prior.id)).catch(() => null));
    if (text) {
      buf = await withWalkthrough(buf, text);
      meta = await inspectWeek(buf);
      keptWalk = prior.walkthroughBy;
    }
  }
  // Handouts other people wrote for it on the marketplace stay with it.
  const last = replaceId ? prior : before.weeks.find((w) => w.owner === me.name && norm(w.label) === norm(meta.label) && w.courseId === findCourse(before, meta, null)?.id);
  if (last?.topics.some((t) => t.handout)) {
    const kept = await keepHandouts(buf, [await readFile(weekFile(last.id)).catch(() => null)]);
    if (kept !== buf) {
      buf = kept;
      meta = await inspectWeek(buf);
    }
  }
  const newWeekId = newId();
  const temp = path.join(config.weeksDir, `.${newWeekId}.tmp`);
  await writeFile(temp, buf);

  let saved;
  try {
    saved = await db.update(async (data) => {
      const now = new Date().toISOString();
      // The same course under any of its names, whoever started it, or a new one.
      let course = findCourse(data, meta, replaceId);
      const sameAgain = (w) => Boolean(w?.contentHash && w.contentHash === meta.contentHash && w.courseId === course?.id);
      if (!course) {
        course = { id: newId(), name: meta.course.name, module: "", level: "", createdAt: now };
        data.courses.push(course);
      }
      // "Software Engineering 1 (COMP23311)" over "Software Engineering 1".
      course.name = betterName(course.name, meta.course.name);
      // The first week to say a module or level sets it.
      course.module ||= meta.course.module;
      course.level ||= meta.course.level;

      // Replacing: the one asked for, or the same week of the same course published again.
      const existing = replaceId
        ? data.weeks.find((w) => w.id === replaceId && w.owner === me.name)
        : data.weeks.find((w) => w.owner === me.name && w.courseId === course.id && norm(w.label) === norm(meta.label));
      // Sent again with nothing changed: it keeps its version, so nobody who added it is sent an "update".
      const unchanged = sameAgain(existing);
      if (!unchanged) course.updatedAt = now;
      if (replaceId && !existing) throw new HttpError(404, "That week isn't on the marketplace any more");
      if (!existing) {
        // Your copy of this week was merged with other people's: add to that one rather than starting another copy.
        const merged = data.weeks.find((w) => w.mergedFrom?.length && w.courseId === course.id && norm(w.label) === norm(meta.label) && authorsOfWeek(w).includes(me.name));
        if (merged) throw mergedError(merged.id);
      }
      const week = existing ?? { id: newWeekId, owner: me.name, downloads: 0, createdAt: now };
      Object.assign(week, {
        courseId: course.id,
        label: meta.label,
        number: meta.number,
        topics: meta.topics,
        topicCount: meta.topicCount,
        writtenCount: meta.writtenCount,
        cardCount: meta.cardCount,
        test: meta.test ?? null,
        walkthrough: meta.walkthrough ?? null,
        walkthroughBy: meta.walkthrough?.steps ? (keptWalk ?? me.name) : null,
        courseTests: meta.courseTests,
        contentHash: meta.contentHash,
        files: meta.files,
        size: buf.length,
        hashes: meta.hashes,
        sig: meta.sig,
        fv: FINGERPRINT_VERSION,
        plannedWith: meta.plannedWith,
        writtenWith: meta.writtenWith,
        updatedAt: unchanged ? existing.updatedAt : now,
      });
      if (!existing) data.weeks.push(week);
      await rename(temp, weekFile(week.id));
      dropEmptyCourses(data);
      return weekView(week, me);
    });
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
  console.log(`${me.name} published ${saved.id} (${meta.course.name} · ${meta.label}, ${Math.round(buf.length / 1e5) / 10} MB)`);
  events.log(me.name, "publish", saved.id, { week: `${meta.course.name} · ${meta.label}`, bytes: buf.length, replaced: Boolean(replaceId) });
  json(res, 200, { week: saved });
  announceDone().catch((err) => console.error("Announcing done requests failed:", err));
}

// Whole-course end-of-course tests. The app sends all of yours for the course at
// once; they replace what you sent before ([] takes them all down).
const testPuts = new Map(); // user name → times of their recent PUTs

async function putCourseTests(req, res, me, courseId) {
  const since = Date.now() - DAY_MS;
  const recent = (testPuts.get(me.name) ?? []).filter((t) => t > since);
  if (recent.length >= config.uploadsPerDay * 5) throw new HttpError(429, "That's a lot of test updates for one day. Try again tomorrow.");
  const body = await readJson(req, config.maxTestsBytes);
  if (!Array.isArray(body.tests)) throw new HttpError(400, "Send { tests: [...] }");
  if (body.tests.length > MAX_TESTS) throw new HttpError(400, `A course can have at most ${MAX_TESTS} of your tests, cram papers and worksheets`);
  const tests = cleanTests(body.tests);
  const before = await db.read();
  // A message other than "Not found": the app reads that as this server not having the call.
  if (!before.courses.some((c) => c.id === courseId)) throw new HttpError(404, "That course isn't on the marketplace any more");
  if (!before.weeks.some((w) => w.courseId === courseId && authorsOfWeek(w).includes(me.name))) throw new HttpError(403, "Publish a week of this course first");
  testPuts.set(me.name, [...recent, Date.now()]);

  const now = new Date().toISOString();
  const rows = tests.map((t) => {
    const key = testKey(courseId, me.name, t.id);
    // Kept with the course: for the whole course, or for weeks the author hasn't published (it says which).
    const rest = t.kind === "cram" ? (({ weeks, ...x }) => x)(t) : t;
    return { key, body: rest, summary: courseTestSummary(rest) };
  });
  // Files first, then the list: a test listed always has its file.
  for (const r of rows) {
    const temp = `${testFile(r.key)}.${newId()}.tmp`;
    await writeFile(temp, JSON.stringify(r.body));
    await rename(temp, testFile(r.key));
  }
  const saved = await db.update((d) => {
    if (!d.courses.some((c) => c.id === courseId)) throw new HttpError(404, "That course isn't on the marketplace any more");
    d.courseTests ??= [];
    const old = new Map(d.courseTests.filter((t) => t.courseId === courseId && t.owner === me.name).map((t) => [t.key, t]));
    const next = rows.map((r) => {
      const was = old.get(r.key);
      return { key: r.key, courseId, owner: me.name, ...r.summary, createdAt: was?.createdAt ?? now, updatedAt: now, downloads: was?.downloads ?? 0 };
    });
    d.courseTests = [...d.courseTests.filter((t) => !(t.courseId === courseId && t.owner === me.name)), ...next];
    return next;
  });
  await tidyTests();
  const papers = saved.filter((t) => t.kind === "cram").length;
  const worksheets = saved.filter(isWorksheet).length;
  events.log(me.name, "tests", courseId, { course: before.courses.find((c) => c.id === courseId)?.name ?? "", tests: saved.length - papers - worksheets, papers, worksheets });
  json(res, 200, { tests: saved.map(courseTestView) });
}

// A coding walkthrough someone wrote for a published week that has none
// (anyone can add one: asked for with a "walk" request, or their own): put
// into the stored week, so it comes with the week and everyone who added it
// gets it as an update. One that's wrong can be reported like the week.

const MAX_WALKTHROUGH = 4 * 1024 * 1024;

async function addWalkthrough(req, res, me, id) {
  const body = await readJson(req, MAX_WALKTHROUGH + 1024);
  const text = typeof body.walkthrough === "string" ? body.walkthrough : "";
  if (!text) throw new HttpError(400, "Send the coding walkthrough");
  const before = await db.read();
  const w = findWeek(before, mergedTarget(before, id) ?? id);
  if (w.walkthrough?.steps) throw new HttpError(409, "That week has a coding walkthrough already");
  const old = await readFile(weekFile(w.id)).catch(() => null);
  if (!old) throw new HttpError(404, "That week's file is missing");
  const buf = await withWalkthrough(old, text);
  const meta = await inspectWeek(buf, { unwritten: true });
  if (!meta.walkthrough?.steps) throw new HttpError(400, "That coding walkthrough can't be used");
  const temp = path.join(config.weeksDir, `.${newId()}.tmp`);
  await writeFile(temp, buf);
  let saved;
  try {
    saved = await db.update(async (data) => {
      const week = findWeek(data, w.id);
      if (week.walkthrough?.steps) throw new HttpError(409, "Someone added a coding walkthrough to that week a moment ago");
      Object.assign(week, { walkthrough: meta.walkthrough, walkthroughBy: me.name, contentHash: meta.contentHash, size: buf.length, updatedAt: new Date().toISOString() });
      await rename(temp, weekFile(week.id));
      return weekView(week, me);
    });
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
  const course = before.courses.find((c) => c.id === w.courseId)?.name ?? "";
  events.log(me.name, "walkthrough", w.id, { week: `${course} · ${w.label}`, author: w.owner, steps: meta.walkthrough.steps });
  json(res, 200, { week: saved });
  announceDone().catch((err) => console.error("Announcing done requests failed:", err));
}

// A handout someone wrote for a topic of a published week that has none (a
// task, or their own), put into the stored week the same way.

async function addHandout(req, res, me, id) {
  const body = await readJson(req, MAX_HANDOUT + 4096);
  const title = String(body.topic ?? "");
  const before = await db.read();
  const w = findWeek(before, mergedTarget(before, id) ?? id);
  const free = (week) => {
    const t = week.topics.find((x) => sameTopic(x.title, title));
    if (!t) throw new HttpError(404, "That topic isn't in the week any more");
    if (t.handout) throw new HttpError(409, "That topic has a handout already");
  };
  free(w);
  const old = await readFile(weekFile(w.id)).catch(() => null);
  if (!old) throw new HttpError(404, "That week's file is missing");
  const buf = await withHandout(old, title, body.handout);
  const meta = await inspectWeek(buf, { unwritten: true });
  const temp = path.join(config.weeksDir, `.${newId()}.tmp`);
  await writeFile(temp, buf);
  let saved;
  try {
    saved = await db.update(async (data) => {
      const week = findWeek(data, w.id);
      free(week);
      // Someone changed the week while this was being put in: theirs stays, and the app sends this again.
      if (week.contentHash !== w.contentHash) throw new HttpError(503, "That week just changed. Try again.");
      const now = new Date().toISOString();
      Object.assign(week, { topics: meta.topics, contentHash: meta.contentHash, size: buf.length, updatedAt: now });
      const course = data.courses.find((c) => c.id === week.courseId);
      if (course) course.updatedAt = now;
      for (const r of data.requests ?? []) if (r.kind === "hand" && (mergedTarget(data, r.weekId) ?? r.weekId) === week.id && sameTopic(r.topic, title)) r.by = me.name;
      await rename(temp, weekFile(week.id));
      return weekView(week, me);
    });
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
  const course = before.courses.find((c) => c.id === w.courseId)?.name ?? "";
  events.log(me.name, "handout", w.id, { week: `${course} · ${w.label}`, author: w.owner, topic: title.slice(0, 200) });
  json(res, 200, { week: saved });
}

// Temporary uploads from a phone to a computer (lib/drops.js). No account: the
// link is the permission, so they're limited by address instead.

const dropsOpened = new Map(); // address → times of their recent ones

function countDrop(req) {
  const ip = clientIp(req);
  const since = Date.now() - DAY_MS;
  for (const [k, v] of dropsOpened) if (!v.some((t) => t > since)) dropsOpened.delete(k);
  const recent = (dropsOpened.get(ip) ?? []).filter((t) => t > since);
  if (recent.length >= config.dropsPerDay) throw new HttpError(429, "That's a lot of uploads for one day. Try again tomorrow.");
  dropsOpened.set(ip, [...recent, Date.now()]);
}

async function dropRoutes(req, res, p, m) {
  if (p === "/api/drops" && m === "POST") {
    const body = await readJson(req);
    countDrop(req);
    return json(res, 200, await drops.open(body.title));
  }
  // A printed handout's codes, one for each question.
  if (p === "/api/drops/prints" && m === "POST") {
    const body = await readJson(req);
    countDrop(req);
    return json(res, 200, await drops.openPrint(body.questions));
  }
  if (p === "/api/drops/prints/sent" && m === "POST") {
    const { prints } = await readJson(req);
    if (!Array.isArray(prints) || prints.length > 500) throw new HttpError(400, "Say which handouts are yours");
    return json(res, 200, await drops.sentPrints(prints.filter(Boolean)));
  }
  const printed = p.match(/^\/api\/drops\/prints\/([\w-]{22})(?:\/(\d{1,3}))?$/);
  if (printed) {
    const [, pid, q] = printed;
    if (q && m === "GET") return json(res, 200, await drops.viewPrint(pid, q));
    if (q && m === "POST") {
      await drops.viewPrint(pid, q);
      countDrop(req);
      return json(res, 200, await drops.startPrint(pid, q));
    }
    if (!q && m === "DELETE") {
      await drops.removePrint(pid, req.headers["x-drop-key"]);
      return json(res, 200, { ok: true });
    }
    throw new HttpError(404, "Not found");
  }
  const one = p.match(/^\/api\/drops\/([0-9a-f]{32})(?:\/(sheet|clear|files|send|next)(?:\/(\d{1,2}))?)?$/);
  if (!one) throw new HttpError(404, "Not found");
  const [, id, what, n] = one;
  const key = req.headers["x-drop-key"];
  if (!what && m === "GET") return json(res, 200, await drops.view(id));
  if (!what && m === "DELETE") {
    await drops.remove(id, key);
    return json(res, 200, { ok: true });
  }
  if (what === "sheet" && m === "PUT") {
    await drops.setSheet(id, key, await readBody(req, MAX_DROP_FILE, "Files"));
    return json(res, 200, { ok: true });
  }
  const FILE = { "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox" };
  if (what === "sheet" && m === "GET") {
    const s = await drops.sheet(id);
    // Not sandboxed: Safari's PDF viewer won't open in a sandboxed page.
    return send(res, 200, s.buf, "application/pdf", { "x-content-type-options": "nosniff", "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(`${s.title}.pdf`)}` });
  }
  if (what === "clear" && m === "POST") {
    await drops.clear(id);
    return json(res, 200, { ok: true });
  }
  if (what === "files" && !n && m === "POST") {
    // Not a type a form on another site can send.
    if (!req.headers["content-type"]?.startsWith("application/octet-stream")) throw new HttpError(415, "Send the file as application/octet-stream");
    return json(res, 200, await drops.add(id, await readBody(req, MAX_DROP_FILE, "Files")));
  }
  if (what === "next" && m === "POST") {
    const body = await readJson(req);
    await drops.next(id, key, body.title, body.collected === true);
    return json(res, 200, { ok: true });
  }
  if (what === "send" && m === "POST") {
    await drops.finish(id, (await readJson(req)).note);
    return json(res, 200, { ok: true });
  }
  if (what === "files" && !n && m === "GET") return json(res, 200, await drops.status(id, key));
  if (what === "files" && n && m === "GET") {
    const f = await drops.file(id, key, Number(n));
    return send(res, 200, f.buf, f.type, FILE);
  }
  throw new HttpError(404, "Not found");
}

// Merging: several copies of the same week (or more work into a merged week)
// become one week, for everyone. The app does the merging (it has the topics
// and knows what repeats); the server checks nothing was lost and swaps the
// copies for the merged week.

/** Where a merged-away week went (following merges of merges), if that week is still here. */
function mergedTarget(data, id) {
  let at = id;
  for (let i = 0; i < 50 && data.mergedInto?.[at]; i++) at = data.mergedInto[at];
  return at !== id && data.weeks.some((w) => w.id === at) ? at : null;
}

const mergedError = (into) => new HttpError(409, "This week has been merged with other people's copies of it. Your app adds yours to the merged week.", { mergedInto: into });

async function mergeWeeks(req, res, url, me) {
  if (!req.headers["content-type"]?.startsWith("application/zip")) throw new HttpError(415, "Send the merged week as application/zip");
  const ids = [...new Set(String(url.searchParams.get("ids") ?? "").split(",").map((s) => s.trim()).filter(Boolean))];
  if (!ids.length || ids.length > 30 || ids.some((id) => !/^[0-9a-f]{16}$/.test(id))) throw new HttpError(400, "Say which weeks the merge replaces");
  const since = Date.now() - DAY_MS;
  const before = await db.read();
  if (before.weeks.filter((w) => w.owner === me.name && Date.parse(w.updatedAt) > since).length >= config.uploadsPerDay) {
    throw new HttpError(429, "That's a lot of weeks for one day. Try again tomorrow.");
  }

  let buf = await readBody(req, config.maxUploadBytes);
  let meta = await inspectWeek(buf);
  const withThem = before.weeks.filter((w) => ids.includes(w.id) && w.topics.some((t) => t.handout));
  if (withThem.length) {
    buf = await keepHandouts(buf, await Promise.all(withThem.map((w) => readFile(weekFile(w.id)).catch(() => null))));
    meta = await inspectWeek(buf);
  }
  const newWeekId = newId();
  const temp = path.join(config.weeksDir, `.${newWeekId}.tmp`);
  await writeFile(temp, buf);

  let saved;
  try {
    saved = await db.update(async (data) => {
      const now = new Date().toISOString();
      const sources = ids.map((id) => findWeek(data, id));
      const courseId = sources[0].courseId;
      if (sources.some((s) => s.courseId !== courseId)) throw new HttpError(400, "Those weeks are in different courses, so they can't be merged");
      // Nothing may be lost: the merge has at least as much as each copy, and every one of their files.
      const files = new Set(meta.hashes ?? []);
      for (const s of sources) {
        const short = meta.topicCount < s.topicCount || meta.writtenCount < s.writtenCount || meta.cardCount < s.cardCount || (s.hashes ?? []).some((h) => !files.has(h));
        if (short) throw new HttpError(400, `The merged week has less in it than ${s.owner}'s copy (topics, written topics, flashcards or files), so it wasn't saved`);
      }
      // Merging more into a merged week keeps it (same id, so links to it still work); otherwise a new week replaces the copies.
      const keep = sources.length === 1 ? sources[0] : null;
      const week = keep ?? { id: newWeekId, owner: me.name, downloads: 0, createdAt: sources.map((s) => s.createdAt).sort()[0] ?? now };
      const replaced = sources.filter((s) => s !== keep);
      Object.assign(week, {
        courseId,
        label: meta.label,
        number: meta.number,
        topics: meta.topics,
        topicCount: meta.topicCount,
        writtenCount: meta.writtenCount,
        cardCount: meta.cardCount,
        test: meta.test ?? null,
        walkthrough: meta.walkthrough ?? null,
        courseTests: meta.courseTests,
        contentHash: meta.contentHash,
        files: meta.files,
        size: buf.length,
        hashes: meta.hashes,
        sig: meta.sig,
        fv: FINGERPRINT_VERSION,
        plannedWith: meta.plannedWith,
        writtenWith: meta.writtenWith,
        // Credit stays with whoever wrote it, whoever does the merging.
        authors: [...new Set(sources.flatMap(authorsOfWeek))],
        mergedFrom: [...new Set([...(keep?.mergedFrom ?? []), ...replaced.flatMap((s) => [s.id, ...(s.mergedFrom ?? [])])])],
        downloads: keep ? keep.downloads : replaced.reduce((n, s) => n + (s.downloads ?? 0), 0),
        updatedAt: now,
      });
      const gone = new Set(replaced.map((s) => s.id));
      if (!keep) {
        data.weeks = data.weeks.filter((w) => !gone.has(w.id));
        data.weeks.push(week);
      }
      // Remember where each copy went, so its author publishing it again merges in instead of adding another copy.
      data.mergedInto ??= {};
      for (const id of gone) data.mergedInto[id] = week.id;
      for (const [from, to] of Object.entries(data.mergedInto)) if (gone.has(to)) data.mergedInto[from] = week.id;
      const course = data.courses.find((c) => c.id === courseId);
      if (course) course.updatedAt = now;
      await rename(temp, weekFile(week.id));
      dropEmptyCourses(data);
      return { view: weekView(week, me), gone: [...gone] };
    });
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
  for (const id of saved.gone) await rm(weekFile(id), { force: true });
  console.log(`${me.name} merged ${ids.join(", ")} into ${saved.view.id} (${meta.course.name} · ${meta.label})`);
  events.log(me.name, "merge", saved.view.id, { week: `${meta.course.name} · ${meta.label}`, from: ids });
  json(res, 200, { week: saved.view, replaced: saved.gone });
  announceDone().catch((err) => console.error("Announcing done requests failed:", err));
}

// "Has someone already made this week?" The app sends its week's signature
// and file hashes (never the files), and gets back the closest published weeks.
/** How much of a published week's material is the same as this signature and these file hashes. */
function overlap(w, sig, hashes) {
  const textScore = sig && w.fv === FINGERPRINT_VERSION ? similarity(sig, w.sig) : 0;
  const sameFiles = hashes.filter((h) => w.hashes?.includes(h)).length;
  const fileScore = hashes.length ? sameFiles / hashes.length : 0;
  return { score: Math.max(textScore, fileScore), sameFiles };
}

/**
 * The course a week goes in: the one with the same module code or the same
 * title, or failing that the course of a published week made from the same
 * material. Null for a new course.
 */
function findCourse(data, meta, exceptWeekId) {
  const key = courseKey(meta.course.name, meta.course.module);
  const named = data.courses.filter((c) => sameCourse(courseKey(c.name, c.module), key));
  if (named.length) {
    // More than one (two codes, one plain title): the one with the same code, then the biggest.
    const exact = named.find((c) => key.code && courseKey(c.name, c.module).code === key.code);
    return exact ?? named.sort((a, b) => courseWeeks(data, b).length - courseWeeks(data, a).length)[0];
  }
  let best = null;
  for (const w of data.weeks) {
    if (w.id === exceptWeekId) continue;
    const { score } = overlap(w, meta.sig, meta.hashes);
    if (score >= SAME_COURSE_AT && (!best || score > best.score)) best = { score, courseId: w.courseId };
  }
  return best ? data.courses.find((c) => c.id === best.courseId) : null;
}

// "Has someone already made this week?" The app sends its week's signature and
// file hashes (never the files), and its course name and week label. A
// published week matches when its material is mostly the same, or when it's
// the same week number of what looks like the same course (even before any
// slides are added).
function similarWeeks(data, body, me) {
  const sig = signatureOf(body);
  const hashes = Array.isArray(body.hashes) ? body.hashes.filter((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h)).slice(0, 200) : [];
  const mine = { name: String(body.course ?? "").slice(0, 200), module: String(body.module ?? "").slice(0, 200) };
  const wanted = weekNumber(String(body.week ?? "").slice(0, 200));
  const matches = [];
  for (const w of data.weeks) {
    const { score, sameFiles } = overlap(w, sig, hashes);
    const course = data.courses.find((c) => c.id === w.courseId);
    const sameWeek = wanted !== null && Boolean(mine.name) && weekNumber(w.label) === wanted && likelySameCourse(mine, course);
    if (score < SIMILAR_AT && !sameFiles && !sameWeek) continue;
    matches.push({ week: weekView(w, me), course: { id: course.id, name: course.name }, score, sameFiles, sameWeek });
  }
  // Same material first, then the same week of the same course; more written first.
  const rank = (m) => (m.score >= SIMILAR_AT || m.sameFiles ? 2 + m.score : 0) + (m.sameWeek ? 1 : 0);
  return matches.sort((a, b) => rank(b) - rank(a) || b.week.writtenCount - a.week.writtenCount).slice(0, MAX_MATCHES);
}

function matchesQuery(data, c, q) {
  if (!q) return true;
  const hay = [c.name, c.module, ...courseWeeks(data, c).flatMap((w) => [w.owner, w.label, ...w.topics.map((t) => t.title)])].join("\n").toLowerCase();
  return q.split(/\s+/).every((word) => hay.includes(word));
}

// Cloud sync and backup (lib/cloud.js): the app sends its key, and its device
// in each push and pull. Files go as base64 in JSON, which every HTTP layer
// (the phone's included) sends the same way.

const CLOUD_JSON_LIMIT = 80 * 1000 * 1000;

function deviceOf(body) {
  const d = body?.device;
  return d && typeof d.id === "string" ? { id: d.id, name: String(d.name ?? ""), kind: d.kind } : null;
}

async function cloudRoutes(req, res, url, p, m, me) {
  const user = me.name;
  if (p === "/api/cloud" && m === "GET") return json(res, 200, { ...cloud.status(user), quota: quotaOf(me) });
  if (p === "/api/cloud" && m === "DELETE") {
    cloud.remove(user);
    console.log(`${user} deleted their cloud copy`);
    events.log(user, "cloud-delete", user);
    return json(res, 200, { ok: true });
  }
  if (p === "/api/cloud/push" && m === "POST") {
    const body = await readJson(req, CLOUD_JSON_LIMIT);
    return json(res, 200, cloud.push(user, { changes: body.changes, device: deviceOf(body) }, quotaOf(me)));
  }
  if (p === "/api/cloud/pull" && m === "POST") {
    const body = await readJson(req, 64 * 1024);
    return json(res, 200, cloud.pull(user, { since: body.since, device: deviceOf(body) }));
  }
  if (p === "/api/cloud/have" && m === "POST") {
    const body = await readJson(req, 4 * 1000 * 1000);
    return json(res, 200, cloud.haveFiles(user, { attachments: Array.isArray(body.attachments) ? body.attachments : [], courseFiles: Array.isArray(body.courseFiles) ? body.courseFiles : [] }));
  }
  const kindName = p === "/api/cloud/course-file" ? ["course", url.searchParams.get("id") ?? ""] : p === "/api/cloud/file" ? ["attach", cloud.attachName(url.searchParams.get("u"))] : null;
  if (kindName && m === "GET") {
    const bytes = cloud.readFile(user, ...kindName);
    if (!bytes) throw new HttpError(404, "That file isn't in the cloud yet");
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": bytes.length, "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(bytes);
    return;
  }
  if (kindName && m === "PUT") {
    const body = await readJson(req, CLOUD_JSON_LIMIT);
    if (typeof body.data !== "string") throw new HttpError(400, "Expected the file as base64");
    cloud.writeFile(user, ...kindName, Buffer.from(body.data, "base64"), quotaOf(me));
    return json(res, 200, { ok: true });
  }
  throw new HttpError(404, "Not found");
}

// Admin: everything on the site, what it takes up on disk, and the tools to
// look after it. Only accounts marked as owners (sudo studywise-server-admin
// make-owner <name>) get in, and only from the site, never with an API key.

async function requireAdmin(req) {
  const me = await requireSession(req);
  if (!me.owner) throw new HttpError(403, "Only admins can do this");
  return me;
}

/** Every file in the weeks folder and its size. Unfinished uploads (.ID.tmp) younger than an hour are left out. */
async function filesOnDisk() {
  const files = new Map();
  for (const f of await readdir(config.weeksDir).catch(() => [])) {
    const s = await stat(path.join(config.weeksDir, f)).catch(() => null);
    if (!s?.isFile()) continue;
    if (f.endsWith(".tmp") && Date.now() - s.mtimeMs < HOUR_MS) continue;
    files.set(f, s.size);
  }
  return files;
}

async function adminOverview() {
  const data = await db.read();
  const files = await filesOnDisk();
  const sizeOf = (w) => files.get(`${w.id}.studyweek`) ?? 0;
  const known = new Set(data.weeks.map((w) => `${w.id}.studyweek`));
  const leftovers = [...files].filter(([f]) => !known.has(f));
  const dbBytes = (await stat(config.dbFile).catch(() => null))?.size ?? 0;
  const fsInfo = await statfs(config.dataDir).catch(() => null);
  const now = Date.now();
  const recent = (iso) => iso && now - Date.parse(iso) < 7 * DAY_MS;
  const courseName = (id) => data.courses.find((c) => c.id === id)?.name ?? "";
  const cloudOf = (u) => {
    if (!cloud.has(u.name)) return { on: false, usage: { data: 0, files: 0, snapshots: 0, total: 0 }, quota: quotaOf(u), devices: 0, lastChange: null };
    const st = cloud.status(u.name);
    return { on: true, usage: st.usage, quota: quotaOf(u), devices: st.devices.length, lastChange: st.lastChange, rows: st.rows };
  };

  const weeks = data.weeks
    .map((w) => ({ ...weekView(w, null), courseName: courseName(w.courseId), bytes: sizeOf(w), missing: !files.has(`${w.id}.studyweek`) }))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const users = data.users.map((u) => {
    const mine = data.weeks.filter((w) => w.owner === u.name);
    const keys = data.keys.filter((k) => k.user === u.name);
    const keyUse = keys.map((k) => k.lastUsed).filter(Boolean).sort().at(-1) ?? null;
    return {
      name: u.name,
      owner: Boolean(u.owner),
      createdAt: u.createdAt,
      lastLogin: u.lastLogin ?? null,
      lastKeyUse: keyUse,
      keys: keys.length,
      sessions: data.sessions.filter((s) => s.user === u.name && s.expires > now).length,
      weeks: mine.length,
      bytes: mine.reduce((n, w) => n + sizeOf(w), 0),
      downloads: mine.reduce((n, w) => n + (w.downloads ?? 0), 0),
      cloud: cloudOf(u),
      suspended: Boolean(u.suspended),
    };
  });
  const courses = data.courses.map((c) => {
    const ws = courseWeeks(data, c);
    return {
      id: c.id,
      name: c.name,
      module: c.module,
      level: c.level,
      authors: authorsOf(ws),
      weeks: ws.length,
      topics: ws.reduce((n, w) => n + w.topicCount, 0),
      cards: ws.reduce((n, w) => n + w.cardCount, 0),
      downloads: ws.reduce((n, w) => n + (w.downloads ?? 0), 0),
      bytes: ws.reduce((n, w) => n + sizeOf(w), 0),
      // End-of-course tests: kept with the course, and ones that come inside its weeks.
      tests: [
        ...(data.courseTests ?? []).filter((t) => t.courseId === c.id).map(courseTestView),
        ...ws.flatMap((w) => (w.courseTests ?? []).map((t) => ({ ...t, author: w.owner, inWeek: w.label }))),
      ],
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    };
  });
  const weeksBytes = weeks.reduce((n, w) => n + w.bytes, 0);
  const cloudUsers = users.filter((u) => u.cloud.on);
  return {
    totals: {
      people: users.length,
      admins: users.filter((u) => u.owner).length,
      courses: courses.length,
      weeks: weeks.length,
      topics: weeks.reduce((n, w) => n + w.topicCount, 0),
      written: weeks.reduce((n, w) => n + w.writtenCount, 0),
      cards: weeks.reduce((n, w) => n + w.cardCount, 0),
      downloads: weeks.reduce((n, w) => n + (w.downloads ?? 0), 0),
      keys: data.keys.length,
      newPeople: users.filter((u) => recent(u.createdAt)).length,
      newWeeks: data.weeks.filter((w) => recent(w.createdAt)).length,
      updatedWeeks: data.weeks.filter((w) => recent(w.updatedAt)).length,
      openReports: events.openReports(),
      signups: signupMode(data),
      activeToday: events.trends(7).at(-1).active,
    },
    storage: {
      weeks: weeksBytes,
      // Cloud sync and backup: people's libraries and files, and the daily snapshots of them.
      cloud: cloudUsers.reduce((n, u) => n + u.cloud.usage.data + u.cloud.usage.files, 0),
      snapshots: cloudUsers.reduce((n, u) => n + u.cloud.usage.snapshots, 0),
      cloudPeople: cloudUsers.length,
      leftovers: { count: leftovers.length, bytes: leftovers.reduce((n, [, b]) => n + b, 0) },
      db: dbBytes,
      // The disk the data folder is on: its size, and what's still free.
      disk: fsInfo ? { total: fsInfo.blocks * fsInfo.bsize, free: fsInfo.bavail * fsInfo.bsize } : null,
    },
    users: users.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name)),
    courses: courses.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    weeks,
  };
}

/** Reads a JSON body once and keeps it on the request, for handlers that look before they choose. */
async function peekJson(req) {
  req.parsedBody ??= await readJson(req);
  return req.parsedBody;
}
function userMatchIsSuspend(body, name, me) {
  if (typeof body.suspended !== "boolean") return false;
  if (name === me.name) throw new HttpError(400, "You can't suspend yourself");
  return true;
}

async function adminRoutes(req, res, p, m) {
  const me = await requireAdmin(req);
  if (p === "/api/admin/overview" && m === "GET") return json(res, 200, await adminOverview());

  const cloudMatch = p.match(/^\/api\/admin\/users\/([a-z0-9_-]{2,32})\/cloud(\/restore)?$/);
  if (cloudMatch) {
    const [, name, restore] = cloudMatch;
    const data = await db.read();
    const u = data.users.find((x) => x.name === name);
    if (!u) throw new HttpError(404, "No such account");
    if (!restore && m === "GET") return json(res, 200, { ...cloud.status(name), quota: quotaOf(u) });
    if (!restore && m === "PATCH") {
      const body = await readJson(req);
      const gb = Number(body.quotaGb);
      if (!Number.isFinite(gb) || gb < 0 || gb > 10000) throw new HttpError(400, "Give the limit in GB");
      await db.update((d) => {
        d.users.find((x) => x.name === name).cloudQuota = Math.round(gb * 1e9);
      });
      console.log(`${me.name} set ${name}'s cloud limit to ${gb} GB`);
      events.log(me.name, "cloud-limit", name, { gb });
      return json(res, 200, { ok: true });
    }
    if (restore && m === "POST") {
      const body = await readJson(req);
      const r = cloud.restore(name, String(body.day ?? ""));
      console.log(`${me.name} restored ${name}'s cloud copy to ${body.day} (${r.changed} rows)`);
      events.log(me.name, "cloud-restore", name, { day: body.day, changed: r.changed });
      return json(res, 200, r);
    }
    if (!restore && m === "DELETE") {
      cloud.remove(name);
      console.log(`${me.name} deleted ${name}'s cloud copy`);
      events.log(me.name, "cloud-delete", name, null);
      return json(res, 200, { ok: true });
    }
  }

  const userMatch = p.match(/^\/api\/admin\/users\/([a-z0-9_-]{2,32})(\/password|\/logout)?$/);
  if (userMatch) {
    const [, name, action] = userMatch;
    if (!action && m === "PATCH" && userMatchIsSuspend(await peekJson(req), name, me)) {
      const body = req.parsedBody;
      await db.update((d) => {
        const u = d.users.find((x) => x.name === name);
        if (!u) throw new HttpError(404, "No such account");
        u.suspended = body.suspended ? { at: new Date().toISOString(), by: me.name, reason: String(body.reason ?? "").slice(0, 300) } : undefined;
        // Suspended: logged out of the site everywhere (their keys stop working while it lasts).
        if (body.suspended) d.sessions = d.sessions.filter((s) => s.user !== name);
      });
      events.log(me.name, body.suspended ? "suspend" : "unsuspend", name, body.suspended && body.reason ? { reason: String(body.reason).slice(0, 300) } : null);
      return json(res, 200, { ok: true });
    }
    if (!action && m === "PATCH") {
      const body = req.parsedBody ?? (await readJson(req));
      if (typeof body.owner !== "boolean") throw new HttpError(400, "Say whether they're an admin");
      if (name === me.name && !body.owner) throw new HttpError(400, "You can't take away your own admin");
      await db.update((d) => {
        const u = d.users.find((x) => x.name === name);
        if (!u) throw new HttpError(404, "No such account");
        u.owner = body.owner || undefined;
      });
      console.log(`${me.name} ${body.owner ? "made" : "removed"} ${name} ${body.owner ? "an admin" : "as admin"}`);
      events.log(me.name, `admin-${body.owner ? "add" : "remove"}`, name, null);
      return json(res, 200, { ok: true });
    }
    if (!action && m === "GET") {
      const data = await db.read();
      const u = data.users.find((x) => x.name === name);
      if (!u) throw new HttpError(404, "No such account");
      const now = Date.now();
      const weeks = data.weeks
        .filter((w) => authorsOfWeek(w).includes(name))
        .map((w) => ({ ...weekView(w, null), courseName: data.courses.find((c) => c.id === w.courseId)?.name ?? "" }))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return json(res, 200, {
        user: { name: u.name, owner: Boolean(u.owner), suspended: u.suspended ?? null, createdAt: u.createdAt, lastLogin: u.lastLogin ?? null, onLeaderboard: !u.hideFromLeaderboard, hasPicture: Boolean(u.picture), hasBanner: Boolean(u.bannerPicture), terms: u.termsAccepted ? { version: u.termsAccepted.version, at: u.termsAccepted.at, via: u.termsAccepted.via ?? null, current: u.termsAccepted.version === TERMS_VERSION } : null, sessions: data.sessions.filter((s) => s.user === name && s.expires > now).length, invitedWith: (data.invites ?? []).find((i) => i.usedBy === name)?.code ?? null },
        keys: data.keys.filter((k) => k.user === name).map(({ id, label, prefix, createdAt, lastUsed }) => ({ id, label, prefix, createdAt, lastUsed: lastUsed ?? null })),
        weeks,
        cloud: { ...cloud.status(name), quota: quotaOf(u) },
        study: cloud.stats(name),
        activity: events.activity({ actor: name, limit: 200 }),
        reports: { about: events.reports().filter((r) => r.author === name), by: events.reports().filter((r) => r.reporter === name) },
      });
    }
    if (action === "/password" && m === "POST") {
      const password = generatePassword();
      const hash = await hashPassword(password);
      await db.update((d) => {
        const u = d.users.find((x) => x.name === name);
        if (!u) throw new HttpError(404, "No such account");
        u.hash = hash;
        d.sessions = d.sessions.filter((s) => s.user !== name || s.hash === me.sessionHash);
      });
      console.log(`${me.name} reset the password of ${name}`);
      events.log(me.name, "password-reset", name, null);
      return json(res, 200, { password });
    }
    if (action === "/logout" && m === "POST") {
      await db.update((d) => {
        if (!d.users.some((x) => x.name === name)) throw new HttpError(404, "No such account");
        d.sessions = d.sessions.filter((s) => s.user !== name || s.hash === me.sessionHash);
      });
      return json(res, 200, { ok: true });
    }
    if (!action && m === "DELETE") {
      if (name === me.name) throw new HttpError(400, "You can't delete your own account here");
      const gone = await db.update((d) => {
        if (!d.users.some((u) => u.name === name)) throw new HttpError(404, "No such account");
        const ids = d.weeks.filter((w) => w.owner === name).map((w) => w.id);
        d.users = d.users.filter((u) => u.name !== name);
        d.sessions = d.sessions.filter((s) => s.user !== name);
        d.keys = d.keys.filter((k) => k.user !== name);
        d.weeks = d.weeks.filter((w) => w.owner !== name);
        d.courseTests = (d.courseTests ?? []).filter((t) => t.owner !== name);
        dropEmptyCourses(d);
        return ids;
      });
      for (const id of gone) await rm(weekFile(id), { force: true });
      await tidyTests();
      await rm(avatarFile(name), { force: true });
      await rm(bannerFile(name), { force: true });
      cloud.remove(name);
      console.log(`${me.name} deleted ${name} and ${gone.length} weeks`);
      events.log(me.name, "account-delete", name, { weeks: gone.length });
      return json(res, 200, { ok: true, weeks: gone.length });
    }
  }

  // Taking down someone's uploaded profile picture or banner (they fall back to a built-in one).
  const pictureMatch = p.match(/^\/api\/admin\/users\/([a-z0-9_-]{2,32})\/(avatar|banner)$/);
  if (pictureMatch && m === "DELETE") {
    const [, name, which] = pictureMatch;
    await rm(which === "avatar" ? avatarFile(name) : bannerFile(name), { force: true });
    const found = await db.update((d) => {
      const u = d.users.find((x) => x.name === name);
      if (u) delete u[which === "avatar" ? "picture" : "bannerPicture"];
      return !!u;
    });
    if (!found) throw new HttpError(404, "No such account");
    events.log(me.name, `${which}-remove`, name);
    return json(res, 200, { ok: true });
  }

  const keyMatch = p.match(/^\/api\/admin\/users\/([a-z0-9_-]{2,32})\/keys\/([0-9a-f]{16})$/);
  if (keyMatch && m === "DELETE") {
    await db.update((d) => {
      d.keys = d.keys.filter((k) => !(k.id === keyMatch[2] && k.user === keyMatch[1]));
    });
    events.log(me.name, "key-revoke", keyMatch[1], { key: keyMatch[2] });
    return json(res, 200, { ok: true });
  }

  if (p === "/api/admin/activity" && m === "GET") {
    const q = new URL(req.url, "http://x").searchParams;
    return json(res, 200, { activity: events.activity({ actor: q.get("who") || undefined, action: q.get("what") || undefined, before: q.get("before") || undefined, limit: 100 }) });
  }
  if (p === "/api/admin/trends" && m === "GET") {
    await recordToday();
    const days = Math.max(7, Math.min(365, Number(new URL(req.url, "http://x").searchParams.get("days")) || 30));
    return json(res, 200, { days: events.trends(days) });
  }

  if (p === "/api/admin/reports" && m === "GET") {
    const status = new URL(req.url, "http://x").searchParams.get("status");
    return json(res, 200, { reports: events.reports(["open", "dismissed", "removed"].includes(status) ? status : null), reasons: REPORT_REASONS });
  }
  const reportMatch = p.match(/^\/api\/admin\/reports\/([0-9a-f]{16})$/);
  if (reportMatch && m === "POST") {
    const body = await readJson(req);
    const r = events.getReport(reportMatch[1]);
    if (!r) throw new HttpError(404, "No such report");
    if (body.action === "remove") {
      const gone = await db.update((d) => {
        const had = d.weeks.some((w) => w.id === r.week_id);
        d.weeks = d.weeks.filter((w) => w.id !== r.week_id);
        dropEmptyCourses(d);
        return had;
      });
      if (gone) await rm(weekFile(r.week_id), { force: true });
      events.resolveWeek(r.week_id, me.name);
      events.resolve(r.id, "removed", me.name);
      events.log(me.name, "take-down", r.week_id, { week: r.week_name, author: r.author, byAdmin: true, report: r.id });
    } else {
      events.resolve(r.id, "dismissed", me.name);
      events.log(me.name, "report-dismiss", r.week_id, { week: r.week_name, report: r.id });
    }
    return json(res, 200, { ok: true });
  }

  // Who can sign up, invite codes, and the announcement.
  if (p === "/api/admin/settings" && m === "GET") {
    const data = await db.read();
    return json(res, 200, { signups: signupMode(data), requireTerms: termsRequired(data), termsVersion: TERMS_VERSION, invites: (data.invites ?? []).slice().reverse(), announcement: data.announcement ?? null });
  }
  if (p === "/api/admin/settings" && m === "PATCH") {
    const body = await readJson(req);
    if (body.signups !== undefined && !["open", "invite", "closed"].includes(body.signups)) throw new HttpError(400, "Sign-ups are open, invite or closed");
    if (body.requireTerms !== undefined && typeof body.requireTerms !== "boolean") throw new HttpError(400, "Say whether the terms are required");
    if (body.signups === undefined && body.requireTerms === undefined) throw new HttpError(400, "Nothing to change");
    await db.update((d) => {
      d.settings = { ...(d.settings ?? {}), ...(body.signups !== undefined ? { signups: body.signups } : {}), ...(body.requireTerms !== undefined ? { requireTerms: body.requireTerms } : {}) };
    });
    if (body.signups !== undefined) events.log(me.name, "signups", null, { mode: body.signups });
    if (body.requireTerms !== undefined) events.log(me.name, body.requireTerms ? "terms-on" : "terms-off", null, { version: TERMS_VERSION });
    return json(res, 200, { ok: true });
  }
  if (p === "/api/admin/invites" && m === "POST") {
    const body = await readJson(req);
    const days = Number(body.days) || 0;
    const invite = { code: randomBytes(5).toString("hex"), createdBy: me.name, createdAt: new Date().toISOString(), expires: days > 0 ? new Date(Date.now() + days * DAY_MS).toISOString() : null, note: String(body.note ?? "").slice(0, 100) };
    await db.update((d) => {
      (d.invites ??= []).push(invite);
    });
    events.log(me.name, "invite", invite.code, invite.note ? { note: invite.note } : null);
    return json(res, 200, { invite });
  }
  const inviteMatch = p.match(/^\/api\/admin\/invites\/([0-9a-f]{10})$/);
  if (inviteMatch && m === "DELETE") {
    await db.update((d) => {
      d.invites = (d.invites ?? []).filter((i) => i.code !== inviteMatch[1]);
    });
    return json(res, 200, { ok: true });
  }
  if (p === "/api/admin/announcement" && m === "PUT") {
    const body = await readJson(req);
    const text = String(body.text ?? "").trim().slice(0, 500);
    if (!text) throw new HttpError(400, "Write the message");
    const days = Number(body.days) || 0;
    const link = String(body.link ?? "").trim().slice(0, 300);
    if (link && !/^https?:\/\//.test(link)) throw new HttpError(400, "The link has to start with https://");
    const a = { id: randomBytes(4).toString("hex"), text, level: body.level === "warn" ? "warn" : "info", link: link || null, at: new Date().toISOString(), until: days > 0 ? new Date(Date.now() + days * DAY_MS).toISOString() : null, by: me.name };
    await db.update((d) => {
      d.announcement = a;
    });
    events.log(me.name, "announce", null, { text });
    return json(res, 200, { announcement: a });
  }
  if (p === "/api/admin/announcement" && m === "DELETE") {
    await db.update((d) => {
      delete d.announcement;
    });
    events.log(me.name, "announce-clear");
    return json(res, 200, { ok: true });
  }

  const courseMatch = p.match(/^\/api\/admin\/courses\/([0-9a-f]{16})$/);
  if (courseMatch && m === "PATCH") {
    const body = await readJson(req);
    const clean = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
    await db.update((d) => {
      const c = d.courses.find((x) => x.id === courseMatch[1]);
      if (!c) throw new HttpError(404, "That course isn't here any more");
      if (body.name !== undefined) c.name = clean(body.name, 200) || c.name;
      if (body.module !== undefined) c.module = clean(body.module, 200);
      if (body.level !== undefined) c.level = clean(body.level, 200);
    });
    events.log(me.name, "course-rename", courseMatch[1], { name: body.name });
    return json(res, 200, { ok: true });
  }
  if (courseMatch && m === "DELETE") {
    const gone = await db.update((d) => {
      if (!d.courses.some((c) => c.id === courseMatch[1])) throw new HttpError(404, "That course isn't here any more");
      const ids = d.weeks.filter((w) => w.courseId === courseMatch[1]).map((w) => w.id);
      d.weeks = d.weeks.filter((w) => w.courseId !== courseMatch[1]);
      d.courses = d.courses.filter((c) => c.id !== courseMatch[1]);
      d.courseTests = (d.courseTests ?? []).filter((t) => t.courseId !== courseMatch[1]);
      return ids;
    });
    for (const id of gone) await rm(weekFile(id), { force: true });
    await tidyTests();
    console.log(`${me.name} deleted course ${courseMatch[1]} and ${gone.length} weeks`);
      events.log(me.name, "course-delete", courseMatch[1], { weeks: gone.length });
    return json(res, 200, { ok: true, weeks: gone.length });
  }

  // Files on disk that no published week uses (an upload that stopped halfway, say).
  if (p === "/api/admin/cleanup" && m === "POST") {
    const data = await db.read();
    const known = new Set(data.weeks.map((w) => `${w.id}.studyweek`));
    let count = 0;
    let bytes = 0;
    for (const [f, size] of await filesOnDisk()) {
      if (known.has(f)) continue;
      await rm(path.join(config.weeksDir, f), { force: true });
      count++;
      bytes += size;
    }
    count += await tidyTestFiles();
    events.log(me.name, "cleanup", null, { count, bytes });
    return json(res, 200, { count, bytes });
  }

  throw new HttpError(404, "Not found");
}

// Live events: the app keeps GET /api/events open (server-sent events), and
// hears straight away when a week it asked or voted for is done, so it can
// offer it there and then rather than at its next sync.

const streams = new Map(); // user name → Set of open responses

function liveEvents(req, res, me) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
  res.write(": connected\n\n");
  const set = streams.get(me.name) ?? new Set();
  set.add(res);
  streams.set(me.name, set);
  // Something every 25 seconds, so proxies and the app know it's still open.
  const beat = setInterval(() => res.write(": beat\n\n"), 25 * 1000);
  // The response closing is the app going away (the request itself is done as soon as it's read).
  res.on("close", () => {
    clearInterval(beat);
    set.delete(res);
    if (!set.size) streams.delete(me.name);
  });
}

function tell(user, event, data) {
  for (const res of streams.get(user) ?? []) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * Requests that have become done since they were last announced: everyone
 * who asked or voted for one is told (if their app is listening). Called
 * after anything that can finish a request: a publish, a merge, a task done.
 */
async function announceDone() {
  const done = await db.update((data) => {
    const out = [];
    for (const r of data.requests ?? []) {
      const st = requestState(data, r);
      if (st.status !== "done" || !st.week || r.announced === st.week.id) continue;
      r.announced = st.week.id;
      out.push(r.voters.map((name) => ({ name, view: requestView(data, r, { name }) })));
    }
    return out.flat();
  });
  for (const { name, view } of done) tell(name, "request-done", view);
}

// Requests for weeks, and tasks: people donating their AI usage to make them
// (lib/requests.js). The app does the making; the server keeps the queue.

const requestDir = (id) => path.join(config.requestsDir, id);
const requestFile = (id, fileId) => path.join(requestDir(id), fileId);
const planFile = (id) => path.join(requestDir(id), "plan.studyweek");
const REQUESTS_PER_DAY = 40;
const MAX_REQUEST_FILES = 60;

function findRequestById(data, id) {
  const r = (data.requests ?? []).find((x) => x.id === id);
  if (!r) throw new HttpError(404, "That request isn't there any more");
  return r;
}

const cleanName = (s, max = 200) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);

async function createRequest(req, res, me) {
  const body = await readJson(req);
  const kind = body.kind === "write" || body.kind === "walk" ? body.kind : "week";
  const saved = await db.update((data) => {
    data.requests ??= [];
    const since = Date.now() - DAY_MS;
    if (data.requests.filter((r) => r.createdBy === me.name && Date.parse(r.createdAt) > since).length >= REQUESTS_PER_DAY) throw new HttpError(429, "That's a lot of requests for one day. Try again tomorrow.");
    const now = new Date().toISOString();
    let r;
    if (kind === "write") {
      const w = findWeek(data, String(body.weekId ?? ""));
      if (w.writtenCount >= w.topicCount) throw new HttpError(400, "Every topic of that week is written already");
      const c = data.courses.find((x) => x.id === w.courseId);
      r = findRequest(data, "write", { weekId: w.id });
      r ??= { id: newId(), kind, courseId: c.id, course: { name: c.name, module: c.module, level: c.level }, number: weekNumber(w.label), label: w.label, weekId: w.id, createdBy: me.name, createdAt: now, voters: [] };
    } else if (kind === "walk") {
      const w = findWeek(data, mergedTarget(data, String(body.weekId ?? "")) ?? String(body.weekId ?? ""));
      if (w.walkthrough?.steps) throw new HttpError(409, "That week has a coding walkthrough already", { weekId: w.id, courseId: w.courseId });
      if (!w.writtenCount) throw new HttpError(400, "None of that week's topics are written yet, so there's nothing to walk through");
      const c = data.courses.find((x) => x.id === w.courseId);
      r = findRequest(data, "walk", { weekId: w.id });
      r ??= { id: newId(), kind, courseId: c.id, course: { name: c.name, module: c.module, level: c.level }, number: weekNumber(w.label), label: w.label, weekId: w.id, createdBy: me.name, createdAt: now, voters: [] };
    } else {
      const number = Number(body.number);
      const why = checkWeekNumber(number);
      if (why) throw new HttpError(400, why);
      const known = body.courseId ? data.courses.find((c) => c.id === body.courseId) : null;
      if (body.courseId && !known) throw new HttpError(404, "That course isn't on the marketplace any more");
      const course = known ? { name: known.name, module: known.module, level: known.level } : { name: cleanName(body.course?.name), module: cleanName(body.course?.module), level: cleanName(body.course?.level) };
      if (!course.name) throw new HttpError(400, "Say which course");
      r = findRequest(data, "week", { course, number }) ?? { id: newId(), kind, courseId: known?.id ?? null, course, number, label: `Week ${number}`, weekId: null, files: [], plan: null, createdBy: me.name, createdAt: now, voters: [] };
      if (noContent(data, r)) throw new HttpError(400, `Week ${number} of ${requestCourse(data, r).name} has no content, so there's nothing to make`);
      // Made already: add it rather than asking.
      const st = requestState(data, r);
      if (st.status === "done") throw new HttpError(409, `${r.label} of ${requestCourse(data, r).name} is on the marketplace already`, { weekId: st.week.id, courseId: st.week.courseId });
    }
    if (!data.requests.includes(r)) data.requests.push(r);
    if (!r.voters.includes(me.name)) r.voters.push(me.name);
    return requestView(data, r, me);
  });
  events.log(me.name, "request", saved.id, { week: `${saved.course} · ${saved.label}`, kind });
  json(res, 200, { request: saved });
}

async function addRequestFile(req, res, url, me, id) {
  // Not a type a form on another site can send.
  if (!req.headers["content-type"]?.startsWith("application/octet-stream")) throw new HttpError(415, "Send the file as application/octet-stream");
  const name = cleanName(url.searchParams.get("name"), 180).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_");
  if (!name || !name.includes(".")) throw new HttpError(400, "Say the file's name");
  const before = findRequestById(await db.read(), id);
  if (before.kind !== "week") throw new HttpError(400, "That week is on the marketplace already, with its files");
  const buf = await readBody(req, config.maxRequestFileBytes, "Files");
  checkSourceFile(name, buf);
  const hash = createHash("sha256").update(buf).digest("hex");
  const fileId = newId();
  await mkdir(requestDir(id), { recursive: true });
  const temp = path.join(requestDir(id), `.${fileId}.tmp`);
  await writeFile(temp, buf);
  try {
    const view = await db.update(async (data) => {
      const r = findRequestById(data, id);
      r.files ??= [];
      // The same file again: nothing to add.
      if (!r.files.some((f) => f.hash === hash)) {
        if (r.files.length >= MAX_REQUEST_FILES) throw new HttpError(400, `A week can have ${MAX_REQUEST_FILES} files`);
        if (r.files.reduce((n, f) => n + f.size, 0) + buf.length > config.maxRequestBytes) throw new HttpError(413, `A week's files can be at most ${Math.round(config.maxRequestBytes / 1e6)} MB together`);
        await rename(temp, requestFile(id, fileId));
        r.files.push({ id: fileId, name, size: buf.length, hash, by: me.name, at: new Date().toISOString() });
      }
      return requestView(data, r, me);
    });
    events.log(me.name, "request-file", id, { file: name, bytes: buf.length });
    json(res, 200, { request: view });
  } finally {
    await rm(temp, { force: true });
  }
}

async function addRequestPlan(req, res, me, id) {
  if (!req.headers["content-type"]?.startsWith("application/zip")) throw new HttpError(415, "Send the planned week as application/zip");
  const before = findRequestById(await db.read(), id);
  if (before.kind !== "week") throw new HttpError(400, "That week is on the marketplace already");
  // Anyone can send the first plan (whoever planned the week); only whoever asked, or an admin, can replace one.
  if (before.plan && before.createdBy !== me.name && !me.owner) throw new HttpError(403, "This week has a plan already");
  const buf = await readBody(req, config.maxUploadBytes);
  const meta = await inspectWeek(buf, { unwritten: true });
  await mkdir(requestDir(id), { recursive: true });
  const temp = path.join(requestDir(id), `.plan-${newId()}.tmp`);
  await writeFile(temp, buf);
  try {
    const view = await db.update(async (data) => {
      const r = findRequestById(data, id);
      await rename(temp, planFile(id));
      r.plan = { size: buf.length, by: me.name, at: new Date().toISOString(), topics: meta.topicCount, toWrite: unwrittenOf(meta.topics) };
      return requestView(data, r, me);
    });
    events.log(me.name, "request-plan", id, { topics: meta.topicCount, bytes: buf.length });
    json(res, 200, { request: view });
  } finally {
    await rm(temp, { force: true });
  }
}

async function sendFile(res, file, name) {
  const { size } = await stat(file).catch(() => {
    throw new HttpError(404, "That file isn't there any more");
  });
  res.writeHead(200, {
    "content-type": "application/octet-stream",
    "content-length": size,
    "content-disposition": `attachment; filename="${encodeURIComponent(name)}"`,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  createReadStream(file).pipe(res);
}

async function requestRoutes(req, res, url, p, m, me) {
  if (p === "/api/requests" && m === "GET") {
    const data = await db.read();
    return json(res, 200, { requests: listRequests(data, me, { courseId: url.searchParams.get("courseId") || undefined }) });
  }
  if (p === "/api/requests" && m === "POST") return createRequest(req, res, me);
  // Every request you asked for or voted for, done or not: the app adds the done ones to your library.
  if (p === "/api/requests/mine" && m === "GET") {
    const data = await db.read();
    const requests = (data.requests ?? []).filter((r) => r.voters.includes(me.name)).map((r) => requestView(data, r, me));
    return json(res, 200, { requests });
  }

  const one = p.match(/^\/api\/requests\/([0-9a-f]{16})(?:\/(vote|files|plan|take)(?:\/([0-9a-f]{16}))?)?$/);
  if (!one) throw new HttpError(404, "Not found");
  const [, id, part, fileId] = one;

  if (!part && m === "DELETE") {
    await db.update((data) => {
      const r = findRequestById(data, id);
      if (!requestView(data, r, me).canRemove) throw new HttpError(403, "Other people want this week too, so it stays");
      data.requests = data.requests.filter((x) => x.id !== id);
    });
    await rm(requestDir(id), { recursive: true, force: true });
    events.log(me.name, "request-remove", id);
    return json(res, 200, { ok: true });
  }
  // Make it now: it becomes your task.
  if (part === "take" && m === "POST") {
    const out = await db.update((data) => {
      const r = takeRequest(data, me, id, newId);
      if (r.error) throw new HttpError(r.error[0], r.error[1]);
      return taskView(data, r.task, me);
    });
    events.log(me.name, "task-take", out.id, { week: out.request ? `${out.request.course} · ${out.request.label}` : "" });
    return json(res, 200, { task: out });
  }
  if (part === "vote" && m === "POST") {
    const body = await readJson(req);
    const view = await db.update((data) => {
      const r = findRequestById(data, id);
      r.voters = r.voters.filter((v) => v !== me.name);
      if (body.on !== false) r.voters.push(me.name);
      return requestView(data, r, me);
    });
    return json(res, 200, { request: view });
  }
  if (part === "files" && !fileId && m === "POST") return addRequestFile(req, res, url, me, id);
  if (part === "files" && fileId && m === "GET") {
    const r = findRequestById(await db.read(), id);
    const f = (r.files ?? []).find((x) => x.id === fileId);
    if (!f) throw new HttpError(404, "That file isn't there any more");
    return sendFile(res, requestFile(id, f.id), f.name);
  }
  if (part === "files" && fileId && m === "DELETE") {
    await db.update((data) => {
      const r = findRequestById(data, id);
      const f = (r.files ?? []).find((x) => x.id === fileId);
      if (!f) return;
      if (f.by !== me.name && r.createdBy !== me.name && !me.owner) throw new HttpError(403, "Only whoever added that file can take it off");
      r.files = r.files.filter((x) => x.id !== fileId);
    });
    await rm(requestFile(id, fileId), { force: true });
    return json(res, 200, { ok: true });
  }
  if (part === "plan" && m === "POST") return addRequestPlan(req, res, me, id);
  if (part === "plan" && m === "GET") {
    const r = findRequestById(await db.read(), id);
    if (!r.plan) throw new HttpError(404, "There's no plan for this week");
    return sendFile(res, planFile(id), "plan.studyweek");
  }
  if (part === "plan" && m === "DELETE") {
    await db.update((data) => {
      const r = findRequestById(data, id);
      if (r.createdBy !== me.name && !me.owner) throw new HttpError(403, "Only whoever asked for this week can take its plan off");
      r.plan = null;
    });
    await rm(planFile(id), { force: true });
    return json(res, 200, { ok: true });
  }
  throw new HttpError(404, "Not found");
}

async function taskRoutes(req, res, url, p, m, me) {
  // Today's task: the one you have, or a new one if there's a week waiting.
  if (p === "/api/tasks/today" && m === "GET") {
    const out = await db.update((data) => {
      const t = taskFor(data, me, newId, Date.now(), { handouts: url.searchParams.get("handouts") === "1" });
      return { task: t ? taskView(data, t, me) : null, on: !me.noTasks };
    });
    return json(res, 200, out);
  }
  if (p === "/api/tasks/settings" && m === "POST") {
    const body = await readJson(req);
    await db.update((data) => {
      const u = data.users.find((x) => x.name === me.name);
      u.noTasks = body.on === false || undefined;
      // Turning tasks off gives back the one you have.
      if (body.on === false) for (const t of data.tasks ?? []) if (t.user === me.name && (t.status === "assigned" || t.status === "started")) t.status = "skipped";
    });
    return json(res, 200, { on: body.on !== false });
  }
  const one = p.match(/^\/api\/tasks\/([0-9a-f]{16})\/(start|skip|done)$/);
  if (!one || m !== "POST") throw new HttpError(404, "Not found");
  const [, id, action] = one;
  const body = action === "done" ? await readJson(req) : {};
  const out = await db.update((data) => {
    const t = (data.tasks ?? []).find((x) => x.id === id && x.user === me.name);
    if (!t) throw new HttpError(404, "That task isn't yours, or it's gone");
    const r = data.requests.find((x) => x.id === t.requestId);
    if (action === "skip") {
      if (t.status === "assigned" || t.status === "started") t.status = "skipped";
    } else if (action === "start") {
      if (t.status !== "assigned" && t.status !== "started") throw new HttpError(400, t.status === "skipped" ? "You skipped this one" : "This task has finished");
      if (!r) throw new HttpError(404, "That request isn't there any more");
      t.status = "started";
      t.startedAt ??= new Date().toISOString();
    } else {
      if (!r) throw new HttpError(404, "That request isn't there any more");
      // The week you made for it (a "week" request): it's what finishes it, whatever its label says.
      if (r.kind === "week" && body.weekId) {
        const w = findWeek(data, String(body.weekId));
        if (!(w.authors?.length ? w.authors : [w.owner]).includes(me.name)) throw new HttpError(403, "That isn't your week");
        r.weekId = w.id;
        r.courseId ??= w.courseId;
      }
      const st = requestState(data, r);
      // Done, or made partway by you (you ran out of limit): the rest goes back for someone else.
      const yours = st.week && (st.week.authors?.length ? st.week.authors : [st.week.owner]).includes(me.name);
      if (st.status !== "done" && (!yours || r.kind === "hand")) throw new HttpError(400, r.kind === "write" ? "That week still has topics that aren't written" : r.kind === "walk" ? "That week has no coding walkthrough yet" : r.kind === "hand" ? "That topic has no handout yet" : "That week isn't on the marketplace yet");
      t.status = "done";
      t.partial = st.status !== "done" || undefined;
      t.doneAt = new Date().toISOString();
    }
    return { task: taskView(data, t, me), name: r ? `${r.course.name} · ${r.label}` : "" };
  });
  events.log(me.name, `task-${action}`, id, { week: out.name });
  if (action === "done") announceDone().catch((err) => console.error("Announcing done requests failed:", err));
  return json(res, 200, { task: out.task });
}

// Routes

async function api(req, res, url) {
  const p = url.pathname;
  const m = req.method;

  if (p === "/api/stats" && m === "GET") {
    const data = await db.read();
    return json(res, 200, { courses: data.courses.length, weeks: data.weeks.length, people: data.users.length });
  }
  if (p === "/api/signup" && m === "POST") return signup(req, res);
  if (p === "/api/signup-mode" && m === "GET") return json(res, 200, { mode: signupMode(await db.read()) });
  // The admin's message for everyone, shown on the site and in the app. Public, so the app can show it before you connect.
  if (p === "/api/announcement" && m === "GET") {
    const a = (await db.read()).announcement;
    return json(res, 200, { announcement: a && (!a.until || a.until > new Date().toISOString()) ? a : null });
  }
  if (p === "/api/drops" || p.startsWith("/api/drops/")) return dropRoutes(req, res, p, m);
  if (p === "/api/login" && m === "POST") return login(req, res);
  // The terms' current version, and whether you've accepted it (when you're logged in or send a key).
  if (p === "/api/terms" && m === "GET") {
    const who = await authenticate(req);
    const required = who ? who.termsRequired : termsRequired(await db.read());
    // accepted: false only when they're switched on and you haven't (the app asks then).
    return json(res, 200, { version: TERMS_VERSION, url: termsUrl(req), required, accepted: who ? !needsTerms(who) : null });
  }

  const me = await requireUser(req);

  // Accepting the terms, on the site or from the app (which shows them first).
  if (p === "/api/terms" && m === "POST") {
    const body = await readJson(req);
    if (body.accept !== true) throw new HttpError(400, "Tick the box to accept the terms");
    if (body.version !== undefined && body.version !== TERMS_VERSION) throw new HttpError(409, "The terms have changed since you opened them. Read the new version first.", { terms: { version: TERMS_VERSION, url: termsUrl(req) } });
    await db.update((d) => {
      d.users.find((u) => u.name === me.name).termsAccepted = { version: TERMS_VERSION, at: new Date().toISOString(), ip: clientIp(req), via: me.via };
    });
    events.log(me.name, "terms-accept", null, { version: TERMS_VERSION, via: me.via });
    return json(res, 200, { ok: true, version: TERMS_VERSION });
  }
  if (needsTerms(me) && !termsFree(m, p))
    throw new HttpError(403, `Studywise courses has terms of use you need to accept first. Read them and agree at ${termsUrl(req)} (or in the app), then try again.`, { terms: { version: TERMS_VERSION, url: termsUrl(req) } });

  if (p === "/api/me" && m === "GET") return json(res, 200, { user: { name: me.name, owner: Boolean(me.owner), onLeaderboard: !me.hideFromLeaderboard, needsTerms: needsTerms(me), termsVersion: TERMS_VERSION } });
  if (p.startsWith("/api/admin/") && p !== "/api/admin/weeks") return adminRoutes(req, res, p, m);
  if (p === "/api/cloud" || p.startsWith("/api/cloud/")) return cloudRoutes(req, res, url, p, m, me);
  if (p === "/api/requests" || p.startsWith("/api/requests/")) return requestRoutes(req, res, url, p, m, me);
  if (p === "/api/events" && m === "GET") return liveEvents(req, res, me);
  if (p.startsWith("/api/tasks/")) return taskRoutes(req, res, url, p, m, me);

  // The leaderboard: everyone's sharing and (for people syncing through the cloud) studying, for people logged in.
  if (p === "/api/leaderboard" && m === "GET") {
    const data = await db.read();
    const people = data.users
      .filter((u) => !u.hideFromLeaderboard || u.name === me.name)
      .map((u) => {
        const theirs = data.weeks.filter((w) => authorsOfWeek(w).includes(u.name));
        return {
          name: u.name,
          me: u.name === me.name,
          hidden: Boolean(u.hideFromLeaderboard),
          joined: u.createdAt,
          weeks: theirs.length,
          topicsShared: theirs.reduce((n, w) => n + w.writtenCount, 0),
          cardsShared: theirs.reduce((n, w) => n + w.cardCount, 0),
          downloads: theirs.reduce((n, w) => n + (w.downloads ?? 0), 0),
          study: cloud.stats(u.name),
        };
      });
    return json(res, 200, { people });
  }
  if (p === "/api/leaderboard/me" && m === "POST") {
    await requireSession(req);
    const body = await readJson(req);
    await db.update((d) => {
      d.users.find((u) => u.name === me.name).hideFromLeaderboard = body.visible === false || undefined;
    });
    return json(res, 200, { ok: true });
  }
  if (p === "/api/app/me" && m === "GET") return json(res, 200, { user: { name: me.name, owner: Boolean(me.owner) } });

  // The app's profile leaderboards: level and experience, all time and this week. The app sends its numbers; the
  // week's top earner gets bonus coins in the app when they next look (the app keeps track of what it has claimed).
  if (p === "/api/app/profile" && m === "POST") {
    const body = await readJson(req);
    const profile = cleanProfile(body);
    await db.update((d) => {
      const u = d.users.find((x) => x.name === me.name);
      u.profile = { ...profile.profile, updatedAt: new Date().toISOString() };
      // Keep the last dozen weeks; a week is only ever raised by a later report of it.
      const weeks = { ...(u.weekXp ?? {}), ...profile.weeks };
      u.weekXp = Object.fromEntries(Object.entries(weeks).sort((a, b) => b[0].localeCompare(a[0])).slice(0, 12));
    });
    return json(res, 200, { ok: true });
  }
  if (p === "/api/app/leaderboard" && m === "GET") {
    const data = await db.read();
    const now = new Date();
    const week = weekKey(now);
    const lastWeek = weekKey(new Date(now.getTime() - 7 * DAY_MS));
    const shown = data.users.filter((u) => u.profile && u.profile.visible !== false && !u.hideFromLeaderboard && !u.suspended);
    const view = (u) => ({
      name: u.name,
      me: u.name === me.name,
      xp: u.profile.xp,
      level: u.profile.level,
      weekXp: u.weekXp?.[week] ?? 0,
      avatar: u.profile.avatar,
      // Their uploaded picture's version (fetch /api/app/avatars/:name), when that's the picture they use.
      picture: u.profile.avatar === "upload" && u.picture ? u.picture.v : null,
      banner: u.profile.banner,
      // Their uploaded banner's version (fetch /api/app/banners/:name), when that's the banner they use.
      bannerPicture: u.profile.banner === "upload" && u.bannerPicture ? u.bannerPicture.v : null,
      nameStyle: u.profile.nameStyle,
      pet: u.profile.pet ?? null,
    });
    const top = Math.max(0, ...shown.map((u) => u.weekXp?.[lastWeek] ?? 0));
    return json(res, 200, {
      me: me.name,
      week,
      all: shown.filter((u) => u.profile.xp > 0).sort((a, b) => b.profile.xp - a.profile.xp || a.name.localeCompare(b.name)).slice(0, 100).map(view),
      weekly: shown.filter((u) => (u.weekXp?.[week] ?? 0) > 0).sort((a, b) => b.weekXp[week] - a.weekXp[week] || a.name.localeCompare(b.name)).slice(0, 100).map(view),
      lastWeek: top > 0 ? { week: lastWeek, winners: shown.filter((u) => (u.weekXp?.[lastWeek] ?? 0) === top).map((u) => u.name) } : null,
    });
  }
  // Your profile picture, for the leaderboards: up to MAX_AVATAR_MB, PNG, JPEG, WebP or GIF. Sending another replaces it.
  if (p === "/api/app/avatar" && m === "POST") {
    // An image type, which a browser can't send from another site without asking first.
    if (!req.headers["content-type"]?.startsWith("image/")) throw new HttpError(415, "Send the picture as image/png, image/jpeg, image/webp or image/gif");
    const body = await readBody(req, config.maxAvatarBytes, "Profile pictures");
    const type = imageType(body);
    if (!type) throw new HttpError(400, "That isn't a PNG, JPEG, WebP or GIF picture");
    const temp = `${avatarFile(me.name)}.${newId()}.tmp`;
    await writeFile(temp, body);
    await rename(temp, avatarFile(me.name));
    const picture = { type, size: body.length, v: createHash("sha256").update(body).digest("hex").slice(0, 16), at: new Date().toISOString() };
    await db.update((d) => {
      d.users.find((u) => u.name === me.name).picture = picture;
    });
    return json(res, 200, { picture: picture.v });
  }
  if (p === "/api/app/avatar" && m === "DELETE") {
    await rm(avatarFile(me.name), { force: true });
    await db.update((d) => {
      delete d.users.find((u) => u.name === me.name).picture;
    });
    return json(res, 200, { ok: true });
  }
  // Your own banner, for the leaderboards: up to MAX_BANNER_MB, PNG, JPEG, WebP or GIF. Sending another replaces it.
  if (p === "/api/app/banner" && m === "POST") {
    if (!req.headers["content-type"]?.startsWith("image/")) throw new HttpError(415, "Send the banner as image/png, image/jpeg, image/webp or image/gif");
    const body = await readBody(req, config.maxBannerBytes, "Banners");
    const type = imageType(body);
    if (!type) throw new HttpError(400, "That isn't a PNG, JPEG, WebP or GIF picture");
    const temp = `${bannerFile(me.name)}.${newId()}.tmp`;
    await writeFile(temp, body);
    await rename(temp, bannerFile(me.name));
    const banner = { type, size: body.length, v: createHash("sha256").update(body).digest("hex").slice(0, 16), at: new Date().toISOString() };
    await db.update((d) => {
      d.users.find((u) => u.name === me.name).bannerPicture = banner;
    });
    return json(res, 200, { banner: banner.v });
  }
  if (p === "/api/app/banner" && m === "DELETE") {
    await rm(bannerFile(me.name), { force: true });
    await db.update((d) => {
      delete d.users.find((u) => u.name === me.name).bannerPicture;
    });
    return json(res, 200, { ok: true });
  }
  // Someone's profile, opened from the leaderboard: their look, level and the stats summary their app sends.
  const playerMatch = p.match(/^\/api\/app\/players\/([a-z0-9_-]{2,32})$/);
  if (playerMatch && m === "GET") {
    const u = (await db.read()).users.find((x) => x.name === playerMatch[1]);
    if (!onBoards(u, me) || !u.profile) throw new HttpError(404, "That person isn't on the leaderboards");
    const week = weekKey(new Date());
    return json(res, 200, {
      player: {
        name: u.name,
        me: u.name === me.name,
        joined: u.createdAt,
        xp: u.profile.xp,
        level: u.profile.level,
        weekXp: u.weekXp?.[week] ?? 0,
        avatar: u.profile.avatar,
        picture: u.profile.avatar === "upload" && u.picture ? u.picture.v : null,
        banner: u.profile.banner,
        bannerPicture: u.profile.banner === "upload" && u.bannerPicture ? u.bannerPicture.v : null,
        nameStyle: u.profile.nameStyle,
        pet: u.profile.pet ?? null,
        stats: u.profile.stats ?? null,
      },
    });
  }
  // Someone's picture, for people who can see them on the leaderboards (or their own).
  const avatarMatch = p.match(/^\/api\/app\/avatars\/([a-z0-9_-]{2,32})$/);
  if (avatarMatch && m === "GET") {
    const u = (await db.read()).users.find((x) => x.name === avatarMatch[1]);
    const visible = u && (u.name === me.name || (u.profile?.visible !== false && !u.hideFromLeaderboard && !u.suspended));
    if (!visible || !u.picture) throw new HttpError(404, "No picture");
    let bytes;
    try {
      bytes = await readFile(avatarFile(u.name));
    } catch {
      throw new HttpError(404, "No picture");
    }
    return send(res, 200, bytes, u.picture.type, {
      "cache-control": "private, max-age=86400",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    });
  }

  // Someone's banner, on the same terms as their picture.
  const bannerMatch = p.match(/^\/api\/app\/banners\/([a-z0-9_-]{2,32})$/);
  if (bannerMatch && m === "GET") {
    const u = (await db.read()).users.find((x) => x.name === bannerMatch[1]);
    const visible = u && (u.name === me.name || (u.profile?.visible !== false && !u.hideFromLeaderboard && !u.suspended));
    if (!visible || !u.bannerPicture) throw new HttpError(404, "No banner");
    let bytes;
    try {
      bytes = await readFile(bannerFile(u.name));
    } catch {
      throw new HttpError(404, "No banner");
    }
    return send(res, 200, bytes, u.bannerPicture.type, {
      "cache-control": "private, max-age=86400",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    });
  }

  // Admins mark a course as a handout course: a handout for each of its topics is given out as tasks.
  const handoutsMatch = p.match(/^\/api\/courses\/([0-9a-f]{16})\/handouts$/);
  if (handoutsMatch && m === "POST") {
    if (!me.owner) throw new HttpError(403, "Only admins can do this");
    const on = (await readJson(req)).on !== false;
    const name = await db.update((data) => {
      const c = data.courses.find((x) => x.id === handoutsMatch[1]);
      if (!c) throw new HttpError(404, "That course isn't on the marketplace any more");
      c.handouts = on || undefined;
      return c.name;
    });
    events.log(me.name, "handouts", handoutsMatch[1], { course: name, on });
    return json(res, 200, { handouts: on });
  }

  // Admins mark weeks of a course as having no content (no lectures that week): nobody asks for them or is given them.
  const noContentMatch = p.match(/^\/api\/courses\/([0-9a-f]{16})\/no-content$/);
  if (noContentMatch && m === "POST") {
    if (!me.owner) throw new HttpError(403, "Only admins can do this");
    const body = await readJson(req);
    const number = Number(body.number);
    if (!Number.isInteger(number) || number < 1 || number > WEEKS_PER_MODULE) throw new HttpError(400, `Modules have weeks 1 to ${WEEKS_PER_MODULE}`);
    const out = await db.update((data) => {
      const c = data.courses.find((x) => x.id === noContentMatch[1]);
      if (!c) throw new HttpError(404, "That course isn't on the marketplace any more");
      const set = new Set(noContentOf(c));
      if (body.on === false) set.delete(number);
      else set.add(number);
      c.noContent = [...set].sort((a, b) => a - b);
      return { name: c.name, noContent: c.noContent };
    });
    events.log(me.name, "no-content", noContentMatch[1], { course: out.name, week: number, on: body.on !== false });
    return json(res, 200, { noContent: out.noContent });
  }

  if (p === "/api/logout" && m === "POST") {
    await requireSession(req);
    await db.update((d) => {
      d.sessions = d.sessions.filter((s) => s.hash !== me.sessionHash);
    });
    return json(res, 200, { ok: true }, { "set-cookie": sessionCookie("", 0) });
  }

  if (p === "/api/password" && m === "POST") {
    await requireSession(req);
    const body = await readJson(req);
    if (!(await verifyPassword(String(body.current ?? ""), me.hash))) throw new HttpError(400, "Your current password is wrong");
    const hash = await hashPassword(validPassword(body.next));
    await db.update((d) => {
      d.users.find((u) => u.name === me.name).hash = hash;
      // Every other session ends.
      d.sessions = d.sessions.filter((s) => s.user !== me.name || s.hash === me.sessionHash);
    });
    return json(res, 200, { ok: true });
  }

  // API keys, made and removed on the site only.
  if (p === "/api/keys" && m === "GET") {
    await requireSession(req);
    const data = await db.read();
    const keys = data.keys.filter((k) => k.user === me.name).map(({ id, label, prefix, createdAt, lastUsed }) => ({ id, label, prefix, createdAt, lastUsed: lastUsed ?? null }));
    return json(res, 200, { keys });
  }
  if (p === "/api/keys" && m === "POST") {
    await requireSession(req);
    const body = await readJson(req);
    const label = String(body.label ?? "").replace(/\s+/g, " ").trim().slice(0, 60) || "Studywise";
    const key = newApiKey();
    const info = await db.update((d) => {
      if (d.keys.filter((k) => k.user === me.name).length >= config.maxKeysPerUser) throw new HttpError(400, `You can have ${config.maxKeysPerUser} keys. Delete one you don't use first.`);
      const k = { id: newId(), user: me.name, label, hash: hashToken(key), prefix: key.slice(0, KEY_PREFIX.length + 6), createdAt: new Date().toISOString() };
      d.keys.push(k);
      return { id: k.id, label, prefix: k.prefix, createdAt: k.createdAt, lastUsed: null };
    });
    return json(res, 200, { key, info });
  }
  const keyMatch = p.match(/^\/api\/keys\/([0-9a-f]{16})$/);
  if (keyMatch && m === "DELETE") {
    await requireSession(req);
    await db.update((d) => {
      d.keys = d.keys.filter((k) => !(k.id === keyMatch[1] && k.user === me.name));
    });
    return json(res, 200, { ok: true });
  }

  // Browsing.
  if (p === "/api/courses" && m === "GET") {
    const data = await db.read();
    const q = norm(url.searchParams.get("q")).slice(0, 200);
    const sort = url.searchParams.get("sort") === "popular" ? "popular" : "recent";
    const courses = data.courses.filter((c) => matchesQuery(data, c, q)).map((c) => courseView(data, c, me));
    courses.sort(sort === "popular" ? (a, b) => b.downloads - a.downloads || b.updatedAt.localeCompare(a.updatedAt) : (a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return json(res, 200, { courses: courses.slice(0, 300) });
  }
  const courseMatch = p.match(/^\/api\/courses\/([0-9a-f]{16})$/);
  if (courseMatch && m === "GET") {
    const data = await db.read();
    const c = data.courses.find((x) => x.id === courseMatch[1]);
    if (!c) throw new HttpError(404, "That course isn't on the marketplace any more");
    const tests = (data.courseTests ?? []).filter((t) => t.courseId === c.id).sort((a, b) => a.writtenAt.localeCompare(b.writtenAt)).map(courseTestView);
    return json(res, 200, { course: { ...courseView(data, c, me), weeks: courseWeeks(data, c).map((w) => weekView(w, me)), tests: tests.filter((t) => !isWorksheet(t)), worksheets: tests.filter(isWorksheet) } });
  }

  // Whole-course end-of-course tests: yours replaced all at once from the app, and each fetched with its questions.
  const testsMatch = p.match(/^\/api\/courses\/([0-9a-f]{16})\/tests$/);
  if (testsMatch && m === "PUT") return putCourseTests(req, res, me, testsMatch[1]);
  const testMatch = p.match(/^\/api\/courses\/([0-9a-f]{16})\/tests\/([0-9a-f]{16})$/);
  if (testMatch && m === "GET") {
    const [, courseId, key] = testMatch;
    const data = await db.read();
    const t = (data.courseTests ?? []).find((x) => x.key === key && x.courseId === courseId);
    const body = t && (await readFile(testFile(key), "utf8").then(JSON.parse, () => null));
    if (!body) throw new HttpError(404, "That test isn't on the marketplace any more");
    // Downloads count when someone adds it, not when its author or an admin on the site looks at it.
    if (t.owner !== me.name && !(me.owner && me.via === "session")) {
      await db.update((d) => {
        const x = (d.courseTests ?? []).find((y) => y.key === key);
        if (x) x.downloads = (x.downloads ?? 0) + 1;
      });
      events.log(me.name, "test-download", key, { test: t.name, course: data.courses.find((c) => c.id === courseId)?.name ?? "", author: t.owner });
    }
    return json(res, 200, { test: body });
  }
  if (testMatch && m === "DELETE") {
    const [, courseId, key] = testMatch;
    const gone = await db.update((d) => {
      const t = (d.courseTests ?? []).find((x) => x.key === key && x.courseId === courseId);
      if (!t) throw new HttpError(404, "That test isn't on the marketplace any more");
      if (t.owner !== me.name && !me.owner) throw new HttpError(403, "That isn't your test");
      d.courseTests = d.courseTests.filter((x) => x !== t);
      return t;
    });
    await rm(testFile(key), { force: true });
    events.log(me.name, "test-delete", key, { test: gone.name, author: gone.owner, byAdmin: gone.owner !== me.name });
    return json(res, 200, { ok: true });
  }

  if (p === "/api/mine" && m === "GET") {
    const data = await db.read();
    const weeks = data.weeks
      .filter((w) => w.owner === me.name)
      .map((w) => ({ ...weekView(w, me), courseName: data.courses.find((c) => c.id === w.courseId)?.name ?? "" }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return json(res, 200, { weeks });
  }

  // Everything published, for the site owner to take down anything that shouldn't be there.
  if (p === "/api/admin/weeks" && m === "GET") {
    if (!me.owner) throw new HttpError(403, "Only the site owner can see this");
    const data = await db.read();
    const weeks = data.weeks
      .map((w) => ({ ...weekView(w, me), courseName: data.courses.find((c) => c.id === w.courseId)?.name ?? "" }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return json(res, 200, { weeks });
  }

  if (p === "/api/weeks" && m === "POST") return publishWeek(req, res, url, me);
  if (p === "/api/weeks/merge" && m === "POST") return mergeWeeks(req, res, url, me);
  const walkMatch = p.match(/^\/api\/weeks\/([0-9a-f]{16})\/walkthrough$/);
  if (walkMatch && m === "POST") return addWalkthrough(req, res, me, walkMatch[1]);

  const handoutMatch = p.match(/^\/api\/weeks\/([0-9a-f]{16})\/handout$/);
  if (handoutMatch && m === "POST") return addHandout(req, res, me, handoutMatch[1]);

  if (p === "/api/similar" && m === "POST") {
    const body = await readJson(req, 64 * 1024);
    return json(res, 200, { matches: similarWeeks(await db.read(), body, me) });
  }

  const weekMatch = p.match(/^\/api\/weeks\/([0-9a-f]{16})(\/file)?$/);
  if (weekMatch && m === "GET" && weekMatch[2]) {
    const data = await db.read();
    const w = findWeek(data, weekMatch[1]);
    const file = weekFile(w.id);
    const { size } = await stat(file);
    // Downloads count when someone adds it in the app, not when its author or an admin on the site looks at it.
    if (w.owner !== me.name && !(me.owner && me.via === "session")) {
      await db.update((d) => {
        const x = d.weeks.find((y) => y.id === w.id);
        if (x) x.downloads++;
      });
      events.log(me.name, "download", w.id, { week: `${data.courses.find((c) => c.id === w.courseId)?.name ?? ""} · ${w.label}`, author: w.owner });
    }
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": size,
      "content-disposition": `attachment; filename="${w.id}.studyweek"`,
      // Which version this is, by this server's clock: the app records it, so a computer whose clock is behind doesn't keep updating to it.
      "x-updated-at": w.updatedAt,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    createReadStream(file).pipe(res);
    return;
  }
  if (weekMatch && !weekMatch[2] && m === "DELETE") {
    const gone = await db.update((d) => {
      const w = findWeek(d, weekMatch[1]);
      if (!canChange(w, me)) throw new HttpError(403, "That isn't your week");
      d.weeks = d.weeks.filter((x) => x.id !== w.id);
      const name = `${d.courses.find((c) => c.id === w.courseId)?.name ?? ""} · ${w.label}`;
      dropEmptyCourses(d);
      return { name, author: w.owner };
    });
    await rm(weekFile(weekMatch[1]), { force: true });
    await tidyTests();
    events.log(me.name, "take-down", weekMatch[1], { week: gone.name, author: gone.author, byAdmin: gone.author !== me.name });
    events.resolveWeek(weekMatch[1], me.name);
    return json(res, 200, { ok: true });
  }

  // Reporting a published week (from the app or the site): it goes in the admins' queue.
  const reportMatch = p.match(/^\/api\/weeks\/([0-9a-f]{16})\/report$/);
  if (reportMatch && m === "POST") {
    const body = await readJson(req);
    const reason = String(body.reason ?? "");
    if (!REPORT_REASONS[reason]) throw new HttpError(400, "Pick a reason");
    const data = await db.read();
    const w = findWeek(data, reportMatch[1]);
    if (w.owner === me.name) throw new HttpError(400, "That's your own week: take it down from its ⋯ menu instead.");
    const weekName = `${data.courses.find((c) => c.id === w.courseId)?.name ?? ""} · ${w.label}`;
    events.report({ reporter: me.name, weekId: w.id, weekName, author: w.owner, reason, note: String(body.note ?? "").slice(0, 1000) });
    events.log(me.name, "report", w.id, { week: weekName, reason });
    return json(res, 200, { ok: true });
  }

  throw new HttpError(404, "Not found");
}

// Pages: /account serves account.html, and so on.
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");
const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2" };
const PAGE_HEADERS = {
  "content-security-policy": "default-src 'self'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  // Browsers recheck pages and scripts on each visit, so an update shows up straight away.
  "cache-control": "no-cache",
};

async function page(req, res, url) {
  if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "Not allowed");
  const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  const file = /^[a-z0-9-]+\.[a-z0-9]+$/.test(name) ? name : /^[a-z0-9-]+$/.test(name) ? `${name}.html` : null;
  const type = file && TYPES[path.extname(file)];
  const body = type && (await readFile(path.join(PUBLIC, file)).catch(() => null));
  if (body) return send(res, 200, req.method === "HEAD" ? "" : body, type, type === "font/woff2" ? { ...PAGE_HEADERS, "cache-control": "public, max-age=31536000" } : PAGE_HEADERS);
  const notFound = await readFile(path.join(PUBLIC, "404.html")).catch(() => "Not found");
  send(res, 404, notFound, "text/html; charset=utf-8", PAGE_HEADERS);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (!url.pathname.startsWith("/api/")) return await page(req, res, url);
    await api(req, res, url);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) console.error(err);
    if (!res.headersSent) json(res, status, { error: status === 500 ? "Something went wrong on the server" : err.message, ...(status !== 500 && err.extra ? err.extra : {}) });
    else res.destroy();
    // Stop reading a body we've refused (too big, wrong type).
    if (!req.complete) req.resume();
  }
});
// Courses used to belong to whoever published to them first, and only exact
// names matched. Now they're shared, under any of their names: merge courses
// that are the same (see lib/courses.js), and drop the owner.
await db.update((data) => {
  const kept = [];
  for (const c of [...data.courses].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    delete c.owner;
    const keep = kept.find((k) => sameCourse(courseKey(k.name, k.module), courseKey(c.name, c.module)));
    if (!keep) {
      kept.push(c);
      continue;
    }
    for (const w of data.weeks) if (w.courseId === c.id) w.courseId = keep.id;
    for (const t of data.courseTests ?? []) if (t.courseId === c.id) t.courseId = keep.id;
    keep.name = betterName(keep.name, c.name);
    keep.module ||= c.module;
    keep.level ||= c.level;
    if (c.updatedAt > keep.updatedAt) keep.updatedAt = c.updatedAt;
  }
  data.courses = kept;
});

// Requests done before the server started: already old news, not announced again.
await db.update((data) => {
  for (const r of data.requests ?? []) {
    const st = requestState(data, r);
    if (st.status === "done" && st.week) r.announced ??= st.week.id;
  }
});

// Daily snapshots of every cloud account that changed, kept two weeks (checked hourly).
async function recordToday() {
  const o = await adminOverview();
  events.recordDaily({ people: o.totals.people, weeks: o.totals.weeks, storage: o.storage.weeks + o.storage.db + o.storage.leftovers.bytes + o.storage.cloud + o.storage.snapshots, cloud: o.storage.cloud });
}

const snapshot = () => {
  // Today's totals, for the charts on the admin page.
  recordToday().catch((err) => console.error("Daily totals failed:", err));
  try {
    const n = cloud.snapshotAll();
    if (n) console.log(`Snapshotted ${n} cloud account${n === 1 ? "" : "s"}`);
  } catch (err) {
    console.error("Snapshots failed:", err);
  }
};
setTimeout(snapshot, 5 * 1000).unref();

// Weeks published before tests (or coding walkthroughs) were listed: read them from each one's file, once.
async function listTests() {
  const data = await db.read();
  const todo = data.weeks.filter((w) => w.test === undefined || w.courseTests === undefined || w.walkthrough === undefined).map((w) => w.id);
  if (!todo.length) return;
  const found = new Map();
  for (const id of todo) {
    const buf = await readFile(weekFile(id)).catch(() => null);
    found.set(id, { test: buf ? await weekTestOf(buf) : null, courseTests: buf ? ((await weekCourseTestsOf(buf)) ?? []) : [], walkthrough: buf ? await weekWalkthroughOf(buf) : null });
  }
  await db.update((d) => {
    for (const w of d.weeks) {
      const f = found.get(w.id);
      if (!f) continue;
      if (w.test === undefined) w.test = f.test;
      if (w.courseTests === undefined) w.courseTests = f.courseTests;
      if (w.walkthrough === undefined) w.walkthrough = f.walkthrough;
    }
  });
  const n = [...found.values()].filter((f) => f.test).length;
  const ct = [...found.values()].reduce((k, f) => k + f.courseTests.length, 0);
  const wt = [...found.values()].filter((f) => f.walkthrough).length;
  console.log(`Listed the tests of ${todo.length} older week${todo.length === 1 ? "" : "s"} (${n} with an end-of-week test, ${ct} end-of-course tests, ${wt} with a coding walkthrough)`);
}
setTimeout(() => listTests().catch((err) => console.error("Listing older weeks' tests failed:", err)), 2 * 1000).unref();
// Uploads nobody collected go a day after they were opened.
const sweepDrops = () => drops.sweep().catch((err) => console.error("Deleting old uploads failed:", err));
void sweepDrops();
setInterval(sweepDrops, 10 * 60 * 1000).unref();
setTimeout(tidyTests, 10 * 1000).unref();
setInterval(snapshot, HOUR_MS).unref();

server.requestTimeout = 15 * 60 * 1000;
server.listen(config.port, config.host, () => console.log(`studywise-server on ${config.host}:${config.port}`));
