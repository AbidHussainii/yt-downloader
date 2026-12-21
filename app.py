"""
YouTube Downloader & Converter (personal testing tool).

Flask backend around the yt-dlp Python API.
  GET  /                 -> the single-page UI (static/index.html)
  GET  /health           -> which external tools (FFmpeg, Deno, yt-dlp-ejs) were found
  POST /info             -> metadata + available formats (no download)
  POST /download         -> starts a background job, returns {"job_id": ...}
  GET  /progress/<id>    -> job status (polled by the page)
  GET  /file/<id>        -> sends the finished file, then deletes it

User input is never passed to a shell: yt-dlp is used as a library, and it
calls FFmpeg with argument lists, not shell strings.
"""

import os
import re
import shutil
import tempfile
import threading
import time
import unicodedata
import uuid
from importlib.util import find_spec

import hmac

from flask import Flask, Response, jsonify, request, send_file, send_from_directory
from yt_dlp import YoutubeDL
from yt_dlp.utils import DownloadError, ExtractorError

# --------------------------------------------------------------------------
# Config
# --------------------------------------------------------------------------
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DOWNLOAD_ROOT = os.path.join(tempfile.gettempdir(), "yt-downloader-jobs")
FILE_TTL_SECONDS = 10 * 60        # finished files are deleted after 10 min
JOB_HARD_LIMIT_SECONDS = 2 * 3600  # anything older than this is removed
MAX_PARALLEL_JOBS = 3
# Optional password for when the tool is shared through a public link (start.bat asks for it).
# Browser shows a login box; user name can be anything.
APP_PASSWORD = os.environ.get("APP_PASSWORD", "")

VIDEO_CONTAINERS = ("mp4", "webm", "mkv")
AUDIO_FORMATS = ("mp3", "m4a", "aac", "wav", "flac", "opus", "ogg")
LOSSY_AUDIO = ("mp3", "m4a", "aac", "opus", "ogg")
BITRATES = ("128", "192", "320")
SUB_FORMATS = ("srt", "vtt")

# yt-dlp's FFmpegExtractAudio codec name for each audio choice
AUDIO_CODEC_FOR = {
    "mp3": "mp3", "m4a": "m4a", "aac": "aac", "wav": "wav",
    "flac": "flac", "opus": "opus", "ogg": "vorbis",
}
# the extension yt-dlp writes for each audio choice
AUDIO_EXT_ON_DISK = {
    "mp3": "mp3", "m4a": "m4a", "aac": "m4a", "wav": "wav",
    "flac": "flac", "opus": "opus", "ogg": "ogg",
}

os.makedirs(DOWNLOAD_ROOT, exist_ok=True)
app = Flask(__name__, static_folder=None)

jobs = {}
jobs_lock = threading.Lock()
job_slots = threading.BoundedSemaphore(MAX_PARALLEL_JOBS)


# --------------------------------------------------------------------------
# Dependency check
# --------------------------------------------------------------------------
def check_dependencies():
    return {
        "ffmpeg": shutil.which("ffmpeg") is not None,
        "ffprobe": shutil.which("ffprobe") is not None,
        "deno": shutil.which("deno") is not None,
        "yt_dlp_ejs": find_spec("yt_dlp_ejs") is not None,
    }


DEPS = check_dependencies()


def missing_deps_message(need_ffmpeg=True):
    problems = []
    if need_ffmpeg and not (DEPS["ffmpeg"] and DEPS["ffprobe"]):
        problems.append("FFmpeg (ffmpeg and ffprobe) was not found in PATH")
    if not DEPS["deno"]:
        problems.append("Deno was not found in PATH")
    if not DEPS["yt_dlp_ejs"]:
        problems.append("the yt-dlp-ejs package is not installed (pip install -r requirements.txt)")
    if not problems:
        return None
    return "Setup problem: " + "; ".join(problems) + ". See README.md, then restart the server."


