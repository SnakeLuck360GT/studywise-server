// The page a QR code opens: pick photos or PDFs, send them to the computer
// that showed the code. No account. Which upload it's for is after the # in
// the address, so it never reaches the server's logs as a page address.

const $ = (id) => document.getElementById(id);
const id = /^#([0-9a-f]{32})$/.exec(location.hash)?.[1];
// A question's code on a printed handout: #p<handout>.<question>. Sending opens an upload for it.
const printed = /^#p([\w-]{22})\.(\d{1,3})$/.exec(location.hash);
let base = `/api/drops/${id}`;
const MAX_FILES = 20;
const MAX_FILE = 12 * 1024 * 1024;
let picked = [];
// A lesson: the page stays open and follows the exercise the computer is on.
let drop = null;
let sending = false;
let timer = null;

const fail = (text) => {
  $("error").textContent = text;
  $("error").hidden = !text;
};

async function call(path, options = {}, from = base) {
  const res = await fetch(from + path, options).catch(() => {
    throw new Error("You seem to be offline. Try again.");
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Something went wrong. Try again.");
  return data;
}

/** A photo made small enough to send quickly (and turned into a JPEG, whatever the phone took it as). */
async function shrink(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode().catch(() => {
      throw new Error(`${file.name || "That photo"} can’t be opened.`);
    });
    const scale = Math.min(1, 2200 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    const c = canvas.getContext("2d");
    c.fillStyle = "#fff";
    c.fillRect(0, 0, canvas.width, canvas.height);
    c.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((ok) => canvas.toBlob(ok, "image/jpeg", 0.86));
    if (!blob) throw new Error("That photo can’t be read. Try another.");
    return blob;
  } finally {
    URL.revokeObjectURL(url);
  }
}

const isPdf = (f) => f.type === "application/pdf" || /\.pdf$/i.test(f.name);

function draw() {
  $("files").replaceChildren(
    ...picked.map((p, i) => {
      const li = document.createElement("li");
      if (p.preview) li.append(Object.assign(document.createElement("img"), { src: p.preview, alt: `Photo ${i + 1}` }));
      else {
        const pdf = Object.assign(document.createElement("div"), { className: "pdf" });
        pdf.append(Object.assign(document.createElement("b"), { textContent: "PDF" }), Object.assign(document.createElement("span"), { textContent: p.name.replace(/\.pdf$/i, "") }));
        li.append(pdf);
      }
      const x = Object.assign(document.createElement("button"), { type: "button", ariaLabel: `Remove ${p.name}`, innerHTML: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>' });
      x.onclick = () => {
        picked = picked.filter((q) => q !== p);
        draw();
      };
      li.append(x);
      return li;
    }),
  );
  $("send").classList.toggle("picked", picked.length > 0);
  $("go").hidden = !picked.length;
  $("go").textContent = picked.length > 1 ? `Send all ${picked.length}` : "Send";
  $("camera").querySelector("span").textContent = picked.length ? "Add photo" : "Take a photo";
  $("choose").querySelector("span").textContent = picked.length ? "Add files" : "Choose a PDF or photos";
}

async function add(files) {
  fail("");
  $("camera").disabled = $("choose").disabled = true;
  try {
    // One at a time: several big photos at once can run a phone out of memory.
    for (const f of files) {
      if (picked.length >= MAX_FILES) throw new Error(`At most ${MAX_FILES} files. Put them in one PDF instead.`);
      if (isPdf(f)) {
        if (f.size > MAX_FILE) throw new Error(`${f.name} is too big (12 MB at most).`);
        picked.push({ name: f.name || "PDF", blob: f });
      } else {
        const blob = await shrink(f);
        picked.push({ name: f.name || "Photo", blob, preview: await new Promise((ok) => Object.assign(new FileReader(), { onload: (e) => ok(e.target.result) }).readAsDataURL(blob)) });
      }
    }
  } catch (e) {
    fail(e.message);
  } finally {
    $("camera").disabled = $("choose").disabled = false;
    draw();
  }
}

async function send() {
  fail("");
  sending = true;
  const all = [...document.querySelectorAll("#send button")];
  for (const b of all) b.disabled = true;
  try {
    // From the start each time, so a send that was cut off half way doesn't leave its pages in twice.
    if (printed && !drop) {
      const started = await call(`prints/${printed[1]}/${printed[2]}`, { method: "POST" }, "/api/drops/");
      base = `/api/drops/${started.id}`;
      drop = { round: 0 };
    }
    await call("/clear", { method: "POST" });
    for (const [i, p] of picked.entries()) {
      $("go").textContent = `Sending ${i + 1} of ${picked.length}…`;
      await call("/files", { method: "POST", headers: { "content-type": "application/octet-stream" }, body: p.blob });
    }
    await call("/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ note: $("note").value }) });
    picked = [];
    finish();
  } catch (e) {
    fail(e.message);
    draw();
  } finally {
    for (const b of all) b.disabled = false;
    sending = false;
  }
}

function ready() {
  $("done").hidden = true;
  $("send").hidden = false;
  $("note").value = "";
  fail("");
  draw();
}

const AWAY = "Your computer isn’t answering, so there’s nothing to mark this. Open Studywise on the computer that made this code and check it’s online.";
/** Says so while the computer isn't there: nothing can be sent until it is. */
function reachable(on) {
  const text = on ? "Your computer is ready" : AWAY;
  // Checked every few seconds: only a change is read out.
  if ($("message").textContent !== text) $("message").textContent = text;
  $("message").className = on ? "on" : "error";
  $("go").disabled = !on;
}

/** After sending: whether the computer has picked it up. */
async function collected() {
  const since = Date.now();
  const say = (text, state) => {
    $("done-text").textContent = text;
    $("done").dataset.state = state;
  };
  say("Waiting for your computer to pick it up…", "waiting");
  for (;;) {
    await new Promise((ok) => setTimeout(ok, 2000));
    if ($("done").hidden) return;
    try {
      const d = await call("");
      if (!d.sent) break;
      if (!d.online || Date.now() - since > 60_000) say("Sent, but your computer hasn’t picked it up. Open Studywise on it and check it’s online. This is kept for a day.", "stuck");
    } catch (e) {
      // Gone from here means it's there.
      if (/finished/.test(e.message)) break;
      say("You seem to be offline. It was sent, but this page can’t tell if your computer has it yet.", "stuck");
    }
  }
  say(`Your computer has it. Your marks show there.${printed ? " For another go, scan the code again." : ""}`, "got");
}

/** While a lesson's going: back to taking photos once the computer has them, under the next exercise's name. */
async function follow() {
  if (document.hidden || sending) return;
  let d;
  try {
    if (printed && !drop) return reachable((await call(`prints/${printed[1]}/${printed[2]}`, {}, "/api/drops/")).online);
    d = await call("");
  } catch (e) {
    // The lesson's over (or the day is): offline just tries again.
    if (navigator.onLine && /finished/.test(e.message)) {
      clearInterval(timer);
      if (!$("done").hidden) return;
      $("sheet").hidden = $("send").hidden = $("done").hidden = true;
      $("title").textContent = "All done here";
      $("message").className = "";
      $("message").textContent = "This link has finished. To send more, scan a new code on your computer.";
    }
    return;
  }
  if (sending) return;
  if ($("done").hidden) reachable(d.online);
  $("title").textContent = document.title = d.title;
  if (d.round !== drop.round && !$("done").hidden && !d.sent) ready();
  drop = d;
}
function finish() {
  $("sheet").hidden = $("send").hidden = true;
  $("done").hidden = false;
  $("message").textContent = "";
  void collected();
}

for (const [button, input] of [["camera", "camera-input"], ["choose", "file-input"]]) {
  $(button).onclick = () => $(input).click();
  $(input).onchange = (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    void add(files);
  };
}
$("go").onclick = send;

/** The iPad's share sheet, which is how a web page gets a PDF into Goodnotes (it has no link of its own for that). */
function offerSheet(title) {
  $("sheet").hidden = false;
  $("open").href = `${base}/sheet`;
  let file = null;
  const can = () => file && navigator.canShare?.({ files: [file] });
  $("share").hidden = $("share-help").hidden = true;
  // Fetched before the tap: the share sheet only opens straight from one.
  fetch(`${base}/sheet`)
    .then((r) => (r.ok ? r.blob() : null))
    .then((b) => {
      if (b) file = new File([b], `${title.replace(/[\\/:*?"<>|]/g, " ").trim()}.pdf`, { type: "application/pdf" });
      $("share").hidden = $("share-help").hidden = !can();
    })
    .catch(() => {});
  $("share").onclick = () => navigator.share({ files: [file] }).catch((e) => e.name !== "AbortError" && fail("That didn’t open. Use Open the PDF instead."));
}

try {
  if (!id && !printed) throw new Error("Scan the code on your computer again to open this page.");
  const d = printed ? await call(`prints/${printed[1]}/${printed[2]}`, {}, "/api/drops/") : (drop = await call(""));
  $("title").textContent = d.title;
  document.title = d.title;
  if (d.sent) finish();
  else {
    if (d.sheet) offerSheet(d.title);
    $("send").hidden = false;
    draw();
  }
  if (!d.sent) reachable(d.online);
  timer = setInterval(follow, 2500);
} catch (e) {
  $("title").textContent = "This link doesn’t work";
  $("message").textContent = e.message;
}
addEventListener("hashchange", () => location.reload());
