#!/usr/bin/env node

import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";

function usage() {
  console.log(`Usage:
  npm run batch:transcribe-audio -- --batch-dir <dir> [options]
  npm run batch:transcribe-audio -- --input <audio-files.txt> [options]

Options:
  --batch-dir <dir>    Directory containing dialogue.m4a files from batch extraction.
  --input <file>       Plain text file with one audio path per line.
  --analysis-manifest <file>
                        JSONL from batch:analyze-audio. Only decision=transcribe windows
                        are sent to full ASR; skipped windows are retained in searchable output.
  --out <dir>          Output directory. Default: <batch-dir>/transcripts or evidence/batch-transcript-<timestamp>
  --provider <name>    openai or local-faster-whisper. Default: openai
  --model <name>       Model. Default: whisper-1 for openai, large-v3-turbo for local.
  --language <code>    Optional language hint, e.g. zh.
  --device <name>      Local faster-whisper device. Default: cuda
  --compute-type <t>   Local faster-whisper compute type. Default: float16
  --beam-size <n>      Local faster-whisper beam size. Default: 1
  --batch-size <n>     Local faster-whisper batch size. Default: 8
  --word-timestamps    Include local faster-whisper word timestamps.
  --vad-filter         Enable faster-whisper internal VAD filter.
  --python <path>      Python executable for local faster-whisper. Default: python3
  --limit <n>          Maximum audio files to transcribe.

Environment:
  OPENAI_API_KEY must be set when --provider openai and any selected window has decision=transcribe.

Example:
  OPENAI_API_KEY=... npm run batch:transcribe-audio -- \\
    --batch-dir evidence/batch-audio-run \\
    --analysis-manifest evidence/batch-audio-run/audio-analysis.jsonl \\
    --language zh \\
    --limit 20

  npm run batch:transcribe-audio -- \\
    --provider local-faster-whisper \\
    --batch-dir evidence/batch-audio-run \\
    --analysis-manifest evidence/batch-audio-run/audio-analysis.jsonl \\
    --language zh
`);
}

