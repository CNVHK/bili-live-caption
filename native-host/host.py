#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Native messaging host：让扩展按需启动/停止本地转写服务。

浏览器通过 stdio（4 字节小端长度 + JSON）与本进程通信，一次一个请求：

    {"cmd": "status"}   查服务是否在跑
    {"cmd": "ensure"}   需要时把 server.py 拉起来（后台常驻、无窗口），最多等 45 秒
    {"cmd": "stop"}     让服务自己退出（释放显存、内存）

服务进程是 detached 启动的，所以本 host 退出后它继续活着；空闲到
exit_after_idle_minutes 会自己退出，下次扩展再 ensure 重新拉起。
"""
from __future__ import annotations

import json
import struct
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

BASE = Path(__file__).resolve().parent
ROOT = BASE.parent
SERVER = ROOT / "server" / "server.py"
PY_PATH_FILE = BASE / "python-path.txt"
LOG_FILE = BASE / "host.log"
PORT = 8765
HEALTH_TIMEOUT = 45

CREATE_NO_WINDOW = 0x08000000 if sys.platform == "win32" else 0
DETACHED_PROCESS = 0x00000008 if sys.platform == "win32" else 0


# --------------------------------------------------------------------- 基础 ---
def python_exe() -> str:
    if PY_PATH_FILE.exists():
        candidate = PY_PATH_FILE.read_text(encoding="utf-8").strip()
        if candidate and Path(candidate).exists():
            return candidate
    return sys.executable


def launcher_exe(python: str) -> str:
    """优先 pythonw.exe：没有控制台，不会弹黑窗。"""
    try:
        path = Path(python)
        if path.name.lower() == "pythonw.exe":
            return str(path)
        windowless = path.with_name("pythonw.exe")
        if windowless.exists():
            return str(windowless)
    except OSError:
        pass
    return python


def http_get(path: str, timeout: float = 2.0) -> dict:
    with urllib.request.urlopen(f"http://127.0.0.1:{PORT}{path}", timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def http_post(path: str, payload: dict, timeout: float = 3.0) -> dict:
    body = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        f"http://127.0.0.1:{PORT}{path}",
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


# --------------------------------------------------------------------- 命令 ---
def status() -> dict:
    try:
        health = http_get("/health")
    except Exception:
        return {"ok": True, "running": False, "port": PORT}
    return {
        "ok": True,
        "running": True,
        "port": PORT,
        "model_loaded": bool((health.get("model_info") or {}).get("loaded")),
        "idle_seconds": health.get("idle_seconds"),
        "queue": health.get("queue"),
        "cache_dir": health.get("cache_dir"),
    }


def ensure() -> dict:
    current = status()
    if current.get("running"):
        current["started"] = False
        return current

    if not SERVER.exists():
        return {"ok": False, "running": False, "error": f"找不到服务脚本：{SERVER}"}

    interpreter = launcher_exe(python_exe())
    LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
    log = open(LOG_FILE, "a", encoding="utf-8")
    log.write(f"\n=== {time.strftime('%Y-%m-%d %H:%M:%S')} ensure via {interpreter}\n")
    log.flush()
    try:
        subprocess.Popen(
            [interpreter, str(SERVER), "--log-file", str(LOG_FILE)],
            cwd=str(SERVER.parent),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=DETACHED_PROCESS | CREATE_NO_WINDOW,
            close_fds=True,
        )
    except OSError as exc:
        return {"ok": False, "running": False, "error": f"启动失败：{exc}"}
    finally:
        log.close()

    deadline = time.time() + HEALTH_TIMEOUT
    while time.time() < deadline:
        time.sleep(0.5)
        probe = status()
        if probe.get("running"):
            probe["started"] = True
            return probe
    return {"ok": False, "running": False, "error": "服务启动超时，详见 native-host/host.log"}


def stop() -> dict:
    try:
        http_post("/api/shutdown", {})
    except Exception:
        return {"ok": True, "running": False, "message": "服务本来就没在跑"}
    for _ in range(20):
        time.sleep(0.25)
        if not status().get("running"):
            return {"ok": True, "running": False, "message": "已停止"}
    return {"ok": False, "running": True, "error": "服务未在 5 秒内退出"}


# ---------------------------------------------------------------------- 协议 ---
def read_message() -> dict | None:
    raw_length = sys.stdin.buffer.read(4)
    if len(raw_length) < 4:
        return None
    (length,) = struct.unpack("<I", raw_length)
    payload = sys.stdin.buffer.read(length)
    if not payload:
        return None
    return json.loads(payload.decode("utf-8"))


def write_message(payload: dict) -> None:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(data)))
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


def main() -> int:
    message = read_message() or {}
    command = str(message.get("cmd") or "status")
    try:
        if command == "ensure":
            result = ensure()
        elif command == "stop":
            result = stop()
        else:
            result = status()
    except Exception as exc:  # 错误也要按协议回给对方，否则扩展会收到 "native host exited"
        result = {"ok": False, "error": str(exc)}
    write_message(result)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
