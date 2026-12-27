// Runs the server on a spare port with a throwaway data folder, and drives it
// like the site and the app do.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import JSZip from "jszip";
import { inspectWeek, weekTestOf, weekWalkthroughOf } from "../lib/studyweek.js";
import { courseCode, courseKey, courseTitle, likelySameCourse, sameCourse, weekNumber } from "../lib/courses.js";

const PDF = Buffer.from("%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n");
const sig = (seed) => Array.from({ length: 128 }, (_, i) => (i * 2654435761 + seed) >>> 0);

function weekJson(over = {}) {
  const content = { title: "Photoelectric effect", goal: "Explain it", sections: [{ heading: "Work function", notes: "…", figure: { fileId: "f1", page: 2 } }], check: [] };
  return {
    app: "studywise-courses",
    kind: "week",
    format: 1,
    exportedAt: new Date().toISOString(),
    course: { name: "Quantum 101", module: "PHYS101", level: "first year" },
    week: { id: "w1", course_id: "c1", label: "Week 1", position: 0, status: "ready", planned_with: JSON.stringify({ model: "sonnet", effort: null, provider: "claude" }) },
    files: [{ id: "f1", name: "lecture.pdf", path: "files/lecture.pdf" }],
    topics: [
      { id: "t1", key: "w1t1", position: 0, status: "ready", plan: JSON.stringify({ title: "Photoelectric effect", sections: ["Work function"] }), content: JSON.stringify(content), level: "standard", versions: "{}", written_with: JSON.stringify({ standard: { model: "opus", effort: "high", provider: "claude" } }) },
      { id: "t2", key: "w1t2", position: 1, status: "planned", plan: JSON.stringify({ title: "Compton scattering", sections: ["Setup", "Shift"] }), content: null, versions: "{}", written_with: "{}" },
    ],
    cards: [{ id: "k1", front: "What is the work function?", back: "The minimum energy to free an electron" }],
    fingerprint: { v: 1, sig: sig(1), hashes: [] },
    ...over,
  };
}

async function weekZip({ json = weekJson(), files = { "files/files/lecture.pdf": PDF } } = {}) {
  const zip = new JSZip();
  zip.file("week.json", JSON.stringify(json));
  for (const [p, b] of Object.entries(files)) zip.file(p, b);
  return zip.generateAsync({ type: "nodebuffer" });
}

describe("course names", () => {
  it("reads module codes, and not years", () => {
    assert.equal(courseCode("Software Engineering 1 (COMP23311)"), "COMP23311");
    assert.equal(courseCode("PHYS 1001 Mechanics"), "PHYS1001");
    assert.equal(courseCode("comp23311 notes"), "COMP23311");
    assert.equal(courseCode("History 1900 to 2000"), null);
    assert.equal(courseCode("Software Engineering 1"), null);
  });

  it("matches the same course under different names", () => {
    const same = (a, b) => sameCourse(courseKey(a), courseKey(b));
    assert.ok(same("Software Engineering 1 (COMP23311)", "Software Engineering 1"));
    assert.ok(same("Introduction to AI (COMP24011)", "Intro to AI"));
    assert.ok(same("Programming Languages & Paradigms (COMP26020)", "programming languages and paradigms"));
    assert.ok(same("COMP23111", "Databases (COMP23111)"));
    assert.ok(!same("Database Systems (COMP23111)", "Database Systems (CS3200)"));
    assert.ok(!same("Software Engineering 1", "Software Engineering 2"));
    assert.equal(courseTitle("The Theory of Computation"), "theory of computation");
  });

  it("suggests weeks from courses that look the same, but not different numbers or codes", () => {
    const like = (a, b) => likelySameCourse({ name: a }, { name: b });
    assert.ok(like("Databases", "Database Systems"));
    assert.ok(like("Intro to AI", "AI"));
    assert.ok(like("Software Engineering 1", "Software Engineering 1 (COMP23311)"));
    assert.ok(!like("Database Systems", "Distributed Systems"));
    assert.ok(!like("Software Engineering 1", "Software Engineering 2"));
    assert.ok(!like("Database Systems (COMP23111)", "Database Systems (CS3200)"));
    assert.equal(weekNumber("Week 9: Testing"), 9);
    assert.equal(weekNumber("Revision"), null);
  });
});

