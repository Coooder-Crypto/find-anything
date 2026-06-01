#!/usr/bin/env node

import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";

function usage() {
  console.log(`Usage:
  npm run batch:analyze-audio -- --batch-dir <dir> [options]

Options:
  --batch-dir <dir>        Directory containing dialogue.m4a files from batch extraction.
  --out <file>             Analysis manifest. Default: <batch-dir>/audio-analysis.jsonl
  --strategy <name>        Analysis strategy. Only high-recall is supported.
  --language <code>        Optional language hint for precheck, e.g. zh.
  --precheck-provider <n>  openai, local-faster-whisper, or none. Default: openai
  --precheck-model <name>  Default: gpt-4o-mini-transcribe for openai, large-v3-turbo for local.
  --skip-precheck          Do not call the precheck model; VAD-positive windows are marked transcribe.
  --device <name>          Local faster-whisper precheck device. Default: cuda
  --compute-type <t>       Local faster-whisper compute type. Default: float16
  --beam-size <n>          Local faster-whisper beam size. Default: 1
  --batch-size <n>         Local faster-whisper batch size. Default: 8
  --python <path>          Python executable for local faster-whisper. Default: python3
  --limit <n>              Maximum audio windows to analyze.

Example:
  OPENAI_API_KEY=... npm run batch:analyze-audio -- \\
    --batch-dir evidence/batch-audio-run \\
    --strategy high-recall \\
    --language zh
`);
}

function parseArgs(argv) {
  const args = {
    batchDir: null,
    out: null,
    strategy: "high-recall",
    language: null,
    precheckProvider: "openai",
    precheckModel: "gpt-4o-mini-transcribe",
    precheckModelProvided: false,
    skipPrecheck: false,
    device: "cuda",
    computeType: "float16",
    beamSize: 1,
    batchSize: 8,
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
    if (item === "--out") {
      args.out = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--strategy") {
      args.strategy = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--language") {
      args.language = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--precheck-provider") {
      args.precheckProvider = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--precheck-model") {
      args.precheckModel = argv[index + 1];
      args.precheckModelProvided = true;
      index += 1;
      continue;
    }
    if (item === "--skip-precheck") {
      args.skipPrecheck = true;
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

  if (!args.batchDir) throw new Error("Provide --batch-dir");
  if (args.strategy !== "high-recall") throw new Error("Only --strategy high-recall is supported");
  if (args.skipPrecheck) args.precheckProvider = "none";
  if (!["openai", "local-faster-whisper", "none"].includes(args.precheckProvider)) {
    throw new Error("--precheck-provider must be openai, local-faster-whisper, or none");
  }
  if (args.precheckProvider === "local-faster-whisper" && !args.precheckModelProvided) {
    args.precheckModel = "large-v3-turbo";
  }
  if (!Number.isInteger(args.beamSize) || args.beamSize < 1) {
    throw new Error("--beam-size must be a positive integer");
  }
  if (!Number.isInteger(args.batchSize) || args.batchSize < 1) {
    throw new Error("--batch-size must be a positive integer");
  }
  if (args.limit != null && (!Number.isInteger(args.limit) || args.limit < 1)) {
    throw new Error("--limit must be a positive integer");
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const batchDir = resolve(args.batchDir);
  const manifestPath = resolve(args.out ?? join(batchDir, "audio-analysis.jsonl"));
  const audioFiles = (await findDialogueAudio(batchDir)).sort();
  const selected = audioFiles.slice(0, args.limit ?? audioFiles.length);
  const batchRecords = await readBatchRecords(batchDir);
  const records = [];

  await mkdir(dirname(manifestPath), { recursive: true });
  await writeFile(manifestPath, "");

  for (let index = 0; index < selected.length; index += 1) {
    const audioPath = selected[index];
    const startedAt = new Date().toISOString();
    const runArgs = [
      "scripts/analyze-audio.mjs",
      "--audio",
      audioPath,
      "--strategy",
      args.strategy,
      "--precheck-provider",
      args.precheckProvider,
      "--precheck-model",
      args.precheckModel,
    ];
    if (args.language) runArgs.push("--language", args.language);
    if (args.precheckProvider === "local-faster-whisper") {
      runArgs.push("--device", args.device);
      runArgs.push("--compute-type", args.computeType);
      runArgs.push("--beam-size", String(args.beamSize));
      runArgs.push("--batch-size", String(args.batchSize));
      runArgs.push("--python", args.python);
    }

    try {
      await run(process.execPath, runArgs, { timeoutMs: 15 * 60 * 1000 });
      const analysis = JSON.parse(await readFile(join(dirname(audioPath), "analysis.json"), "utf8"));
      records.push({
        batchAnalysisIndex: index,
        status: "completed",
        analysisPath: join(dirname(analysis.audioPath), "analysis.json"),
        ...enrichFromBatch(analysis, batchRecords),
        startedAt,
        finishedAt: new Date().toISOString(),
      });
    } catch (error) {
      records.push({
        batchAnalysisIndex: index,
        status: "failed",
        audioPath,
        decision: "error",
        reason: "analysis_failed",
        error: error.message,
        startedAt,
        finishedAt: new Date().toISOString(),
      });
    }

    await writeJsonl(manifestPath, records);
  }

  const summary = {
    batchDir,
    analysisManifest: manifestPath,
    audioFilesFound: audioFiles.length,
    audioFilesAnalyzed: selected.length,
    transcribe: records.filter((item) => item.decision === "transcribe").length,
    skipped: records.filter((item) => item.decision === "skip").length,
    failed: records.filter((item) => item.status === "failed").length,
    createdAt: new Date().toISOString(),
  };
  await writeFile(join(batchDir, "audio-analysis-summary.json"), JSON.stringify(summary, null, 2));

  console.log(`Manifest: ${manifestPath}`);
  console.log(`Analyzed: ${summary.audioFilesAnalyzed}`);
  console.log(`Transcribe: ${summary.transcribe}`);
  console.log(`Skipped: ${summary.skipped}`);
  console.log(`Failed: ${summary.failed}`);
}

async function findDialogueAudio(dir) {
  const results = [];
  await walk(dir, results);
  return results.filter((path) => basename(path) === "dialogue.m4a");
}

async function walk(dir, results) {
  for (const entry of await readdir(dir)) {
    const path = join(dir, entry);
    const info = await stat(path);
    if (info.isDirectory()) {
      await walk(path, results);
    } else {
      results.push(resolve(path));
    }
  }
}

async function readBatchRecords(batchDir) {
  const path = join(batchDir, "batch.jsonl");
  try {
    const text = await readFile(path, "utf8");
    return text
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((record) => record.outputDir);
  } catch {
    return [];
  }
}

function enrichFromBatch(analysis, batchRecords) {
  const match = batchRecords.find((record) => {
    const outputDir = resolve(record.outputDir);
    return analysis.audioPath === outputDir || analysis.audioPath.startsWith(`${outputDir}/`);
  });
  if (!match) return analysis;
  return {
    ...analysis,
    batchItemIndex: match.index ?? null,
    sourceMediaUrl: match.url ?? analysis.sourceManifestUrl ?? null,
    sourcePageUrl: match.pageUrl ?? null,
    sourceTitle: match.title ?? null,
  };
}

async function writeJsonl(path, records) {
  await writeFile(path, records.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}

function run(command, args, options = {}) {
  return new Promise((resolveRun, reject) => {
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
        resolveRun({ stdout, stderr });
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
