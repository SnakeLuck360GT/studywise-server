// Temporary uploads: a photo or PDF of someone's working, sent from a phone or
// iPad to the computer that showed the QR code. No account, and nothing kept.
//
// The computer opens a drop and gets two secrets: the id, which goes in the QR
// code and only lets someone add files, and a key, which only the computer has
// and lets it read them. As soon as the computer has the files they're deleted:
// the whole drop, or just the files when there's more to send (a lesson keeps
// one drop open, so you scan once and the phone follows the exercise you're on).
// Whatever happens, a drop is deleted a day after it was opened.
//
// A drop can also carry a PDF the other way: the blank handout, to open on the
// iPad it was scanned with.
//
// A printed handout can't use a link that's gone in a day, so each of its
// questions has a lasting code instead: just a name ("Practice 1.1"), nothing
// anyone sent. Using one opens an ordinary drop for that question, which the
// computer that made the handout collects like any other.
//
// A folder per drop: drop.json (title, key's hash, when), sheet.pdf, a file per
// page sent (01.jpg), and sent.json once they've all been sent.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { HttpError } from "./auth.js";

export const DROP_MS = 24 * 60 * 60 * 1000;
export const MAX_DROP_FILES = 20;
export const MAX_DROP_FILE = 12 * 1024 * 1024;
const MAX_DROP_BYTES = 40 * 1024 * 1024;
/** Printed codes nobody has used, or whose computer hasn't looked, for this long go. */
export const PRINT_MS = 200 * 24 * 60 * 60 * 1000;
const MAX_PRINTS = 20_000;
const PRINT_ID = /^[\w-]{22}$/;
/** Drops open at once, so a flood of them can't fill the disk. */
const MAX_OPEN = 2000;

const TYPES = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const MIME = Object.fromEntries(Object.entries(TYPES).map(([m, e]) => [e, m]));
const hash = (s) => createHash("sha256").update(s).digest();
const PAGE = /^(\d{2})\.(pdf|jpg|png|webp)$/;

