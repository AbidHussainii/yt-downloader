// Cloudflare Worker: hides the RapidAPI key and falls over between several
// free RapidAPI YouTube download APIs (all on the one RAPIDAPI_KEY).
//
// Routes (GET only, CORS limited to ALLOWED_ORIGINS):
//   /info?url=...                        title, channel, thumbnail (YouTube oEmbed) + duration, tags,
//                                        qualities and sizes (Opachi getVideoInfo)
//   /download?url=...&quality=720[&skip=a,b]
//        -> {state:"pending", provider, job}       file is being prepared, poll /status
//        -> {state:"done", provider, downloadUrl, quality, hasAudio, audioUrl?, note?}
//   /status?provider=...&job=...         -> {state:"pending", progress} | {state:"done", downloadUrl, ...} | {error}
//   /session?t=<turnstileToken>          checks Cloudflare Turnstile (bot check) and returns a 1-hour ticket.
//                                        When the TURNSTILE_SECRET secret is set, every other route needs
//                                        that ticket in the X-Ticket header, so scripts can't burn the free
//                                        API limits. Downloads are also capped per visitor IP per hour.
//   /file?u=<downloadUrl>                 streams a prepared file (Range supported) so the page can show
//                                         real progress and fetch it in parallel parts (faster). Only file hosts
//                                         in FILE_HOSTS are allowed, so this can't be used as an open proxy.
//
// Order tried: Opachi youtube-mp41, Opachi youtube-mp4-mp3-downloader (both: merged video+sound up to 1080p),
// apisales Quick Video Downloader (360p with sound), DataFanatic YouTube Media Downloader (HD video without
// sound + a separate audio link). A provider that is out of free credit or fails is skipped automatically.

