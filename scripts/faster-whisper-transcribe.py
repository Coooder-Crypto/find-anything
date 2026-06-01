#!/usr/bin/env python3

import argparse
import json
import sys
from datetime import datetime, timezone

try:
    from faster_whisper import BatchedInferencePipeline, WhisperModel
except ImportError:
    print(
        "Missing Python dependency: faster-whisper. Install GPU dependencies with: "
        "python3 -m pip install -r requirements-gpu.txt",
        file=sys.stderr,
    )
    sys.exit(2)


def parse_args():
    parser = argparse.ArgumentParser(description="Transcribe one audio file with faster-whisper.")
    parser.add_argument("--audio", required=True, help="Input audio path.")
    parser.add_argument("--out-json", required=True, help="Output transcript JSON path.")
    parser.add_argument("--model", default="large-v3-turbo", help="Model name or local model path.")
    parser.add_argument("--device", default="cuda", help="faster-whisper device, e.g. cuda or cpu.")
    parser.add_argument("--compute-type", default="float16", help="Compute type, e.g. float16 or int8_float16.")
    parser.add_argument("--language", default=None, help="Optional language hint, e.g. zh.")
    parser.add_argument("--beam-size", type=int, default=1, help="Beam size. Use 1 for fast first pass.")
    parser.add_argument("--batch-size", type=int, default=8, help="BatchedInferencePipeline batch size.")
    parser.add_argument("--word-timestamps", action="store_true", help="Include word timestamps.")
    parser.add_argument("--vad-filter", action="store_true", help="Enable faster-whisper internal VAD filter.")
    return parser.parse_args()


def main():
    args = parse_args()
    model = WhisperModel(args.model, device=args.device, compute_type=args.compute_type)
    transcriber = BatchedInferencePipeline(model=model) if args.batch_size > 1 else model

    kwargs = {
        "language": args.language,
        "beam_size": args.beam_size,
        "vad_filter": args.vad_filter,
        "word_timestamps": args.word_timestamps,
    }
    if args.batch_size > 1:
        kwargs["batch_size"] = args.batch_size

    segments_iter, info = transcriber.transcribe(args.audio, **kwargs)
    segments = []
    text_parts = []

    for index, segment in enumerate(segments_iter):
        item = {
            "id": index,
            "start": round(float(segment.start), 3),
            "end": round(float(segment.end), 3),
            "text": segment.text,
            "avg_logprob": nullable_float(getattr(segment, "avg_logprob", None)),
            "compression_ratio": nullable_float(getattr(segment, "compression_ratio", None)),
            "no_speech_prob": nullable_float(getattr(segment, "no_speech_prob", None)),
        }
        words = getattr(segment, "words", None)
        if words:
            item["words"] = [
                {
                    "word": word.word,
                    "start": round(float(word.start), 3),
                    "end": round(float(word.end), 3),
                    "probability": nullable_float(getattr(word, "probability", None)),
                }
                for word in words
            ]
        segments.append(item)
        text_parts.append(segment.text.strip())

    result = {
        "text": " ".join(part for part in text_parts if part),
        "segments": segments,
        "language": getattr(info, "language", args.language),
        "language_probability": nullable_float(getattr(info, "language_probability", None)),
        "duration": nullable_float(getattr(info, "duration", None)),
        "duration_after_vad": nullable_float(getattr(info, "duration_after_vad", None)),
        "provider": "local-faster-whisper",
        "model": args.model,
        "device": args.device,
        "compute_type": args.compute_type,
        "beam_size": args.beam_size,
        "batch_size": args.batch_size,
        "word_timestamps": args.word_timestamps,
        "vad_filter": args.vad_filter,
        "createdAt": datetime.now(timezone.utc).isoformat(),
    }

    with open(args.out_json, "w", encoding="utf-8") as output:
        json.dump(result, output, ensure_ascii=False, indent=2)

    print(json.dumps({"transcriptPath": args.out_json, "segments": len(segments)}, ensure_ascii=False))


def nullable_float(value):
    if value is None:
        return None
    return round(float(value), 6)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