# --------------------------------------------------------------------------
# URL validation
# --------------------------------------------------------------------------
VIDEO_ID = r"([A-Za-z0-9_-]{11})"
URL_PATTERNS = [
    re.compile(r"^(?:https?://)?(?:www\.|m\.)?youtube\.com/watch\?(?:.*&)?v=" + VIDEO_ID + r"(?:[&#].*)?$"),
    re.compile(r"^(?:https?://)?music\.youtube\.com/watch\?(?:.*&)?v=" + VIDEO_ID + r"(?:[&#].*)?$"),
    re.compile(r"^(?:https?://)?(?:www\.|m\.)?youtube\.com/shorts/" + VIDEO_ID + r"(?:[/?#].*)?$"),
    re.compile(r"^(?:https?://)?youtu\.be/" + VIDEO_ID + r"(?:[/?#].*)?$"),
]


def normalize_url(raw):
    """Return a clean single-video watch URL, or None if the link isn't supported.
    Dropping everything but the video id also drops &list= (playlists are off)."""
    if not isinstance(raw, str):
        return None
    url = raw.strip()
    if len(url) > 500:
        return None
    for pattern in URL_PATTERNS:
        m = pattern.match(url)
        if m:
            return f"https://www.youtube.com/watch?v={m.group(1)}"
    return None


INVALID_URL_MSG = ("That doesn't look like a YouTube video link. Supported: youtube.com/watch?v=..., "
                   "youtu.be/..., youtube.com/shorts/..., music.youtube.com/watch?v=...")


# --------------------------------------------------------------------------
# Errors -> readable messages
# --------------------------------------------------------------------------
ERROR_RULES = [
    (("requested format is not available", "format is not available"),
     "That quality isn't available for this video. Pick another one."),
    (("private video",), "This video is private."),
    (("confirm your age", "age-restricted", "age restricted", "inappropriate for some users"),
     "This video is age-restricted and can't be downloaded without signing in."),
    (("not a bot",), "YouTube is asking to confirm you're not a bot. Wait a while, or try another network."),
    (("members-only", "join this channel"), "This video is for channel members only."),
    (("premieres in", "is_upcoming", "live event will begin", "upcoming"),
     "This is a scheduled premiere/live stream that hasn't started yet."),
    (("is live", "live stream", "livestream", "currently live"),
     "Live streams can't be downloaded with this tool. Try again after the stream ends."),
    (("copyright",), "This video was removed for copyright reasons."),
    (("not available in your country", "geo restrict", "geo-restrict"),
     "This video isn't available in your country."),
    (("video unavailable", "has been removed", "does not exist", "account associated", "not available"),
     "This video is unavailable (removed, deleted or blocked)."),
    (("ffmpeg", "ffprobe"), "FFmpeg is missing or not in PATH. Install it, then restart the server."),
    (("javascript runtime", "js runtime", "deno", "challenge solving", "n challenge", "ejs"),
     "YouTube's JS challenge couldn't be solved. Make sure Deno is installed and in PATH and that "
     "yt-dlp-ejs is installed, and update yt-dlp (pip install -U \"yt-dlp[default]\")."),
    (("http error 403", "forbidden"),
     "YouTube refused the download (HTTP 403). Update yt-dlp and check that Deno + yt-dlp-ejs are installed."),
    (("there are no subtitles", "no subtitles"), "No subtitles were found in that language."),
    (("getaddrinfo", "name resolution", "timed out", "timeout", "connection", "network is unreachable",
      "urlopen error", "temporary failure", "ssl"),
     "Network error: couldn't reach YouTube. Check your internet connection and try again."),
]


def friendly_error(exc):
    text = str(exc)
    low = text.lower()
    for needles, message in ERROR_RULES:
        if any(n in low for n in needles):
            return message
    clean = re.sub(r"\x1b\[[0-9;]*m", "", text).replace("ERROR: ", "").strip()
    return clean[:300] or "Something went wrong."


# --------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------
WINDOWS_RESERVED = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)),
                    *(f"LPT{i}" for i in range(1, 10))}


def sanitize_filename(name, fallback="video"):
    name = unicodedata.normalize("NFC", str(name or ""))
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f\x7f]', " ", name)
    name = re.sub(r"\s+", " ", name).strip(" .")
    if not name or name.upper() in WINDOWS_RESERVED:
        name = fallback
    return name[:150].rstrip(" .")


def base_ydl_opts():
    return {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,          # single video even if &list= sneaks in
        "noprogress": True,
        "socket_timeout": 20,
        "retries": 3,
        "fragment_retries": 3,
        "js_runtimes": {"deno": {}},  # yt-dlp >= 2025.11.12 needs a JS runtime for YouTube
    }