const ID_PATTERNS = [
  /^(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/watch\?(?:.*&)?v=([A-Za-z0-9_-]{11})(?:[&#].*)?$/,
  /^(?:https?:\/\/)?music\.youtube\.com\/watch\?(?:.*&)?v=([A-Za-z0-9_-]{11})(?:[&#].*)?$/,
  /^(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/shorts\/([A-Za-z0-9_-]{11})(?:[/?#].*)?$/,
  /^(?:https?:\/\/)?youtu\.be\/([A-Za-z0-9_-]{11})(?:[/?#].*)?$/,
];
const QUALITIES = [360, 480, 720, 1080];
const DOWNLOADS_PER_HOUR = 30;
const TICKET_TTL = 3600;

const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function hmac(env, text) {
  // Signing key is derived from the RapidAPI key, so no extra secret is needed and it never leaves the Worker.
  const key = await crypto.subtle.importKey("raw", enc.encode("ticket:" + env.RAPIDAPI_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
}
async function makeTicket(env, ip) {
  const exp = Math.floor(Date.now() / 1000) + TICKET_TTL;
  return `${exp}.${await hmac(env, exp + "|" + ip)}`;
}
async function ticketOk(env, request) {
  if (!env.TURNSTILE_SECRET) return true; // bot check not switched on yet
  const t = request.headers.get("X-Ticket") || new URL(request.url).searchParams.get("ticket") || "";
  const [exp, sig] = t.split(".");
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false;
  const ip = request.headers.get("CF-Connecting-IP") || "";
  return sig === await hmac(env, exp + "|" + ip);
}
async function session(env, request, reqUrl, cors) {
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (env.TURNSTILE_SECRET) {
    const form = new FormData();
    form.append("secret", env.TURNSTILE_SECRET);
    form.append("response", reqUrl.searchParams.get("t") || "");
    form.append("remoteip", ip);
    let ok = false;
    try {
      const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
      ok = !!(await r.json()).success;
    } catch { /* treated as failed */ }
    if (!ok) return json({ error: "Bot check failed. Reload the page and try again." }, 403, cors);
  }
  return json({ ticket: await makeTicket(env, ip), ttl: TICKET_TTL, botCheck: !!env.TURNSTILE_SECRET }, 200, cors);
}
// Soft per-IP limit using the edge cache (free, per data centre).
async function overLimit(request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const key = new Request(`https://rate.limit/${encodeURIComponent(ip)}/${Math.floor(Date.now() / 3600000)}`);
  const cache = caches.default;
  const hit = await cache.match(key);
  const n = hit ? Number(await hit.text()) || 0 : 0;
  if (n >= DOWNLOADS_PER_HOUR) return true;
  await cache.put(key, new Response(String(n + 1), { headers: { "Cache-Control": "max-age=3600" } }));
  return false;
}

const FILE_HOSTS = /(^|\.)ytdwn\.site$/;

async function proxyFile(request, reqUrl, cors) {
  let target;
  try { target = new URL(reqUrl.searchParams.get("u") || ""); } catch { return json({ error: "Bad file link." }, 400, cors); }
  if (target.protocol !== "https:" || !FILE_HOSTS.test(target.hostname)) return json({ error: "File host not allowed." }, 400, cors);
  const headers = {};
  const range = request.headers.get("Range");
  if (range && /^bytes=\d*-\d*$/.test(range)) headers.Range = range;
  let r;
  try { r = await fetch(target.toString(), { headers }); } catch { return json({ error: "Couldn't reach the file host." }, 502, cors); }
  const out = new Headers(cors);
  for (const h of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"]) {
    const v = r.headers.get(h);
    if (v) out.set(h, v);
  }
  out.set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");
  out.set("Cache-Control", "no-store");
  return new Response(r.body, { status: r.status, headers: out });
}

export function extractId(raw) {
  const url = String(raw || "").trim();
  if (url.length > 500) return null;
  for (const re of ID_PATTERNS) {
    const m = url.match(re);
    if (m) return m[1];
  }
  return null;
}

function json(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors },
  });
}

class SkipProvider extends Error {}

async function rapid(env, host, path, init = {}) {
  const headers = { "x-rapidapi-key": env.RAPIDAPI_KEY, "x-rapidapi-host": host, ...(init.headers || {}) };
  let r;
  try {
    r = await fetch(`https://${host}${path}`, { ...init, headers });
  } catch {
    throw new SkipProvider("network");
  }
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  // 429 = free limit used, 401/403 = not subscribed / blocked, 5xx = provider down: all mean "try the next one".
  if (r.status === 429 || r.status === 401 || r.status === 403 || r.status >= 500) throw new SkipProvider(`http ${r.status}`);
  return { status: r.status, data };
}

// ---- Opachi (same API under two hosts) --------------------------------------------------
function opachi(host) {
  return {
    async start(env, id, quality) {
      const { status, data } = await rapid(env, host, "/api/v2/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, type: "merged", quality: String(quality) }),
      });
      if (status !== 200 || !data || !data.uid) throw new SkipProvider(`create ${status}`);
      if (data.state === "FINISH" && data.downloadUrl) return done(data.downloadUrl, quality);
      return { state: "pending", job: data.uid };
    },
    async status(env, job) {
      const { status, data } = await rapid(env, host, `/api/v2/request/status?uid=${encodeURIComponent(job)}`);
      if (status !== 200 || !data) return { error: `status ${status}` };
      if (data.state === "FINISH" && data.downloadUrl) return done(data.downloadUrl, null, data.fileSize);
      if (data.state === "ERROR" || data.state === "EXPIRED") return { error: data.error || data.message || data.state };
      return { state: "pending", progress: data.progress ?? null };
    },
  };
  function done(downloadUrl, quality, size) {
    return { state: "done", downloadUrl, quality: quality ? `${quality}p` : null, size: size || null, hasAudio: true };
  }
}

// ---- apisales Quick Video Downloader: direct 360p link with sound ----------------------------
const apisales = {
  async start(env, id, quality, request) {
    const host = "youtube-quick-video-downloader.p.rapidapi.com";
    const { status, data } = await rapid(env, host, "/api/youtube/links", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": request.headers.get("CF-Connecting-IP") || "" },
      body: JSON.stringify({ url: `https://www.youtube.com/watch?v=${id}` }),
    });
    if (status !== 200 || !Array.isArray(data) || !data[0]) throw new SkipProvider(`links ${status}`);
    const direct = (data[0].urls || []).filter(u => typeof u.url === "string" && u.url.startsWith("https://"));
    if (!direct.length) throw new SkipProvider("no direct link");
    direct.sort((a, b) => (Number(b.quality) || 0) - (Number(a.quality) || 0));
    const best = direct[0];
    const q = Number(best.quality) || 360;
    return {
      state: "done", downloadUrl: best.url, quality: `${q}p`, hasAudio: true,
      note: q < quality ? `Backup service used: only ${q}p is available from it right now.` : undefined,
    };
  },
};

// ---- DataFanatic YouTube Media Downloader: video-only HD + separate audio ---------------------
const datafanatic = {
  async start(env, id, quality) {
    const host = "youtube-media-downloader.p.rapidapi.com";
    const { status, data } = await rapid(env, host, `/v2/video/details?videoId=${id}&subtitles=false&related=false`);
    if (status !== 200 || !data || !data.videos || !Array.isArray(data.videos.items)) throw new SkipProvider(`details ${status}`);
    if (data.errorId && data.errorId !== "Success") throw new SkipProvider(data.errorId);
    const vids = data.videos.items
      .filter(v => v.url && v.extension === "mp4")
      .map(v => ({ ...v, h: Math.min(Number(v.height) || 0, Number(v.width) || 99999) || parseInt(v.quality, 10) || 0 }))
      .filter(v => v.h && v.h <= quality * 1.1)
      // Highest quality <= requested; a file with sound wins only at equal height.
      .sort((a, b) => (b.h - a.h) || (b.hasAudio - a.hasAudio));
    const v = vids[0];
    if (!v) throw new SkipProvider("no mp4");
    const audios = (data.audios && data.audios.items || []).filter(a => a.url && a.extension === "m4a");
    return {
      state: "done", downloadUrl: v.url, quality: `${v.h}p`, size: v.size || null, hasAudio: !!v.hasAudio,
      audioUrl: !v.hasAudio && audios[0] ? audios[0].url : undefined,
      note: v.hasAudio ? undefined : "Backup service used: this video file has no sound. The sound is a separate download (M4A).",
    };
  },
};

const PROVIDERS = {
  opachi1: opachi("youtube-mp41.p.rapidapi.com"),
  opachi2: opachi("youtube-mp4-mp3-downloader.p.rapidapi.com"),
  apisales,
  datafanatic,
};
const ORDER = ["opachi1", "opachi2", "apisales", "datafanatic"];

function pick(o, ...keys) {
  for (const k of keys) if (o && o[k] != null && o[k] !== "") return o[k];
  return null;
}

// Extra details (duration, tags, available qualities, sizes) from Opachi's getVideoInfo.
async function details(env, id) {
  for (const host of ["youtube-mp41.p.rapidapi.com", "youtube-mp4-mp3-downloader.p.rapidapi.com"]) {
    try {
      const { status, data } = await rapid(env, host, `/api/v2/ytb?id=${id}`);
      if (status !== 200 || !data) continue;
      const vd = data.videoDetails || {};
      const audios = (data.audio || []).map(a => Number(pick(a, "contentLength", "size", "filesize")) || 0);
      const audioSize = audios.length ? Math.max(...audios) : 0;
      const sizeFor = (q) => {
        const vs = (data.video || []).filter(v => (Number(pick(v, "height", "quality")) || parseInt(pick(v, "qualityLabel") || "", 10)) === q)
          .map(v => Number(pick(v, "contentLength", "size", "filesize")) || 0).filter(Boolean);
        return vs.length ? Math.min(...vs) + audioSize : null;
      };
      const qs = [...new Set((data.qualities || []).map(q => Number(q.quality)).filter(q => QUALITIES.includes(q)))].sort((a, b) => a - b);
      const out = {
        duration: Number(pick(vd, "lengthSeconds", "duration")) || null,
        keywords: (Array.isArray(vd.keywords) ? vd.keywords : []).slice(0, 8),
        isLive: !!pick(vd, "isLive", "isLiveContent") && !Number(pick(vd, "lengthSeconds")),
        qualities: qs.length ? qs.map(q => ({ q, fps60: (data.qualities || []).some(x => Number(x.quality) === q && Number(x.fps) > 30), size: sizeFor(q) })) : null,
      };
      return out;
    } catch { /* try next */ }
  }
  return {};
}

async function info(env, id, cors) {
  let title = "YouTube video", channel = "";
  const extra = details(env, id);
  try {
    const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent("https://www.youtube.com/watch?v=" + id)}`);
    if (r.status === 401 || r.status === 403) return json({ error: "This video is private or can't be embedded, so it can't be downloaded." }, 422, cors);
    if (r.status === 404 || r.status === 400) return json({ error: "This video is unavailable (removed, deleted or blocked)." }, 422, cors);
    if (r.ok) { const d = await r.json(); title = d.title || title; channel = d.author_name || ""; }
  } catch { /* fall back to plain info */ }
  const x = await extra;
  if (x.isLive) return json({ error: "Live streams can't be downloaded." }, 422, cors);
  const qualities = x.qualities || QUALITIES.map(q => ({ q, fps60: false, size: null }));
  return json({ id, title, channel, thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, ...x, qualities }, 200, cors);
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowed = String(env.ALLOWED_ORIGINS || "*").split(",").map(s => s.trim()).filter(Boolean);
    const allowOrigin = allowed.includes("*") ? "*" : allowed.includes(origin) ? origin : "";
    const cors = allowOrigin ? { "Access-Control-Allow-Origin": allowOrigin, "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Allow-Headers": "Range, X-Ticket", "Vary": "Origin" } : {};

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "GET") return json({ error: "Method not allowed." }, 405, cors);
    const reqUrl = new URL(request.url);
    if (!["/session", "/info", "/download", "/status", "/file"].includes(reqUrl.pathname)) return json({ error: "Not found." }, 404, cors);
    if (!allowOrigin) return json({ error: "This site is not allowed to use the API." }, 403, cors);
    if (!env.RAPIDAPI_KEY) return json({ error: "Server setup problem: RAPIDAPI_KEY secret is missing." }, 500, cors);
    if (reqUrl.pathname === "/session") return session(env, request, reqUrl, cors);
    if (!(await ticketOk(env, request))) return json({ error: "Session expired. Reload the page.", ticket: false }, 401, cors);
    if (reqUrl.pathname === "/file") return proxyFile(request, reqUrl, cors);

    if (reqUrl.pathname === "/status") {
      const p = PROVIDERS[reqUrl.searchParams.get("provider")];
      const job = reqUrl.searchParams.get("job") || "";
      if (!p || !p.status || !/^[A-Za-z0-9_-]{8,200}$/.test(job)) return json({ error: "Bad status request." }, 400, cors);
      try {
        return json(await p.status(env, job), 200, cors);
      } catch (e) {
        return json({ error: e.message || "status failed" }, 200, cors);
      }
    }

    const id = extractId(reqUrl.searchParams.get("url"));
    if (!id) return json({ error: "That isn't a valid YouTube video link. Use youtube.com/watch?v=..., youtu.be/..., youtube.com/shorts/... or music.youtube.com/watch?v=..." }, 400, cors);
    if (reqUrl.pathname === "/info") return info(env, id, cors);

    const quality = parseInt(reqUrl.searchParams.get("quality"), 10);
    if (!QUALITIES.includes(quality)) return json({ error: `Pick one of: ${QUALITIES.join(", ")}.` }, 400, cors);
    if (!reqUrl.searchParams.get("skip") && await overLimit(request)) {
      return json({ error: `Limit reached: ${DOWNLOADS_PER_HOUR} downloads per hour. Try again later.` }, 429, cors);
    }
    const skip = new Set(String(reqUrl.searchParams.get("skip") || "").split(","));
    const tried = [];
    for (const name of ORDER) {
      if (skip.has(name)) continue;
      try {
        const out = await PROVIDERS[name].start(env, id, quality, request);
        return json({ provider: name, ...out }, 200, cors);
      } catch (e) {
        tried.push(`${name}: ${e.message}`);
      }
    }
    return json({ error: "All download services failed or their free limits are used up for now. Try again later.", tried }, 502, cors);
  },
};
