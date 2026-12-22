# Web version (video only): GitHub Pages + Cloudflare Worker + YT-API

```
docs/index.html        the page (GitHub Pages serves this folder)
web/worker/worker.js   Cloudflare Worker: hides the API key, calls YT-API, returns formats
web/worker/wrangler.toml  optional, only if you deploy the Worker from the command line
```

How it works: page → Worker (`/info?url=...`) → YT-API on RapidAPI → list of video files
→ the browser downloads the file directly from YouTube's servers. Nothing runs on your PC.

**Limits:** YT-API's free plan has a small monthly quota. "With sound" is usually 360p only;
higher qualities (720p/1080p) come as video-only files with no sound, because joining video and
audio needs FFmpeg, which a static page doesn't have. Download links expire after a few hours.

## Setup (all free, no card)

### 1. RapidAPI key
1. Sign up at https://rapidapi.com and open https://rapidapi.com/ytjar/api/yt-api
2. **Pricing** tab → subscribe to the free **Basic** plan.
3. On the API page, copy the `X-RapidAPI-Key` value. Keep it private.

### 2. Cloudflare Worker
1. Sign up at https://dash.cloudflare.com (free plan).
2. **Workers & Pages** → **Create** → **Create Worker** → name it `yt-downloader-api` → **Deploy**.
3. **Edit code** → delete everything → paste all of `web/worker/worker.js` → **Deploy**.
4. Worker → **Settings** → **Variables and Secrets** → add:
   - `RAPIDAPI_KEY` = your key, type **Secret**
   - `ALLOWED_ORIGINS` = `https://abidhussainii.github.io` (type Text)
   - `CGEO` = `US` (optional; your country code can give better links)
5. Copy the Worker address, like `https://yt-downloader-api.<name>.workers.dev`.
   Test it in the browser: `<address>/info?url=https://youtu.be/dQw4w9WgXcQ`
   (it says "not allowed" without the page's origin when ALLOWED_ORIGINS is set, which is fine;
   set it to `*` for a quick test, then back).

### 3. Page on GitHub Pages
1. In GitHub open `docs/index.html` → pencil icon → change `WORKER_URL` to your Worker address → Commit.
2. Repo **Settings** → **Pages** → Source **Deploy from a branch** → branch `main`, folder `/docs` → Save.
   (On a free GitHub account, Pages only works for **public** repos. No secrets are in the repo:
   the API key lives only in Cloudflare.)
3. After a minute the page is at `https://abidhussainii.github.io/yt-downloader/`

## If something fails
- "Free API limit reached": the monthly free quota is used up.
- "API key problem": wrong key, or you didn't subscribe to the Basic plan.
- "This site is not allowed": `ALLOWED_ORIGINS` doesn't match the page address exactly.
- Download button gives "403 / access denied": YouTube tied the link to the API's server IP.
  This is the known risk of this approach; try `CGEO` = your country, or switch API.
