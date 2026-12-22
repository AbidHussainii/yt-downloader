/**
 * Cloudflare Worker: keeps the RapidAPI key secret and returns a clean list of
 * downloadable video formats for one YouTube video.
 *
 *   GET /info?url=<youtube link>  ->  { id, title, channel, duration, thumbnail, formats: [...] }
 *
 * Secrets / variables (set in the Cloudflare dashboard, never in the page):
 *   RAPIDAPI_KEY     (secret)   your RapidAPI key for YT-API
 *   ALLOWED_ORIGINS  (variable) e.g. https://abidhussainii.github.io  (comma-separated; "*" = anyone)
 *   CGEO             (variable, optional) 2-letter country code sent to YT-API, default "US"
 */

const API_HOST = "yt-api.p.rapidapi.com";
const ID_PATTERNS = [
  /^(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/watch\?(?:.*&)?v=([A-Za-z0-9_-]{11})(?:[&#].*)?$/,
  /^(?:https?:\/\/)?music\.youtube\.com\/watch\?(?:.*&)?v=([A-Za-z0-9_-]{11})(?:[&#].*)?$/,
  /^(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/shorts\/([A-Za-z0-9_-]{11})(?:[/?#].*)?$/,
  /^(?:https?:\/\/)?youtu\.be\/([A-Za-z0-9_-]{11})(?:[/?#].*)?$/,
];

export function extractId(raw) {
  const url = String(raw || "").trim();
  if (url.length > 500) return null;
  for (const re of ID_PATTERNS) {
    const m = url.match(re);
    if (m) return m[1];
  }
  return null;
}

function extOf(mime) {
  const m = String(mime || "").match(/^video\/([a-z0-9]+)/i);
  return m ? m[1].toLowerCase() : null;
}

function pickThumb(t) {
  if (Array.isArray(t) && t.length) return t[t.length - 1].url || null;
  return typeof t === "string" ? t : null;
}

export function shapeFormats(data) {
  const out = [];
  const add = (f, hasAudio) => {
    const ext = extOf(f.mimeType);
    if (!f || !f.url || !ext) return;               // skip ciphered / audio-only entries
    const height = Number(f.height) || parseInt(f.qualityLabel, 10) || 0;
    if (!height) return;
    const width = Number(f.width) || 0;
    const shortSide = width ? Math.min(width, height) : height;
    out.push({
      label: f.qualityLabel || `${shortSide}p`,
      height, ext, hasAudio,
      size: Number(f.contentLength) || null,
      url: f.url,
    });
  };
  (data.formats || []).forEach(f => add(f, true));           // muxed: video + sound
  (data.adaptiveFormats || []).forEach(f => add(f, false));  // video only (no sound)

  // one entry per (height, ext, sound) - keep the biggest (best bitrate)
  const best = new Map();
  for (const f of out) {
    const key = `${f.height}|${f.ext}|${f.hasAudio}`;
    const cur = best.get(key);
    if (!cur || (f.size || 0) > (cur.size || 0)) best.set(key, f);
  }
  return [...best.values()].sort((a, b) =>
    (b.hasAudio - a.hasAudio) || (b.height - a.height) || (a.ext === "mp4" ? -1 : 1));
}

function json(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors },
  });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowed = String(env.ALLOWED_ORIGINS || "*").split(",").map(s => s.trim()).filter(Boolean);
    const allowOrigin = allowed.includes("*") ? "*" : (allowed.includes(origin) ? origin : "");
    const cors = allowOrigin
      ? { "Access-Control-Allow-Origin": allowOrigin, "Access-Control-Allow-Methods": "GET, OPTIONS", "Vary": "Origin" }
      : {};

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "GET") return json({ error: "Method not allowed." }, 405, cors);

    const reqUrl = new URL(request.url);
    if (reqUrl.pathname !== "/info") return json({ error: "Not found." }, 404, cors);
    if (!allowOrigin) return json({ error: "This site is not allowed to use the API." }, 403, cors);
    if (!env.RAPIDAPI_KEY) return json({ error: "Server setup problem: RAPIDAPI_KEY secret is missing." }, 500, cors);

    const id = extractId(reqUrl.searchParams.get("url"));
    if (!id) {
      return json({ error: "That isn't a valid YouTube video link. Use youtube.com/watch?v=..., youtu.be/..., youtube.com/shorts/... or music.youtube.com/watch?v=..." }, 400, cors);
    }

    let resp;
    try {
      const api = `https://${API_HOST}/dl?id=${id}&cgeo=${encodeURIComponent(env.CGEO || "US")}`;
      resp = await fetch(api, { headers: { "x-rapidapi-key": env.RAPIDAPI_KEY, "x-rapidapi-host": API_HOST } });
    } catch {
      return json({ error: "Couldn't reach the download API. Try again in a minute." }, 502, cors);
    }
    if (resp.status === 429) return json({ error: "Free API limit reached for now. Try again later (or next month)." }, 429, cors);
    if (resp.status === 401 || resp.status === 403) return json({ error: "API key problem: check RAPIDAPI_KEY and that you subscribed to YT-API's free plan." }, 502, cors);
    if (!resp.ok) return json({ error: `The download API returned an error (${resp.status}).` }, 502, cors);

    let data;
    try { data = await resp.json(); } catch { return json({ error: "The download API sent an unreadable reply." }, 502, cors); }

    if (data.status && data.status !== "OK") {
      const reason = String(data.reason || data.message || data.status);
      const low = reason.toLowerCase();
      let msg = `This video can't be downloaded: ${reason}`;
      if (low.includes("private")) msg = "This video is private.";
      else if (low.includes("age-restrict") || low.includes("confirm your age") || low.includes("sign in")) msg = "This video is age-restricted and can't be downloaded.";
      else if (low.includes("live stream") || low.includes("is live") || low.includes("livestream")) msg = "Live streams can't be downloaded.";
      else if (low.includes("unavailable") || low.includes("not available")) msg = "This video is unavailable (removed, deleted or blocked).";
      return json({ error: msg }, 422, cors);
    }
    if (data.isLive || (data.isLiveContent && !data.lengthSeconds)) return json({ error: "Live streams can't be downloaded." }, 422, cors);

    const formats = shapeFormats(data);
    if (!formats.length) return json({ error: "No downloadable video formats were returned for this video." }, 422, cors);

    return json({
      id,
      title: data.title || "video",
      channel: data.channelTitle || data.author || "",
      duration: Number(data.lengthSeconds) || 0,
      thumbnail: pickThumb(data.thumbnail) || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      formats,
    }, 200, cors);
  },
};
