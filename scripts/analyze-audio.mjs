#!/usr/bin/env node

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";

const DEFAULT_PRECHECK_MODEL = "gpt-4o-mini-transcribe";
const VAD_MODE = 1;
const FRAME_MS = 30;
const SAMPLE_SECONDS = 30;
const NO_SPEECH_SECONDS = 2;
const NO_SPEECH_RATIO = 0.003;

function usage() {
  console.log(`Usage:
  npm run analyze:audio -- --audio <dialogue.m4a> [options]

Options:
  --audio <file>             Audio file to analyze.
  --out <dir>                Output directory. Default: the audio file directory.
  --strategy <name>          Analysis strategy. Only high-recall is supported.
  --language <code>          Optional language hint for precheck, e.g. zh.
  --precheck-provider <name> openai, local-faster-whisper, or none. Default: openai
  --precheck-model <name>    Default: ${DEFAULT_PRECHECK_MODEL} for openai, large-v3-turbo for local.
  --skip-precheck            Do not call the precheck model; VAD-positive windows are marked transcribe.
  --device <name>            Local faster-whisper precheck device. Default: cuda
  --compute-type <t>         Local faster-whisper compute type. Default: float16
  --beam-size <n>            Local faster-whisper beam size. Default: 1
  --batch-size <n>           Local faster-whisper batch size. Default: 8
  --python <path>            Python executable for local faster-whisper. Default: python3

Environment:
  OPENAI_API_KEY must be set only when a VAD-positive window uses --precheck-provider openai.
  Python must provide the webrtcvad module. Install with: python3 -m pip install webrtcvad-wheels

Example:
  OPENAI_API_KEY=... npm run analyze:audio -- \\
    --audio evidence/audio-run/windows/window-0000/dialogue.m4a \\
    --strategy high-recall \\
    --language zh
`);
}

