#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""下载 faster-whisper 模型到本地目录（走 hf-mirror 镜像，国内可直连）。

用法（用转写 venv 的 python 跑）：
    E:\\Software\\pytools\\whisper-venv\\Scripts\\python.exe tools\\download-model.py
    # 指定模型与目录：
    ... tools\\download-model.py --repo Systran/faster-whisper-medium --dest E:\\Software\\models\\whisper-medium

可选 repo（越大越准、越慢、越吃显存）：
    Systran/faster-whisper-small        ~0.5GB   RTF≈0.03（4060 Laptop）
    Systran/faster-whisper-medium       ~1.5GB
    Systran/faster-whisper-large-v3     ~3.1GB   RTF≈0.2
下载完把 server/config.json 里的 "model" 指到新目录，再重启后端。
"""
from __future__ import annotations

import argparse
import os
from pathlib import Path


def main() -> int:
    parser = argparse.ArgumentParser(description="下载 faster-whisper 模型")
    parser.add_argument("--repo", default="Systran/faster-whisper-large-v3")
    parser.add_argument("--dest", default=r"E:\Software\models\whisper-large-v3")
    parser.add_argument("--mirror", default="https://hf-mirror.com")
    args = parser.parse_args()

    os.environ.setdefault("HF_ENDPOINT", args.mirror)
    from huggingface_hub import snapshot_download

    dest = Path(args.dest)
    dest.mkdir(parents=True, exist_ok=True)
    print(f"下载 {args.repo} -> {dest}（镜像 {os.environ['HF_ENDPOINT']}）")
    path = snapshot_download(
        args.repo,
        local_dir=str(dest),
        allow_patterns=["model.bin", "*.json", "*.txt"],
    )
    print(f"完成：{path}")
    print(f'把 server/config.json 的 "model" 改成：{dest}')
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
