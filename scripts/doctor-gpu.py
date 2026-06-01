#!/usr/bin/env python3

import importlib
import shutil
import subprocess
import sys


def main():
    ok = True
    ok = check_command("ffmpeg") and ok
    ok = check_command("ffprobe") and ok
    nvidia_ok = check_command("nvidia-smi", required=False)
    if nvidia_ok:
        ok = run_nvidia_smi() and ok
    else:
        print("FAIL nvidia-smi not found. CUDA transcription needs an NVIDIA driver on the 4070 Ti machine.")
        ok = False

    ok = check_import("webrtcvad") and ok
    ok = check_import("faster_whisper") and ok
    ok = check_import("ctranslate2") and ok
    ok = check_ctranslate2_cuda() and ok

    if ok:
        print("OK GPU runtime checks passed far enough to start local transcription.")
        return 0

    print("FAIL Install missing dependencies, then run this doctor again.")
    return 1


def check_command(name, required=True):
    path = shutil.which(name)
    if path:
        print(f"OK {name}: {path}")
        return True
    level = "FAIL" if required else "WARN"
    print(f"{level} {name}: not found")
    return False


def run_nvidia_smi():
    try:
        result = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.total,driver_version",
                "--format=csv,noheader",
            ],
            text=True,
            capture_output=True,
            check=True,
        )
        print(f"OK GPU: {result.stdout.strip()}")
        return True
    except Exception as error:
        print(f"FAIL nvidia-smi exists but query failed: {error}")
        return False


def check_import(module_name):
    try:
        module = importlib.import_module(module_name)
        version = getattr(module, "__version__", "unknown")
        print(f"OK python import {module_name}: {version}")
        return True
    except Exception as error:
        print(f"FAIL python import {module_name}: {error}")
        return False


def check_ctranslate2_cuda():
    try:
        ctranslate2 = importlib.import_module("ctranslate2")
        device_count = getattr(ctranslate2, "get_cuda_device_count", lambda: None)()
        print(f"OK ctranslate2 CUDA devices: {device_count}")
        if not device_count:
            print("FAIL ctranslate2 cannot see a CUDA device.")
            return False
        try:
            compute_types = ctranslate2.get_supported_compute_types("cuda")
            print(f"OK ctranslate2 CUDA compute types: {', '.join(sorted(compute_types))}")
            if "float16" not in compute_types:
                print("FAIL ctranslate2 CUDA float16 compute type is not available.")
                return False
        except Exception as error:
            print(f"FAIL ctranslate2 CUDA compute type check failed: {error}")
            return False
        return True
    except Exception as error:
        print(f"FAIL ctranslate2 CUDA check failed: {error}")
        return False


if __name__ == "__main__":
    sys.exit(main())