function parseArgs(argv) {
  const args = {
    audio: null,
    out: null,
    strategy: "high-recall",
    language: null,
    precheckProvider: "openai",
    precheckModel: DEFAULT_PRECHECK_MODEL,
    precheckModelProvided: false,
    skipPrecheck: false,
    device: "cuda",
    computeType: "float16",
    beamSize: 1,
    batchSize: 8,
    python: process.env.PYTHON ?? "python3",
  };

  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === "--help" || item === "-h") {
      usage();
      process.exit(0);
    }
    if (item === "--audio") {
      args.audio = argv[index + 1];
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
    throw new Error(`Unknown argument: ${item}`);
  }

  if (!args.audio) throw new Error("Provide --audio");
  if (args.strategy !== "high-recall") {
    throw new Error("Only --strategy high-recall is supported");
  }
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
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const audioPath = resolve(args.audio);
  const outDir = resolve(args.out ?? dirname(audioPath));
  const wavPath = join(outDir, "analysis.wav");
  const speechSamplePath = join(outDir, "speech-sample.wav");
  const precheckTranscriptPath = join(outDir, "precheck-transcript.json");
  const analysisPath = join(outDir, "analysis.json");

  await mkdir(outDir, { recursive: true });
  await run("ffmpeg", [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    audioPath,
    "-vn",
    "-ac",
    "1",
    "-ar",
    "16000",
    "-acodec",
    "pcm_s16le",
    wavPath,
  ], { timeoutMs: 10 * 60 * 1000 });

  const vad = await runJson(process.env.PYTHON ?? "python3", [
    "scripts/vad-webrtc.py",
    "--audio",
    wavPath,
    "--sample-out",
    speechSamplePath,
    "--mode",
    String(VAD_MODE),
    "--frame-ms",
    String(FRAME_MS),
    "--sample-seconds",
    String(SAMPLE_SECONDS),
  ], { timeoutMs: 10 * 60 * 1000 });

  const audioBuffer = await readFile(audioPath);
  const context = await readExtractionContext(audioPath);
  const analysis = {
    analysisPath,
    audioPath,
    audioSha256: sha256(audioBuffer),
    durationSeconds: roundSeconds(vad.durationSeconds),
    voicedSeconds: roundSeconds(vad.voicedSeconds),
    speechRatio: Number(vad.speechRatio.toFixed(6)),
    speechSamplePath,
    precheckTranscriptPath: null,
    decision: null,
    reason: null,
    strategy: args.strategy,
    wavPath,
    vadMode: VAD_MODE,
    frameMs: FRAME_MS,
    sampleSeconds: SAMPLE_SECONDS,
    totalFrames: vad.totalFrames,
    voicedFrames: vad.voicedFrames,
    model: {
      precheck: args.precheckProvider === "none" ? null : args.precheckModel,
      precheckProvider: args.precheckProvider,
      fullTranscribe: "whisper-1",
    },
    windowIndex: context.windowIndex,
    windowStartSeconds: context.windowStartSeconds,
    windowEndSeconds: context.windowEndSeconds,
    sourceManifestUrl: context.sourceManifestUrl,
    effectiveManifestUrl: context.effectiveManifestUrl,
    createdAt: new Date().toISOString(),
  };

  if (analysis.voicedSeconds < NO_SPEECH_SECONDS && analysis.speechRatio < NO_SPEECH_RATIO) {
    analysis.decision = "skip";
    analysis.reason = "no_speech";
  } else if (args.precheckProvider === "none") {
    analysis.decision = "transcribe";
    analysis.reason = "precheck_skipped";
  } else {
    if (args.precheckProvider === "openai" && !process.env.OPENAI_API_KEY) {
      throw new Error("OPENAI_API_KEY is required for VAD-positive language precheck");
    }

    const precheck = await transcribePrecheck({
      audioPath: speechSamplePath,
      provider: args.precheckProvider,
      model: args.precheckModel,
      language: args.language,
      transcriptPath: precheckTranscriptPath,
      device: args.device,
      computeType: args.computeType,
      beamSize: args.beamSize,
      batchSize: args.batchSize,
      python: args.python,
    });
    const languageSignal = measureLanguageSignal(precheck.text);
    analysis.precheckTranscriptPath = precheckTranscriptPath;
    analysis.precheckTextSha256 = sha256(Buffer.from(precheck.text));
    analysis.effectiveCjkChars = languageSignal.cjkChars;
    analysis.effectiveEnglishWords = languageSignal.englishWords;

    if (languageSignal.cjkChars < 2 && languageSignal.englishWords < 2) {
      analysis.decision = "skip";
      analysis.reason = "non_linguistic_vocal";
    } else {
      analysis.decision = "transcribe";
      analysis.reason = "precheck_has_language";
    }
  }

  await writeFile(analysisPath, JSON.stringify(analysis, null, 2));
  console.log(`Analysis: ${analysisPath}`);
  console.log(`Decision: ${analysis.decision}:${analysis.reason}`);
  console.log(`Voiced: ${analysis.voicedSeconds.toFixed(3)}s (${analysis.speechRatio})`);
}

async function transcribePrecheck(options) {
  if (options.provider === "local-faster-whisper") {
    return transcribePrecheckLocal(options);
  }
  return transcribePrecheckOpenAi(options);
}

async function transcribePrecheckOpenAi({ audioPath, model, language, transcriptPath }) {
  const formArgs = [
    "--request",
    "POST",
    "--url",
    "https://api.openai.com/v1/audio/transcriptions",
    "--header",
    `Authorization: Bearer ${process.env.OPENAI_API_KEY}`,
    "--header",
    "Content-Type: multipart/form-data",
    "--form",
    `file=@${audioPath}`,
    "--form",
    `model=${model}`,
    "--form",
    "response_format=json",
  ];
  if (language) formArgs.push("--form", `language=${language}`);

  const result = await run("curl", formArgs, { timeoutMs: 3 * 60 * 1000 });
  const raw = result.stdout;
  await writeFile(transcriptPath, raw);
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { raw, text: raw.trim() };
  }

  if (parsed.error) {
    throw new Error(`Precheck transcription failed: ${parsed.error.message ?? JSON.stringify(parsed.error)}`);
  }

  return {
    raw,
    text: String(parsed.text ?? parsed.transcript ?? ""),
  };
}