def format_size(num):
    if not num:
        return None
    for unit in ("B", "KB", "MB", "GB"):
        if num < 1024:
            return f"{num:.0f} {unit}" if unit in ("B", "KB") else f"{num:.1f} {unit}"
        num /= 1024
    return f"{num:.2f} TB"


def estimate_bytes(fmt, duration):
    size = fmt.get("filesize") or fmt.get("filesize_approx")
    if not size and fmt.get("tbr") and duration:
        size = fmt["tbr"] * 1000 / 8 * duration
    return int(size) if size else 0


def check_live(info):
    status = info.get("live_status")
    if info.get("is_live") or status == "is_live":
        raise DownloadError("This video is live stream currently live")
    if status in ("is_upcoming", "post_live"):
        if status == "is_upcoming":
            raise DownloadError("upcoming live event will begin")
        raise DownloadError("This live stream has just ended and is still processing. Try again later.")


def summarize_info(info):
    duration = info.get("duration") or 0
    formats = info.get("formats") or []

    audio_only = [f for f in formats if f.get("acodec") not in (None, "none") and f.get("vcodec") == "none"]
    best_audio = {}
    for f in audio_only:
        size = estimate_bytes(f, duration)
        key = "m4a" if f.get("ext") == "m4a" else "webm" if f.get("ext") == "webm" else "other"
        if size > best_audio.get(key, 0):
            best_audio[key] = size
    any_audio = max(best_audio.values(), default=0)

    # one entry per height; the size is the best video stream at that height + an audio stream
    by_height = {}
    for f in formats:
        h, w = f.get("height"), f.get("width")
        if not h or f.get("vcodec") in (None, "none"):
            continue
        size = estimate_bytes(f, duration)
        if f.get("acodec") in (None, "none"):
            size += best_audio.get("m4a" if f.get("ext") == "mp4" else "webm", any_audio)
        short_side = min(h, w) if w else h
        entry = by_height.setdefault(h, {"height": h, "label": f"{short_side}p", "bytes": 0, "fps": 0})
        entry["bytes"] = max(entry["bytes"], size)
        entry["fps"] = max(entry["fps"], int(f.get("fps") or 0))

    resolutions = []
    for h in sorted(by_height, reverse=True):
        e = by_height[h]
        label = e["label"] + (str(e["fps"]) if e["fps"] > 30 else "")
        resolutions.append({"height": h, "label": label, "size": format_size(e["bytes"]) or "size unknown"})

    # subtitles: uploaded ones, plus the auto-generated track in the video's own language
    subs = []
    for lang, tracks in (info.get("subtitles") or {}).items():
        if lang == "live_chat" or not tracks:
            continue
        subs.append({"lang": lang, "name": tracks[0].get("name") or lang, "auto": False})
    auto = {k: v for k, v in (info.get("automatic_captions") or {}).items() if v}
    wanted = [k for k in auto if k.endswith("-orig")] or [k for k in auto if k == info.get("language")]
    for lang, tracks in auto.items():
        if lang in wanted:
            if not any(s["lang"] == lang for s in subs):
                name = (tracks[0].get("name") or lang).replace(" (Original)", "")
                subs.append({"lang": lang, "name": f"{name} (auto-generated)", "auto": True})

    return {
        "id": info.get("id"),
        "title": info.get("title") or "Untitled",
        "channel": info.get("channel") or info.get("uploader") or "",
        "duration": duration,
        "duration_string": info.get("duration_string") or "",
        "thumbnail": info.get("thumbnail"),
        "resolutions": resolutions,
        "subtitles": subs,
        "has_thumbnail": bool(info.get("thumbnail") or info.get("thumbnails")),
    }


def video_format_selector(container, height):
    h = int(height)
    if container == "mp4":
        # prefer H.264 + AAC (plays everywhere); fall back to any codec at that height
        return (f"bv[height={h}][vcodec^=avc1]+ba[ext=m4a]/"
                f"bv[height={h}][ext=mp4]+ba[ext=m4a]/"
                f"bv[height={h}]+ba[ext=m4a]/bv[height={h}]+ba/"
                f"bv[height<={h}]+ba/b[height<={h}]/b")
    if container == "webm":
        return (f"bv[height={h}][ext=webm]+ba[ext=webm]/"
                f"bv[height<={h}][ext=webm]+ba[ext=webm]/"
                f"bv[height<={h}][ext=webm]+ba/b[height<={h}][ext=webm]/"
                f"bv[height<={h}]+ba/b")
    return f"bv[height={h}]+ba/bv[height<={h}]+ba/b[height<={h}]/b"  # mkv takes anything


