#!/usr/bin/env python3

import argparse
import json
import sys
import wave

try:
    import webrtcvad
except ImportError:
    print(
        "Missing Python dependency: webrtcvad. Install it with: python3 -m pip install webrtcvad-wheels",
        file=sys.stderr,
    )
    sys.exit(2)


def parse_args():
    parser = argparse.ArgumentParser(description="Run WebRTC VAD on a 16 kHz mono PCM WAV file.")
    parser.add_argument("--audio", required=True, help="Input WAV. Must be 16 kHz mono 16-bit PCM.")
    parser.add_argument("--sample-out", required=True, help="Output WAV containing voiced frames.")
    parser.add_argument("--mode", type=int, default=1, choices=[0, 1, 2, 3], help="WebRTC VAD mode.")
    parser.add_argument("--frame-ms", type=int, default=30, choices=[10, 20, 30], help="Frame size.")
    parser.add_argument("--sample-seconds", type=float, default=30.0, help="Maximum voiced sample duration.")
    return parser.parse_args()


def read_wav(path):
    with wave.open(path, "rb") as audio:
        channels = audio.getnchannels()
        sample_width = audio.getsampwidth()
        sample_rate = audio.getframerate()
        frame_count = audio.getnframes()
        data = audio.readframes(frame_count)

    if channels != 1 or sample_width != 2 or sample_rate != 16000:
        raise ValueError(
            f"Expected 16 kHz mono 16-bit PCM WAV, got channels={channels}, "
            f"sample_width={sample_width}, sample_rate={sample_rate}"
        )

    return data, sample_rate, sample_width


def write_wav(path, data, sample_rate):
    with wave.open(path, "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(sample_rate)
        audio.writeframes(data)


def main():
    args = parse_args()
    data, sample_rate, sample_width = read_wav(args.audio)
    frame_bytes = int(sample_rate * args.frame_ms / 1000) * sample_width
    vad = webrtcvad.Vad(args.mode)

    total_frames = 0
    voiced_frames = 0
    voiced_chunks = []
    for offset in range(0, len(data) - frame_bytes + 1, frame_bytes):
        frame = data[offset : offset + frame_bytes]
        total_frames += 1
        if not vad.is_speech(frame, sample_rate):
            continue
        voiced_frames += 1
        voiced_chunks.append(frame)

    max_sample_frames = int(args.sample_seconds * 1000 / args.frame_ms)
    if max_sample_frames > 0 and len(voiced_chunks) > max_sample_frames:
        # Spread the low-cost precheck sample across the full window. This keeps
        # short dialogue later in a noisy window from being hidden by the first
        # few seconds of voiced non-language audio.
        stride = len(voiced_chunks) / max_sample_frames
        sampled_chunks = [voiced_chunks[int(index * stride)] for index in range(max_sample_frames)]
    else:
        sampled_chunks = voiced_chunks

    voiced_data = b"".join(sampled_chunks)
    write_wav(args.sample_out, voiced_data, sample_rate)

    duration_seconds = total_frames * args.frame_ms / 1000
    voiced_seconds = voiced_frames * args.frame_ms / 1000
    speech_ratio = voiced_seconds / duration_seconds if duration_seconds > 0 else 0

    print(
        json.dumps(
            {
                "durationSeconds": duration_seconds,
                "voicedSeconds": voiced_seconds,
                "speechRatio": speech_ratio,
                "totalFrames": total_frames,
                "voicedFrames": voiced_frames,
                "frameMs": args.frame_ms,
                "vadMode": args.mode,
                "sampleOut": args.sample_out,
            },
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
