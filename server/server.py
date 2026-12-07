#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""B站本地实时字幕后端。

做三件事：
  1. 收到 bvid + 分P 后，用 yt-dlp 下载该视频的音频（m4a，不转码）。
  2. 用 faster-whisper 在本地 GPU/CPU 上转写整段音频，边转边把已完成的段落暴露出去。
  3. 把结果缓存成 JSON；扩展播放时按时间轴同步显示。

接口（只监听 127.0.0.1）：
  GET  /health                     服务与模型状态
  POST /api/prepare                {"bvid": "BV1xx", "p": 1, "title": "..."} -> 任务状态
  GET  /api/status?key=BV1xx_p1    任务状态/进度
  GET  /api/subs?key=BV1xx_p1      字幕段落（转写中也能拿到已完成部分）
  POST /api/cancel                 {"key": "..."} 取消排队/转写（扩展开关关闭时调用）
  POST /api/forget                 {"key": "..."} 删除缓存，下次重新转写
  GET  /api/jobs                   所有任务概览
"""
from __future__ import annotations

import argparse
import glob
import gc
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

BASE_DIR = Path(__file__).resolve().parent
CONFIG_PATH = BASE_DIR / "config.json"

DEFAULT_CONFIG = {
    "host": "127.0.0.1",
    "port": 8765,
    # 模型目录：可选 E:\Software\models\whisper-small / whisper-medium / whisper-large-v3
    "model": r"E:\Software\models\whisper-medium",
    "device": "cuda",
    "compute_type": "float16",
    "language": "zh",
    "beam_size": 5,
    "vad_filter": False,
    "condition_on_previous_text": False,
    "initial_prompt": "以下是普通话的句子，请使用简体中文输出。",
    "ytdlp": "yt-dlp",
    # 需要登录才能听的视频可填 "edge" / "chrome"，yt-dlp 会读浏览器 cookie
    "cookies_from_browser": "",
    "cache_dir": "cache",
    "keep_audio": False,
    "download_timeout": 900,
    # 启动就加载模型（占约 2GB 显存）。默认关闭：第一次真正转写时才加载。
    "preheat": False,
    # 空闲多少分钟后把模型从显存里卸掉（0 = 永不卸载）。下次转写会自动重新加载。
    "idle_unload_minutes": 10,
    # 空闲多少分钟后整个服务退出（0 = 不退出）。扩展会在下次需要时通过 native host 重新拉起。
    "exit_after_idle_minutes": 5,
    # 缓存保留天数：超过就自动清理（0 = 永久保留）
    "retention_days": 7,
    # whisper 中文语料简繁混杂，输出常夹繁体；默认统一转简体
    "simplified_chinese": True,
}

CACHE_DIR = BASE_DIR / "cache"
JOBS: dict[str, "Job"] = {}
LOCK = threading.RLock()            # 可重入：允许多层辅助函数里安全地再取一次
QUEUE: "queue.Queue[str]" = queue.Queue()
MODEL = None
MODEL_LOCK = threading.Lock()
MODEL_INFO = {"loaded": False, "requested_device": None, "device": None, "compute_type": None, "error": None}
LAST_ACTIVITY = time.time()
CONFIG = dict(DEFAULT_CONFIG)
STARTED_AT = time.time()

CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0


# --------------------------------------------------------------------------- #
# 配置
# --------------------------------------------------------------------------- #
def load_config() -> dict:
    cfg = dict(DEFAULT_CONFIG)
    if CONFIG_PATH.exists():
        try:
            user_cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            if isinstance(user_cfg, dict):
                cfg.update({k: v for k, v in user_cfg.items() if k in DEFAULT_CONFIG})
        except Exception as exc:  # 配置写坏了也要能启动
            print(f"[warn] config.json 解析失败，使用默认配置：{exc}")
    cache = Path(cfg["cache_dir"])
    cfg["cache_dir"] = str(cache if cache.is_absolute() else BASE_DIR / cache)
    return cfg


def cache_path(key: str) -> Path:
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", key)
    return Path(CONFIG["cache_dir"]) / f"{safe}.json"


# --------------------------------------------------------------------------- #
# 设置（保留天数）与缓存管理
# --------------------------------------------------------------------------- #
SETTINGS_PATH = BASE_DIR / "settings.json"
SETTINGS = {"retention_days": DEFAULT_CONFIG["retention_days"]}
LAST_CLEANUP = 0.0


def load_settings() -> dict:
    if SETTINGS_PATH.exists():
        try:
            data = json.loads(SETTINGS_PATH.read_text(encoding="utf-8"))
            if isinstance(data, dict) and data.get("retention_days") is not None:
                SETTINGS["retention_days"] = int(data["retention_days"])
        except Exception as exc:
            print(f"[warn] settings.json 解析失败，使用默认保留 {SETTINGS['retention_days']} 天：{exc}")
    return SETTINGS


def save_settings(retention_days: int | None = None) -> dict:
    if retention_days is not None:
        SETTINGS["retention_days"] = max(0, int(retention_days))
    SETTINGS_PATH.write_text(json.dumps(SETTINGS, ensure_ascii=False, indent=1), encoding="utf-8")
    return SETTINGS


def cache_items() -> list[dict]:
    items: list[dict] = []
    for path in Path(CONFIG["cache_dir"]).glob("*.json"):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            stat = path.stat()
        except Exception:
            continue
        items.append({
            "key": data.get("key") or path.stem,
            "bvid": data.get("bvid"),
            "p": data.get("p", 1),
            "title": data.get("title") or "",
            "duration": round(float(data.get("duration") or 0), 1),
            "count": len(data.get("segments") or []),
            "model": data.get("model") or "",
            "created": data.get("created") or stat.st_mtime,
            "size": stat.st_size,
        })
    items.sort(key=lambda item: item["created"], reverse=True)
    return items


def cleanup_expired(force: bool = False) -> dict:
    """删掉超过保留天数的缓存。"""
    global LAST_CLEANUP
    now = time.time()
    if not force and now - LAST_CLEANUP < 3600:
        return {"removed": 0, "freed": 0}
    LAST_CLEANUP = now
    days = int(SETTINGS.get("retention_days") or 0)
    if days <= 0:
        return {"removed": 0, "freed": 0}
    cutoff = now - days * 86400
    removed, freed = 0, 0
    for path in Path(CONFIG["cache_dir"]).glob("*.json"):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            created = float(data.get("created") or path.stat().st_mtime)
        except Exception:
            continue
        if created < cutoff:
            try:
                freed += path.stat().st_size
                path.unlink()
                removed += 1
            except OSError:
                pass
    if removed:
        print(f"[cache] 清理过期缓存 {removed} 个，释放 {freed / 1024:.0f} KB（保留 {days} 天）")
    return {"removed": removed, "freed": freed}


def cache_summary(page: int = 1, size: int = 8) -> dict:
    items = cache_items()
    total_bytes = sum(item["size"] for item in items)
    total_duration = sum(item["duration"] for item in items)
    size = max(1, min(50, int(size or 8)))
    pages = max(1, (len(items) + size - 1) // size)
    page = max(1, min(pages, int(page or 1)))
    start = (page - 1) * size
    return {
        "total": len(items),
        "page": page,
        "size": size,
        "pages": pages,
        "total_bytes": total_bytes,
        "total_duration": round(total_duration, 1),
        "retention_days": int(SETTINGS.get("retention_days") or 0),
        "cache_dir": CONFIG["cache_dir"],
        "items": items[start:start + size],
    }


# --------------------------------------------------------------------------- #
# 任务
# --------------------------------------------------------------------------- #
class JobCancelled(Exception):
    """用户在扩展里关掉了开关，任务作废。"""


class Job:
    def __init__(self, key: str, bvid: str, p: int, title: str, url: str):
        self.key = key
        self.bvid = bvid
        self.p = p
        self.title = title
        self.url = url
        self.status = "queued"          # queued / running / done / error / cancelled
        self.cancelled = False
        self.progress = 0.0
        self.message = "排队中"
        self.segments: list[dict] = []
        self.duration: float | None = None
        self.language: str | None = None
        self.error: str | None = None
        self.created = time.time()
        self.updated = self.created
        self.started = None
        self.finished = None

    def update(self, **kwargs):
        with LOCK:
            for key, value in kwargs.items():
                setattr(self, key, value)
            self.updated = time.time()

    def snapshot(self, with_segments: bool = False) -> dict:
        with LOCK:
            data = {
                "key": self.key,
                "bvid": self.bvid,
                "p": self.p,
                "title": self.title,
                "status": self.status,
                "progress": round(self.progress, 4),
                "message": self.message,
                "duration": self.duration,
                "language": self.language,
                "count": len(self.segments),
                "error": self.error,
                "created": self.created,
            }
            if with_segments:
                data["segments"] = list(self.segments)
            return data


def job_key(bvid: str, p: int) -> str:
    return f"{bvid}_p{int(p)}"


def find_job(key: str) -> Job | None:
    with LOCK:
        return JOBS.get(key)


def load_cached(key: str) -> dict | None:
    path = cache_path(key)
    if not path.exists():
        return None
    try:
        cached = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        print(f"[warn] 缓存损坏 {path}: {exc}")
        return None
    # 换了模型/语言，旧结果不再可信，按未命中处理
    if cached.get("model") != CONFIG["model"] or cached.get("language") != CONFIG["language"]:
        print(f"[cache] {key} 是旧模型的结果，重新转写")
        return None
    return cached


def job_from_cache(key: str, cached: dict) -> Job:
    job = Job(key, cached.get("bvid", key), cached.get("p", 1), cached.get("title", ""), cached.get("url", ""))
    job.status = "done"
    job.progress = 1.0
    job.message = "已缓存"
    job.segments = [
        {"from": segment.get("from", 0), "to": segment.get("to", 0), "text": to_simplified(segment.get("text", ""))}
        for segment in (cached.get("segments") or [])
    ]
    job.duration = cached.get("duration")
    job.language = cached.get("language")
    return job


# --------------------------------------------------------------------------- #
# CUDA DLL：ctranslate2 不会自动找到 venv 里的 cublas/cudnn
# --------------------------------------------------------------------------- #
def add_cuda_dll_dirs() -> list[str]:
    candidates = [
        Path(sys.prefix) / "Lib" / "site-packages" / "nvidia",
        Path(sys.executable).resolve().parent.parent / "Lib" / "site-packages" / "nvidia",
    ]
    added = []
    for root in candidates:
        if not root.exists():
            continue
        for bin_dir in glob.glob(str(root / "*" / "bin")):
            try:
                os.add_dll_directory(bin_dir)
            except Exception:
                pass
            os.environ["PATH"] = bin_dir + os.pathsep + os.environ.get("PATH", "")
            added.append(bin_dir)
    return added


def get_model():
    global MODEL
    if MODEL is not None:
        return MODEL
    with MODEL_LOCK:
        if MODEL is not None:            # 双检：并发请求时只加载一次
            return MODEL
        add_cuda_dll_dirs()
        from faster_whisper import WhisperModel

        device = CONFIG["device"]
        compute_type = CONFIG["compute_type"]
        MODEL_INFO["requested_device"] = device
        MODEL_INFO["error"] = None
        try:
            MODEL = WhisperModel(CONFIG["model"], device=device, compute_type=compute_type)
            MODEL_INFO.update(loaded=True, device=device, compute_type=compute_type)
            print(f"[model] 已加载 {CONFIG['model']} device={device} compute_type={compute_type}")
        except Exception as exc:
            print(f"[warn] {device}/{compute_type} 初始化失败（{exc}），回退 CPU int8")
            MODEL = WhisperModel(CONFIG["model"], device="cpu", compute_type="int8")
            MODEL_INFO.update(loaded=True, device="cpu", compute_type="int8", error=str(exc)[:300])
        touch()
    return MODEL


def unload_model(reason: str) -> bool:
    """把模型从显存/内存里放掉，下次转写再加载。"""
    global MODEL
    with MODEL_LOCK:
        if MODEL is None:
            return False
        MODEL = None
    MODEL_INFO.update(loaded=False, device=None, compute_type=None)
    gc.collect()
    print(f"[model] 已卸载（{reason}）")
    return True


def touch() -> None:
    global LAST_ACTIVITY
    LAST_ACTIVITY = time.time()


def idle_monitor() -> None:
    """空闲后卸模型（省显存）/ 可选退出进程。"""
    while True:
        time.sleep(15)
        try:
            cleanup_expired()
            unload_minutes = CONFIG.get("idle_unload_minutes") or 0
            exit_minutes = CONFIG.get("exit_after_idle_minutes") or 0
            with LOCK:
                busy = any(job.status in ("queued", "running") for job in JOBS.values())
            if busy:
                touch()
                continue
            idle = time.time() - LAST_ACTIVITY
            if unload_minutes and idle > unload_minutes * 60:
                if unload_model(f"空闲 {idle / 60:.0f} 分钟"):
                    touch()
            if exit_minutes and idle > exit_minutes * 60:
                print(f"[idle] 空闲 {idle / 60:.0f} 分钟，服务退出（可在 config.json 关掉）")
                sys.stdout.flush()
                os._exit(0)
        except Exception:
            traceback.print_exc()


# --------------------------------------------------------------------------- #
# 下载 + 转写
# --------------------------------------------------------------------------- #
def download_audio(job: Job, workdir: Path) -> Path:
    url = job.url
    cmd = [
        CONFIG["ytdlp"],
        "--no-playlist",
        "--no-warnings",
        "--newline",
        "-f", "ba/b",
        "-o", str(workdir / "audio.%(ext)s"),
    ]
    if CONFIG.get("cookies_from_browser"):
        cmd += ["--cookies-from-browser", CONFIG["cookies_from_browser"]]
    cmd.append(url)

    job.update(status="running", progress=0.02, message="启动下载")
    print(f"[download] {url}")
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
        creationflags=CREATE_NO_WINDOW,
    )
    tail: list[str] = []
    try:
        assert proc.stdout is not None
        for line in proc.stdout:
            if job.cancelled:
                proc.kill()
                raise JobCancelled()
            line = line.rstrip()
            if not line:
                continue
            tail.append(line)
            tail = tail[-20:]
            m = re.search(r"\[download\]\s+([\d.]+)%", line)
            if m:
                pct = float(m.group(1))
                job.update(progress=0.02 + 0.36 * pct / 100.0, message=f"下载音频 {pct:.0f}%")
            elif "[Merger]" in line or "[ExtractAudio]" in line:
                job.update(progress=0.38, message="整理音频")
    finally:
        proc.wait(timeout=CONFIG["download_timeout"])

    if proc.returncode != 0:
        detail = " / ".join(tail[-4:]) or f"退出码 {proc.returncode}"
        raise RuntimeError(f"yt-dlp 下载失败：{detail}")

    files = [Path(p) for p in glob.glob(str(workdir / "audio.*"))]
    if not files:
        raise RuntimeError("下载完成但没有找到音频文件")
    return max(files, key=lambda p: p.stat().st_size)


CJK_PUNCT = "，。？！；：、…—"
CJK_RANGE = r"\u4e00-\u9fff\u3000-\u303f\uff00-\uffef"

_SIMPLIFIER = None
_SIMPLIFIER_READY = False


def _get_simplifier():
    global _SIMPLIFIER, _SIMPLIFIER_READY
    if _SIMPLIFIER_READY:
        return _SIMPLIFIER
    _SIMPLIFIER_READY = True
    try:
        import zhconv  # 纯 python，很轻
        _SIMPLIFIER = zhconv
        print("[i18n] 已启用简繁转换（zhconv）")
    except Exception:
        print("[warn] 没装 zhconv，繁体不会自动转简体：pip install zhconv")
        _SIMPLIFIER = None
    return _SIMPLIFIER


def to_simplified(text: str) -> str:
    """whisper 的中文输出可能夹繁体，统一成简体。"""
    if not text or not CONFIG.get("simplified_chinese", True):
        return text
    converter = _get_simplifier()
    if converter is None:
        return text
    try:
        return converter.convert(text, "zh-cn")
    except Exception:
        return text


def normalize_text(text: str) -> str:
    """统一半角标点、去掉汉字之间的空格、繁体转简体。"""
    text = re.sub(r"\s+", " ", text or "").strip()
    for ascii_char, cjk_char in ((",", "，"), ("?", "？"), ("!", "！"), (":", "："), (";", "；")):
        text = text.replace(ascii_char, cjk_char)
    text = re.sub(rf"(?<=[{CJK_RANGE}])\s+(?=[{CJK_RANGE}])", "", text)
    return to_simplified(text.strip())


def split_text(text: str, max_chars: int) -> list[str]:
    """按标点切句，再按字数贪心合并，保证每片不超过 max_chars。"""
    clauses = re.findall(rf"[^{CJK_PUNCT}]*[{CJK_PUNCT}]?", text)
    clauses = [c for c in clauses if c.strip()]
    if not clauses:
        clauses = [text]

    pieces: list[str] = []
    buffer = ""
    for clause in clauses:
        while len(clause) > max_chars:          # 单句过长，硬切
            if buffer:
                pieces.append(buffer)
                buffer = ""
            pieces.append(clause[:max_chars])
            clause = clause[max_chars:]
        if len(buffer) + len(clause) <= max_chars:
            buffer += clause
        else:
            if buffer:
                pieces.append(buffer)
            buffer = clause
    if buffer:
        pieces.append(buffer)
    return [p for p in (piece.strip() for piece in pieces) if p]


def split_segment(start: float, end: float, text: str, max_dur: float = 6.5, max_chars: int = 24) -> list[dict]:
    """把 whisper 的长段落切成适合实时显示的短句，按字数比例分配时间。"""
    text = normalize_text(text)
    if not text:
        return []
    duration = max(0.0, end - start)
    pieces = [text] if (duration <= max_dur and len(text) <= max_chars) else split_text(text, max_chars)
    if len(pieces) <= 1:
        return [{"from": round(start, 2), "to": round(end, 2), "text": text}]

    total_chars = sum(len(p) for p in pieces) or 1
    result, cursor = [], start
    for piece in pieces:
        share = duration * len(piece) / total_chars
        piece_end = min(end, cursor + share)
        result.append({"from": round(cursor, 2), "to": round(piece_end, 2), "text": piece})
        cursor = piece_end
    result[-1]["to"] = round(end, 2)
    return result


def transcribe(job: Job, audio: Path) -> None:
    job.update(progress=0.40, message="加载模型")
    model = get_model()
    job.update(progress=0.42, message="转写中")
    segments, info = model.transcribe(
        str(audio),
        language=CONFIG["language"] or None,
        beam_size=CONFIG["beam_size"],
        vad_filter=CONFIG["vad_filter"],
        condition_on_previous_text=CONFIG["condition_on_previous_text"],
        initial_prompt=CONFIG["initial_prompt"],
        word_timestamps=False,
    )
    job.update(duration=round(float(info.duration), 2), language=info.language)
    duration = float(info.duration) or 1.0
    count = 0
    for seg in segments:
        if job.cancelled:                      # 用户关掉开关，立即停转
            raise JobCancelled()
        pieces = split_segment(float(seg.start), float(seg.end), seg.text or "")
        if not pieces:
            continue
        with LOCK:
            for piece in pieces:
                last = job.segments[-1] if job.segments else None
                # whisper 偶尔把同一句连着吐两遍：时间紧邻且文字相同就并成一条
                if last and last["text"] == piece["text"] and piece["from"] - last["to"] <= 0.6:
                    last["to"] = piece["to"]
                    continue
                job.segments.append(piece)
        count = len(job.segments)
        ratio = min(1.0, float(seg.end) / duration)
        job.update(progress=0.42 + 0.56 * ratio,
                   message=f"转写中 {ratio * 100:.0f}%（{count} 段）")


def save_cache(job: Job) -> None:
    path = cache_path(job.key)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "version": 1,
        "key": job.key,
        "bvid": job.bvid,
        "p": job.p,
        "title": job.title,
        "url": job.url,
        "model": CONFIG["model"],
        "engine": "faster-whisper",
        "language": job.language,
        "duration": job.duration,
        "created": time.time(),
        "segments": job.segments,
    }
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, path)


def run_job(job: Job) -> None:
    workdir = Path(tempfile.mkdtemp(prefix="bili-cap-"))
    touch()
    try:
        job.update(started=time.time())
        if job.cancelled:
            raise JobCancelled()
        audio = download_audio(job, workdir)
        transcribe(job, audio)
        save_cache(job)
        job.update(status="done", progress=1.0, message="转写完成", finished=time.time())
        print(f"[done] {job.key} {len(job.segments)} 段 / {job.duration}s，"
              f"用时 {time.time() - job.started:.0f}s")
    except JobCancelled:
        print(f"[cancel] {job.key} 已按开关关闭取消，不写缓存")
        job.update(status="cancelled", message="已取消", finished=time.time())
    except Exception as exc:
        print(f"[error] {job.key}: {exc}")
        traceback.print_exc()
        job.update(status="error", message="转写失败", error=str(exc)[:800], finished=time.time())
    finally:
        if CONFIG.get("keep_audio"):
            dest = Path(CONFIG["cache_dir"]) / job.key
            dest.mkdir(parents=True, exist_ok=True)
            for f in workdir.glob("audio.*"):
                shutil.move(str(f), dest / f.name)
        shutil.rmtree(workdir, ignore_errors=True)


def worker_loop() -> None:
    while True:
        key = QUEUE.get()
        try:
            job = find_job(key)
            if job is None or job.status != "queued":
                continue
            run_job(job)
        except Exception:
            traceback.print_exc()
        finally:
            QUEUE.task_done()


def prepare(bvid: str, p: int, title: str = "") -> dict:
    touch()
    cleanup_expired()                 # 顺手清过期缓存（每小时最多一次）
    key = job_key(bvid, p)
    with LOCK:
        existing = JOBS.get(key)
    if existing and existing.status in ("queued", "running"):
        return existing.snapshot()

    cached = load_cached(key)
    if cached:
        job = job_from_cache(key, cached)
        with LOCK:
            JOBS[key] = job
        return job.snapshot()

    url = f"https://www.bilibili.com/video/{bvid}" + (f"?p={p}" if p and p > 1 else "")
    job = Job(key, bvid, p, title or "", url)
    job.update(message="排队中")
    with LOCK:
        JOBS[key] = job
    QUEUE.put(key)
    print(f"[queue] {key} ({title[:40]})")
    return job.snapshot()


def cancel(key: str) -> dict:
    """用户关掉扩展开关：排队中的直接作废，转写中的打上标记让循环退出。"""
    job = find_job(key)
    if job is None:
        return {"key": key, "cancelled": False, "status": "unknown"}
    if job.status in ("queued", "running"):
        job.update(cancelled=True, message="已取消")
        if job.status == "queued":
            job.update(status="cancelled", finished=time.time())
        print(f"[cancel] 收到取消请求 {key}")
        return {"key": key, "cancelled": True, "status": job.status}
    return {"key": key, "cancelled": False, "status": job.status}


# --------------------------------------------------------------------------- #
# HTTP
# --------------------------------------------------------------------------- #
class Handler(BaseHTTPRequestHandler):
    server_version = "BiliLiveCaption/1.0"

    def log_message(self, fmt, *args):
        line = fmt % args
        if "/api/status" in line or "/api/subs" in line:   # 轮询日志太吵
            return
        print(f"[http] {self.address_string()} {line}")

    # ---- 基础 ----
    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _json(self, payload: dict, code: int = 200):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _body(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if not length:
            return {}
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)
        key = (query.get("key") or [""])[0]

        if parsed.path == "/health":
            with LOCK:
                queue_depth = QUEUE.qsize()
                running_jobs = sum(1 for job in JOBS.values() if job.status in ("queued", "running"))
            return self._json({
                "ok": True,
                "engine": "faster-whisper",
                "model": CONFIG["model"],
                "model_info": MODEL_INFO,
                "language": CONFIG["language"],
                "queue": queue_depth,
                "running_jobs": running_jobs,
                "cache_dir": CONFIG["cache_dir"],
                "uptime": round(time.time() - STARTED_AT, 1),
                "idle_seconds": round(time.time() - LAST_ACTIVITY, 1),
                "idle_unload_minutes": CONFIG.get("idle_unload_minutes"),
            })

        if parsed.path == "/api/status":
            job = find_job(key)
            if job is None:
                cached = load_cached(key)
                if cached:
                    return self._json({"ok": True, "job": job_from_cache(key, cached).snapshot()})
                return self._json({"ok": False, "error": "unknown key"}, 404)
            return self._json({"ok": True, "job": job.snapshot()})

        if parsed.path == "/api/subs":
            job = find_job(key)
            if job is None:
                cached = load_cached(key)
                if not cached:
                    return self._json({"ok": False, "error": "unknown key"}, 404)
                job = job_from_cache(key, cached)
                with LOCK:
                    JOBS[key] = job
            payload = job.snapshot(with_segments=True)
            return self._json({"ok": True, **payload})

        if parsed.path == "/api/jobs":
            with LOCK:
                jobs = list(JOBS.values())      # 注意：snapshot() 内部也要拿 LOCK，不能在锁内调
            jobs = [job.snapshot() for job in jobs]
            jobs.sort(key=lambda item: item["created"], reverse=True)
            return self._json({"ok": True, "jobs": jobs[:50]})

        if parsed.path == "/api/cache":
            page = int((query.get("page") or ["1"])[0] or 1)
            size = int((query.get("size") or ["8"])[0] or 8)
            return self._json({"ok": True, **cache_summary(page, size)})

        if parsed.path == "/api/settings":
            return self._json({"ok": True, **SETTINGS})

        return self._json({"ok": False, "error": "not found"}, 404)

    def do_POST(self):
        parsed = urlparse(self.path)
        body = self._body()

        if parsed.path == "/api/prepare":
            bvid = str(body.get("bvid") or "").strip()
            if not re.fullmatch(r"BV[0-9A-Za-z]{8,12}", bvid):
                return self._json({"ok": False, "error": "bvid 不合法"}, 400)
            p = int(body.get("p") or 1)
            job = prepare(bvid, p, str(body.get("title") or ""))
            return self._json({"ok": True, "job": job})

        if parsed.path == "/api/settings":
            days = body.get("retention_days")
            if days is None:
                return self._json({"ok": False, "error": "retention_days 必填"}, 400)
            try:
                days = int(days)
            except (TypeError, ValueError):
                return self._json({"ok": False, "error": "retention_days 必须是整数"}, 400)
            save_settings(days)
            cleaned = cleanup_expired(force=True)
            return self._json({"ok": True, **SETTINGS, "cleanup": cleaned})

        if parsed.path == "/api/shutdown":
            self._json({"ok": True, "message": "shutting down"})
            threading.Timer(0.4, lambda: os._exit(0)).start()
            return

        if parsed.path == "/api/cancel":
            key = str(body.get("key") or "").strip()
            if not key:
                return self._json({"ok": False, "error": "key 必填"}, 400)
            return self._json({"ok": True, **cancel(key)})

        if parsed.path == "/api/forget":
            if body.get("all"):
                removed, freed = 0, 0
                for path in Path(CONFIG["cache_dir"]).glob("*.json"):
                    try:
                        freed += path.stat().st_size
                        path.unlink()
                        removed += 1
                    except OSError:
                        pass
                with LOCK:
                    JOBS.clear()
                print(f"[cache] 清空全部缓存 {removed} 个，释放 {freed / 1024:.0f} KB")
                return self._json({"ok": True, "removed": removed, "freed": freed, "all": True})
            key = str(body.get("key") or "").strip()
            if not key:
                return self._json({"ok": False, "error": "key 必填"}, 400)
            with LOCK:
                JOBS.pop(key, None)
            path = cache_path(key)
            removed = 0
            if path.exists():
                removed = path.stat().st_size
                path.unlink()
            return self._json({"ok": True, "removed": path.name, "freed": removed})

        return self._json({"ok": False, "error": "not found"}, 404)


def setup_log_file(path: str) -> None:
    """native host 用 pythonw 启动时没有控制台，把日志写到文件里。"""
    try:
        stream = open(path, "a", encoding="utf-8", buffering=1)
    except OSError:
        return
    sys.stdout = stream
    sys.stderr = stream


def main() -> int:
    global CONFIG
    parser = argparse.ArgumentParser(description="B站本地实时字幕后端")
    parser.add_argument("--port", type=int, default=None)
    parser.add_argument("--host", default=None)
    parser.add_argument("--model", default=None)
    parser.add_argument("--device", default=None, choices=["cuda", "cpu"])
    parser.add_argument("--log-file", default=None, help="把 stdout/stderr 写到这个文件（pythonw 启动时用）")
    args = parser.parse_args()

    if args.log_file:
        setup_log_file(args.log_file)
    try:                              # 重定向到文件时也能实时看到日志
        sys.stdout.reconfigure(line_buffering=True)
        sys.stderr.reconfigure(line_buffering=True)
    except Exception:
        pass

    CONFIG = load_config()
    Path(CONFIG["cache_dir"]).mkdir(parents=True, exist_ok=True)
    load_settings()
    if args.port:
        CONFIG["port"] = args.port
    if args.host:
        CONFIG["host"] = args.host
    if args.model:
        CONFIG["model"] = args.model
    if args.device:
        CONFIG["device"] = args.device

    add_cuda_dll_dirs()
    cleanup_expired(force=True)      # 启动时先清一次过期缓存

    worker = threading.Thread(target=worker_loop, name="worker", daemon=True)
    worker.start()
    threading.Thread(target=idle_monitor, name="idle-monitor", daemon=True).start()

    if CONFIG.get("preheat"):
        threading.Thread(target=lambda: (get_model(), print("[model] 预热完成")), daemon=True).start()

    try:
        httpd = ThreadingHTTPServer((CONFIG["host"], CONFIG["port"]), Handler)
    except OSError as exc:
        print(f"[warn] 端口 {CONFIG['port']} 已被占用（大概率已有服务在跑），本进程退出：{exc}")
        return 0
    print(f"B站本地字幕后端已启动: http://{CONFIG['host']}:{CONFIG['port']}")
    print(f"模型: {CONFIG['model']}  device={CONFIG['device']}/{CONFIG['compute_type']}"
          f"（{'启动即加载' if CONFIG.get('preheat') else '首次转写时才加载，不占显存'}）")
    unload_minutes = CONFIG.get("idle_unload_minutes") or 0
    print("空闲策略: " + (f"{unload_minutes} 分钟没任务就卸载模型" if unload_minutes else "模型常驻不卸载"))
    exit_minutes = CONFIG.get("exit_after_idle_minutes") or 0
    print("退出策略: " + (f"{exit_minutes} 分钟没任务就退出服务（扩展需要时会自动拉起）" if exit_minutes else "不自动退出"))
    print(f"缓存: {CONFIG['cache_dir']}（保留 {SETTINGS.get('retention_days')} 天）")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n退出")
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