# --------------------------------------------------------------------------
# Jobs
# --------------------------------------------------------------------------
def update_job(job_id, **fields):
    with jobs_lock:
        job = jobs.get(job_id)
        if job:
            job.update(fields)


def make_progress_hook(job_id, state):
    """state["parts"] = how many streams get downloaded (2 for video+audio), set before download."""
    state.setdefault("part", 0)

    def hook(d):
        parts = state.get("parts") or 1
        if d["status"] == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            done = d.get("downloaded_bytes") or 0
            frac = min(done / total, 1.0) if total else 0
            part = min(state["part"], parts - 1)
            overall = (part + frac) / parts * 100
            update_job(job_id, status="downloading", percent=round(overall, 1),
                       speed=d.get("speed"), eta=d.get("eta"),
                       stage=f"Downloading {'video' if part == 0 else 'audio'} stream ({part + 1}/{parts})"
                       if parts > 1 else "Downloading")
        elif d["status"] == "finished":
            state["part"] += 1
            if state["part"] >= parts:
                update_job(job_id, status="converting", percent=100, speed=None, eta=0,
                           stage="Converting...")
    return hook


def make_pp_hook(job_id):
    labels = {
        "Merger": "Merging video and audio...",
        "FFmpegExtractAudio": "Converting audio...",
        "FFmpegVideoRemuxer": "Converting...",
        "FFmpegVideoConvertor": "Converting video (this can take a while)...",
        "FFmpegThumbnailsConvertor": "Converting thumbnail...",
        "FFmpegSubtitlesConvertor": "Converting subtitles...",
    }

    def hook(d):
        if d.get("status") == "started" and d.get("postprocessor") in labels:
            update_job(job_id, status="converting", stage=labels[d["postprocessor"]])
    return hook


def find_output(job_dir, extensions):
    candidates = []
    for name in os.listdir(job_dir):
        path = os.path.join(job_dir, name)
        if not os.path.isfile(path) or name.endswith((".part", ".ytdl", ".temp")):
            continue
        if name.rsplit(".", 1)[-1].lower() in extensions:
            candidates.append(path)
    return max(candidates, key=os.path.getsize) if candidates else None


