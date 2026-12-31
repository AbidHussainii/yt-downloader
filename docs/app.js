const WORKER_URL = "https://yt-downloader-api.abidhussainii483.workers.dev";
const TURNSTILE_SITEKEY = "0x4AAAAAAG8ACrFxU76YuC0m";
const PARALLEL = 4, CHUNK = 2 * 1024 * 1024, MAX_IN_BROWSER = 1500 * 1024 * 1024;

const $ = id => document.getElementById(id);
const URL_RE = [
  /^(https?:\/\/)?(www\.|m\.)?youtube\.com\/watch\?(.*&)?v=[A-Za-z0-9_-]{11}([&#].*)?$/,
  /^(https?:\/\/)?music\.youtube\.com\/watch\?(.*&)?v=[A-Za-z0-9_-]{11}([&#].*)?$/,
  /^(https?:\/\/)?(www\.|m\.)?youtube\.com\/shorts\/[A-Za-z0-9_-]{11}([\/?#].*)?$/,
  /^(https?:\/\/)?youtu\.be\/[A-Za-z0-9_-]{11}([\/?#].*)?$/,
];
const isYT = u => URL_RE.some(r => r.test(u));

// ---------- small helpers ----------
function show(text, isErr) { $("msg").textContent = text || ""; $("msg").className = "msg" + (isErr ? " err" : "") + (text ? "" : " hidden"); }
function fmtDur(s) { if (!s) return ""; const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = Math.floor(s % 60); return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(x).padStart(2, "0"); }
function fmtSize(b) { if (!b) return ""; const u = ["B", "KB", "MB", "GB"]; let i = 0; while (b >= 1024 && i < 3) { b /= 1024; i++; } return b.toFixed(i > 1 ? 1 : 0) + " " + u[i]; }
function fmtTime(s) { if (!isFinite(s) || s < 0) return ""; s = Math.round(s); return s < 60 ? s + "s left" : Math.floor(s / 60) + "m " + (s % 60) + "s left"; }
function cleanName(t) { return String(t || "video").replace(/[<>:"/\\|?*\x00-\x1f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 150) || "video"; }
const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
// fetch with retries: some networks drop the first connection to the server (QUIC idle timeout).
async function net(url, opts = {}, tries = 3) {
  for (let i = 0; ; i++) {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 20000);
    try { return await fetch(url, { ...opts, signal: ctl.signal }); }
    catch (e) { if (i >= tries - 1) throw new Error("Failed to fetch"); await sleep(600 * (i + 1)); }
    finally { clearTimeout(timer); }
  }
}

let ticket = null, ticketExp = 0, tsWidget = null;
// Gets a one-time bot-check token. Never hangs: after 15 s (or on a widget error) it
// gives up with "" and the server decides (it only insists when the bot check is on).
function turnstileToken() {
  return new Promise(resolve => {
    if (!TURNSTILE_SITEKEY) return resolve("");
    let finished = false;
    const finish = tok => { if (!finished) { finished = true; resolve(tok || ""); } };
    setTimeout(() => finish(""), 15000);
    (function wait() {
      if (finished) return;
      if (!window.turnstile) return setTimeout(wait, 200);
      try {
        if (tsWidget !== null) window.turnstile.remove(tsWidget);
        tsWidget = window.turnstile.render("#ts", {
          sitekey: TURNSTILE_SITEKEY,
          callback: tok => finish(tok),
          "error-callback": () => { finish(""); return true; },
          "timeout-callback": () => finish(""),
        });
      } catch { finish(""); }
    })();
  });
}
let ticketPromise = null;
async function getTicket(force) {
  if (!force && ticket && Date.now() < ticketExp) return ticket;
  if (!ticketPromise) {
    ticketPromise = (async () => {
      // The bot check sometimes gives no answer, so try up to 3 times before showing an error.
      // Only /session is called here, which never uses a download API request.
      for (let left = 2; ; left--) {
        const token = await turnstileToken();
        if (!token && left && window.turnstile) { await sleep(500); continue; }
        const res = await net(`${WORKER_URL}/session?t=${encodeURIComponent(token)}`);
        const d = await res.json().catch(() => ({}));
        if (res.ok && d.ticket) { ticket = d.ticket; ticketExp = Date.now() + (d.ttl - 120) * 1000; return ticket; }
        if (res.status !== 403 || !left || !window.turnstile) throw new Error(d.error || "Couldn't start a session. Reload the page.");
        await sleep(500);
      }
    })().finally(() => { ticketPromise = null; });
  }
  return ticketPromise;
}
async function api(path, retry = true) {
  const t = await getTicket();
  const res = await net(WORKER_URL + path, { headers: { "X-Ticket": t } });
  let d = {}; try { d = await res.json(); } catch { d = { error: "Unexpected reply from the server (" + res.status + ")." }; }
  if (res.status === 401 && retry) { ticket = null; return api(path, false); }
  if (!res.ok && !d.error) d.error = "Request failed (" + res.status + ").";
  return d;
}

// ---------- theme (light / dark) ----------
$("theme").onclick = () => {
  const t = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = t; localStorage.setItem("theme", t);
};

function toast(text) {
  const el = $("toast"); el.textContent = text; el.classList.add("show");
  clearTimeout(toast.timer); toast.timer = setTimeout(() => el.classList.remove("show"), 3200);
}

// ---------- fetch video details (only when the user presses Fetch or Enter) ----------
let current = null, busy = false, fetching = "", qSel = null;
$("form").addEventListener("submit", e => { e.preventDefault(); fetchInfo(); });
// Warn about a wrong link while typing, before any request is made.
function checkLink() {
  const v = $("url").value.trim(), bad = !!v && !isYT(v);
  $("form").classList.toggle("bad", bad); $("linkHint").classList.toggle("hidden", !bad);
  return !bad;
}
$("url").addEventListener("input", () => { show(""); checkLink(); });
$("paste").onclick = async () => {
  try { const t = (await navigator.clipboard.readText()).trim(); $("url").value = t; show(""); if (isYT(t)) $("fetchBtn").focus(); else { $("url").focus(); if (t) show("That isn't a YouTube video link.", true); } }
  catch { $("url").focus(); show("Press Ctrl+V (or long-press and Paste) to paste the link."); }
};

function setFetching(on) {
  $("fetchBtn").disabled = on;
  $("fetchBtn").innerHTML = on ? '<span class="spinner"></span>' : "Fetch";
  $("skeleton").classList.toggle("hidden", !on);
  if (on) $("result").classList.add("hidden");
}

// Video details are kept for 30 minutes, so fetching the same video again costs no API request.
const videoId = u => (u.match(/(?:v=|youtu\.be\/|shorts\/)([A-Za-z0-9_-]{11})/) || [])[1] || u;
function cacheGet(url) {
  try { const c = JSON.parse(localStorage.getItem("info:" + videoId(url)) || "null"); return c && Date.now() - c.at < 30 * 60 * 1000 ? c.d : null; } catch { return null; }
}
function cachePut(url, d) {
  try {
    Object.keys(localStorage).filter(k => k.startsWith("info:")).forEach(k => { try { if (Date.now() - JSON.parse(localStorage.getItem(k)).at > 30 * 60 * 1000) localStorage.removeItem(k); } catch { localStorage.removeItem(k); } });
    localStorage.setItem("info:" + videoId(url), JSON.stringify({ at: Date.now(), d }));
  } catch { /* storage full or blocked */ }
}

async function fetchInfo(urlOverride) {
  const url = (urlOverride || $("url").value).trim();
  if (urlOverride) $("url").value = url;
  show("");
  if (!url) { $("url").focus(); return; }
  if (!checkLink()) { $("url").focus(); return; }
  if (busy || fetching === url || (current && current.url === url && !$("result").classList.contains("hidden"))) return;
  fetching = url; setFetching(true);
  try {
    let d = cacheGet(url);
    if (!d) {
      d = await api("/info?url=" + encodeURIComponent(url));
      if (d.error) throw new Error(d.error);
      cachePut(url, d);
    }
    if ($("url").value.trim() !== url) return; // the link was changed meanwhile
    current = { url, ...d };
    renderResult(d);
  } catch (err) {
    show(err.message === "Failed to fetch" ? "Couldn't reach the server. Check your internet and try again." : err.message, true);
  } finally {
    fetching = ""; setFetching(false);
  }
}

function renderResult(d) {
  $("media").querySelector("iframe")?.remove();
  $("playBtn").classList.remove("hidden"); $("previewHint").classList.remove("hidden");
  $("thumb").src = `https://i.ytimg.com/vi/${d.id}/maxresdefault.jpg`;
  $("thumb").onerror = () => { $("thumb").onerror = null; $("thumb").src = d.thumbnail; };
  $("thumb").onload = () => { if ($("thumb").naturalWidth <= 120) $("thumb").src = d.thumbnail; }; // missing HD thumbnail
  $("thumb").alt = d.title;
  $("title").textContent = d.title;
  $("dur").textContent = fmtDur(d.duration); $("dur").classList.toggle("hidden", !d.duration);

  const meta = $("meta"); meta.innerHTML = "";
  const add = (text, cls) => { const s = document.createElement("span"); if (cls) s.className = cls; s.textContent = text; meta.append(s); };
  if (d.channel) add(d.channel, "ch");
  if (d.duration) add(fmtDur(d.duration));
  const best = d.qualities[d.qualities.length - 1];
  if (best) add("Up to " + best.q + "p" + (best.fps60 ? " 60fps" : ""));
  add("MP4 with sound");

  $("tags").innerHTML = "";
  (d.keywords || []).slice(0, 5).forEach(k => { const s = document.createElement("span"); s.className = "tag"; s.textContent = "#" + k; $("tags").append(s); });
  $("tags").classList.toggle("hidden", !(d.keywords || []).length);
  $("fname").value = cleanName(d.title); $("fname").dataset.auto = "1";

  const box = $("qualities"); box.innerHTML = "";
  const pref = Number(localStorage.getItem("quality")) || 720;
  qSel = ([...d.qualities].reverse().find(x => x.q <= pref) || d.qualities[0] || {}).q;
  d.qualities.forEach(x => {
    const b = document.createElement("button"); b.type = "button"; b.className = "q"; b.setAttribute("role", "radio"); b.dataset.q = x.q;
    b.innerHTML = `<b>${x.q}p</b>${x.q >= 720 ? '<span class="hd">HD</span>' : ""}<small>${x.size ? "~" + fmtSize(x.size) : "MP4"}${x.fps60 ? " · 60fps" : ""}</small>`;
    b.onclick = () => { if (!busy) selectQuality(x.q, true); };
    box.append(b);
  });
  selectQuality(qSel, false);

  $("progress").classList.add("hidden"); $("extra").innerHTML = "";
  $("result").classList.remove("hidden");
  $("result").style.animation = "none"; void $("result").offsetWidth; $("result").style.animation = "";
  $("result").scrollIntoView({ behavior: "smooth", block: "nearest" });
}
function selectQuality(q, save) {
  qSel = q;
  [...$("qualities").children].forEach(b => b.setAttribute("aria-checked", String(Number(b.dataset.q) === Number(q))));
  const x = current && current.qualities.find(v => v.q === Number(q));
  $("dlText").textContent = `Download ${q}p` + (x && x.size ? ` · ${fmtSize(x.size)}` : "");
  if (save) localStorage.setItem("quality", q);
}

// Inline preview with YouTube's own privacy-friendly player.
$("playBtn").onclick = () => {
  if (!current) return;
  const f = document.createElement("iframe");
  f.src = `https://www.youtube-nocookie.com/embed/${current.id}?autoplay=1&rel=0`;
  f.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen"; f.allowFullscreen = true; f.title = current.title;
  $("media").append(f); $("playBtn").classList.add("hidden"); $("previewHint").classList.add("hidden");
};

// ---------- copy, share, thumbnail ----------
async function copyText(text, what) {
  try { await navigator.clipboard.writeText(text); toast(`✓ ${what} copied`); }
  catch { const t = document.createElement("textarea"); t.value = text; document.body.append(t); t.select(); try { document.execCommand("copy"); toast(`✓ ${what} copied`); } catch { toast("Couldn't copy. Please copy it by hand."); } t.remove(); }
}
const watchUrl = () => `https://www.youtube.com/watch?v=${current.id}`;
$("copyTitle").onclick = () => current && copyText(current.title, "Title");
$("copyLink").onclick = () => current && copyText(watchUrl(), "Link");
$("shareBtn").onclick = async () => {
  if (!current) return;
  if (navigator.share) { try { await navigator.share({ title: current.title, url: watchUrl() }); } catch { /* closed */ } }
  else copyText(watchUrl(), "Link");
};
$("thumbBtn").onclick = async () => {
  if (!current) return;
  const name = cleanName(current.title) + " (thumbnail).jpg";
  for (const size of ["maxresdefault", "sddefault", "hqdefault"]) {
    try {
      const r = await fetch(`https://i.ytimg.com/vi/${current.id}/${size}.jpg`);
      if (!r.ok) continue;
      const blob = await r.blob();
      if (blob.size < 2000) continue; // YouTube's grey placeholder
      saveBlob(blob, name); toast("✓ Thumbnail saved"); return;
    } catch { break; }
  }
  window.open(`https://i.ytimg.com/vi/${current.id}/hqdefault.jpg`, "_blank", "noopener"); // fallback: open it to save by hand
};
$("fname").addEventListener("input", () => { $("fname").dataset.auto = ""; });
$("year").textContent = new Date().getFullYear();

// ---------- progress UI ----------
function setProgress(pct, left, right) {
  $("progress").classList.remove("hidden");
  $("bar").classList.toggle("indeterminate", pct == null);
  $("barFill").style.width = pct == null ? "" : Math.max(2, Math.min(100, pct)) + "%";
  $("pLeft").innerHTML = left || ""; $("pRight").textContent = right || "";
}

// ---------- download ----------

async function prepare(q) {
  const skip = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    const d = await api(`/download?url=${encodeURIComponent(current.url)}&quality=${q}&skip=${skip.join(",")}`);
    if (d.error) throw new Error(d.error);
    if (d.state === "done") return d;
    const started = Date.now();
    while (Date.now() - started < 5 * 60 * 1000) {
      await sleep(2500);
      const s = await api(`/status?provider=${d.provider}&job=${encodeURIComponent(d.job)}`);
      if (s.error) break;
      if (s.state === "done") return { ...s, provider: d.provider, quality: s.quality || q + "p" };
      const p = s.progress != null ? Math.round(s.progress) : null;
      setProgress(p, `<b>Preparing ${q}p</b> · joining video and sound`, p != null ? p + "%" : "");
    }
    skip.push(d.provider);
    setProgress(null, `<b>Preparing ${q}p</b> · trying a backup service`, "");
  }
  throw new Error("All download services are busy right now. Try again in a few minutes.");
}

// Downloads through the Worker in parallel parts, with real progress. Returns a Blob.
async function fetchParallel(fileUrl, size) {
  const t = await getTicket();
  const proxied = `${WORKER_URL}/file?u=${encodeURIComponent(fileUrl)}`;
  if (!size) {
    const r = await net(proxied, { headers: { "X-Ticket": t, Range: "bytes=0-0" } });
    const cr = r.headers.get("Content-Range"); await r.arrayBuffer().catch(() => {});
    size = cr ? Number(cr.split("/")[1]) : 0;
    if (!size) throw new Error("size unknown");
  }
  if (size > MAX_IN_BROWSER) throw new Error("too big for in-browser download");
  const parts = []; for (let s = 0; s < size; s += CHUNK) parts.push([s, Math.min(size, s + CHUNK) - 1]);
  const out = new Array(parts.length); let done = 0, next = 0; const t0 = performance.now();
  const tick = () => {
    const secs = (performance.now() - t0) / 1000, speed = done / Math.max(secs, 0.1);
    setProgress(done / size * 100, `<b>Downloading</b> · ${fmtSize(done) || "0 B"} of ${fmtSize(size)}`, speed ? `${fmtSize(speed)}/s · ${fmtTime((size - done) / speed)}` : "");
  };
  async function worker() {
    while (next < parts.length) {
      const i = next++, [a, b] = parts[i];
      for (let tries = 0; ; tries++) {
        let got = 0;
        try {
          const r = await fetch(proxied, { headers: { "X-Ticket": t, Range: `bytes=${a}-${b}` } });
          if (r.status !== 206) throw new Error("HTTP " + r.status);
          const reader = r.body.getReader(); const chunks = [];
          for (;;) { const { done: end, value } = await reader.read(); if (end) break; chunks.push(value); got += value.length; done += value.length; tick(); }
          if (got !== b - a + 1) throw new Error("short read");
          out[i] = new Blob(chunks); break;
        } catch (e) { done -= got; if (tries >= 3) throw e; await sleep(800 * (tries + 1)); }
      }
    }
  }
  tick();
  await Promise.all(Array.from({ length: Math.min(PARALLEL, parts.length) }, worker));
  return new Blob(out, { type: "video/mp4" });
}

// Reads the real picture size from the finished file, so an old 240p video is never named "1080p".
function realQuality(blob) {
  return new Promise(resolve => {
    const v = document.createElement("video"), url = URL.createObjectURL(blob);
    const end = q => { clearTimeout(timer); v.removeAttribute("src"); URL.revokeObjectURL(url); resolve(q); };
    const timer = setTimeout(() => end(0), 3000);
    v.preload = "metadata"; v.muted = true;
    v.onerror = () => end(0);
    v.onloadedmetadata = () => {
      const a = Math.min(v.videoWidth, v.videoHeight), b = Math.max(v.videoWidth, v.videoHeight);
      const lines = Math.max(a, b * 9 / 16); // wide films (1920x800) still count as 1080p
      end(lines ? [144, 240, 360, 480, 720, 1080].reduce((p, c) => Math.abs(c - lines) < Math.abs(p - lines) ? c : p) : 0);
    };
    v.src = url;
  });
}

function saveBlob(blob, name) {
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

$("dlBtn").onclick = () => startDownload();

function lockUI(on) {
  busy = on;
  $("dlBtn").disabled = on; $("fetchBtn").disabled = on; $("url").disabled = on; $("paste").disabled = on;
  [...$("qualities").children].forEach(b => b.disabled = on);
  $("fname").disabled = on;
  $("dlText").textContent = on ? "Working…" : $("dlText").textContent;
  if (!on && qSel) selectQuality(qSel, false);
}

// Back to the start: empty link box, no card, ready for the next video.
function goHome() {
  current = null;
  $("result").classList.add("hidden"); $("progress").classList.add("hidden");
  $("media").querySelector("iframe")?.remove();
  $("url").value = ""; show("");
  window.scrollTo({ top: 0, behavior: "smooth" });
  setTimeout(() => $("url").focus(), 300);
}

async function startDownload() {
  if (busy || !current) return;
  $("media").querySelector("iframe")?.remove(); $("playBtn").classList.remove("hidden");
  lockUI(true); $("extra").innerHTML = "";
  const q = qSel, name = cleanName($("fname").value || current.title), renamed = $("fname").value.trim() !== cleanName(current.title);
  setProgress(null, `<b>Preparing ${q}p</b> · usually 10 to 60 seconds`, "");
  let backToHome = false;
  try {
    const d = await prepare(q);
    let label = d.quality || q + "p";
    let fileName = renamed ? name : `${name} (${label})`;
    if (/^opachi/.test(d.provider)) {
      try {
        const blob = await fetchParallel(d.downloadUrl, d.size);
        const real = await realQuality(blob);
        if (real && real < parseInt(label, 10)) { label = real + "p"; if (!renamed) fileName = `${name} (${label})`; }
        saveBlob(blob, fileName + ".mp4");
        setProgress(100, `<b class="done">✓ Saved</b> · ${esc(fileName)}.mp4${real && real < q ? ` · this video's best is ${real}p` : ""}`, fmtSize(blob.size));
      } catch (e) {
        // Fallback: the browser downloads the file itself (slower, but always works).
        // The file host adds ".mp4" on its own, so the name is sent without it.
        window.location.href = d.downloadUrl + (d.downloadUrl.includes("?") ? "&" : "?") + "fileName=" + encodeURIComponent(fileName);
        setProgress(100, `<b class="done">✓ Download started</b> · see your browser's downloads`, "");
      }
      addRecent(label);
      toast(`✓ Saved to Downloads: ${fileName}.mp4`);
      backToHome = true;
    } else {
      // Backup services give a direct link that the browser downloads itself, so the card stays open.
      if (d.note) $("extra").textContent = d.note + " ";
      const a = document.createElement("a"); a.href = d.downloadUrl; a.target = "_blank"; a.rel = "noopener"; a.textContent = `Open ${label} video`;
      $("extra").append(a);
      if (d.audioUrl) { const b = document.createElement("a"); b.href = d.audioUrl; b.target = "_blank"; b.rel = "noopener"; b.textContent = "Sound (M4A)"; $("extra").append(" · ", b); }
      $("extra").append(" (right-click and Save link as)");
      setProgress(100, `<b class="done">✓ Ready</b> · from a backup service`, "");
      addRecent(label);
    }
  } catch (err) {
    setProgress(0, `<span style="color:var(--err)">${esc(err.message === "Failed to fetch" ? "Couldn't reach the server. Try again." : err.message)}</span>`, "");
  } finally {
    lockUI(false);
    if (backToHome) setTimeout(goHome, 1800);
  }
}

// ---------- recent downloads ----------
function getRecent() { try { return JSON.parse(localStorage.getItem("recent") || "[]"); } catch { return []; } }
function addRecent(label) {
  const list = getRecent().filter(x => x.url !== current.url);
  list.unshift({ url: current.url, title: current.title, thumb: current.thumbnail, label, at: Date.now() });
  localStorage.setItem("recent", JSON.stringify(list.slice(0, 6))); renderRecent();
}
function renderRecent() {
  const list = getRecent(); $("recentBox").classList.toggle("hidden", !list.length); $("recent").innerHTML = "";
  for (const x of list) {
    const b = document.createElement("button"); b.className = "ritem"; b.type = "button";
    const img = document.createElement("img"); img.src = x.thumb; img.alt = "";
    const box = document.createElement("div"); box.style.minWidth = "0";
    const t = document.createElement("div"); t.className = "t"; t.textContent = x.title;
    const s = document.createElement("div"); s.className = "s"; s.textContent = `${x.label} · ${new Date(x.at).toLocaleString()}`;
    box.append(t, s); b.append(img, box);
    b.onclick = () => { if (busy) return; window.scrollTo({ top: 0, behavior: "smooth" }); fetchInfo(x.url); };
    $("recent").append(b);
  }
}
$("clearRecent").onclick = () => { localStorage.removeItem("recent"); renderRecent(); };
renderRecent();
getTicket().catch(() => {}); // start the session in the background