function parseArgs(argv) {
  const args = {
    batchDir: null,
    input: null,
    analysisManifest: null,
    out: null,
    provider: "openai",
    model: null,
    language: null,
    device: "cuda",
    computeType: "float16",
    beamSize: 1,
    batchSize: 8,
    wordTimestamps: false,
    vadFilter: false,
    python: process.env.PYTHON ?? "python3",
    limit: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === "--help" || item === "-h") {
      usage();
      process.exit(0);
    }
    if (item === "--batch-dir") {
      args.batchDir = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--input") {
      args.input = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--analysis-manifest") {
      args.analysisManifest = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--out") {
      args.out = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--provider") {
      args.provider = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--model") {
      args.model = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--language") {
      args.language = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--device") {
      args.device = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--compute-type") {
      args.computeType = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--beam-size") {
      args.beamSize = Number(argv[index + 1]);
      index += 1;
      continue;
    }
    if (item === "--batch-size") {
      args.batchSize = Number(argv[index + 1]);
      index += 1;
      continue;
    }
    if (item === "--word-timestamps") {
      args.wordTimestamps = true;
      continue;
    }
    if (item === "--vad-filter") {
      args.vadFilter = true;
      continue;
    }
    if (item === "--python") {
      args.python = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--limit") {
      args.limit = Number(argv[index + 1]);
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${item}`);
  }

  if (!args.batchDir && !args.input && !args.analysisManifest) {
    throw new Error("Provide --batch-dir, --input, or --analysis-manifest");
  }
  if (args.input && (args.batchDir || args.analysisManifest)) {
    throw new Error("Use --input by itself, or use --batch-dir with optional --analysis-manifest");
  }
  if (args.analysisManifest && !args.batchDir) {
    throw new Error("Use --analysis-manifest together with --batch-dir");
  }
  if (!["openai", "local-faster-whisper"].includes(args.provider)) {
    throw new Error("--provider must be openai or local-faster-whisper");
  }
  if (!args.model) {
    args.model = args.provider === "openai" ? "whisper-1" : "large-v3-turbo";
  }
  if (!Number.isInteger(args.beamSize) || args.beamSize < 1) {
    throw new Error("--beam-size must be a positive integer");
  }
  if (!Number.isInteger(args.batchSize) || args.batchSize < 1) {
    throw new Error("--batch-size must be a positive integer");
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const inputRecords = args.analysisManifest
    ? await readAnalysisManifest(args.analysisManifest)
    : (args.input ? await readAudioList(args.input) : await findDialogueAudio(args.batchDir))
        .map((audioPath) => ({ audioPath: resolve(audioPath), decision: "transcribe", reason: "analysis_not_provided" }));
  const selected = inputRecords.slice(0, args.limit ?? inputRecords.length);
  if (args.provider === "openai" && selected.some((item) => item.decision === "transcribe") && !process.env.OPENAI_API_KEY) {
    throw new Error("OPENAI_API_KEY is not set");
  }
  const outDir = args.out ?? (args.batchDir ? join(args.batchDir, "transcripts") : join("evidence", `batch-transcript-${timestamp}`));
  const batchJsonlPath = join(outDir, "batch-transcripts.jsonl");
  const searchableJsonlPath = join(outDir, "searchable-transcripts.jsonl");

  await mkdir(outDir, { recursive: true });
  await writeFile(batchJsonlPath, "");
  await writeFile(searchableJsonlPath, "");
  const records = [];
  const searchableRecords = [];

  for (let index = 0; index < selected.length; index += 1) {
    const item = selected[index];
    item.transcriptionProvider = item.transcriptionProvider ?? args.provider;
    item.transcriptionModel = item.transcriptionModel ?? args.model;
    const audioPath = resolve(item.audioPath);

    if (item.decision === "skip") {
      const record = {
        index,
        audioPath,
        analysisPath: item.analysisPath ?? join(dirname(audioPath), "analysis.json"),
        status: "skipped",
        decision: item.decision,
        reason: item.reason,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      };
      records.push(record);
      searchableRecords.push(toSkippedSearchableRecord(item, index));
      await writeJsonl(batchJsonlPath, records);
      await writeJsonl(searchableJsonlPath, searchableRecords);
      continue;
    }

    if (item.decision !== "transcribe") {
      const record = {
        index,
        audioPath,
        status: "ignored",
        decision: item.decision,
        reason: item.reason ?? "not_transcribable",
        error: item.error ?? null,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      };
      records.push(record);
      await writeJsonl(batchJsonlPath, records);
      await writeJsonl(searchableJsonlPath, searchableRecords);
      continue;
    }

    const transcriptDir = join(outDir, `${String(index).padStart(4, "0")}-${sanitize(basename(audioPath))}`);
    const runArgs = [
      "scripts/transcribe-audio.mjs",
      "--audio",
      audioPath,
      "--out",
      transcriptDir,
      "--provider",
      args.provider,
      "--model",
      args.model,
    ];
    if (args.language) runArgs.push("--language", args.language);
    if (args.provider === "local-faster-whisper") {
      runArgs.push("--device", args.device);
      runArgs.push("--compute-type", args.computeType);
      runArgs.push("--beam-size", String(args.beamSize));
      runArgs.push("--batch-size", String(args.batchSize));
      runArgs.push("--python", args.python);
      if (args.wordTimestamps) runArgs.push("--word-timestamps");
      if (args.vadFilter) runArgs.push("--vad-filter");
    }

    const record = {
      index,
      audioPath,
      analysisPath: item.analysisPath ?? join(dirname(audioPath), "analysis.json"),
      outputDir: transcriptDir,
      provider: args.provider,
      model: args.model,
      decision: item.decision,
      reason: item.reason,
      startedAt: new Date().toISOString(),
    };

    try {
      const result = await run(process.execPath, runArgs, { timeoutMs: 30 * 60 * 1000 });
      record.status = "completed";
      record.stdout = result.stdout.trim();
      searchableRecords.push(...await toTranscribedSearchableRecords(item, transcriptDir, index));
    } catch (error) {
      record.status = "failed";
      record.error = error.message;
    }

    record.finishedAt = new Date().toISOString();
    records.push(record);
    await writeJsonl(batchJsonlPath, records);
    await writeJsonl(searchableJsonlPath, searchableRecords);
  }

  const summary = {
    source: args.analysisManifest ?? args.batchDir ?? args.input,
    outputDir: outDir,
    analysisManifest: args.analysisManifest,
    provider: args.provider,
    model: args.model,
    audioFilesFound: inputRecords.length,
    audioFilesProcessed: selected.length,
    sentToAsr: records.filter((item) => item.status === "completed" || item.status === "failed").length,
    skippedByAnalysis: records.filter((item) => item.status === "skipped").length,
    completed: records.filter((item) => item.status === "completed").length,
    failed: records.filter((item) => item.status === "failed").length,
    searchableTranscriptsPath: searchableJsonlPath,
    createdAt: new Date().toISOString(),
  };
  await writeFile(join(outDir, "summary.json"), JSON.stringify(summary, null, 2));

  console.log(`Output: ${outDir}`);
  console.log(`Processed: ${summary.audioFilesProcessed}`);
  console.log(`Sent to ASR: ${summary.sentToAsr}`);
  console.log(`Skipped by analysis: ${summary.skippedByAnalysis}`);
  console.log(`Completed: ${summary.completed}`);
  console.log(`Failed: ${summary.failed}`);
}

async function readAudioList(path) {
  const text = await readFile(path, "utf8");
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

async function readAnalysisManifest(path) {
  const text = await readFile(path, "utf8");
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => normalizeAnalysisRecord(JSON.parse(line)));
}

function normalizeAnalysisRecord(record) {
  const normalized = { ...record };
  if (normalized.audioPath) {
    normalized.audioPath = resolve(normalized.audioPath);
    normalized.analysisPath = normalized.analysisPath ?? join(dirname(normalized.audioPath), "analysis.json");
  }
  if (typeof normalized.decision === "string" && normalized.decision.includes(":")) {
    const [decision, reason] = normalized.decision.split(":", 2);
    normalized.decision = decision;
    normalized.reason = normalized.reason ?? reason;
  }
  return normalized;
}

function toSkippedSearchableRecord(item, index) {
  return {
    type: "window",
    index,
    decision: "skip",
    reason: item.reason,
    audioPath: resolve(item.audioPath),
    analysisPath: item.analysisPath ?? join(dirname(resolve(item.audioPath)), "analysis.json"),
    windowIndex: item.windowIndex ?? null,
    windowStartSeconds: numberOrNull(item.windowStartSeconds),
    windowEndSeconds: numberOrNull(item.windowEndSeconds),
    durationSeconds: numberOrNull(item.durationSeconds),
    voicedSeconds: numberOrNull(item.voicedSeconds),
    speechRatio: numberOrNull(item.speechRatio),
    sourceMediaUrl: item.sourceMediaUrl ?? null,
    sourcePageUrl: item.sourcePageUrl ?? null,
    sourceTitle: item.sourceTitle ?? null,
    sourceManifestUrl: item.sourceManifestUrl ?? null,
    effectiveManifestUrl: item.effectiveManifestUrl ?? null,
    transcriptionProvider: item.transcriptionProvider ?? null,
    transcriptionModel: item.transcriptionModel ?? null,
    text: null,
  };
}

async function toTranscribedSearchableRecords(item, transcriptDir, index) {
  const audioPath = resolve(item.audioPath);
  const transcriptPath = join(transcriptDir, `${basename(audioPath)}.transcript.json`);
  const raw = await readFile(transcriptPath, "utf8");
  const transcript = JSON.parse(raw);
  const base = metadataFields(item, index, transcriptPath);
  const segments = Array.isArray(transcript.segments) ? transcript.segments : [];

  if (segments.length === 0) {
    return [
      {
        ...base,
        type: "transcript",
        segmentIndex: null,
        segmentStartSeconds: null,
        segmentEndSeconds: null,
        absoluteStartSeconds: numberOrNull(item.windowStartSeconds),
        absoluteEndSeconds: numberOrNull(item.windowEndSeconds),
        text: String(transcript.text ?? "").trim(),
      },
    ];
  }

  return segments.map((segment, segmentIndex) => {
    const relativeStart = numberOrNull(segment.start);
    const relativeEnd = numberOrNull(segment.end);
    return {
      ...base,
      type: "segment",
      segmentIndex,
      segmentStartSeconds: relativeStart,
      segmentEndSeconds: relativeEnd,
      absoluteStartSeconds: addOffset(item.windowStartSeconds, relativeStart),
      absoluteEndSeconds: addOffset(item.windowStartSeconds, relativeEnd),
      text: String(segment.text ?? "").trim(),
    };
  });
}

function metadataFields(item, index, transcriptPath) {
  return {
    index,
    decision: "transcribe",
    reason: item.reason,
    audioPath: resolve(item.audioPath),
    analysisPath: item.analysisPath ?? join(dirname(resolve(item.audioPath)), "analysis.json"),
    transcriptPath,
    windowIndex: item.windowIndex ?? null,
    windowStartSeconds: numberOrNull(item.windowStartSeconds),
    windowEndSeconds: numberOrNull(item.windowEndSeconds),
    durationSeconds: numberOrNull(item.durationSeconds),
    voicedSeconds: numberOrNull(item.voicedSeconds),
    speechRatio: numberOrNull(item.speechRatio),
    sourceMediaUrl: item.sourceMediaUrl ?? null,
    sourcePageUrl: item.sourcePageUrl ?? null,
    sourceTitle: item.sourceTitle ?? null,
    sourceManifestUrl: item.sourceManifestUrl ?? null,
    effectiveManifestUrl: item.effectiveManifestUrl ?? null,
    transcriptionProvider: item.transcriptionProvider ?? null,
    transcriptionModel: item.transcriptionModel ?? null,
  };
}

function addOffset(windowStartSeconds, relativeSeconds) {
  const base = numberOrNull(windowStartSeconds);
  const relative = numberOrNull(relativeSeconds);
  if (base == null || relative == null) return null;
  return Number((base + relative).toFixed(3));
}

function numberOrNull(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

async function writeJsonl(path, records) {
  await writeFile(path, records.length > 0 ? records.map((entry) => JSON.stringify(entry)).join("\n") + "\n" : "");
}

async function findDialogueAudio(dir) {
  const results = [];
  await walk(dir, results);
  return results.filter((path) => path.endsWith("/dialogue.m4a") || path.endsWith("\\dialogue.m4a"));
}

async function walk(dir, results) {
  for (const entry of await readdir(dir)) {
    const path = join(dir, entry);
    const info = await stat(path);
    if (info.isDirectory()) {
      await walk(path, results);
    } else {
      results.push(path);
    }
  }
}

function sanitize(value) {
  return value.replace(/[^a-z0-9._-]+/gi, "_").slice(0, 80);
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`${command} timeout`));
    }, options.timeoutMs ?? 60000);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(stderr.trim() || `${command} exit ${code}`));
      }
    });
  });
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