def run_job(job_id, url, opts):
    job_dir = os.path.join(DOWNLOAD_ROOT, job_id)
    kind = opts["kind"]
    hook_state = {}
    ydl_opts = base_ydl_opts()
    ydl_opts.update({
        "outtmpl": {"default": os.path.join(job_dir, "%(id)s.%(ext)s"),
                    "thumbnail": os.path.join(job_dir, "%(id)s.%(ext)s"),
                    "subtitle": os.path.join(job_dir, "%(id)s.%(ext)s")},
        "progress_hooks": [make_progress_hook(job_id, hook_state)],
        "postprocessor_hooks": [make_pp_hook(job_id)],
        "overwrites": True,
        "windowsfilenames": True,
    })

    if kind == "video":
        container = opts["container"]
        ydl_opts["format"] = video_format_selector(container, opts["height"])
        ydl_opts["merge_output_format"] = container
        # if YouTube only offers a single pre-merged file, still deliver the chosen container
        # (remux is a fast copy; webm needs a real re-encode, which only happens in that rare fallback)
        pp_key = "FFmpegVideoConvertor" if container == "webm" else "FFmpegVideoRemuxer"
        ydl_opts["postprocessors"] = [{"key": pp_key, "preferedformat": container}]
        want_ext, download_ext = {container}, container
    elif kind == "audio":
        fmt = opts["audio_format"]
        ydl_opts["format"] = "bestaudio/best"
        pp = {"key": "FFmpegExtractAudio", "preferredcodec": AUDIO_CODEC_FOR[fmt]}
        if fmt in LOSSY_AUDIO:
            pp["preferredquality"] = opts["bitrate"]
        ydl_opts["postprocessors"] = [pp]
        want_ext, download_ext = {AUDIO_EXT_ON_DISK[fmt]}, fmt
    elif kind == "thumbnail":
        ydl_opts.update({"skip_download": True, "writethumbnail": True})
        ydl_opts["postprocessors"] = [{"key": "FFmpegThumbnailsConvertor", "format": "jpg", "when": "before_dl"}]
        want_ext, download_ext = {"jpg"}, "jpg"
    else:  # subtitle
        lang, sub_fmt = opts["sub_lang"], opts["sub_format"]
        ydl_opts.update({
            "skip_download": True,
            "writesubtitles": True,
            "writeautomaticsub": True,
            "subtitleslangs": [lang],
            "subtitlesformat": "vtt/best",
        })
        if sub_fmt == "srt":
            ydl_opts["postprocessors"] = [{"key": "FFmpegSubtitlesConvertor", "format": "srt", "when": "before_dl"}]
        want_ext, download_ext = {sub_fmt}, sub_fmt

    acquired = False
    try:
        update_job(job_id, status="queued", stage="Waiting for a free slot...")
        job_slots.acquire()
        acquired = True
        update_job(job_id, status="starting", stage="Starting...")
        with YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)
            check_live(info)
            hook_state["parts"] = len(info.get("requested_formats") or []) or 1
            if kind in ("thumbnail", "subtitle"):
                update_job(job_id, status="downloading", stage="Downloading...", percent=50)
            ydl.process_ie_result(info, download=True)

        path = find_output(job_dir, want_ext)
        if not path:
            raise DownloadError("No subtitles were found in that language." if kind == "subtitle"
                                else "The download finished but no output file was produced.")
        title = sanitize_filename(info.get("title"), fallback=info.get("id") or "video")
        suffix = f".{opts['sub_lang']}" if kind == "subtitle" else ""
        update_job(job_id, status="done", percent=100, speed=None, eta=0, stage="Ready",
                   path=path, filename=f"{title}{suffix}.{download_ext}",
                   size=format_size(os.path.getsize(path)), finished_at=time.time())
    except (DownloadError, ExtractorError, OSError, ValueError) as exc:
        update_job(job_id, status="error", error=friendly_error(exc), finished_at=time.time())
        shutil.rmtree(job_dir, ignore_errors=True)
    except Exception as exc:  # never leave the page polling forever
        app.logger.exception("job %s failed", job_id)
        update_job(job_id, status="error", error=friendly_error(exc), finished_at=time.time())
        shutil.rmtree(job_dir, ignore_errors=True)
    finally:
        if acquired:
            job_slots.release()


def cleanup_loop():
    while True:
        time.sleep(60)
        now = time.time()
        with jobs_lock:
            for job_id, job in list(jobs.items()):
                finished = job.get("finished_at")
                expired = (finished and now - finished > FILE_TTL_SECONDS) or \
                          (now - job["created_at"] > JOB_HARD_LIMIT_SECONDS)
                if expired:
                    shutil.rmtree(os.path.join(DOWNLOAD_ROOT, job_id), ignore_errors=True)
                    jobs.pop(job_id, None)
        # leftovers from a previous run of the server (or a folder Windows kept locked)
        for name in os.listdir(DOWNLOAD_ROOT):
            path = os.path.join(DOWNLOAD_ROOT, name)
            try:
                if name not in jobs and now - os.path.getmtime(path) > FILE_TTL_SECONDS:
                    shutil.rmtree(path, ignore_errors=True)
            except OSError:
                pass


threading.Thread(target=cleanup_loop, daemon=True).start()


# --------------------------------------------------------------------------
# Routes
# --------------------------------------------------------------------------
@app.before_request
def require_password():
    if not APP_PASSWORD:
        return None
    auth = request.authorization
    given = (auth.password or "") if auth else ""
    if hmac.compare_digest(given.encode(), APP_PASSWORD.encode()):
        return None
    return Response("Password required.", 401, {"WWW-Authenticate": 'Basic realm="YT Downloader"'})


@app.get("/")
def index():
    return send_from_directory(os.path.join(BASE_DIR, "static"), "index.html")


@app.get("/health")
def health():
    return jsonify({"deps": DEPS, "warning": missing_deps_message()})