describe("upload checks", () => {
  it("reads a real week", async () => {
    const m = await inspectWeek(await weekZip());
    assert.equal(m.course.name, "Quantum 101");
    assert.equal(m.writtenCount, 1);
    assert.equal(m.topicCount, 2);
    assert.deepEqual(m.topics[1].sections, ["Setup", "Shift"]);
    assert.deepEqual(m.writtenWith, [{ model: "opus", effort: "high", provider: "claude", count: 1 }]);
    assert.equal(m.plannedWith.model, "sonnet");
    assert.equal(m.hashes.length, 1);
    // No end-of-week test in this one.
    assert.equal(m.test, null);
  });

  it("lists a week's end-of-week test, and a damaged one doesn't stop the week", async () => {
    const test = JSON.stringify({ difficulty: "exam", questions: [{ type: "mcq" }, { type: "short" }, { type: "mcq" }], written_at: "2026-12-01T00:00:00Z", last: null, best: null });
    const m = await inspectWeek(await weekZip({ json: weekJson({ week: { ...weekJson().week, test } }) }));
    assert.deepEqual(m.test, { questions: 3, difficulty: "exam" });
    const broken = await inspectWeek(await weekZip({ json: weekJson({ week: { ...weekJson().week, test: "{not json" } }) }));
    assert.equal(broken.test, null);
    assert.equal(broken.topicCount, 2);
    // The same, read from a stored file (weeks published before tests were listed).
    assert.deepEqual(await weekTestOf(await weekZip({ json: weekJson({ week: { ...weekJson().week, test } }) })), { questions: 3, difficulty: "exam" });
    assert.equal(await weekTestOf(Buffer.from("not a zip")), null);
  });

  it("lists a week's coding walkthroughs: the week's own and its topics'", async () => {
    const walk = (n, language) => JSON.stringify({ title: "Loops", language, steps: Array.from({ length: n }, () => ({ read: "x", exercises: [{}] })), progress: { step: 0, done: [] } });
    const base = weekJson();
    assert.equal((await inspectWeek(await weekZip({ json: base }))).walkthrough, null);
    const json = weekJson({ week: { ...base.week, walkthrough: walk(6, "Python") }, topics: base.topics.map((t, i) => (i === 0 ? { ...t, walkthrough: walk(3, "Python") } : t)) });
    const m = await inspectWeek(await weekZip({ json }));
    assert.deepEqual(m.walkthrough, { steps: 6, language: "Python", topics: 1 });
    // Only a topic's own: still listed. A damaged one isn't, and doesn't stop the week.
    const topicOnly = weekJson({ topics: base.topics.map((t, i) => (i === 0 ? { ...t, walkthrough: walk(2, null) } : t)) });
    assert.deepEqual((await inspectWeek(await weekZip({ json: topicOnly }))).walkthrough, { steps: 0, language: null, topics: 1 });
    assert.equal((await inspectWeek(await weekZip({ json: weekJson({ week: { ...base.week, walkthrough: "{bad" } }) }))).walkthrough, null);
    // From a stored file (weeks published before walkthroughs were listed).
    assert.deepEqual(await weekWalkthroughOf(await weekZip({ json })), { steps: 6, language: "Python", topics: 1 });
    assert.equal(await weekWalkthroughOf(Buffer.from("not a zip")), null);
  });

  const refuses = async (buf, re) => assert.rejects(inspectWeek(buf), (e) => e.status === 400 && re.test(e.message));

  it("refuses anything that isn't a Studywise week", async () => {
    await refuses(Buffer.from("hello"), /isn't a .studyweek/);
    await refuses(await weekZip({ json: { ...weekJson(), app: "other" } }), /wasn't made by Studywise/);
    await refuses(await weekZip({ json: { ...weekJson(), topics: weekJson().topics.map((t) => ({ ...t, status: "planned", content: null })) } }), /none of its topics are written/);
  });

  it("refuses files that aren't what they say", async () => {
    await refuses(await weekZip({ files: { "files/files/lecture.pdf": Buffer.from("MZ\x90\x00 not a pdf") } }), /isn't really a .pdf/);
    const exe = { ...weekJson(), files: [{ id: "f1", name: "tool.exe", path: "files/tool.exe" }] };
    await refuses(await weekZip({ json: exe, files: { "files/files/tool.exe": Buffer.from("MZ") } }), /.exe files can't be in a week/);
  });

  it("refuses extra or missing files and odd paths", async () => {
    await refuses(await weekZip({ files: { "files/files/lecture.pdf": PDF, "evil.sh": Buffer.from("rm -rf") } }), /something extra/);
    await refuses(await weekZip({ files: {} }), /listed but not in the file/);
    const up = { ...weekJson(), files: [{ id: "f1", name: "x.pdf", path: "../x.pdf" }] };
    await refuses(await weekZip({ json: up }), /damaged/);
  });
});

describe("site and app", () => {
  const port = 3900 + Math.floor(Math.random() * 90);
  const base = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(path.join(tmpdir(), "swm-"));
  let server;
  before(async () => {
    server = spawn(process.execPath, ["server.js"], { cwd: path.resolve(import.meta.dirname, ".."), env: { ...process.env, PORT: String(port), DATA_DIR: dir, TRUST_PROXY: "0", SIGNUPS_PER_DAY: "100", DROP_AWAY_MS: "3000" }, stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((ok) => server.stdout.once("data", ok));
  });
  after(() => {
    server.kill();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = async (p, { method = "GET", body, cookie, key, type } = {}) => {
    const headers = {};
    if (cookie) headers.cookie = cookie;
    if (key) headers.authorization = `Bearer ${key}`;
    if (body !== undefined) headers["content-type"] = type ?? "application/json";
    const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : type ? body : JSON.stringify(body) });
    const isJson = res.headers.get("content-type")?.startsWith("application/json");
    return { status: res.status, data: isJson ? await res.json() : Buffer.from(await res.arrayBuffer()), res };
  };

  async function account(name) {
    const r = await call("/api/signup", { method: "POST", body: { name, password: "correct horse", acceptTerms: true } });
    assert.equal(r.status, 200);
    const cookie = r.res.headers.get("set-cookie").split(";")[0];
    const k = await call("/api/keys", { method: "POST", body: { label: "Mac" }, cookie });
    assert.match(k.data.key, /^swm_/);
    return { cookie, key: k.data.key };
  }

  it("serves the pages", async () => {
    const r = await fetch(`${base}/account`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-security-policy"), /default-src 'self'/);
    assert.equal((await fetch(`${base}/../server.js`)).status, 404);
    assert.equal((await fetch(`${base}/lib/config.js`)).status, 404);
  });

  it("needs a key or a login", async () => {
    assert.equal((await call("/api/courses")).status, 401);
    assert.equal((await call("/api/courses", { key: "swm_nope" })).status, 401);
  });

  it("publishes, lists, finds similar, downloads and deletes", async () => {
    const alex = await account("alex");
    const sam = await account("sam");
    // Keys are made on the site only.
    assert.equal((await call("/api/keys", { method: "POST", body: {}, key: alex.key })).status, 403);

    const pub = await call("/api/weeks", { method: "POST", body: await weekZip(), key: alex.key, type: "application/zip" });
    assert.equal(pub.status, 200, JSON.stringify(pub.data));
    const weekId = pub.data.week.id;

    // Not a Studywise file: refused.
    const bad = await call("/api/weeks", { method: "POST", body: Buffer.from("PK\x03\x04junk"), key: alex.key, type: "application/zip" });
    assert.equal(bad.status, 400);

    // Publishing the same week again replaces it.
    const again = await call("/api/weeks", { method: "POST", body: await weekZip(), key: alex.key, type: "application/zip" });
    assert.equal(again.data.week.id, weekId);

    const list = await call("/api/courses?q=quantum", { key: sam.key });
    assert.equal(list.data.courses.length, 1);
    const c = list.data.courses[0];
    assert.deepEqual(c.authors, ["alex"]);
    assert.equal(c.models[0].model, "opus");
    const full = await call(`/api/courses/${c.id}`, { key: sam.key });
    assert.equal(full.data.course.weeks[0].topics[0].title, "Photoelectric effect");
    assert.equal(full.data.course.weeks[0].test, null);
    assert.equal(full.data.course.weeks[0].plannedWith.model, "sonnet");
    assert.equal((await call("/api/courses?q=biology", { key: sam.key })).data.courses.length, 0);

    // Similar: the same signature matches, a different one doesn't.
    const same = await call("/api/similar", { method: "POST", body: { v: 1, sig: sig(1), hashes: [] }, key: sam.key });
    assert.equal(same.data.matches.length, 1);
    assert.equal(same.data.matches[0].score, 1);
    const other = await call("/api/similar", { method: "POST", body: { v: 1, sig: sig(999), hashes: [] }, key: sam.key });
    assert.equal(other.data.matches.length, 0);
    // The same slides, by their bytes.
    const { createHash } = await import("node:crypto");
    const byFile = await call("/api/similar", { method: "POST", body: { v: 1, sig: null, hashes: [createHash("sha256").update(PDF).digest("hex")] }, key: sam.key });
    assert.equal(byFile.data.matches[0].sameFiles, 1);

    const dl = await call(`/api/weeks/${weekId}/file`, { key: sam.key });
    assert.equal(dl.status, 200);
    assert.ok((await JSZip.loadAsync(dl.data)).file("week.json"));
    assert.equal((await call(`/api/courses/${c.id}`, { key: sam.key })).data.course.downloads, 1);

    // Only the author (or the site owner) can take it down.
    assert.equal((await call(`/api/weeks/${weekId}`, { method: "DELETE", key: sam.key })).status, 403);
    assert.equal((await call(`/api/weeks/${weekId}`, { method: "DELETE", key: alex.key })).status, 200);
    assert.equal((await call("/api/courses", { key: sam.key })).data.courses.length, 0);
  });

  it("keeps end-of-course tests: inside weeks, and whole-course ones with the course", async () => {
    const ann = await account("ann");
    const bob = await account("bob");
    const q = (type) => ({ type, q: "Why?", options: type === "mcq" ? ["a", "b"] : undefined, answer: "a", hint: "", why: "" });
    const test = (id, over = {}) => ({ id, name: `Test ${id}`, written_at: "2026-12-01T10:00:00.000Z", setup: { kinds: ["mcq", "explain"], mcqCount: 2, essayCount: 1, difficulty: "medium" }, questions: [q("mcq"), q("mcq"), q("explain")], ...over });
    const named = (label, extra = {}) => weekZip({ json: { ...weekJson(), course: { name: "Optics 3", module: "", level: "" }, week: { ...weekJson().week, label }, ...extra } });
    const post = async (key, buf) => call("/api/weeks", { method: "POST", body: await buf, key, type: "application/zip" });

    // Tests for a week ride inside it; broken ones are left out, not refused.
    const w1 = (await post(ann.key, named("Week 1", { courseTests: [test("w", { weeks: ["Week 1"] }), { id: "broken" }] }))).data.week;
    assert.equal(w1.courseTests.length, 1);
    assert.deepEqual({ ...w1.courseTests[0] }, { id: "w", name: "Test w", mcq: 2, essay: 1, difficulty: "medium", weeks: ["Week 1"], writtenAt: "2026-12-01T10:00:00.000Z", author: "ann" });

    // Sending the same week again unchanged keeps its version; a change gives it a new one.
    await new Promise((ok) => setTimeout(ok, 20));
    const same = (await post(ann.key, named("Week 1", { courseTests: [test("w", { weeks: ["Week 1"] }), { id: "broken" }] }))).data.week;
    assert.equal(same.updatedAt, w1.updatedAt);
    const changed = (await post(ann.key, named("Week 1", { courseTests: [] }))).data.week;
    assert.notEqual(changed.updatedAt, w1.updatedAt);
    // The download says which version it is.
    assert.equal((await call(`/api/weeks/${w1.id}/file`, { key: bob.key })).res.headers.get("x-updated-at"), changed.updatedAt);

    const courseId = w1.courseId;
    // Only someone with a week in the course; a missing course isn't "Not found" (the app reads that as no such call).
    assert.equal((await call(`/api/courses/${courseId}/tests`, { method: "PUT", body: { tests: [test("x")] }, key: bob.key })).status, 403);
    const gone = await call(`/api/courses/0000000000000000/tests`, { method: "PUT", body: { tests: [] }, key: ann.key });
    assert.equal(gone.status, 404);
    assert.notEqual(gone.data.error, "Not found");

    const put = await call(`/api/courses/${courseId}/tests`, { method: "PUT", body: { tests: [test("a"), test("b", { weeks: ["Week 2"] })] }, key: ann.key });
    assert.equal(put.status, 200, JSON.stringify(put.data));
    assert.equal(put.data.tests.length, 2);
    assert.ok(put.data.tests.every((t) => t.author === "ann" && /^[0-9a-f]{16}$/.test(t.id)));
    // One for weeks its author didn't publish is kept with the course, saying which weeks.
    assert.deepEqual(put.data.tests.map((t) => [t.name, t.weeks]), [["Test a", null], ["Test b", ["Week 2"]]]);
    const course = (await call(`/api/courses/${courseId}`, { key: bob.key })).data.course;
    assert.deepEqual(course.tests.map((t) => t.name).sort(), ["Test a", "Test b"]);
    assert.equal(course.testCount, 2);

    // Fetched with its questions; a download counts when it isn't the author's.
    const id = course.tests.find((t) => t.name === "Test a").id;
    const one = await call(`/api/courses/${courseId}/tests/${id}`, { key: bob.key });
    assert.equal(one.data.test.questions.length, 3);
    assert.equal(one.data.test.id, "a");
    assert.equal((await call(`/api/courses/${courseId}`, { key: bob.key })).data.course.tests.find((t) => t.id === id).downloads, 1);

    // Cram papers go the same way, listed as cram papers with their sitting.
    const withPaper = await call(`/api/courses/${courseId}/tests`, { method: "PUT", body: { tests: [test("a"), test("p", { kind: "cram", cram: { minutes: 45, answerMinutes: 32 } })] }, key: ann.key });
    const paper = withPaper.data.tests.find((t) => t.kind === "cram");
    assert.deepEqual([paper.name, paper.minutes, paper.mcq], ["Test p", 45, 2]);
    assert.equal(withPaper.data.tests.find((t) => t.name === "Test a").kind, undefined);
    assert.deepEqual((await call(`/api/courses/${courseId}/tests/${paper.id}`, { key: bob.key })).data.test.cram, { minutes: 45, answerMinutes: 32 });

    // Worksheets too, listed apart from tests; one without mark points is left out.
    const sheet = (id, over = {}) => ({ id, kind: "worksheet", name: `Sheet ${id}`, written_at: "2026-12-01T10:00:00.000Z", questions: [{ topic: "Light", q: "Show it.", answer: "Like so.", points: ["Method", "Answer"] }], ...over });
    const sheets = await call(`/api/courses/${courseId}/tests`, { method: "PUT", body: { tests: [test("a"), sheet("s"), sheet("bad", { questions: [{ q: "No marks", answer: "", points: [] }] })] }, key: ann.key });
    assert.equal(sheets.status, 200);
    const listed = (await call(`/api/courses/${courseId}`, { key: bob.key })).data.course;
    assert.deepEqual([listed.tests.map((t) => t.name), listed.testCount], [["Test a"], 1]);
    assert.deepEqual(listed.worksheets.map((t) => [t.name, t.kind, t.essay, t.marks]), [["Sheet s", "worksheet", 1, 2]]);
    assert.deepEqual((await call(`/api/courses/${courseId}/tests/${listed.worksheets[0].id}`, { key: bob.key })).data.test.questions[0].points, ["Method", "Answer"]);
    const inWeek = (await post(ann.key, named("Week 1", { courseTests: [test("w", { weeks: ["Week 1"] }), sheet("w1", { weeks: ["Week 1"] })] }))).data.week;
    assert.deepEqual([inWeek.courseTests.map((t) => t.name), inWeek.worksheets.map((t) => [t.name, t.author, t.marks])], [["Test w"], [["Sheet w1", "ann", 2]]]);

    // Sending again replaces all of yours (same id keeps its downloads); [] takes them down.
    const again = await call(`/api/courses/${courseId}/tests`, { method: "PUT", body: { tests: [test("a", { name: "Mock exam" })] }, key: ann.key });
    assert.deepEqual(again.data.tests.map((t) => [t.id, t.name, t.downloads]), [[id, "Mock exam", 1]]);
    // Only the author or an admin takes one down.
    assert.equal((await call(`/api/courses/${courseId}/tests/${id}`, { method: "DELETE", key: bob.key })).status, 403);
    await call(`/api/courses/${courseId}/tests`, { method: "PUT", body: { tests: [] }, key: ann.key });
    assert.equal((await call(`/api/courses/${courseId}`, { key: bob.key })).data.course.tests.length, 0);
    assert.equal((await call(`/api/courses/${courseId}/tests/${id}`, { key: bob.key })).status, 404);

    // A course with no weeks left takes its tests with it.
    await call(`/api/courses/${courseId}/tests`, { method: "PUT", body: { tests: [test("c")] }, key: ann.key });
    await call(`/api/weeks/${w1.id}`, { method: "DELETE", key: ann.key });
    assert.equal((await call(`/api/courses/${courseId}`, { key: bob.key })).status, 404);
  });

  it("shares a course between everyone who publishes to its name; weeks stay theirs", async () => {
    const kim = await account("kim");
    const lee = await account("lee");
    const named = (name, label) => weekZip({ json: { ...weekJson(), course: { name, module: "", level: "" }, week: { ...weekJson().week, label } } });
    const post = async (key, buf) => (await call("/api/weeks", { method: "POST", body: await buf, key, type: "application/zip" })).data.week;
    const k1 = await post(kim.key, named("Thermo 2", "Week 1"));
    const l1 = await post(lee.key, named("thermo  2", "Week 1"));
    const l2 = await post(lee.key, named("Thermo 2", "Week 2"));
    assert.equal(new Set([k1.courseId, l1.courseId, l2.courseId]).size, 1);
    assert.notEqual(k1.id, l1.id);
    // Lee publishing their Week 1 again replaces only Lee's.
    assert.equal((await post(lee.key, named("Thermo 2", "Week 1"))).id, l1.id);
    const { course } = (await call(`/api/courses/${k1.courseId}`, { key: kim.key })).data;
    assert.deepEqual(course.authors, ["lee", "kim"]);
    assert.equal(course.mine, true);
    assert.deepEqual(course.weeks.map((w) => `${w.label}:${w.author}:${w.mine}`), ["Week 1:kim:true", "Week 1:lee:false", "Week 2:lee:false"]);
    // Kim can't take Lee's week down; when everyone's weeks are gone, so is the course.
    assert.equal((await call(`/api/weeks/${l1.id}`, { method: "DELETE", key: kim.key })).status, 403);
    for (const [w, k] of [[k1, kim], [l1, lee], [l2, lee]]) await call(`/api/weeks/${w.id}`, { method: "DELETE", key: k.key });
    assert.equal((await call(`/api/courses/${k1.courseId}`, { key: kim.key })).status, 404);
  });

  it("puts the same course under different names together, and keeps the name with the code", async () => {
    const a = await account("ana");
    const b = await account("ben");
    // No files, so the only content match is the signature.
    const zip = (name, label, seed) => weekZip({ json: { ...weekJson(), files: [], course: { name, module: "", level: "" }, week: { ...weekJson().week, label }, fingerprint: { v: 1, sig: sig(seed), hashes: [] } }, files: {} });
    const post = async (key, buf) => (await call("/api/weeks", { method: "POST", body: await buf, key, type: "application/zip" })).data.week;
    const w1 = await post(a.key, zip("Software Engineering 1", "Week 1", 101));
    const w2 = await post(b.key, zip("Software Engineering 1 (COMP23311)", "Week 2", 102));
    assert.equal(w2.courseId, w1.courseId);
    let { course } = (await call(`/api/courses/${w1.courseId}`, { key: a.key })).data;
    assert.equal(course.name, "Software Engineering 1 (COMP23311)");
    // A different code is a different course, whatever the title.
    const w3 = await post(b.key, zip("Software Engineering 1 (CS1001)", "Week 1", 103));
    assert.notEqual(w3.courseId, w1.courseId);
    // A name that doesn't match, from the same material as a published week: that week's course.
    const w4 = await post(b.key, zip("SE one", "Week 1 again", 101));
    assert.equal(w4.courseId, w1.courseId);
    for (const [w, k] of [[w1, a], [w2, b], [w3, b], [w4, b]]) await call(`/api/weeks/${w.id}`, { method: "DELETE", key: k.key });
  });

  it("finds the same week of a similarly named course, with no slides to compare", async () => {
    const a = await account("cat");
    const b = await account("dan");
    const zip = (name, label, seed) => weekZip({ json: { ...weekJson(), files: [], course: { name, module: "", level: "" }, week: { ...weekJson().week, label }, fingerprint: { v: 1, sig: sig(seed), hashes: [] } }, files: {} });
    const post = async (buf) => (await call("/api/weeks", { method: "POST", body: await buf, key: a.key, type: "application/zip" })).data.week;
    const w9 = await post(zip("Database Systems (COMP23111)", "Week 9", 201));
    const w8 = await post(zip("Database Systems (COMP23111)", "Week 8", 202));
    const ask = async (course, week) => (await call("/api/similar", { method: "POST", body: { v: 1, sig: null, hashes: [], course, week }, key: b.key })).data.matches;
    const m = await ask("Databases", "Week 9");
    assert.deepEqual(m.map((x) => [x.week.id, x.sameWeek]), [[w9.id, true]]);
    assert.equal((await ask("Databases", "Week 10")).length, 0);
    assert.equal((await ask("Distributed Systems", "Week 9")).length, 0);
    assert.equal((await ask("Database Systems (CS3200)", "Week 9")).length, 0);
    for (const w of [w9, w8]) await call(`/api/weeks/${w.id}`, { method: "DELETE", key: a.key });
  });

  it("merges copies of a week into one for everyone, only when nothing is lost", async () => {
    const mia = await account("mia");
    const noa = await account("noa");
    const oli = await account("oli");
    const base = weekJson();
    const extraTopic = { id: "t3", key: "w1t3", position: 2, status: "ready", plan: JSON.stringify({ title: "Wave-particle duality", sections: ["Both at once"] }), content: JSON.stringify({ title: "Wave-particle duality", goal: "", sections: [{ heading: "Both at once", notes: "…", figure: null }], check: [] }), level: "standard", versions: "{}", written_with: "{}" };
    const extraCard = { id: "k2", front: "What is a photon?", back: "A packet of light" };
    const week3 = (json) => weekZip({ json: { ...json, course: { name: "Optics 7", module: "", level: "" }, week: { ...json.week, label: "Week 3" } } });
    const post = async (key, buf, q = "") => call(`/api/weeks${q}`, { method: "POST", body: await buf, key, type: "application/zip" });
    const merge = async (key, ids, buf) => call(`/api/weeks/merge?ids=${ids.join(",")}`, { method: "POST", body: await buf, key, type: "application/zip" });

    const a = (await post(mia.key, week3(base))).data.week;
    const b = (await post(noa.key, week3({ ...base, topics: [...base.topics, extraTopic], cards: [...base.cards, extraCard] }))).data.week;
    assert.equal(a.courseId, b.courseId);
    await call(`/api/weeks/${a.id}/file`, { key: noa.key });

    // Less than Noa's copy (no third topic, no second card): refused.
    const short = await merge(oli.key, [a.id, b.id], week3(base));
    assert.equal(short.status, 400);
    assert.match(short.data.error, /less in it than noa's copy/);

    // Everything from both: one week for everyone, credited to both authors.
    const full = week3({ ...base, topics: [...base.topics, extraTopic], cards: [...base.cards, extraCard] });
    const m = await merge(oli.key, [a.id, b.id], full);
    assert.equal(m.status, 200, JSON.stringify(m.data));
    assert.deepEqual(m.data.week.authors, ["mia", "noa"]);
    assert.equal(m.data.week.merged, true);
    assert.equal(m.data.week.downloads, 1);
    assert.deepEqual(new Set(m.data.replaced), new Set([a.id, b.id]));
    const { course } = (await call(`/api/courses/${a.courseId}`, { key: mia.key })).data;
    assert.deepEqual(course.weeks.map((w) => w.id), [m.data.week.id]);
    assert.equal((await call(`/api/weeks/${a.id}/file`, { key: mia.key })).status, 404);

    // Noa publishing their copy again is told where it went (by name or by the old id), instead of making a new copy.
    const again = await post(noa.key, week3(base));
    assert.equal(again.status, 409);
    assert.equal(again.data.mergedInto, m.data.week.id);
    assert.equal((await post(noa.key, week3(base), `?replace=${b.id}`)).data.mergedInto, m.data.week.id);
    // Merging more into it keeps the same week.
    const more = await merge(noa.key, [m.data.week.id], full);
    assert.equal(more.data.week.id, m.data.week.id);

    // Only whoever merged it (or the site owner) can take it down.
    assert.equal((await call(`/api/weeks/${m.data.week.id}`, { method: "DELETE", key: mia.key })).status, 403);
    assert.equal((await call(`/api/weeks/${m.data.week.id}`, { method: "DELETE", key: oli.key })).status, 200);
  });

  it("has terms of use that lock nothing until an admin switches them on, then everyone (admins too) accepts them first", async () => {
    const file = path.join(dir, "db.json");
    const forget = (name) => {
      const d = JSON.parse(readFileSync(file, "utf8"));
      delete d.users.find((u) => u.name === name).termsAccepted;
      writeFileSync(file, JSON.stringify(d));
    };
    const admin = await account("termsboss");
    execFileSync(process.execPath, ["manage.js", "make-owner", "termsboss"], { cwd: path.resolve(import.meta.dirname, ".."), env: { ...process.env, DATA_DIR: dir } });

    // Off (the default): no tick box needed, nobody is asked, nothing is locked.
    const off = await call("/api/signup", { method: "POST", body: { name: "termsold", password: "correct horse" } });
    assert.equal(off.status, 200);
    const old = { cookie: off.res.headers.get("set-cookie").split(";")[0] };
    old.key = (await call("/api/keys", { method: "POST", body: { label: "Mac" }, cookie: old.cookie })).data.key;
    const terms = (await call("/api/terms", { key: old.key })).data;
    assert.deepEqual([terms.required, terms.accepted], [false, true]);
    assert.match(terms.url, /\/terms$/);
    assert.equal((await call("/api/terms")).data.accepted, null);
    assert.equal((await call("/api/cloud", { key: old.key })).status, 200);
    assert.equal((await call("/api/me", { key: old.key })).data.user.needsTerms, false);
    assert.deepEqual((await call("/api/admin/settings", { cookie: admin.cookie })).data.requireTerms, false);

    // An admin switches them on: sign-ups need the box ticked, and accounts that haven't accepted can only accept them.
    assert.equal((await call("/api/admin/settings", { method: "PATCH", cookie: admin.cookie, body: { requireTerms: "yes" } })).status, 400);
    assert.equal((await call("/api/admin/settings", { method: "PATCH", cookie: admin.cookie, body: { requireTerms: true } })).status, 200);
    assert.equal((await call("/api/signup", { method: "POST", body: { name: "noterms", password: "correct horse" } })).status, 400);
    assert.deepEqual((await call("/api/terms")).data.required, true);
    const blocked = await call("/api/cloud", { key: old.key });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.data.terms.version, terms.version);
    assert.match(blocked.data.error, /terms of use/);
    assert.equal((await call("/api/courses", { cookie: old.cookie })).status, 403);
    assert.equal((await call("/api/app/leaderboard", { key: old.key })).status, 403);
    assert.equal((await call("/api/me", { key: old.key })).data.user.needsTerms, true);
    assert.equal((await call("/api/terms", { key: old.key })).data.accepted, false);
    assert.equal((await call("/api/keys", { cookie: old.cookie })).status, 200);
    assert.equal((await call("/api/app/me", { key: old.key })).data.user.name, "termsold");
    // Accepting: the box has to be ticked, for the version on show; from the app (a key) or the site.
    assert.equal((await call("/api/terms", { method: "POST", key: old.key, body: { accept: false } })).status, 400);
    assert.equal((await call("/api/terms", { method: "POST", key: old.key, body: { accept: true, version: "1999-01-01" } })).status, 409);
    assert.equal((await call("/api/terms", { method: "POST", key: old.key, body: { accept: true, version: terms.version } })).status, 200);
    assert.equal((await call("/api/cloud", { key: old.key })).status, 200);
    forget("termsold");
    assert.equal((await call("/api/terms", { method: "POST", cookie: old.cookie, body: { accept: true } })).status, 200);
    assert.equal((await call("/api/courses", { cookie: old.cookie })).status, 200);
    const accepted = JSON.parse(readFileSync(file, "utf8")).users.find((u) => u.name === "termsold").termsAccepted;
    assert.deepEqual([accepted.version, accepted.via, typeof accepted.ip], [terms.version, "session", "string"]);

    // Admins too, and they see who accepted what.
    assert.deepEqual((await call("/api/admin/users/termsold", { cookie: admin.cookie })).data.user.terms, { version: terms.version, at: accepted.at, via: "session", current: true });
    forget("termsboss");
    assert.equal((await call("/api/admin/overview", { cookie: admin.cookie })).status, 403);
    assert.equal((await call("/api/me", { cookie: admin.cookie })).data.user.needsTerms, true);

    // Switched off again: nothing locked, even for people who never accepted.
    assert.equal((await call("/api/terms", { method: "POST", cookie: admin.cookie, body: { accept: true } })).status, 200);
    assert.equal((await call("/api/admin/settings", { method: "PATCH", cookie: admin.cookie, body: { requireTerms: false } })).status, 200);
    forget("termsboss");
    assert.equal((await call("/api/admin/overview", { cookie: admin.cookie })).status, 200);
  });

  it("deleting a key stops it working", async () => {
    const pat = await account("pat");
    const { keys } = (await call("/api/keys", { cookie: pat.cookie })).data;
    await call(`/api/keys/${keys[0].id}`, { method: "DELETE", cookie: pat.cookie });
    assert.equal((await call("/api/app/me", { key: pat.key })).status, 401);
  });

  it("lets an admin see everything, what it takes up, and look after it", async () => {
    const kim = await account("adminkim");
    const lee = await account("authorlee");
    const pub = await call("/api/weeks", { method: "POST", body: await weekZip({ json: weekJson({ course: { name: "Admin Test", module: "ADM9", level: "" }, fingerprint: { v: 1, sig: sig(77), hashes: [] } }) }), key: lee.key, type: "application/zip" });
    assert.equal(pub.status, 200, JSON.stringify(pub.data));
    const weekId = pub.data.week.id;

    // Not an admin yet: no way in.
    assert.equal((await call("/api/admin/overview", { cookie: kim.cookie })).status, 403);
    execFileSync(process.execPath, ["manage.js", "make-owner", "adminkim"], { cwd: path.resolve(import.meta.dirname, ".."), env: { ...process.env, DATA_DIR: dir } });
    // Admin from the site only, never with an API key.
    assert.equal((await call("/api/admin/overview", { key: kim.key })).status, 403);

    const overview = async () => (await call("/api/admin/overview", { cookie: kim.cookie })).data;
    let o = await overview();
    const week = o.weeks.find((w) => w.id === weekId);
    assert.ok(week.bytes > 0 && !week.missing);
    assert.equal(o.users.find((u) => u.name === "authorlee").bytes, week.bytes);
    assert.equal(o.users.find((u) => u.name === "adminkim").owner, true);
    assert.ok(o.courses.find((c) => c.id === week.courseId).bytes >= week.bytes);
    assert.ok(o.storage.weeks >= week.bytes && o.storage.db > 0 && o.storage.disk.total > 0);
    assert.equal(o.totals.people, o.users.length);

    // An admin downloading a week from the site doesn't count as a download.
    assert.equal((await call(`/api/weeks/${weekId}/file`, { cookie: kim.cookie })).status, 200);
    assert.equal((await overview()).weeks.find((w) => w.id === weekId).downloads, 0);

    // Files no week uses show up, and clean up.
    writeFileSync(path.join(dir, "weeks", "0123456789abcdef.studyweek"), "x".repeat(10));
    assert.deepEqual((await overview()).storage.leftovers, { count: 1, bytes: 10 });
    assert.deepEqual((await call("/api/admin/cleanup", { method: "POST", body: {}, cookie: kim.cookie })).data, { count: 1, bytes: 10 });

    // Rename a course.
    await call(`/api/admin/courses/${week.courseId}`, { method: "PATCH", body: { name: "Admin Testing", module: "ADM10" }, cookie: kim.cookie });
    assert.equal((await overview()).courses.find((c) => c.id === week.courseId).module, "ADM10");

    // A new password for someone: the old one stops working, the new one logs in.
    const { password } = (await call("/api/admin/users/authorlee/password", { method: "POST", body: {}, cookie: kim.cookie })).data;
    assert.equal((await call("/api/login", { method: "POST", body: { name: "authorlee", password: "correct horse" } })).status, 401);
    assert.equal((await call("/api/login", { method: "POST", body: { name: "authorlee", password } })).status, 200);
    assert.ok((await overview()).users.find((u) => u.name === "authorlee").lastLogin);

    // Admins can make and remove admins, but not remove themselves.
    await call("/api/admin/users/authorlee", { method: "PATCH", body: { owner: true }, cookie: kim.cookie });
    assert.equal((await overview()).users.find((u) => u.name === "authorlee").owner, true);
    await call("/api/admin/users/authorlee", { method: "PATCH", body: { owner: false }, cookie: kim.cookie });
    assert.equal((await call("/api/admin/users/adminkim", { method: "PATCH", body: { owner: false }, cookie: kim.cookie })).status, 400);
    assert.equal((await call("/api/admin/users/adminkim", { method: "DELETE", cookie: kim.cookie })).status, 400);

    // Deleting someone takes their weeks (and the files) with them.
    assert.equal((await call("/api/admin/users/authorlee", { method: "DELETE", cookie: kim.cookie })).data.weeks, 1);
    o = await overview();
    assert.ok(!o.users.some((u) => u.name === "authorlee") && !o.weeks.some((w) => w.id === weekId));
    assert.equal((await call("/api/app/me", { key: lee.key })).status, 401);
  });
  it("syncs a library through the cloud between devices, with files, a limit and snapshots", async () => {
    const owner = await account("cloudboss");
    const uma = await account("cloudyuma");
    execFileSync(process.execPath, ["manage.js", "make-owner", "cloudboss"], { cwd: path.resolve(import.meta.dirname, ".."), env: { ...process.env, DATA_DIR: dir } });
    const mac = { id: "dev-mac", name: "MacBook", kind: "computer" };
    const phone = { id: "dev-phone", name: "Pixel", kind: "phone" };
    const push = (changes, device = mac) => call("/api/cloud/push", { method: "POST", body: { changes, done: true, device }, key: uma.key });
    const pull = async (since, device) => (await call("/api/cloud/pull", { method: "POST", body: { since, device }, key: uma.key })).data;
    const ch = (pk, at, origin, row) => ({ tbl: "notes", pk, at, origin, deleted: !row, ...(row ? { row } : {}) });

    assert.equal((await call("/api/cloud", { key: uma.key })).data.on, false);
    assert.equal((await push([ch("n1", "2026-01-01T00:00:00.000Z", "dev-mac", { id: "n1", title: "Mac's" }), ch("n2", "2026-01-01T00:00:00.000Z", "dev-mac", { id: "n2", title: "Two" })])).data.applied, 2);

    // The phone gets the Mac's rows; the Mac doesn't get its own back.
    let page = await pull(0, phone);
    assert.deepEqual(page.changes.map((c) => c.row.title), ["Mac's", "Two"]);
    assert.equal((await pull(0, mac)).changes.length, 0);

    // The later change wins; an older one is ignored; a deletion travels as a tombstone.
    await push([ch("n1", "2026-01-02T00:00:00.000Z", "dev-phone", { id: "n1", title: "Phone's" })], phone);
    assert.equal((await push([ch("n1", "2026-01-01T12:00:00.000Z", "dev-mac", { id: "n1", title: "Stale" })])).data.skipped, 1);
    await push([ch("n2", "2026-01-03T00:00:00.000Z", "dev-phone", null)], phone);
    page = await pull(page.next, mac);
    assert.deepEqual(page.changes.map((c) => [c.pk, c.deleted, c.row?.title]), [["n1", false, "Phone's"], ["n2", true, undefined]]);

    // Big rows (long topics) come down a few at a time, so each page is quick on a slow connection; none are lost.
    const big = Array.from({ length: 12 }, (_, i) => ch(`big${i}`, "2026-01-04T00:00:00.000Z", "dev-mac", { id: `big${i}`, title: `Big ${i}`, body: "x".repeat(60_000) }));
    await push(big);
    const got = [];
    let pages = 0;
    for (let since = page.next, more = true; more; pages++) {
      const p = await pull(since, phone);
      assert.ok(JSON.stringify(p.changes).length < 400_000, "a page stays small");
      got.push(...p.changes.map((c) => c.pk));
      since = p.next;
      more = p.more;
    }
    assert.ok(pages >= 3, `came down in ${pages} pages`);
    for (let i = 0; i < 12; i++) assert.ok(got.includes(`big${i}`));

    // Files: what's missing, then up and down.
    const have = await call("/api/cloud/have", { method: "POST", body: { attachments: ["a.png"], courseFiles: ["f1"] }, key: uma.key });
    assert.deepEqual(have.data, { attachments: ["a.png"], courseFiles: ["f1"] });
    assert.equal((await call("/api/cloud/course-file?id=f1", { method: "PUT", body: { data: Buffer.from("slides").toString("base64") }, key: uma.key })).status, 200);
    assert.equal((await call(`/api/cloud/file?u=${encodeURIComponent("studywise-file://attachments/a.png")}`, { method: "PUT", body: { data: Buffer.from("png").toString("base64") }, key: uma.key })).status, 200);
    assert.equal((await call("/api/cloud/course-file?id=f1", { key: uma.key })).data.toString(), "slides");
    assert.equal((await call("/api/cloud/course-file?id=../../db.json", { key: uma.key })).status, 400);
    assert.deepEqual((await call("/api/cloud/have", { method: "POST", body: { attachments: ["a.png"], courseFiles: ["f1"] }, key: uma.key })).data, { attachments: [], courseFiles: [] });

    // Someone else's cloud is theirs alone.
    assert.equal((await call("/api/cloud/pull", { method: "POST", body: { since: 0, device: mac }, key: owner.key })).data.changes.length, 0);

    // Status shows the devices and what it takes up.
    const st = (await call("/api/cloud", { key: uma.key })).data;
    assert.equal(st.on, true);
    assert.deepEqual(st.devices.map((d) => d.name).sort(), ["MacBook", "Pixel"]);
    assert.ok(st.usage.files >= 9 && st.quota > 0);

    // The admin can shrink the limit, and a push past it is refused.
    await call("/api/admin/users/cloudyuma/cloud", { method: "PATCH", body: { quotaGb: 0.000001 }, cookie: owner.cookie });
    assert.equal((await push([ch("n3", "2026-01-04T00:00:00.000Z", "dev-mac", { id: "n3", title: "x".repeat(2000) })])).status, 413);
    await call("/api/admin/users/cloudyuma/cloud", { method: "PATCH", body: { quotaGb: 5 }, cookie: owner.cookie });
    const o = (await call("/api/admin/overview", { cookie: owner.cookie })).data;
    assert.equal(o.users.find((u) => u.name === "cloudyuma").cloud.on, true);
    assert.ok(o.storage.cloud > 0);
  });

  it("ranks everyone on the leaderboard, with study stats for people syncing through the cloud", async () => {
    const ana = await account("boardana");
    const ben = await account("boardben");
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const now = new Date().toISOString();
    const row = (tbl, pk, r) => ({ tbl, pk, at: now, origin: "dev-ana", deleted: false, row: r });
    await call("/api/cloud/push", {
      method: "POST",
      key: ana.key,
      body: {
        device: { id: "dev-ana", name: "Mac", kind: "computer" },
        changes: [
          row("study_time", `${today}\u001fdev-ana`, { day: today, device: "dev-ana", seconds: 1800 }),
          row("study_time", `${yesterday}\u001fdev-ana`, { day: yesterday, device: "dev-ana", seconds: 600 }),
          row("review_log", "c1\u001fx\u001fflashcard", { card_id: "c1", deck_id: "d", rating: 3, source: "flashcard", at: now }),
          row("topics", "t1", { id: "t1", progress: JSON.stringify({ done: true, answered: 10, correct: 8 }) }),
          row("topics", "t2", { id: "t2", progress: JSON.stringify({ done: false, answered: 5, correct: 5 }) }),
        ],
      },
    });
    let board = (await call("/api/leaderboard", { cookie: ben.cookie })).data.people;
    const a = board.find((p) => p.name === "boardana");
    assert.deepEqual([a.study.seconds, a.study.secondsWeek, a.study.reviews, a.study.streak, a.study.topicsDone, a.study.answered, a.study.correct], [2400, 2400, 1, 2, 1, 15, 13]);
    assert.equal(board.find((p) => p.name === "boardben").study, null);
    assert.equal(board.find((p) => p.name === "boardben").me, true);
    // Hidden: gone for everyone else, still there (marked) for them.
    await call("/api/leaderboard/me", { method: "POST", body: { visible: false }, cookie: ana.cookie });
    board = (await call("/api/leaderboard", { cookie: ben.cookie })).data.people;
    assert.ok(!board.some((p) => p.name === "boardana"));
    assert.equal((await call("/api/leaderboard", { cookie: ana.cookie })).data.people.find((p) => p.me).hidden, true);
    assert.equal((await call("/api/leaderboard")).status, 401);
  });

  it("keeps the app's profile leaderboards, this week and all time, and names last week's winner", async () => {
    const cleo = await account("xpcleo");
    const dev = await account("xpdev");
    const key = (d) => {
      const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
      t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
      return `${t.getUTCFullYear()}-W${String(Math.ceil(((t - Date.UTC(t.getUTCFullYear(), 0, 1)) / 86400000 + 1) / 7)).padStart(2, "0")}`;
    };
    const week = key(new Date());
    const last = key(new Date(Date.now() - 7 * 86400000));
    const send = (who, body) => call("/api/app/profile", { method: "POST", key: who.key, body });
    assert.equal((await send(cleo, { xp: 900, level: 6, weeks: { [week]: 120, [last]: 400 }, avatar: "fox", banner: "ocean", nameStyle: "mint", pet: { species: "otter", rarity: "rare" } })).status, 200);
    assert.equal((await send(dev, { xp: 1500, level: 8, weeks: { [week]: 60, [last]: 150 }, avatar: "javascript:alert(1)", banner: "<b>" })).status, 200);
    assert.equal((await send(dev, { xp: -5, level: 1 })).status, 400);
    const r = (await call("/api/app/leaderboard", { key: cleo.key })).data;
    assert.equal(r.week, week);
    assert.deepEqual(r.all.map((p) => p.name).filter((n) => n.startsWith("xp")), ["xpdev", "xpcleo"]);
    assert.deepEqual(r.weekly.map((p) => p.name).filter((n) => n.startsWith("xp")), ["xpcleo", "xpdev"]);
    assert.deepEqual(r.lastWeek, { week: last, winners: ["xpcleo"] });
    const c = r.all.find((p) => p.name === "xpcleo");
    assert.deepEqual([c.me, c.avatar, c.banner, c.nameStyle, c.pet.species], [true, "fox", "ocean", "mint", "otter"]);
    const d = r.all.find((p) => p.name === "xpdev");
    assert.deepEqual([d.avatar, d.banner], ["owl", "plain"]);
    // A profile picture: only real pictures, up to the limit, shown once the app says it's the one in use.
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
    const up = (who, body, type = "image/png") => call("/api/app/avatar", { method: "POST", key: who.key, body, type });
    assert.equal((await up(cleo, Buffer.from("<svg onload=alert(1)>"), "image/svg+xml")).status, 400);
    assert.equal((await up(cleo, png, "text/plain")).status, 415);
    assert.equal((await up(cleo, Buffer.concat([png, Buffer.alloc(5_000_001)]))).status, 413);
    const pic = await up(cleo, png);
    assert.equal(pic.status, 200);
    assert.equal(r.all.find((p) => p.name === "xpcleo").picture, null);
    await send(cleo, { xp: 900, level: 6, weeks: { [week]: 120, [last]: 400 }, avatar: "upload" });
    const withPic = (await call("/api/app/leaderboard", { key: dev.key })).data.all.find((p) => p.name === "xpcleo");
    assert.equal(withPic.picture, pic.data.picture);
    const got = await call("/api/app/avatars/xpcleo", { key: dev.key });
    assert.equal(got.status, 200);
    assert.equal(got.res.headers.get("content-type"), "image/png");
    assert.equal(got.res.headers.get("x-content-type-options"), "nosniff");
    assert.ok(got.data.equals(png));
    assert.equal((await call("/api/app/avatars/xpdev", { key: dev.key })).status, 404);
    assert.equal((await call("/api/app/avatars/xpcleo")).status, 401);
    // A banner of their own, the same way: only real pictures, up to its own (smaller) limit.
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 2)]);
    const upBanner = (who, body, type = "image/jpeg") => call("/api/app/banner", { method: "POST", key: who.key, body, type });
    assert.equal((await upBanner(cleo, jpeg, "text/plain")).status, 415);
    assert.equal((await upBanner(cleo, Buffer.from("<svg onload=alert(1)>"), "image/svg+xml")).status, 400);
    assert.equal((await upBanner(cleo, Buffer.concat([jpeg, Buffer.alloc(2_000_001)]))).status, 413);
    const ban = await upBanner(cleo, jpeg);
    assert.equal(ban.status, 200);
    assert.equal((await call("/api/app/leaderboard", { key: dev.key })).data.all.find((p) => p.name === "xpcleo").bannerPicture, null);
    await send(cleo, { xp: 900, level: 6, weeks: { [week]: 120, [last]: 400 }, avatar: "upload", banner: "upload" });
    const withBanner = (await call("/api/app/leaderboard", { key: dev.key })).data.all.find((p) => p.name === "xpcleo");
    assert.deepEqual([withBanner.banner, withBanner.bannerPicture], ["upload", ban.data.banner]);
    const gotBanner = await call("/api/app/banners/xpcleo", { key: dev.key });
    assert.equal(gotBanner.status, 200);
    assert.equal(gotBanner.res.headers.get("content-type"), "image/jpeg");
    assert.equal(gotBanner.res.headers.get("x-content-type-options"), "nosniff");
    assert.ok(gotBanner.data.equals(jpeg));
    assert.equal((await call("/api/app/banners/xpcleo")).status, 401);
    assert.equal((await call("/api/app/banners/xpdev", { key: dev.key })).status, 404);
    assert.equal((await call("/api/app/players/xpcleo", { key: dev.key })).data.player.bannerPicture, ban.data.banner);
    // Their profile, from the leaderboard: the stats their app sent, cleaned.
    await send(cleo, { xp: 900, level: 6, weeks: { [week]: 120, [last]: 400 }, avatar: "upload", stats: { topics: 12, weeks: 3, decks: 5, reviews: 340, bestStreak: 6, weeklyWins: 1, shares: 2, downloads: 9, achievements: ["first_topic", "<script>", "first_week"], pets: [{ species: "fox", rarity: "rare", count: 2 }, { species: "x", rarity: "nope" }], history: [{ week, start: new Date().toISOString(), xp: 120, reviews: 40 }] } });
    const prof = (await call("/api/app/players/xpcleo", { key: dev.key })).data.player;
    assert.deepEqual([prof.name, prof.level, prof.picture, prof.stats.topics, prof.stats.weeklyWins], ["xpcleo", 6, pic.data.picture, 12, 1]);
    assert.deepEqual(prof.stats.achievements, ["first_topic", "first_week"]);
    assert.deepEqual(prof.stats.pets, [{ species: "fox", rarity: "rare", count: 2 }]);
    assert.equal(prof.stats.history[0].xp, 120);
    assert.equal((await call("/api/app/players/nobodyhere", { key: dev.key })).status, 404);
    assert.equal((await call("/api/app/players/xpcleo")).status, 401);
    // Off the leaderboards: gone for everyone, picture too.
    await send(cleo, { xp: 900, level: 6, weeks: { [week]: 120 }, avatar: "upload", visible: false });
    assert.equal((await call("/api/app/avatars/xpcleo", { key: dev.key })).status, 404);
    assert.equal((await call("/api/app/avatars/xpcleo", { key: cleo.key })).status, 200);
    assert.equal((await call("/api/app/banners/xpcleo", { key: dev.key })).status, 404);
    assert.equal((await call("/api/app/banners/xpcleo", { key: cleo.key })).status, 200);
    assert.equal((await call("/api/app/players/xpcleo", { key: dev.key })).status, 404);
    assert.equal((await call("/api/app/players/xpcleo", { key: cleo.key })).status, 200);
    const after = (await call("/api/app/leaderboard", { key: dev.key })).data;
    assert.ok(!after.all.some((p) => p.name === "xpcleo"));
    assert.deepEqual(after.lastWeek.winners, ["xpdev"]);
    assert.equal((await call("/api/app/avatar", { method: "DELETE", key: cleo.key })).status, 200);
    assert.equal((await call("/api/app/avatars/xpcleo", { key: cleo.key })).status, 404);
    assert.equal((await call("/api/app/banner", { method: "DELETE", key: cleo.key })).status, 200);
    assert.equal((await call("/api/app/banners/xpcleo", { key: cleo.key })).status, 404);
  });

  it("lets an admin control sign-ups, suspend people, handle reports, and see activity and trends", async () => {
    const boss = await account("modboss");
    const pub = await account("modauthor");
    const rep = await account("modreporter");
    execFileSync(process.execPath, ["manage.js", "make-owner", "modboss"], { cwd: path.resolve(import.meta.dirname, ".."), env: { ...process.env, DATA_DIR: dir } });
    const admin = (p, opts = {}) => call(p, { cookie: boss.cookie, ...opts });

    // Taking down an uploaded banner or picture; deleting the account removes its banner file.
    const pic = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 3)]);
    const banned = await account("modbanner");
    for (const kind of ["banner", "avatar"]) assert.equal((await call(`/api/app/${kind}`, { method: "POST", key: banned.key, body: pic, type: "image/jpeg" })).status, 200);
    assert.deepEqual([(await admin("/api/admin/users/modbanner")).data.user.hasBanner, (await admin("/api/admin/users/modbanner")).data.user.hasPicture], [true, true]);
    assert.equal((await call("/api/admin/users/modbanner/banner", { method: "DELETE", cookie: pub.cookie })).status, 403);
    assert.equal((await admin("/api/admin/users/modbanner/banner", { method: "DELETE" })).status, 200);
    assert.equal((await call("/api/app/banners/modbanner", { key: banned.key })).status, 404);
    assert.equal((await call("/api/app/avatars/modbanner", { key: banned.key })).status, 200);
    assert.equal((await admin("/api/admin/users/modbanner/avatar", { method: "DELETE" })).status, 200);
    assert.equal((await call("/api/app/avatars/modbanner", { key: banned.key })).status, 404);
    assert.equal((await admin("/api/admin/users/nobody00/banner", { method: "DELETE" })).status, 404);
    await call("/api/app/banner", { method: "POST", key: banned.key, body: pic, type: "image/jpeg" });
    assert.ok(existsSync(path.join(dir, "banners", "modbanner")));
    assert.equal((await admin("/api/admin/users/modbanner", { method: "DELETE" })).status, 200);
    assert.ok(!existsSync(path.join(dir, "banners", "modbanner")));

    // Invite-only: no code, no account; a code works once.
    await admin("/api/admin/settings", { method: "PATCH", body: { signups: "invite" } });
    assert.equal((await call("/api/signup-mode")).data.mode, "invite");
    assert.equal((await call("/api/signup", { method: "POST", body: { name: "nocode", password: "correct horse", acceptTerms: true } })).status, 403);
    const { invite } = (await admin("/api/admin/invites", { method: "POST", body: { days: 7, note: "for Sam" } })).data;
    assert.equal((await call("/api/signup", { method: "POST", body: { name: "invited", password: "correct horse", invite: invite.code, acceptTerms: true } })).status, 200);
    assert.equal((await call("/api/signup", { method: "POST", body: { name: "invited2", password: "correct horse", invite: invite.code, acceptTerms: true } })).status, 403);
    await admin("/api/admin/settings", { method: "PATCH", body: { signups: "closed" } });
    assert.equal((await call("/api/signup", { method: "POST", body: { name: "closedout", password: "correct horse", acceptTerms: true } })).status, 403);
    await admin("/api/admin/settings", { method: "PATCH", body: { signups: "open" } });

    // A report goes in the queue; taking the week down from it removes the week.
    const week = (await call("/api/weeks", { method: "POST", body: await weekZip({ json: weekJson({ course: { name: "Moderation 101", module: "MOD1", level: "" }, fingerprint: { v: 1, sig: sig(555), hashes: [] } }) }), key: pub.key, type: "application/zip" })).data.week;
    assert.equal((await call(`/api/weeks/${week.id}/report`, { method: "POST", body: { reason: "nope" }, key: rep.key })).status, 400);
    assert.equal((await call(`/api/weeks/${week.id}/report`, { method: "POST", body: { reason: "copyright", note: "Copied from my notes" }, key: rep.key })).status, 200);
    let reports = (await admin("/api/admin/reports?status=open")).data.reports;
    const r = reports.find((x) => x.week_id === week.id);
    assert.equal(r.reporter, "modreporter");
    assert.equal((await admin("/api/admin/overview")).data.totals.openReports >= 1, true);
    await admin(`/api/admin/reports/${r.id}`, { method: "POST", body: { action: "remove" } });
    assert.equal((await call(`/api/weeks/${week.id}/file`, { key: rep.key })).status, 404);
    assert.equal((await admin("/api/admin/reports?status=removed")).data.reports.some((x) => x.id === r.id), true);

    // Suspended: the key and the login stop working, until it's lifted. Admins can't suspend themselves.
    await admin("/api/admin/users/modauthor", { method: "PATCH", body: { suspended: true, reason: "spam" } });
    assert.equal((await call("/api/app/me", { key: pub.key })).status, 403);
    assert.equal((await call("/api/login", { method: "POST", body: { name: "modauthor", password: "correct horse" } })).status, 403);
    assert.equal((await admin("/api/admin/users/modboss", { method: "PATCH", body: { suspended: true } })).status, 400);
    await admin("/api/admin/users/modauthor", { method: "PATCH", body: { suspended: false } });
    assert.equal((await call("/api/app/me", { key: pub.key })).status, 200);

    // Their page: keys (one revoked), weeks, activity.
    const person = (await admin("/api/admin/users/modauthor")).data;
    assert.equal(person.keys.length, 1);
    assert.ok(person.activity.some((a) => a.action === "publish") && person.activity.some((a) => a.action === "suspend"));
    await admin(`/api/admin/users/modauthor/keys/${person.keys[0].id}`, { method: "DELETE" });
    assert.equal((await call("/api/app/me", { key: pub.key })).status, 401);

    // The activity log and the day-by-day trends.
    const log = (await admin("/api/admin/activity?what=take-down")).data.activity;
    assert.ok(log.some((a) => a.target === week.id && a.detail.byAdmin));
    const days = (await admin("/api/admin/trends?days=14")).data.days;
    assert.equal(days.length, 14);
    assert.ok(days.at(-1).signups >= 4 && days.at(-1).published >= 1 && days.at(-1).active >= 1);

    // An announcement for everyone, until it's cleared.
    await admin("/api/admin/announcement", { method: "PUT", body: { text: "Maintenance tonight", level: "warn", days: 1 } });
    assert.equal((await call("/api/announcement")).data.announcement.text, "Maintenance tonight");
    await admin("/api/admin/announcement", { method: "DELETE" });
    assert.equal((await call("/api/announcement")).data.announcement, null);
    // Not for non-admins.
    assert.equal((await call("/api/admin/settings", { cookie: rep.cookie })).status, 403);
  });

  it("restores a cloud account to a snapshot, so every device goes back too", async () => {
    const { openCloud } = await import("../lib/cloud.js");
    const root = mkdtempSync(path.join(tmpdir(), "swc-"));
    const c = openCloud(root);
    const ch = (pk, at, row) => ({ tbl: "notes", pk, at, origin: "dev-a", deleted: !row, ...(row ? { row } : {}) });
    c.push("kim", { changes: [ch("keep", "2026-01-01T00:00:00.000Z", { t: "keep" }), ch("edit", "2026-01-01T00:00:00.000Z", { t: "before" }), ch("gone", "2026-01-01T00:00:00.000Z", { t: "deleted later" })] }, 1e9);
    assert.equal(c.snapshotAll(new Date("2026-01-01T23:00:00Z")), 1);
    c.push("kim", { changes: [ch("edit", "2026-01-02T00:00:00.000Z", { t: "after" }), ch("gone", "2026-01-02T00:00:00.000Z", null), ch("new", "2026-01-02T00:00:00.000Z", { t: "added later" })] }, 1e9);
    const since = c.pull("kim", { since: 0, device: { id: "dev-b" } }).next;
    assert.deepEqual(c.restore("kim", "2026-01-01"), { changed: 3 });
    const back = c.pull("kim", { since, device: { id: "dev-b" } }).changes;
    assert.deepEqual(back.map((x) => [x.pk, x.deleted, x.row?.t]).sort(), [["edit", false, "before"], ["gone", false, "deleted later"], ["new", true, undefined]]);
    // Restored rows carry today's time, so they beat what the devices have.
    assert.ok(back.every((x) => x.at > "2026-01-02T00:00:00.000Z" && x.origin === "cloud"));
    // Old snapshots go after two weeks.
    c.snapshotAll(new Date("2026-01-20T12:00:00Z"));
    assert.deepEqual(c.snapshots("kim").map((s) => s.day), ["2026-01-20"]);
    c.closeAll();
    rmSync(root, { recursive: true, force: true });
  });

  it("doesn't let a device that was behind overwrite newer work, though it wrote later", async () => {
    const { openCloud } = await import("../lib/cloud.js");
    const root = mkdtempSync(path.join(tmpdir(), "swc-"));
    const c = openCloud(root);
    const ch = (origin, at, seen, t) => ({ tbl: "courses", pk: "c1", at, origin, ...(seen === undefined ? {} : { seen }), deleted: false, row: { t } });
    const now = () => c.pull("lee", { since: 0, device: { id: "someone-else" } }).changes[0].row.t;
    // Both devices have the 6 December copy; the laptop keeps working.
    c.push("lee", { changes: [ch("laptop", "2026-12-06T10:00:00.000Z", "2026-12-06T09:00:00.000Z", "6 Dec")] }, 1e9);
    c.push("lee", { changes: [ch("laptop", "2026-12-10T10:57:00.000Z", "2026-12-10T10:50:00.000Z", "newer work")] }, 1e9);
    // The phone, last caught up on the 6th, touches its old copy on the 10th.
    assert.equal(c.push("lee", { changes: [ch("phone", "2026-12-10T12:06:00.000Z", "2026-12-06T10:00:00.000Z", "old copy")] }, 1e9).applied, 0);
    assert.equal(now(), "newer work");
    // Caught up, its next change goes through.
    assert.equal(c.push("lee", { changes: [ch("phone", "2026-12-10T12:30:00.000Z", "2026-12-10T12:20:00.000Z", "from the phone")] }, 1e9).applied, 1);
    assert.equal(now(), "from the phone");
    // Changes from app versions that don't say go by time, as before.
    assert.equal(c.push("lee", { changes: [ch("old-app", "2026-12-10T12:00:00.000Z", undefined, "older app, earlier")] }, 1e9).applied, 0);
    assert.equal(c.push("lee", { changes: [ch("old-app", "2026-12-10T13:00:00.000Z", undefined, "older app, later")] }, 1e9).applied, 1);
    assert.equal(c.pull("lee", { since: 0, device: { id: "x" } }).changes[0].seen, "");
    c.closeAll();
    rmSync(root, { recursive: true, force: true });
  });

  it("doesn't take a device's word that it's up to date when it hasn't fetched since", async () => {
    const { openCloud } = await import("../lib/cloud.js");
    const { DatabaseSync } = await import("node:sqlite");
    const root = mkdtempSync(path.join(tmpdir(), "swc-"));
    let c = openCloud(root);
    const ago = (days, mins = 0) => new Date(Date.now() - days * 86400000 - mins * 60000).toISOString();
    const ch = (origin, at, seen, t, pk = "c1") => ({ tbl: "courses", pk, at, origin, seen, deleted: false, row: { t } });
    const dev = (id) => ({ id, name: id, kind: "computer" });
    const now = (pk = "c1") => c.pull("lee", { since: 0, device: { id: "" } }).changes.find((x) => x.pk === pk)?.row.t;
    c.push("lee", { device: dev("mac"), changes: [ch("mac", ago(22), ago(22), "old copy")] }, 1e9);
    let got = c.pull("lee", { since: 0, device: dev("phone") });
    assert.equal(got.more, false);
    c.closeAll();
    // As this server had it before: no record of when a device caught up, only when it synced.
    const raw = new DatabaseSync(path.join(root, "lee", "sync.sqlite"));
    raw.exec("ALTER TABLE devices DROP COLUMN caught; ALTER TABLE devices DROP COLUMN caught_before");
    raw.prepare("UPDATE devices SET last_sync = ? WHERE id = 'phone'").run(ago(22));
    raw.close();
    c = openCloud(root);
    // The Mac sets the exam date two hours ago. The phone, away three weeks, writes on its old copy saying it's seen everything.
    c.push("lee", { device: dev("mac"), changes: [ch("mac", ago(0, 120), ago(0, 121), "exam date set")] }, 1e9);
    const lie = ch("phone", ago(0, 1), ago(0, 1), "no exam date");
    assert.equal(c.push("lee", { device: dev("phone"), changes: [lie] }, 1e9).applied, 0);
    assert.equal(now(), "exam date set");
    // It's sent the version kept, marked as knowing of its own, so it takes it (wins() there).
    got = c.pull("lee", { since: got.next, device: dev("phone") });
    assert.deepEqual(got.changes.map((x) => [x.row.t, x.seen >= lie.at]), [["exam date set", true]]);
    // Something only it changed still goes up, and once it has fetched, so do its edits.
    assert.equal(c.push("lee", { device: dev("phone"), changes: [ch("phone", ago(0, 1), ago(0, 1), "only here", "c2")] }, 1e9).applied, 1);
    await new Promise((r) => setTimeout(r, 5));
    const later = new Date().toISOString();
    assert.equal(c.push("lee", { device: dev("phone"), changes: [ch("phone", later, later, "moved on the phone")] }, 1e9).applied, 1);
    assert.equal(now(), "moved on the phone");
    // The same when its old copy was written on while it was fetching, and only sent after.
    const raw2 = new DatabaseSync(path.join(root, "lee", "sync.sqlite"));
    raw2.prepare("UPDATE devices SET caught = ?, caught_before = ? WHERE id = 'phone'").run(ago(21), ago(22));
    raw2.close();
    c.push("lee", { device: dev("mac"), changes: [ch("mac", ago(0, 60), ago(0, 61), "date set", "c3")] }, 1e9);
    const midway = ch("phone", new Date().toISOString(), new Date().toISOString(), "no date", "c3");
    await new Promise((r) => setTimeout(r, 5));
    c.pull("lee", { since: 0, device: dev("phone") });
    assert.equal(c.push("lee", { device: dev("phone"), changes: [midway] }, 1e9).applied, 0);
    assert.equal(now("c3"), "date set");
    // One that keeps track, with a clock two minutes slow, isn't refused just after catching up.
    const slow = (mins) => new Date(Date.now() - mins * 60000).toISOString();
    assert.equal(c.push("lee", { device: dev("phone"), changes: [ch("phone", slow(2), slow(3), "slow clock", "c3")] }, 1e9).applied, 1);
    // A device's own later version replaces its earlier one, whatever they say they'd seen.
    assert.equal(c.push("lee", { device: dev("phone"), changes: [ch("phone", new Date(Date.now() + 5).toISOString(), ago(3), "and again")] }, 1e9).applied, 1);
    c.closeAll();
    rmSync(root, { recursive: true, force: true });
  });

  it("takes requests for weeks, hands them out as one task a day, and finishes them when the week is published", async () => {
    const pia = await account("pia");
    const quin = await account("quin");
    const rae = await account("rae");
    const ask = (who, body) => call("/api/requests", { method: "POST", body, key: who.key });
    const today = async (who) => (await call("/api/tasks/today", { key: who.key })).data;

    // 12-week modules, week 6 is reading week.
    assert.match((await ask(pia, { course: { name: "Thermo 201 (PHYS201)" }, number: 6 })).data.error, /reading week/);
    assert.equal((await ask(pia, { course: { name: "Thermo 201 (PHYS201)" }, number: 13 })).status, 400);
    const first = await ask(pia, { course: { name: "Thermo 201 (PHYS201)", level: "second year" }, number: 3 });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    const id = first.data.request.id;
    assert.deepEqual([first.data.request.votes, first.data.request.ready, first.data.request.status], [1, false, "open"]);
    // The same week under another name is the same request: a vote.
    const again = await ask(quin, { course: { name: "thermo 201" }, number: 3 });
    assert.deepEqual([again.data.request.id, again.data.request.votes, again.data.request.voted], [id, 2, true]);

    // Nothing to make it from yet, so nobody gets it.
    assert.equal((await today(quin)).task, null);
    const up = await call(`/api/requests/${id}/files?name=lecture3.pdf`, { method: "POST", body: PDF, key: pia.key, type: "application/octet-stream" });
    assert.equal(up.status, 200, JSON.stringify(up.data));
    assert.equal(up.data.request.ready, true);
    assert.match((await call(`/api/requests/${id}/files?name=tool.exe`, { method: "POST", body: Buffer.from("MZ"), key: pia.key, type: "application/octet-stream" })).data.error, /can't be in a week/);
    assert.equal((await call(`/api/requests/${id}/files?name=x.pdf`, { method: "POST", body: PDF, key: pia.key, type: "text/plain" })).status, 415);

    // Not to whoever asked for help; to someone else; and only one person at a time.
    assert.equal((await today(pia)).task, null);
    const task = (await today(quin)).task;
    assert.deepEqual([task.status, task.request.id], ["assigned", id]);
    assert.equal((await today(rae)).task, null);
    const list = (await call("/api/requests", { key: rae.key })).data.requests;
    assert.equal(list.find((r) => r.id === id).inProgress, true);

    // The slides download for whoever makes it.
    const file = await call(`/api/requests/${id}/files/${up.data.request.files[0].id}`, { key: quin.key });
    assert.deepEqual(file.data, PDF);

    assert.equal((await call(`/api/tasks/${task.id}/start`, { method: "POST", key: quin.key })).data.task.status, "started");
    assert.match((await call(`/api/tasks/${task.id}/done`, { method: "POST", body: {}, key: quin.key })).data.error, /isn't on the marketplace yet/);
    // Fully written (a week made partway leaves the request open for the rest).
    const json = weekJson({ course: { name: "Thermo 201 (PHYS201)", module: "", level: "" }, week: { ...weekJson().week, label: "Week 3" }, topics: [weekJson().topics[0]], fingerprint: { v: 1, sig: sig(77), hashes: [] } });
    const pub = await call("/api/weeks", { method: "POST", body: await weekZip({ json }), key: quin.key, type: "application/zip" });
    assert.equal(pub.status, 200, JSON.stringify(pub.data));
    const done = await call(`/api/tasks/${task.id}/done`, { method: "POST", body: { weekId: pub.data.week.id }, key: quin.key });
    assert.equal(done.data.task.status, "done", JSON.stringify(done.data));
    // One a day: the same task comes back, not another.
    assert.equal((await today(quin)).task.id, task.id);
    const mine = (await call("/api/requests/mine", { key: pia.key })).data.requests;
    assert.deepEqual(mine.map((r) => [r.id, r.status, r.weekId, r.doneBy]), [[id, "done", pub.data.week.id, ["quin"]]]);
    // It's on the marketplace now, so there's nothing to ask for.
    assert.equal((await ask(rae, { course: { name: "Thermo 201 (PHYS201)" }, number: 3 })).status, 409);

    // A published week with topics left to write: anyone can ask for the rest, but its owner isn't given it.
    const optics = weekJson({ course: { name: "Optics 301", module: "", level: "" }, week: { ...weekJson().week, label: "Week 2" }, fingerprint: { v: 1, sig: sig(91), hashes: [] } });
    const half = await call("/api/weeks", { method: "POST", body: await weekZip({ json: optics }), key: rae.key, type: "application/zip" });
    const write = await ask(pia, { kind: "write", weekId: half.data.week.id });
    assert.deepEqual(write.data.request.toWrite, { topics: 1, sections: 2 });
    assert.equal(write.data.request.weekAuthor, "rae");
    const raes = (await today(rae)).task;
    assert.equal(raes, null);

    // A week planned in Studywise but not written goes with a request, for someone to write from.
    const four = (await ask(rae, { course: { name: "Thermo 201 (PHYS201)" }, number: 4 })).data.request;
    const planned = weekJson({ course: { name: "Thermo 201 (PHYS201)", module: "", level: "" }, week: { ...weekJson().week, label: "Week 4" }, topics: [weekJson().topics[1]], cards: [] });
    const plan = await call(`/api/requests/${four.id}/plan`, { method: "POST", body: await weekZip({ json: planned }), key: rae.key, type: "application/zip" });
    assert.equal(plan.status, 200, JSON.stringify(plan.data));
    // Once there's a plan, only whoever asked can replace it.
    assert.equal((await call(`/api/requests/${four.id}/plan`, { method: "POST", body: await weekZip({ json: planned }), key: pia.key, type: "application/zip" })).status, 403);
    assert.deepEqual([plan.data.request.ready, plan.data.request.plan.topics, plan.data.request.toWrite], [true, 1, { topics: 1, sections: 2 }]);
    // Publishing a week with nothing written is still refused.
    assert.match((await call("/api/weeks", { method: "POST", body: await weekZip({ json: planned }), key: rae.key, type: "application/zip" })).data.error, /none of its topics are written/);

    // Two waiting now: pia gets the one with the most votes she didn't ask for herself.
    const piasTask = (await today(pia)).task;
    assert.equal(piasTask.request.id, four.id);
    assert.equal((await call(`/api/tasks/${piasTask.id}/skip`, { method: "POST", key: pia.key })).data.task.status, "skipped");
    assert.equal((await today(pia)).task.status, "skipped");

    // Turning tasks off.
    assert.deepEqual((await call("/api/tasks/settings", { method: "POST", body: { on: false }, key: rae.key })).data, { on: false });
    assert.deepEqual(await today(rae), { task: null, on: false });

    // Whoever asked can take a request back while nobody else wants it.
    const lone = (await ask(rae, { course: { name: "Thermo 201 (PHYS201)" }, number: 5 })).data.request;
    assert.equal(lone.canRemove, true);
    assert.equal((await call(`/api/requests/${write.data.request.id}`, { method: "DELETE", key: rae.key })).status, 403);
    assert.equal((await call(`/api/requests/${lone.id}`, { method: "DELETE", key: rae.key })).status, 200);
  });

  it("lets people ask for a coding walkthrough of a published week, and whoever writes it adds it to the week", async () => {
    const ivo = await account("ivo");
    const jun = await account("jun");
    const kit = await account("kit");
    const ask = (who, body) => call("/api/requests", { method: "POST", body, key: who.key });
    const json = weekJson({ course: { name: "Python 101", module: "", level: "" }, week: { ...weekJson().week, label: "Week 1" }, fingerprint: { v: 1, sig: sig(611), hashes: [] } });
    const pub = await call("/api/weeks", { method: "POST", body: await weekZip({ json }), key: ivo.key, type: "application/zip" });
    const weekId = pub.data.week.id;
    assert.equal(pub.data.week.walkthrough, null);
    const walk = JSON.stringify({ title: "Loops", language: "Python", steps: [{ read: "x", exercises: [{}] }, { read: "y", exercises: [{}] }], progress: { step: 1, done: [0] } });

    const r = (await ask(jun, { kind: "walk", weekId })).data.request;
    assert.deepEqual([r.kind, r.status, r.weekId, r.weekAuthor, r.toWrite], ["walk", "open", weekId, "ivo", null]);
    // Asking again votes for the same one.
    assert.equal((await ask(kit, { kind: "walk", weekId })).data.request.id, r.id);
    // The week's owner isn't given it; someone else is.
    assert.notEqual((await call("/api/tasks/today", { key: ivo.key })).data.task?.request?.id, r.id);
    const task = (await call(`/api/requests/${r.id}/take`, { method: "POST", key: kit.key })).data.task;
    assert.equal(task.request.id, r.id);
    assert.match((await call(`/api/tasks/${task.id}/done`, { method: "POST", body: {}, key: kit.key })).data.error, /no coding walkthrough yet/);

    // A damaged one is refused; a good one goes into the week, without anyone's progress.
    assert.equal((await call(`/api/weeks/${weekId}/walkthrough`, { method: "POST", body: { walkthrough: "{nope" }, key: kit.key })).status, 400);
    const added = await call(`/api/weeks/${weekId}/walkthrough`, { method: "POST", body: { walkthrough: walk }, key: kit.key });
    assert.equal(added.status, 200, JSON.stringify(added.data));
    assert.deepEqual(added.data.week.walkthrough, { steps: 2, language: "Python", topics: 0 });
    assert.notEqual(added.data.week.updatedAt, pub.data.week.updatedAt);
    const file = await call(`/api/weeks/${weekId}/file`, { key: jun.key });
    const stored = JSON.parse(await (await JSZip.loadAsync(file.data)).file("week.json").async("string"));
    assert.deepEqual(JSON.parse(stored.week.walkthrough).progress, { step: 0, done: [] });
    assert.equal((await call(`/api/weeks/${weekId}/walkthrough`, { method: "POST", body: { walkthrough: walk }, key: kit.key })).status, 409);
    assert.equal((await call(`/api/tasks/${task.id}/done`, { method: "POST", body: {}, key: kit.key })).data.task.status, "done");
    assert.equal((await call("/api/requests/mine", { key: jun.key })).data.requests.find((x) => x.id === r.id).status, "done");
    // It has one now: nothing to ask for.
    assert.equal((await ask(jun, { kind: "walk", weekId })).status, 409);

    // The owner publishing their copy again (without it) keeps it.
    const again = weekJson({ ...json, cards: [...json.cards, { front: "new", back: "card" }] });
    const re = await call(`/api/weeks?replace=${weekId}`, { method: "POST", body: await weekZip({ json: again }), key: ivo.key, type: "application/zip" });
    assert.equal(re.status, 200, JSON.stringify(re.data));
    assert.deepEqual(re.data.week.walkthrough, { steps: 2, language: "Python", topics: 0 });
  });

  it("passes a photo from a phone to a computer without an account, and keeps nothing", async () => {
    const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]);
    const open = async (title) => (await call("/api/drops", { method: "POST", body: { title } })).data;
    const at = (d, p = "", o = {}) => fetch(`${base}/api/drops/${d.id}${p}`, { ...o, headers: { ...(o.key ? { "x-drop-key": o.key } : {}), ...(o.type ? { "content-type": o.type } : {}) } });
    const put = (d, body) => at(d, "/files", { method: "POST", body, type: "application/octet-stream" });
    const send = (d, note = "") => at(d, "/send", { method: "POST", type: "application/json", body: JSON.stringify({ note }) });
    const d = await open("Exam question 1.1");
    assert.match(d.id, /^[0-9a-f]{32}$/);

    // The phone sees what it's for, and nothing it could read them with.
    const seen = await (await at(d)).json();
    assert.deepEqual([seen.title, seen.sent, seen.sheet, "key" in seen], ["Exam question 1.1", false, false, false]);
    assert.equal((await send(d)).status, 400);
    assert.equal((await put(d, Buffer.from("<script>alert(1)</script>"))).status, 400);
    assert.equal((await put(d, JPG)).status, 200);
    // Cut off and sent again: once, not twice.
    assert.equal((await at(d, "/clear", { method: "POST" })).status, 200);
    await put(d, JPG);
    await put(d, PDF);
    // Not there for the computer until they've all been sent.
    assert.deepEqual(await (await at(d, "/files", { key: d.key })).json(), { sent: false, note: "", files: [] });
    assert.equal((await at(d, "/files/1", { key: d.key })).status, 404);
    await send(d, "Q2 is on the back");
    assert.equal((await put(d, JPG)).status, 409);

    // Only the computer's key reads or deletes them.
    assert.equal((await at(d, "/files", {})).status, 403);
    assert.equal((await at(d, "/files/1", { key: "0".repeat(48) })).status, 403);
    assert.equal((await at(d, "", { method: "DELETE" })).status, 403);
    assert.deepEqual(await (await at(d, "/files", { key: d.key })).json(), { sent: true, note: "Q2 is on the back", files: [{ n: 1, type: "image/jpeg" }, { n: 2, type: "application/pdf" }] });
    assert.deepEqual(Buffer.from(await (await at(d, "/files/1", { key: d.key })).arrayBuffer()), JPG);

    // A lesson: collected, so those go, and the same link waits for the next exercise.
    const next = (body) => at(d, "/next", { method: "POST", key: d.key, type: "application/json", body: JSON.stringify(body) });
    assert.equal((await next({ title: "Practice 1.1" })).status, 409);
    assert.equal((await next({ title: "Practice 1.1", collected: true })).status, 200);
    const after = await (await at(d)).json();
    assert.deepEqual([after.title, after.sent, after.follow, after.round], ["Practice 1.1", false, true, 1]);
    assert.ok(!existsSync(path.join(dir, "drops", d.id, "01.jpg")));
    await put(d, JPG);
    await send(d);
    assert.equal((await at(d, "", { method: "DELETE", key: d.key })).status, 200);
    assert.equal((await at(d)).status, 404);
    assert.ok(!existsSync(path.join(dir, "drops", d.id)));

    // The blank handout, for the iPad that scanned it.
    const s = await open("Handout");
    assert.equal((await at(s, "/sheet", { method: "PUT", body: PDF })).status, 403);
    assert.equal((await at(s, "/sheet", { method: "PUT", key: s.key, body: JPG })).status, 400);
    assert.equal((await at(s, "/sheet", { method: "PUT", key: s.key, body: PDF })).status, 200);
    const sheet = await at(s, "/sheet");
    assert.deepEqual([sheet.headers.get("content-type"), (await (await at(s)).json()).sheet], ["application/pdf", true]);
    // A day old: gone, whether or not anyone looked.
    const file = path.join(dir, "drops", s.id, "drop.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), at: Date.now() - 25 * 60 * 60 * 1000 }));
    assert.equal((await at(s)).status, 404);
    assert.ok(!existsSync(path.join(dir, "drops", s.id)));
    assert.equal((await fetch(`${base}/api/drops/..%2f..%2fdb.json`)).status, 404);
    const page = await fetch(`${base}/send`);
    assert.equal(page.status, 200);
    // The page opens each photo itself to shrink it, which it isn't allowed to without this.
    assert.match(page.headers.get("content-security-policy"), /img-src [^;]*blob:/);
    assert.equal((await fetch(`${base}/inter.woff2`)).headers.get("content-type"), "font/woff2");
  });

  it("gives a printed handout's questions lasting codes, each opening its own upload", async () => {
    const prints = (p = "", o = {}) => fetch(`${base}/api/drops/prints${p}`, { ...o, headers: { ...(o.key ? { "x-drop-key": o.key } : {}), "content-type": "application/json" } });
    assert.equal((await prints("", { method: "POST", body: "{}" })).status, 400);
    const p = await (await prints("", { method: "POST", body: JSON.stringify({ questions: { 3: "Practice 1.1", 7: "Exam question 2.1" } }) })).json();
    assert.deepEqual(await (await prints(`/${p.id}/3`)).json(), { title: "Practice 1.1", online: true });
    assert.equal((await prints(`/${p.id}/4`)).status, 404);
    assert.equal((await prints(`/${p.id}`, { method: "DELETE" })).status, 403);
    const start = async (q) => (await (await prints(`/${p.id}/${q}`, { method: "POST" })).json()).id;
    const [a, b] = [await start(7), await start(3)];
    const ask = async (key = p.key) => (await prints("/sent", { method: "POST", body: JSON.stringify({ prints: [{ id: p.id, key }] }) })).json();
    const sent = async () => (await ask()).sent;
    assert.deepEqual(await ask("0".repeat(48)), { sent: [], gone: [p.id] });
    assert.deepEqual(await sent(), []);
    const drop = (id, rest, o = {}) => fetch(`${base}/api/drops/${id}${rest}`, o);
    const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100)]);
    assert.equal((await drop(a, "/files", { method: "POST", headers: { "content-type": "application/octet-stream" }, body: JPG })).status, 200);
    await drop(a, "/send", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.deepEqual(await sent(), [{ print: p.id, id: a, q: 7 }]);
    // The handout's key reads it, then it's gone; the code still works.
    assert.equal((await drop(a, "/files/1", { headers: { "x-drop-key": p.key } })).status, 200);
    assert.equal((await drop(a, "", { method: "DELETE", headers: { "x-drop-key": p.key } })).status, 200);
    assert.deepEqual(await sent(), []);
    assert.equal((await prints(`/${p.id}/7`)).status, 200);
    // Studywise closed on that computer: the phone is told, and nothing goes up.
    await new Promise((ok) => setTimeout(ok, 3100));
    assert.equal((await (await prints(`/${p.id}/7`)).json()).online, false);
    const away = await prints(`/${p.id}/7`, { method: "POST" });
    assert.equal(away.status, 503);
    assert.match((await away.json()).error, /isn't answering/);
    assert.equal((await drop(b, "/clear", { method: "POST" })).status, 503);
    await sent();
    assert.equal((await prints(`/${p.id}/7`, { method: "POST" })).status, 200);
    assert.equal((await prints(`/${p.id}`, { method: "DELETE", key: p.key })).status, 200);
    assert.equal((await prints(`/${p.id}/7`)).status, 404);
    assert.equal((await drop(b, "")).status, 404);
  });

  it("gives out a handout for each topic of a handout course, and puts it in the week", async () => {
    const lea = await account("lea");
    const max = await account("max");
    const boss = await account("hboss");
    const db = JSON.parse(readFileSync(path.join(dir, "db.json"), "utf8"));
    db.users.find((u) => u.name === "hboss").owner = true;
    writeFileSync(path.join(dir, "db.json"), JSON.stringify(db));
    const json = weekJson({ course: { name: "Algorithms 777", module: "", level: "" }, week: { ...weekJson().week, label: "Week 1" }, fingerprint: { v: 1, sig: sig(777), hashes: [] } });
    // Its own slides: the same slides as another course's would put it in that course.
    const files = { "files/files/lecture.pdf": Buffer.concat([PDF, Buffer.from("% handouts")]) };
    const pub = (await call("/api/weeks", { method: "POST", body: await weekZip({ json, files }), key: lea.key, type: "application/zip" })).data.week;
    const today = async (who, q = "?handouts=1") => (await call(`/api/tasks/today${q}`, { key: who.key })).data.task;
    const flag = (who, on) => call(`/api/courses/${pub.courseId}/handouts`, { method: "POST", body: { on }, key: who.key });
    // Other tests' requests are still open: hold them all, so only the handout is left to give.
    await new Promise((ok) => setTimeout(ok, 300));
    const only = JSON.parse(readFileSync(path.join(dir, "db.json"), "utf8"));
    const others = { requests: only.requests, tasks: only.tasks };
    only.requests = [];
    only.tasks = [];
    writeFileSync(path.join(dir, "db.json"), JSON.stringify(only));

    assert.equal(await today(max), null);
    assert.equal((await flag(lea, true)).status, 403);
    assert.equal((await flag(boss, true)).status, 200);
    assert.equal((await call(`/api/courses/${pub.courseId}`, { key: max.key })).data.course.handouts, true);
    // An app that doesn't know about handouts isn't given one.
    assert.equal(await today(max, ""), null);
    const task = await today(max);
    // The written topic, not the one that's only planned.
    assert.deepEqual([task.request.kind, task.request.topic, task.request.weekId], ["hand", "Photoelectric effect", pub.id]);
    assert.equal(await today(max, ""), null);
    // Not listed among the weeks people asked for.
    assert.equal((await call("/api/requests", { key: max.key })).data.requests.length, 0);
    assert.match((await call(`/api/tasks/${task.id}/done`, { method: "POST", body: {}, key: max.key })).data.error, /no handout yet/);

    const handout = JSON.stringify({ title: "Photoelectric effect", aims: ["Use it"], blocks: [{ type: "question", kind: "example", stem: "Find E", parts: [{ q: "E?", answer: "1", points: ["E = hf"] }] }], results: { 0: { got: [0] } } });
    const add = (topic, h, who = max) => call(`/api/weeks/${pub.id}/handout`, { method: "POST", body: { topic, handout: h }, key: who.key });
    assert.equal((await add("Photoelectric effect", "{}")).status, 400);
    assert.equal((await add("Nope", handout)).status, 404);
    const ok = await add("Photoelectric effect", handout);
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.deepEqual(ok.data.week.topics.map((t) => Boolean(t.handout)), [true, false]);
    assert.equal((await add("Photoelectric effect", handout)).status, 409);
    const done = (await call(`/api/tasks/${task.id}/done`, { method: "POST", body: {}, key: max.key })).data.task;
    assert.deepEqual([done.status, done.request.doneBy], ["done", ["max"]]);
    const stored = async () => JSON.parse(await (await JSZip.loadAsync((await call(`/api/weeks/${pub.id}/file`, { key: max.key })).data)).file("week.json").async("string"));
    // Without max's own marks in it.
    assert.deepEqual(JSON.parse((await stored()).topics[0].handout).results, {});

    // lea publishing hers again, without it, keeps max's.
    const again = weekJson({ ...json, cards: [...json.cards, { front: "new", back: "card" }] });
    const re = await call(`/api/weeks?replace=${pub.id}`, { method: "POST", body: await weekZip({ json: again, files }), key: lea.key, type: "application/zip" });
    assert.equal(re.status, 200, JSON.stringify(re.data));
    assert.ok(re.data.week.topics[0].handout);
    assert.ok((await stored()).topics[0].handout);
    await new Promise((ok) => setTimeout(ok, 300));
    writeFileSync(path.join(dir, "db.json"), JSON.stringify({ ...JSON.parse(readFileSync(path.join(dir, "db.json"), "utf8")), ...others }));
  });

  it("lets anyone make a wanted week now, partway if they run out, and the rest stays wanted", async () => {
    const vic = await account("vic");
    const wes = await account("wes");
    const xen = await account("xen");
    const C = { name: "Optics 501 (PHYS501)" };
    const r = (await call("/api/requests", { method: "POST", body: { course: C, number: 10 }, key: vic.key })).data.request;
    // Nothing to make it from yet.
    assert.match((await call(`/api/requests/${r.id}/take`, { method: "POST", key: wes.key })).data.error, /slides/);
    // Anyone can send the first plan for it (whoever planned the week); not replace one.
    const planned = weekJson({ course: { ...C, module: "", level: "" }, week: { ...weekJson().week, label: "Week 10" }, topics: [weekJson().topics[1]], cards: [] });
    assert.equal((await call(`/api/requests/${r.id}/plan`, { method: "POST", body: await weekZip({ json: planned }), key: xen.key, type: "application/zip" })).status, 200);
    assert.equal((await call(`/api/requests/${r.id}/plan`, { method: "POST", body: await weekZip({ json: planned }), key: wes.key, type: "application/zip" })).status, 403);

    // wes makes it now (a voter or anyone, not only whoever is given it); xen can't at the same time.
    const took = await call(`/api/requests/${r.id}/take`, { method: "POST", key: wes.key });
    assert.deepEqual([took.status, took.data.task.status, took.data.task.request.id], [200, "started", r.id]);
    assert.equal((await call("/api/tasks/today", { key: wes.key })).data.task.id, took.data.task.id);
    assert.match((await call(`/api/requests/${r.id}/take`, { method: "POST", key: xen.key })).data.error, /making that week/);

    // wes runs out of limit after one of two topics: what's written goes up and the task is done.
    const half = weekJson({ course: { ...C, module: "", level: "" }, week: { ...weekJson().week, label: "Week 10" }, fingerprint: { v: 1, sig: sig(510), hashes: [] } });
    const pub = await call("/api/weeks", { method: "POST", body: await weekZip({ json: half }), key: wes.key, type: "application/zip" });
    const done = await call(`/api/tasks/${took.data.task.id}/done`, { method: "POST", body: { weekId: pub.data.week.id }, key: wes.key });
    assert.equal(done.data.task.status, "done", JSON.stringify(done.data));
    // The rest is still wanted, from that week.
    const left = (await call("/api/requests/mine", { key: vic.key })).data.requests.find((x) => x.id === r.id);
    assert.deepEqual([left.status, left.partial, left.partBy, left.weekId, left.toWrite], ["open", true, ["wes"], pub.data.week.id, { topics: 1, sections: 2 }]);
    // Now xen can make the rest.
    assert.equal((await call(`/api/requests/${r.id}/take`, { method: "POST", key: xen.key })).status, 200);
  });

  it("tells everyone who asked for a week the moment it's done, over a live connection", async () => {
    const yan = await account("yan");
    const zed = await account("zed");
    const C = { name: "Lasers 601 (PHYS601)" };
    const r = (await call("/api/requests", { method: "POST", body: { course: C, number: 2 }, key: yan.key })).data.request;
    // yan's app listens.
    const ctrl = new AbortController();
    const res = await fetch(`${base}/api/events`, { headers: { authorization: `Bearer ${yan.key}` }, signal: ctrl.signal });
    assert.equal(res.headers.get("content-type"), "text/event-stream");
    const reader = res.body.getReader();
    let text = "";
    const until = async (re) => {
      const give = Date.now() + 5000;
      while (!re.test(text)) {
        const next = await Promise.race([reader.read(), new Promise((ok) => setTimeout(() => ok(null), Math.max(0, give - Date.now())))]);
        if (!next || next.done) assert.fail(`Waited for ${re} but got: ${JSON.stringify(text)}`);
        text += new TextDecoder().decode(next.value);
      }
    };
    await until(/connected/);
    // zed publishes week 2, fully written: yan hears straight away.
    const json = weekJson({ course: { ...C, module: "", level: "" }, week: { ...weekJson().week, label: "Week 2" }, topics: [weekJson().topics[0]], fingerprint: { v: 1, sig: sig(601), hashes: [] } });
    // Its own slides: the same slides as another course's would put it in that course.
    const files = { "files/files/lecture.pdf": Buffer.concat([PDF, Buffer.from("% lasers")]) };
    const pub = await call("/api/weeks", { method: "POST", body: await weekZip({ json, files }), key: zed.key, type: "application/zip" });
    await until(/event: request-done\ndata: .*\n\n/);
    const data = JSON.parse(text.match(/event: request-done\ndata: (.*)\n/)[1]);
    assert.deepEqual([data.id, data.status, data.weekId, data.doneBy], [r.id, "done", pub.data.week.id, ["zed"]]);
    // Once: publishing it again doesn't announce it again.
    text = "";
    await call("/api/weeks", { method: "POST", body: await weekZip({ json, files }), key: zed.key, type: "application/zip" });
    await new Promise((ok) => setTimeout(ok, 150));
    ctrl.abort();
    assert.doesNotMatch(text, /request-done/);
  });

  it("lets admins mark weeks of a course as having no content: not asked for, not handed out", async () => {
    const boss = await account("weekboss");
    const tam = await account("tam");
    const uma = await account("uma");
    execFileSync(process.execPath, ["manage.js", "make-owner", "weekboss"], { cwd: path.resolve(import.meta.dirname, ".."), env: { ...process.env, DATA_DIR: dir } });
    const json = weekJson({ course: { name: "Acoustics 410 (PHYS410)", module: "", level: "" }, week: { ...weekJson().week, label: "Week 1" }, fingerprint: { v: 1, sig: sig(410), hashes: [] } });
    const pub = await call("/api/weeks", { method: "POST", body: await weekZip({ json }), key: tam.key, type: "application/zip" });
    const courseId = pub.data.week.courseId;
    // Someone asks for week 9 and adds its slides before anyone says it has no content.
    const nine = (await call("/api/requests", { method: "POST", body: { courseId, number: 9 }, key: tam.key })).data.request;
    await call(`/api/requests/${nine.id}/files?name=w9.pdf`, { method: "POST", body: PDF, key: tam.key, type: "application/octet-stream" });

    // Only admins, from the app (a key) or the site.
    assert.equal((await call(`/api/courses/${courseId}/no-content`, { method: "POST", body: { number: 9 }, key: tam.key })).status, 403);
    assert.deepEqual((await call("/api/app/me", { key: boss.key })).data.user, { name: "weekboss", owner: true });
    const set = await call(`/api/courses/${courseId}/no-content`, { method: "POST", body: { number: 9 }, key: boss.key });
    assert.deepEqual(set.data, { noContent: [9] });
    assert.deepEqual((await call(`/api/courses/${courseId}`, { key: uma.key })).data.course.noContent, [9]);

    // It can't be asked for, its request is out of the lists, and nobody is given it.
    assert.match((await call("/api/requests", { method: "POST", body: { courseId, number: 9 }, key: uma.key })).data.error, /no content/);
    assert.equal((await call(`/api/requests?courseId=${courseId}`, { key: uma.key })).data.requests.some((r) => r.number === 9), false);
    const task = (await call("/api/tasks/today", { key: uma.key })).data.task;
    assert.notEqual(task?.request?.id, nine.id);

    // Taken off again: wanted as before.
    await call(`/api/courses/${courseId}/no-content`, { method: "POST", body: { number: 9, on: false }, key: boss.key });
    assert.equal((await call(`/api/requests?courseId=${courseId}`, { key: uma.key })).data.requests.some((r) => r.id === nine.id), true);
  });
});

describe("upgrading old data", () => {
  it("merges courses that two people started under the same name", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "swm-mig-"));
    const course = (id, owner, name, extra = {}) => ({ id, owner, name, module: "", level: "", createdAt: `2026-01-0${id === "a" ? 1 : 3}`, updatedAt: "2026-01-01", ...extra });
    writeFileSync(path.join(dir, "db.json"), JSON.stringify({
      users: [], sessions: [], keys: [], signups: [],
      courses: [course("a", "alex", "Quantum 101"), course("b", "sam", "quantum 101", { module: "PHYS1" }), course("c", "kim", "Software Engineering 1 (COMP23311)"), course("d", "dx", "Software Engineering 1")],
      weeks: [{ id: "w1", courseId: "a", owner: "alex" }, { id: "w2", courseId: "b", owner: "sam" }, { id: "w3", courseId: "c", owner: "kim" }, { id: "w4", courseId: "d", owner: "dx" }],
    }));
    const port = 3800 + Math.floor(Math.random() * 90);
    const server = spawn(process.execPath, ["server.js"], { cwd: path.resolve(import.meta.dirname, ".."), env: { ...process.env, PORT: String(port), DATA_DIR: dir }, stdio: ["ignore", "pipe", "inherit"] });
    try {
      await new Promise((ok, fail) => {
        server.stdout.once("data", ok);
        server.once("exit", (code) => fail(new Error(`server exited with ${code}`)));
      });
      const d = JSON.parse(readFileSync(path.join(dir, "db.json"), "utf8"));
      assert.deepEqual(d.courses.map((c) => [c.id, c.name, c.module, "owner" in c]), [["a", "Quantum 101", "PHYS1", false], ["c", "Software Engineering 1 (COMP23311)", "", false]]);
      assert.deepEqual(d.weeks.map((w) => w.courseId), ["a", "a", "c", "c"]);
    } finally {
      server.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