/** What these bytes really are, whatever the sender calls them; null when it's neither a picture nor a PDF. */
export function dropType(b) {
  if (b.subarray(0, 1024).includes("%PDF-")) return "application/pdf";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length > 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

const clean = (title) => String(title ?? "").replace(/\s+/g, " ").trim().slice(0, 120);

/** A computer that hasn't asked for this long isn't there: Studywise is closed, or it's asleep or offline. (It asks at least every 20 seconds.) */
export const AWAY_MS = 50_000;
const AWAY = "Your computer isn't answering, so there's nothing to mark this. Open Studywise on the computer that made this code, check it's online, then try again.";

export async function openDrops(dir, printsDir, awayMs = AWAY_MS) {
  await mkdir(dir, { recursive: true });
  await mkdir(printsDir, { recursive: true });
  const at = (id) => path.join(dir, id);
  const gone = () => new HttpError(404, "This link has finished. Show a new code on your computer.");
  // One change to a drop at a time: two uploads at once can't take the same place or slip past the limits.
  const busy = new Map();
  async function alone(id, run) {
    const before = busy.get(id) ?? Promise.resolve();
    const mine = before.catch(() => {}).then(run);
    busy.set(id, mine);
    try {
      return await mine;
    } finally {
      if (busy.get(id) === mine) busy.delete(id);
    }
  }

  async function read(id) {
    const d = await readFile(path.join(at(id), "drop.json"), "utf8").then(JSON.parse).catch(() => null);
    if (!d) throw gone();
    if (Date.now() - d.at > DROP_MS) {
      await remove(id);
      throw gone();
    }
    return d;
  }
  async function mine(id, key) {
    const d = await read(id);
    if (!timingSafeEqual(hash(String(key ?? "")), Buffer.from(d.key, "hex"))) throw new HttpError(403, "Only the computer that made this link can do that");
    heard(d);
    return d;
  }
  // When each computer last asked (by its key's hash). Nobody has had a chance to just after a restart.
  const asked = new Map();
  const started = Date.now();
  const heard = (d) => asked.set(d.key, Date.now());
  const online = (d) => Date.now() - Math.max(started, asked.get(d.key) ?? 0) < awayMs;
  const needOnline = (d) => {
    if (!online(d)) throw new HttpError(503, AWAY);
  };
  const remove = async (id) => {
    for (const [print, list] of fromPrint) {
      const left = list.filter((d) => d.id !== id);
      if (left.length === list.length) continue;
      if (left.length) fromPrint.set(print, left);
      else fromPrint.delete(print);
    }
    await rm(at(id), { recursive: true, force: true });
  };
  const sent = (id) => readFile(path.join(at(id), "sent.json"), "utf8").then(JSON.parse).catch(() => null);
  const pages = async (id) => (await readdir(at(id)).catch(() => [])).filter((f) => PAGE.test(f)).sort();
  async function save(id, name, buf) {
    const temp = path.join(at(id), `${name}.tmp`);
    await writeFile(temp, buf, { mode: 0o600 });
    await rename(temp, path.join(at(id), name));
  }

  // Which drops came from each printed handout, so a computer asking doesn't mean reading them all.
  const fromPrint = new Map();
  const note = (print, id, q) => fromPrint.set(print, [...(fromPrint.get(print) ?? []), { id, q }]);
  for (const id of await readdir(dir)) {
    const d = await readFile(path.join(at(id), "drop.json"), "utf8").then(JSON.parse).catch(() => null);
    if (d?.print) note(d.print, id, d.q);
  }
  const printFile = (id) => path.join(printsDir, `${id}.json`);
  async function print(id, q) {
    const p = PRINT_ID.test(id) ? await readFile(printFile(id), "utf8").then(JSON.parse).catch(() => null) : null;
    if (!p || (q !== undefined && !Object.hasOwn(p.questions, q))) throw new HttpError(404, "This code has finished. Get a new PDF of the handout on your computer.");
    return p;
  }
  async function savePrint(id, p) {
    const temp = `${printFile(id)}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(temp, JSON.stringify(p), { mode: 0o600 });
    await rename(temp, printFile(id));
  }
  async function myPrint(id, key) {
    const p = await print(id);
    if (!timingSafeEqual(hash(String(key ?? "")), Buffer.from(p.key, "hex"))) throw new HttpError(403, "Only the computer that made this handout can do that");
    heard(p);
    return p;
  }
  /** Used today: it's kept for another while. */
  const touch = async (id, p) => {
    if (Date.now() - p.used > DROP_MS) await savePrint(id, { ...p, used: Date.now() });
  };

  return {
    /** A handout about to be printed: a lasting code for each question (its name by its number). */
    async openPrint(questions) {
      const names = Object.entries(questions ?? {}).filter(([q, t]) => /^\d{1,3}$/.test(q) && clean(t));
      if (!names.length || names.length > 100) throw new HttpError(400, "Say which questions it has");
      if ((await readdir(printsDir)).length >= MAX_PRINTS) throw new HttpError(503, "Too many handouts are out right now. Try again later.");
      const id = randomBytes(16).toString("base64url");
      const key = randomBytes(24).toString("hex");
      await savePrint(id, { questions: Object.fromEntries(names.map(([q, t]) => [q, clean(t)])), key: hash(key).toString("hex"), used: Date.now() });
      heard({ key: hash(key).toString("hex") });
      return { id, key };
    },
    /** What the upload page says when a printed code is scanned. */
    async viewPrint(id, q) {
      const p = await print(id, q);
      return { title: p.questions[q], online: online(p) };
    },
    /** Someone's sending an answer to that question: a drop for it, which the handout's own key reads. */
    async startPrint(id, q) {
      const p = await print(id, q);
      needOnline(p);
      if ((await readdir(dir)).length >= MAX_OPEN) throw new HttpError(503, "Too many uploads are open right now. Try again in a bit.");
      const drop = randomBytes(16).toString("hex");
      await mkdir(at(drop), { mode: 0o700 });
      await save(drop, "drop.json", JSON.stringify({ title: p.questions[q], key: p.key, at: Date.now(), print: id, q: Number(q) }));
      note(id, drop, Number(q));
      await touch(id, p);
      return { id: drop };
    },
    /** For the computer: the answers sent for its handout, ready to collect. */
    async sentPrints(mine) {
      const out = [];
      const gone = [];
      for (const { id, key } of mine) {
        const p = await myPrint(String(id), key).catch(() => null);
        if (!p) {
          gone.push(id);
          continue;
        }
        await touch(id, p);
        for (const d of fromPrint.get(id) ?? []) if (await sent(d.id)) out.push({ print: id, ...d });
      }
      return { sent: out, gone };
    },
    async removePrint(id, key) {
      await myPrint(id, key);
      for (const d of fromPrint.get(id) ?? []) await remove(d.id);
      await rm(printFile(id), { force: true });
    },
    async open(title) {
      if ((await readdir(dir)).length >= MAX_OPEN) throw new HttpError(503, "Too many uploads are open right now. Try again in a bit.");
      const id = randomBytes(16).toString("hex");
      const key = randomBytes(24).toString("hex");
      const d = { title: clean(title) || "Your answers", key: hash(key).toString("hex"), at: Date.now() };
      await mkdir(at(id), { mode: 0o700 });
      await save(id, "drop.json", JSON.stringify(d));
      heard(d);
      return { id, key, expires: new Date(d.at + DROP_MS).toISOString() };
    },
    /** What the upload page shows. */
    async view(id) {
      const d = await read(id);
      const files = await readdir(at(id));
      return { title: d.title, sheet: files.includes("sheet.pdf"), sent: files.includes("sent.json"), online: online(d), follow: Boolean(d.follow), round: d.round ?? 0, expires: new Date(d.at + DROP_MS).toISOString() };
    },
    async setSheet(id, key, buf) {
      await mine(id, key);
      if (dropType(buf) !== "application/pdf") throw new HttpError(400, "That isn't a PDF");
      await save(id, "sheet.pdf", buf);
    },
    async sheet(id) {
      const d = await read(id);
      const buf = await readFile(path.join(at(id), "sheet.pdf")).catch(() => null);
      if (!buf) throw new HttpError(404, "There's no handout with this link");
      return { title: d.title, buf };
    },
    /** Someone starts again (picked different files, or a send that was cut off): what they'd put up so far goes. */
    clear: (id) =>
      alone(id, async () => {
        needOnline(await read(id));
        if (await sent(id)) throw new HttpError(409, "These have been sent already");
        for (const f of await pages(id)) await rm(path.join(at(id), f), { force: true });
      }),
    add: (id, buf) =>
      alone(id, async () => {
        await read(id);
        if (await sent(id)) throw new HttpError(409, "These have been sent already");
        const type = dropType(buf);
        if (!type) throw new HttpError(400, "Send photos or PDFs");
        const have = await pages(id);
        if (have.length >= MAX_DROP_FILES) throw new HttpError(400, `At most ${MAX_DROP_FILES} files. Put them in one PDF instead.`);
        let size = buf.length;
        for (const f of have) size += (await readFile(path.join(at(id), f))).length;
        if (size > MAX_DROP_BYTES) throw new HttpError(413, "That's too much to send at once. Use fewer or smaller files.");
        await save(id, `${String(have.length + 1).padStart(2, "0")}.${TYPES[type]}`, buf);
        return { files: have.length + 1 };
      }),
    finish: (id, note) =>
      alone(id, async () => {
        await read(id);
        if (await sent(id)) return;
        if (!(await pages(id)).length) throw new HttpError(400, "Add a photo or a PDF first");
        await save(id, "sent.json", JSON.stringify({ note: String(note ?? "").trim().slice(0, 2000) }));
      }),
    /** For the computer: whether they've been sent, and what. */
    async status(id, key) {
      await mine(id, key);
      const s = await sent(id);
      return s ? { sent: true, note: s.note, files: (await pages(id)).map((f) => ({ n: Number(PAGE.exec(f)[1]), type: MIME[PAGE.exec(f)[2]] })) } : { sent: false, note: "", files: [] };
    },
    /** Collected: those files go, and the same link waits for the next lot. 409 when something has been sent that wasn't collected (`seen`: the computer has them). */
    next: (id, key, title, seen) =>
      alone(id, async () => {
        const d = await mine(id, key);
        if (!seen && (await sent(id))) throw new HttpError(409, "Something has been sent. Collect it first.");
        for (const f of await pages(id)) await rm(path.join(at(id), f), { force: true });
        await save(id, "drop.json", JSON.stringify({ ...d, title: clean(title) || d.title, follow: true, round: (d.round ?? 0) + 1 }));
        await rm(path.join(at(id), "sent.json"), { force: true });
      }),
    async file(id, key, n) {
      await mine(id, key);
      const f = (await sent(id)) && (await pages(id)).find((x) => Number(PAGE.exec(x)[1]) === n);
      if (!f) throw new HttpError(404, "That file isn't there");
      return { type: MIME[PAGE.exec(f)[2]], buf: await readFile(path.join(at(id), f)) };
    },
    async remove(id, key) {
      await mine(id, key);
      await remove(id);
    },
    /** Delete every drop over a day old. */
    async sweep(now = Date.now()) {
      let n = 0;
      for (const [k, t] of asked) if (now - t > DROP_MS) asked.delete(k);
      for (const id of await readdir(dir)) {
        const d = await readFile(path.join(at(id), "drop.json"), "utf8").then(JSON.parse).catch(() => null);
        // One with no details is either being made this second or broken.
        if (d ? now - d.at <= DROP_MS : now - (await stat(at(id)).then((s) => s.mtimeMs, () => 0)) < 60_000) continue;
        await remove(id);
        n++;
      }
      for (const f of await readdir(printsDir)) {
        const file = path.join(printsDir, f);
        const p = await readFile(file, "utf8").then(JSON.parse).catch(() => null);
        if (p ? now - p.used > PRINT_MS : now - (await stat(file).then((s) => s.mtimeMs, () => now)) > 60_000) await rm(file, { force: true });
      }
      return n;
    },
  };
}