@app.post("/info")
def info_route():
    data = request.get_json(silent=True) or {}
    url = normalize_url(data.get("url"))
    if not url:
        return jsonify({"error": INVALID_URL_MSG}), 400
    problem = missing_deps_message(need_ffmpeg=False)
    if problem:
        return jsonify({"error": problem}), 500
    opts = base_ydl_opts()
    opts["skip_download"] = True
    try:
        with YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
        check_live(info)
        return jsonify(summarize_info(info))
    except (DownloadError, ExtractorError) as exc:
        return jsonify({"error": friendly_error(exc)}), 422
    except Exception as exc:
        app.logger.exception("info failed")
        return jsonify({"error": friendly_error(exc)}), 500


@app.post("/download")
def download_route():
    data = request.get_json(silent=True) or {}
    url = normalize_url(data.get("url"))
    if not url:
        return jsonify({"error": INVALID_URL_MSG}), 400

    kind = data.get("kind")
    opts = {"kind": kind}
    if kind == "video":
        opts["container"] = data.get("container")
        try:
            opts["height"] = int(data.get("height"))
        except (TypeError, ValueError):
            return jsonify({"error": "Pick a resolution."}), 400
        if opts["container"] not in VIDEO_CONTAINERS or not 1 <= opts["height"] <= 10000:
            return jsonify({"error": "Invalid video options."}), 400
    elif kind == "audio":
        opts["audio_format"] = data.get("audio_format")
        opts["bitrate"] = str(data.get("bitrate") or "192")
        if opts["audio_format"] not in AUDIO_FORMATS or opts["bitrate"] not in BITRATES:
            return jsonify({"error": "Invalid audio options."}), 400
    elif kind == "thumbnail":
        pass
    elif kind == "subtitle":
        opts["sub_lang"] = str(data.get("sub_lang") or "")
        opts["sub_format"] = data.get("sub_format")
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,20}", opts["sub_lang"]) or opts["sub_format"] not in SUB_FORMATS:
            return jsonify({"error": "Invalid subtitle options."}), 400
    else:
        return jsonify({"error": "Unknown download type."}), 400

    problem = missing_deps_message(need_ffmpeg=True)
    if problem:
        return jsonify({"error": problem}), 500

    job_id = uuid.uuid4().hex
    os.makedirs(os.path.join(DOWNLOAD_ROOT, job_id), exist_ok=True)
    with jobs_lock:
        jobs[job_id] = {"status": "queued", "percent": 0, "speed": None, "eta": None,
                        "stage": "Queued", "error": None, "created_at": time.time()}
    threading.Thread(target=run_job, args=(job_id, url, opts), daemon=True).start()
    return jsonify({"job_id": job_id})


@app.get("/progress/<job_id>")
def progress_route(job_id):
    with jobs_lock:
        job = jobs.get(job_id)
        if not job:
            return jsonify({"error": "Job not found (it may have expired)."}), 404
        public = {k: job.get(k) for k in ("status", "percent", "speed", "eta", "stage", "error", "filename", "size")}
    return jsonify(public)


@app.get("/file/<job_id>")
def file_route(job_id):
    with jobs_lock:
        job = jobs.get(job_id)
        if not job or job.get("status") != "done" or not os.path.isfile(job.get("path") or ""):
            return jsonify({"error": "File not ready or already downloaded/expired."}), 404
        path, filename = job["path"], job["filename"]
        jobs.pop(job_id, None)  # one download per job

    response = send_file(path, as_attachment=True, download_name=filename, max_age=0)
    job_dir = os.path.join(DOWNLOAD_ROOT, job_id)

    # direct_passthrough=False makes Werkzeug close the file and then run call_on_close,
    # so the job folder is deleted right after the browser received the file.
    # (If deletion fails, e.g. a Windows file lock, the cleanup loop retries later.)
    response.direct_passthrough = False
    response.call_on_close(lambda: shutil.rmtree(job_dir, ignore_errors=True))
    return response


if __name__ == "__main__":
    warning = missing_deps_message()
    if warning:
        print("\n  WARNING:", warning, "\n")
    print("  Open http://127.0.0.1:5000 in your browser")
    print("  Password protection:", "ON" if APP_PASSWORD else "off", "\n")
    # HOST/PORT can be set for hosting (e.g. HOST=0.0.0.0); default is local-only
    app.run(host=os.environ.get("HOST", "127.0.0.1"), port=int(os.environ.get("PORT", 5000)),
            debug=False, threaded=True)
