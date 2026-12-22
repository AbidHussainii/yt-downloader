# YouTube Downloader & Converter (personal testing tool)

One page, one input. Paste a YouTube link, pick a format, download.

> Two versions live here: the full tool that runs on your PC (below), and a video-only web
> version for GitHub Pages that uses a free API: see [web/README.md](web/README.md).

## Easiest way (Windows, 2 double-clicks)

1. Download this repo: green **Code** button → **Download ZIP** → unzip it.
2. Double-click **`setup.bat`** once. It installs Python, FFmpeg, Deno and cloudflared
   with winget (it skips anything you already have). Close the window when it says finished.
3. Double-click **`start.bat`**. First time it installs the Python packages (about a minute).
   - It asks for a password. Type one if you will share the link (recommended), or press Enter.
   - The tool opens at http://127.0.0.1:5000 on your PC.
   - In the window, a link like `https://something-random.trycloudflare.com` appears.
     Open it on any phone or PC. If you set a password, the browser asks for it
     (username can be anything).
4. Keep both black windows open while using it. Close them to stop.
   The public link changes every time you run `start.bat`.

Downloads use your PC's internet. YouTube often blocks cloud servers, which is why this
runs on your own PC instead of a hosting service.

## Folder structure

```
yt-downloader/
├── app.py              Flask backend (yt-dlp Python API, background jobs, cleanup)
├── requirements.txt    Python packages
├── setup.bat           one-time installer for Windows (winget)
├── start.bat           starts the tool + a public Cloudflare link
├── Dockerfile          only if you ever host it on a server
├── README.md           this file
└── static/
    └── index.html      the whole UI (HTML + CSS + JS in one file)
```

Downloads go to a temp folder (`%TEMP%\yt-downloader-jobs` on Windows). Each file is
deleted right after the browser receives it, or 10 minutes after it finished if nobody
downloads it.

## Endpoints

| Method | Path | What it does |
|---|---|---|
| GET | `/` | the page |
| GET | `/health` | shows whether FFmpeg, Deno and yt-dlp-ejs were found |
| POST | `/info` | `{"url"}` → title, channel, duration, thumbnail, real resolutions with sizes, subtitles |
| POST | `/download` | `{"url","kind",...}` → `{"job_id"}`; the download runs in a background thread |
| GET | `/progress/<job_id>` | status, %, speed, ETA, stage (the page polls this every 0.6 s) |
| GET | `/file/<job_id>` | sends the finished file once, named `Video title.ext`, then deletes it |

`kind` is `video` (`container`: mp4/webm/mkv, `height`), `audio` (`audio_format`:
mp3/m4a/aac/wav/flac/opus/ogg, `bitrate`: 128/192/320), `thumbnail`, or `subtitle`
(`sub_lang`, `sub_format`: srt/vtt). Everything is checked against a whitelist.

## Manual setup on Windows (step by step)

Only needed if you don't use `setup.bat` / `start.bat`.

Use **PowerShell** for the commands below.

### 1. Python 3.11 or newer
yt-dlp needs Python 3.11+.
1. Download it from https://www.python.org/downloads/windows/
2. In the installer, tick **"Add python.exe to PATH"**, then Install.
3. Check in a new PowerShell window: `python --version`

### 2. FFmpeg (merging video+audio, converting)
Easiest: `winget install --id Gyan.FFmpeg -e`

Manual alternative:
1. Download the "release essentials" zip from https://www.gyan.dev/ffmpeg/builds/
2. Unzip to `C:\ffmpeg` so that `C:\ffmpeg\bin\ffmpeg.exe` exists.
3. Start menu → "Edit the system environment variables" → Environment Variables →
   under "User variables" select **Path** → Edit → New → `C:\ffmpeg\bin` → OK.

Close and reopen PowerShell, then check: `ffmpeg -version` and `ffprobe -version`

### 3. Deno (JavaScript runtime yt-dlp needs for YouTube)
Since yt-dlp 2025.11.12, YouTube needs a JS runtime plus the `yt-dlp-ejs` package,
otherwise formats go missing or you get HTTP 403.

`winget install --id DenoLand.Deno -e`
(or: `irm https://deno.land/install.ps1 | iex`)

Close and reopen PowerShell, then check: `deno --version`

### 4. Python packages
```powershell
cd path\to\yt-downloader
python -m venv venv
.\venv\Scripts\Activate.ps1
pip install -r requirements.txt
```
If PowerShell blocks `Activate.ps1`, run once:
`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`

`yt-dlp[default]` installs `yt-dlp-ejs` for you. YouTube changes often, so if things
break later, update first: `pip install -U "yt-dlp[default]"`

## Run it

```powershell
cd path\to\yt-downloader
.\venv\Scripts\Activate.ps1
python app.py
```
Open **http://127.0.0.1:5000** in your browser. Stop the server with Ctrl+C.

If FFmpeg, Deno or yt-dlp-ejs is missing, the terminal prints a warning at start and the
page shows a yellow line saying what's missing. Fix it, then restart `python app.py`.

The server only listens on 127.0.0.1, so only your own PC can reach it, unless you
open a tunnel (that's what `start.bat` does with cloudflared).

To protect a shared link with a password when starting manually:
`$env:APP_PASSWORD="your-password"; python app.py`

## Test checklist

| # | Test | Expected |
|---|---|---|
| 1 | Short video (any 1 to 3 min video), Video → MP4 → a low quality like 360p | Progress bar moves, "Merging video and audio...", file `Title.mp4` saves and plays |
| 2 | A 1080p video, Video → MP4 → 1080p | Quality list shows 1080p (and higher if the video has it) with sizes; two progress passes (video stream 1/2, audio 2/2), then merge; the file is 1920×1080 |
| 3 | Same video, Audio → MP3 → 320 kbps | "Converting audio...", `Title.mp3` saves and plays |
| 4 | A Shorts link `https://www.youtube.com/shorts/<id>` | Info loads (vertical thumbnail), download works |
| 5 | Invalid link, e.g. `https://example.com/abc` or `youtube.com/watch?v=123` | Red error under the input, no request needed |
| 6 (extra) | Link with `&list=...` | Only that one video is fetched |
| 7 (extra) | Extras → Thumbnail, and Extras → Subtitles → SRT on a video with captions | `Title.jpg` / `Title.en.srt` download |
| 8 (extra) | A private or deleted video | Readable error ("This video is private." / "unavailable") |

## Notes and limits
- Sizes in the quality list are estimates from YouTube's metadata.
- MP4 prefers H.264 + AAC (plays everywhere) up to 1080p. Above 1080p YouTube only has
  VP9/AV1, which modern players handle; pick MKV if a player complains.
- For OPUS and M4A, if YouTube's audio is already in that codec it is copied without
  re-encoding, so the bitrate choice has no effect there (the quality is the original).
- AAC is delivered as a raw `.aac` (ADTS) file; pick M4A if you want the usual container.
- Age-restricted, members-only and private videos need a signed-in account; this tool
  doesn't do sign-in, so it shows an error for those.
- Up to 3 downloads run at once; more wait in a queue.
- Playlists are off: only the single video is downloaded even if the link has `&list=`.