async function transcribePrecheckLocal({
  audioPath,
  model,
  language,
  transcriptPath,
  device,
  computeType,
  beamSize,
  batchSize,
  python,
}) {
  const runArgs = [
    "scripts/faster-whisper-transcribe.py",
    "--audio",
    audioPath,
    "--out-json",
    transcriptPath,
    "--model",
    model,
    "--device",
    device,
    "--compute-type",
    computeType,
    "--beam-size",
    String(beamSize),
    "--batch-size",
    String(batchSize),
  ];
  if (language) runArgs.push("--language", language);
  await run(python, runArgs, { timeoutMs: 10 * 60 * 1000 });
  const raw = await readFile(transcriptPath, "utf8");
  const parsed = JSON.parse(raw);
  return {
    raw,
    text: String(parsed.text ?? ""),
  };
}

function measureLanguageSignal(text) {
  const lowered = String(text ?? "").toLowerCase();
  const withoutLatinFillers = lowered.replace(
    /\b(?:ah+|uh+|um+|umm+|mm+|mmm+|hmm+|oh+|ooh+|ha+|haha+|moan|groan)\b/g,
    " ",
  );
  const withoutCjkFillers = withoutLatinFillers.replace(/[啊呀嗯唔哦噢喔呃额哎诶哈哼啦嘛吧呢呜唉]/g, "");
  const cjkChars = withoutCjkFillers.match(/\p{Script=Han}/gu)?.length ?? 0;
  const englishWords = withoutCjkFillers.match(/\b[a-z]{2,}\b/g)?.length ?? 0;
  return { cjkChars, englishWords };
}

async function readExtractionContext(audioPath) {
  const context = {
    windowIndex: null,
    windowStartSeconds: null,
    windowEndSeconds: null,
    sourceManifestUrl: null,
    effectiveManifestUrl: null,
  };

  const localSummary = await readJsonIfExists(join(dirname(audioPath), "summary.json"));
  const windowSummary = findWindowSummary(localSummary, audioPath) ?? localSummary;
  if (windowSummary) {
    context.windowIndex = windowSummary.windowIndex ?? null;
    context.windowStartSeconds = numberOrNull(windowSummary.windowStartSeconds);
    context.windowEndSeconds = numberOrNull(windowSummary.windowEndSeconds);
  }

  for (const candidateDir of ancestorDirs(dirname(audioPath), 4)) {
    const summary = await readJsonIfExists(join(candidateDir, "summary.json"));
    if (!summary) continue;
    if (summary.sourceManifestUrl || summary.effectiveManifestUrl) {
      context.sourceManifestUrl = summary.sourceManifestUrl ?? context.sourceManifestUrl;
      context.effectiveManifestUrl = summary.effectiveManifestUrl ?? context.effectiveManifestUrl;
      const rootWindow = findWindowSummary(summary, audioPath);
      if (rootWindow) {
        context.windowIndex = rootWindow.windowIndex ?? context.windowIndex;
        context.windowStartSeconds = numberOrNull(rootWindow.windowStartSeconds) ?? context.windowStartSeconds;
        context.windowEndSeconds = numberOrNull(rootWindow.windowEndSeconds) ?? context.windowEndSeconds;
      }
      break;
    }
  }

  return context;
}

function findWindowSummary(summary, audioPath) {
  if (!summary?.windows) return null;
  return summary.windows.find((item) => {
    if (!item?.audioPath) return false;
    return resolve(item.audioPath) === audioPath || item.audioPath.endsWith(audioPath.split(/[\\/]/).slice(-3).join("/"));
  }) ?? null;
}

function ancestorDirs(startDir, depth) {
  const dirs = [];
  let current = startDir;
  for (let index = 0; index < depth; index += 1) {
    dirs.push(current);
    const next = dirname(current);
    if (next === current) break;
    current = next;
  }
  return dirs;
}

async function readJsonIfExists(path) {
  if (!existsSync(path)) return null;
  return JSON.parse(await readFile(path, "utf8"));
}

function numberOrNull(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function runJson(command, args, options = {}) {
  return run(command, args, options).then((result) => JSON.parse(result.stdout));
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

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function roundSeconds(value) {
  return Number(Number(value).toFixed(3));
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
