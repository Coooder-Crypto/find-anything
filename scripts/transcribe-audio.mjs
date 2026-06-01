#!/usr/bin/env node

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { spawn } from "node:child_process";

function usage() {
  console.log(`Usage:
  npm run transcribe:audio -- --audio <file> [options]

Options:
  --audio <file>       Audio file to transcribe.
  --out <dir>          Output directory. Default: evidence/transcript-<timestamp>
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

Environment:
  OPENAI_API_KEY must be set only for --provider openai.

Examples:
  OPENAI_API_KEY=... npm run transcribe:audio -- --audio evidence/audio-run/dialogue.m4a
  OPENAI_API_KEY=... npm run transcribe:audio -- --audio dialogue.m4a --language zh
  npm run transcribe:audio -- --provider local-faster-whisper --audio dialogue.m4a --language zh
`);
}

function parseArgs(argv) {
  const args = {
    audio: null,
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
    throw new Error(`Unknown argument: ${item}`);
  }

  if (!args.audio) throw new Error("Provide --audio");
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
  if (args.provider === "openai" && !process.env.OPENAI_API_KEY) {
    throw new Error("OPENAI_API_KEY is not set");
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = args.out ?? join("evidence", `transcript-${timestamp}`);
  await mkdir(outDir, { recursive: true });

  const rawJsonPath = join(outDir, `${basename(args.audio)}.transcript.json`);
  const summaryPath = join(outDir, "summary.json");
  const audioBuffer = await readFile(args.audio);

  if (args.provider === "openai") {
    await transcribeOpenAi(args, rawJsonPath);
  } else {
    await transcribeLocalFasterWhisper(args, rawJsonPath);
  }

  const transcriptBuffer = await readFile(rawJsonPath);
  const summary = {
    audioPath: args.audio,
    audioSha256: sha256(audioBuffer),
    audioSizeBytes: audioBuffer.byteLength,
    provider: args.provider,
    model: args.model,
    language: args.language,
    transcriptPath: rawJsonPath,
    transcriptSha256: sha256(transcriptBuffer),
    local: args.provider === "local-faster-whisper"
      ? {
          device: args.device,
          computeType: args.computeType,
          beamSize: args.beamSize,
          batchSize: args.batchSize,
          wordTimestamps: args.wordTimestamps,
          vadFilter: args.vadFilter,
        }
      : null,
    createdAt: new Date().toISOString(),
  };
  await writeFile(summaryPath, JSON.stringify(summary, null, 2));

  console.log(`Output: ${outDir}`);
  console.log(`Transcript: ${rawJsonPath}`);
  console.log(`Transcript SHA-256: ${summary.transcriptSha256}`);
}

async function transcribeOpenAi(args, rawJsonPath) {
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
    `file=@${args.audio}`,
    "--form",
    `model=${args.model}`,
  ];

  if (args.model === "whisper-1") {
    formArgs.push("--form", "response_format=verbose_json");
    formArgs.push("--form", "timestamp_granularities[]=segment");
  } else {
    formArgs.push("--form", "response_format=json");
  }
  if (args.language) {
    formArgs.push("--form", `language=${args.language}`);
  }

  const result = await run("curl", formArgs, { timeoutMs: 10 * 60 * 1000 });
  await writeFile(rawJsonPath, result.stdout);
}

async function transcribeLocalFasterWhisper(args, rawJsonPath) {
  const runArgs = [
    "scripts/faster-whisper-transcribe.py",
    "--audio",
    args.audio,
    "--out-json",
    rawJsonPath,
    "--model",
    args.model,
    "--device",
    args.device,
    "--compute-type",
    args.computeType,
    "--beam-size",
    String(args.beamSize),
    "--batch-size",
    String(args.batchSize),
  ];
  if (args.language) runArgs.push("--language", args.language);
  if (args.wordTimestamps) runArgs.push("--word-timestamps");
  if (args.vadFilter) runArgs.push("--vad-filter");

  await run(args.python, runArgs, { timeoutMs: 60 * 60 * 1000 });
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

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
