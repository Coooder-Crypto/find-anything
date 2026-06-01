# find-anything

Utilities for probing video sources before building the full resource-search agent.

Install the local VAD dependency before running audio analysis:

```bash
python3 -m pip install -r requirements.txt
```

If `webrtcvad` is unavailable, the analysis command fails with an install hint.
It does not silently fall back to sending every window to ASR.

For a 4070 Ti / CUDA machine, install the local transcription stack instead:

```bash
python3 -m venv .venv
source .venv/bin/activate
python3 -m pip install -U pip
python3 -m pip install -r requirements-gpu.txt
npm run doctor:gpu
```

The CUDA path uses `faster-whisper`. Make sure the NVIDIA driver, CUDA runtime,
and cuDNN required by your installed `ctranslate2` wheel are available on that
machine.

## Collect Public Site Evidence

This crawler is designed for limited, repeatable collection of publicly
accessible pages. It saves raw HTML, response headers, hashes, discovered links,
and discovered media/subtitle URLs. It does not bypass authentication,
CAPTCHAs, DRM, or access controls, and it does not download full videos.

```bash
npm run collect:site -- https://www.example.com/list-1.htm --limit 10 --depth 2
```

If your browser reaches a site only through a local proxy/VPN client, pass the
same proxy to curl through environment variables:

```bash
HTTPS_PROXY=http://127.0.0.1:7890 npm run collect:site -- https://hsex.tv/list-1.htm --limit 5
```

You can also pass the proxy explicitly, which is more reliable when running
through npm or child processes:

```bash
npm run collect:site -- https://hsex.tv/list-1.htm --proxy http://127.0.0.1:7897 --limit 5
```

Useful options:

```bash
npm run collect:site -- https://www.example.com/list-1.htm \
  --limit 20 \
  --depth 2 \
  --delay-ms 2000 \
  --detail-regex '/video|/play|/watch'
```

Outputs:

- `summary.json`: run summary and robots.txt status.
- `manifest.jsonl`: one JSON record per fetched/skipped/failed page.
- `pages/*.html`: raw page bodies.
- `headers/*.headers.txt`: raw response headers.
- SHA-256 hashes for bodies and headers in the manifest.
- `videoEntries` in `manifest.jsonl`: structured title, detail URL, duration,
  thumbnail URL, and author when they are present in list pages.

## Extract Dialogue Audio

For sites where HLS manifests are media playlists with muxed `.ts` segments,
there is no separate audio rendition to fetch. This extractor downloads only the
selected HLS segments needed for a bounded time window, writes segment metadata
and hashes, then extracts a mono 16 kHz audio file for transcription.

```bash
npm run extract:dialogue-audio -- \
  --url "https://cdn.example/hls/123/index.m3u8" \
  --proxy http://127.0.0.1:7897 \
  --max-seconds 180
```

Use `--keep-segments` only when your evidence-handling policy requires retaining
the original media fragments. Without it, the temporary TS files are deleted
after their hashes are recorded and the audio is extracted.

Outputs:

- `source.m3u8`: source playlist used for extraction.
- `selected-segments.jsonl`: segment URL, duration, size, headers path, and
  SHA-256 hash.
- `dialogue.m4a`: extracted mono 16 kHz audio.
- `summary.json`: manifest/audio hashes and extraction metadata.

## Analyze Dialogue Audio Before ASR

Run a high-recall filter before full transcription. Each 10 minute window is
converted to 16 kHz mono PCM, scored with WebRTC VAD (`30ms` frames, mode `1`),
then checked with a short `gpt-4o-mini-transcribe` precheck when speech-like
audio is present.

```bash
OPENAI_API_KEY=... npm run analyze:audio -- \
  --audio evidence/audio-run/windows/window-0000/dialogue.m4a \
  --strategy high-recall \
  --language zh
```

Batch analysis:

```bash
OPENAI_API_KEY=... npm run batch:analyze-audio -- \
  --batch-dir evidence/batch-audio-run \
  --strategy high-recall \
  --language zh
```

Fully local 4070 Ti precheck:

```bash
npm run batch:analyze-audio:local -- \
  --batch-dir evidence/batch-audio-run \
  --strategy high-recall \
  --language zh \
  --device cuda \
  --compute-type float16 \
  --precheck-model large-v3-turbo \
  --batch-size 8
```

Outputs:

- `analysis.json` beside each `dialogue.m4a`.
- `speech-sample.wav`: up to 30 seconds of voiced frames sampled across the
  whole window for the language precheck.
