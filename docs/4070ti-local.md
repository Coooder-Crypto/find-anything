# 4070 Ti Local Runbook

This path keeps audio and transcripts local. It uses WebRTC VAD for filtering
and `faster-whisper` on CUDA for both the short language precheck and full ASR.

## 1. Install

```bash
python3 -m venv .venv
source .venv/bin/activate
python3 -m pip install -U pip
python3 -m pip install -r requirements-gpu.txt
npm run doctor:gpu
```

On Windows PowerShell:

```powershell
py -3 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -U pip
python -m pip install -r requirements-gpu.txt
npm run doctor:gpu
```

If the doctor cannot see CUDA, fix the NVIDIA driver / CUDA / cuDNN runtime
before running batch transcription.

## 2. Crawl And Extract Audio

```bash
npm run collect:site -- https://hsex.tv/list-1.htm \
  --proxy http://127.0.0.1:7897 \
  --limit 10 \
  --depth 2 \
  --delay-ms 2000 \
  --detail-regex '/video|/play|/watch'

npm run batch:dialogue-audio -- \
  --manifest evidence/<site-run>/manifest.jsonl \
  --proxy http://127.0.0.1:7897 \
  --limit 10 \
  --all-windows \
  --window-seconds 600
```

## 3. Analyze With Local Precheck

```bash
npm run batch:analyze-audio:local -- \
  --batch-dir evidence/<batch-audio-run> \
  --strategy high-recall \
  --language zh \
  --device cuda \
  --compute-type float16 \
  --precheck-model large-v3-turbo \
  --batch-size 8
```

This writes `evidence/<batch-audio-run>/audio-analysis.jsonl`.

## 4. Full Local ASR

Fast first pass:

```bash
npm run batch:transcribe-local -- \
  --batch-dir evidence/<batch-audio-run> \
  --analysis-manifest evidence/<batch-audio-run>/audio-analysis.jsonl \
  --language zh \
  --model large-v3-turbo \
  --device cuda \
  --compute-type float16 \
  --beam-size 1 \
  --batch-size 8
```

Higher-confidence rerun for selected windows:

```bash
npm run transcribe:local -- \
  --audio evidence/<batch-audio-run>/0000-*/windows/window-0000/dialogue.m4a \
  --language zh \
  --model large-v3 \
  --device cuda \
  --compute-type float16 \
  --beam-size 5 \
  --batch-size 8
```

## Outputs

- Per-window `analysis.json`: VAD/precheck evidence and decision.
- Batch `audio-analysis.jsonl`: filter decisions for ASR.
- `transcripts/searchable-transcripts.jsonl`: searchable segment text plus
  skipped-window audit records.
- Per-transcript `summary.json`: source audio hash, provider, model, and
  transcript hash.