- `precheck-transcript.json`: raw short precheck result when a precheck is used.
- `audio-analysis.jsonl`: one batch record per window.

Decision rules:

- `skip:no_speech` when `voicedSeconds < 2` and `speechRatio < 0.003`.
- `skip:non_linguistic_vocal` when the short precheck is empty, or has fewer
  than two effective Chinese characters / English words after removing common
  non-language vocal fillers.
- `transcribe:precheck_has_language` when the precheck sees language.

This keeps the default high-recall posture: questionable short dialogue is sent
to full ASR instead of being dropped by VAD alone.

## Transcribe Audio

Set `OPENAI_API_KEY`, then transcribe the extracted audio. The default
`whisper-1` path stores `verbose_json` with segment timestamps.

```bash
OPENAI_API_KEY=... npm run transcribe:audio -- \
  --audio evidence/audio-run/dialogue.m4a \
  --language zh
```

For long videos, extract/transcribe in bounded windows and keep the source
manifest URL plus selected segment list with each transcript.

Long-video extraction:

```bash
npm run extract:dialogue-audio -- \
  --url "https://cdn.example/hls/123/index.m3u8" \
  --proxy http://127.0.0.1:7897 \
  --all-windows \
  --window-seconds 600
```

This creates `windows/window-0000`, `windows/window-0001`, and so on, each with
its own `dialogue.m4a`, segment list, hashes, and summary. Use
`--max-seconds 3600` together with `--all-windows` when you want only the first
hour.

Batch extraction from a `collect:site` manifest:

```bash
npm run batch:dialogue-audio -- \
  --manifest evidence/site-run/manifest.jsonl \
  --proxy http://127.0.0.1:7897 \
  --limit 10 \
  --all-windows \
  --window-seconds 600
```

Batch transcription of all extracted windows:

```bash
OPENAI_API_KEY=... npm run batch:transcribe-audio -- \
  --batch-dir evidence/batch-audio-run \
  --analysis-manifest evidence/batch-audio-run/audio-analysis.jsonl \
  --language zh
```

Fully local 4070 Ti transcription:

```bash
npm run batch:transcribe-local -- \
  --batch-dir evidence/batch-audio-run \
  --analysis-manifest evidence/batch-audio-run/audio-analysis.jsonl \
  --language zh \
  --model large-v3-turbo \
  --device cuda \
  --compute-type float16 \
  --beam-size 1 \
  --batch-size 8
```

For higher-confidence reruns of already interesting windows, use
`--model large-v3 --beam-size 5`. If CUDA memory is tight, use
`--compute-type int8_float16` or reduce `--batch-size`.

With `--analysis-manifest`, only `decision=transcribe` windows are sent to full
ASR. Skipped windows are still written to `searchable-transcripts.jsonl` with
their `decision/reason`, so the video timeline remains auditable. Transcribed
segments include relative segment timestamps and absolute timestamps based on
the extracted window start.

For HLS media playlists made of muxed TS fragments, do not assume there is a
separately downloadable audio rendition. This pipeline optimizes by reducing
full ASR calls and window count; the first read still has to fetch enough TS
fragments to extract the requested audio window.

## Probe Website Video Streams

This script checks a public list page, follows a few likely video/detail pages,
extracts static `m3u8`, `mpd`, and direct video URLs, and reports whether the
media exposes a separate audio stream.

It does not download full videos. For direct `mp4`/`webm` URLs it calls
`ffprobe` to read stream metadata when available.
It also uses `curl`, so the same `HTTPS_PROXY` / `ALL_PROXY` environment
variables work here too.
Use `--proxy http://127.0.0.1:7897` when you want to pass the proxy explicitly.

```bash
npm run probe:streams -- https://www.example.com/list-1.htm --limit 3
```

If the site uses unusual detail-page URLs, pass a filter:

```bash
npm run probe:streams -- https://www.example.com/list-1.htm --limit 3 --detail-regex '/video|/play|/watch'
```

JSON output:

```bash
npm run probe:streams -- https://www.example.com/list-1.htm --limit 3 --json
```

Notes:

- HLS has separate audio when the master playlist declares
  `#EXT-X-MEDIA:TYPE=AUDIO` with a `URI`.
- DASH normally exposes separation through separate audio/video
  `AdaptationSet` entries.
- Direct `mp4`/`webm` containers can contain audio streams, but that is not the
  same as a separately downloadable audio rendition.
- Use this only for public content you are allowed to access and index.
