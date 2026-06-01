#!/usr/bin/env node

import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { spawn } from "node:child_process";

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0 Safari/537.36";

function usage() {
  console.log(`Usage:
  npm run extract:dialogue-audio -- --url <m3u8-url> [options]
  npm run extract:dialogue-audio -- --manifest-file <file> --base-url <m3u8-url> [options]

Options:
  --url <url>             HLS manifest URL.
  --manifest-file <file>  Use an already saved manifest.
  --base-url <url>        Base URL for relative segment paths when using --manifest-file.
  --out <dir>             Output directory. Default: evidence/audio-<timestamp>
  --proxy <url>           Proxy URL passed directly to curl, e.g. http://127.0.0.1:7897.
  --start-seconds <n>     Start offset in seconds. Default: 0
  --max-seconds <n>       Maximum HLS duration to extract. Default: 180, or full video with --all-windows.
  --all-windows           Extract the selected range as multiple windows.
  --window-seconds <n>    Window size when --all-windows is set. Default: 600
  --keep-segments         Keep downloaded TS segments after extracting audio.

Example:
  npm run extract:dialogue-audio -- \\
    --url https://cdn.example/hls/123/index.m3u8 \\
    --proxy http://127.0.0.1:7897 \\
    --max-seconds 180

  npm run extract:dialogue-audio -- \\
    --url https://cdn.example/hls/123/index.m3u8 \\
    --proxy http://127.0.0.1:7897 \\
    --all-windows \\
    --window-seconds 600
`);
}

function parseArgs(argv) {
  const args = {
    url: null,
    manifestFile: null,
    baseUrl: null,
    out: null,
    proxy: null,
    startSeconds: 0,
    maxSeconds: null,
    allWindows: false,
    windowSeconds: 600,
    keepSegments: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === "--help" || item === "-h") {
      usage();
      process.exit(0);
    }
    if (item === "--url") {
      args.url = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--manifest-file") {
      args.manifestFile = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--base-url") {
      args.baseUrl = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--out") {
      args.out = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--proxy") {
      args.proxy = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--start-seconds") {
      args.startSeconds = Number(argv[index + 1]);
      index += 1;
      continue;
    }
    if (item === "--max-seconds") {
      args.maxSeconds = Number(argv[index + 1]);
      index += 1;
      continue;
    }
    if (item === "--all-windows") {
      args.allWindows = true;
      continue;
    }
    if (item === "--window-seconds") {
      args.windowSeconds = Number(argv[index + 1]);
      index += 1;
      continue;
    }
    if (item === "--keep-segments") {
      args.keepSegments = true;
      continue;
    }
    throw new Error(`Unknown argument: ${item}`);
  }

  if (!args.url && !args.manifestFile) {
    throw new Error("Provide --url or --manifest-file");
  }
  if (args.manifestFile && !args.baseUrl) {
    throw new Error("Provide --base-url when using --manifest-file");
  }
  if (!Number.isFinite(args.startSeconds) || args.startSeconds < 0) {
    throw new Error("--start-seconds must be a non-negative number");
  }
  if (args.maxSeconds != null && (!Number.isFinite(args.maxSeconds) || args.maxSeconds <= 0)) {
    throw new Error("--max-seconds must be a positive number");
  }
  if (!Number.isFinite(args.windowSeconds) || args.windowSeconds <= 0) {
    throw new Error("--window-seconds must be a positive number");
  }

  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = args.out ?? join("evidence", `audio-${timestamp}`);
  const manifestPath = join(outDir, "source.m3u8");

  await mkdir(outDir, { recursive: true });

  const sourceUrl = args.url ?? args.baseUrl;
  const manifestText = args.manifestFile
    ? await readFile(args.manifestFile, "utf8")
    : await fetchText(sourceUrl, args.proxy);

  await writeFile(manifestPath, manifestText);

  const variantUrl = findFirstVariantUrl(manifestText, sourceUrl);
  if (variantUrl && !args.manifestFile) {
    const variantText = await fetchText(variantUrl, args.proxy);
    await writeFile(manifestPath, variantText);
    args.url = variantUrl;
  }

  const effectiveBaseUrl = variantUrl ?? sourceUrl;
  const effectiveManifestText = variantUrl && !args.manifestFile
    ? await readFile(manifestPath, "utf8")
    : manifestText;

  if (/#EXT-X-KEY:(?!.*METHOD=NONE)/i.test(effectiveManifestText)) {
    throw new Error("Encrypted HLS playlists are not supported by this evidence extractor");
  }

  const segments = parseSegments(effectiveManifestText, effectiveBaseUrl);
  if (segments.length === 0) {
    throw new Error("No HLS segments found in manifest");
  }

  const selectedRangeSeconds = args.maxSeconds ?? (args.allWindows ? totalDuration(segments) - args.startSeconds : 180);
  const windows = args.allWindows
    ? buildWindows(segments, args.startSeconds, selectedRangeSeconds, args.windowSeconds)
    : [
        {
          index: 0,
          startSeconds: args.startSeconds,
          endSeconds: args.startSeconds + selectedRangeSeconds,
          segments: selectSegmentsInRange(segments, args.startSeconds, args.startSeconds + selectedRangeSeconds),
        },
      ];

  const windowSummaries = [];
  for (const window of windows) {
    if (window.segments.length === 0) continue;
    const windowOutDir = args.allWindows ? join(outDir, "windows", `window-${String(window.index).padStart(4, "0")}`) : outDir;
    windowSummaries.push(await extractWindow(window, windowOutDir, args));
  }

  if (windowSummaries.length === 0) {
    throw new Error("No HLS segments selected for the requested time range");
  }

  const summary = {
    sourceManifestUrl: sourceUrl,
    effectiveManifestUrl: effectiveBaseUrl,
    manifestPath,
    manifestSha256: sha256(await readFile(manifestPath)),
    mode: args.allWindows ? "windows" : "single",
    startSeconds: args.startSeconds,
    requestedMaxSeconds: args.maxSeconds,
    windowSeconds: args.allWindows ? args.windowSeconds : null,
    totalManifestDurationSeconds: totalDuration(segments),
    windows: windowSummaries,
    selectedSegments: windowSummaries.reduce((sum, item) => sum + item.selectedSegments, 0),
    selectedDurationSeconds: windowSummaries.reduce((sum, item) => sum + item.selectedDurationSeconds, 0),
    keptSegments: args.keepSegments,
    createdAt: new Date().toISOString(),
  };

  await writeFile(join(outDir, "summary.json"), JSON.stringify(summary, null, 2));

  console.log(`Output: ${outDir}`);
  for (const window of windowSummaries) {
    console.log(`Audio: ${window.audioPath}`);
    console.log(`Audio SHA-256: ${window.audioSha256}`);
  }
  console.log(`Selected duration: ${summary.selectedDurationSeconds.toFixed(3)}s`);
}

async function fetchText(url, proxy) {
  const output = await run("curl", curlArgs(url, proxy), { timeoutMs: 45000 });
  return output.stdout;
}

async function fetchToFile(url, outputPath, headerPath, proxy) {
  await mkdir(dirname(outputPath), { recursive: true });
  await mkdir(dirname(headerPath), { recursive: true });
  const args = [
    ...curlArgs(url, proxy),
    "-D",
    headerPath,
    "-o",
    outputPath,
  ];
  await run("curl", args, { timeoutMs: 60000 });
}

function curlArgs(url, proxy) {
  const args = [
    "-sS",
    "-L",
    "--compressed",
    "--connect-timeout",
    "12",
    "--max-time",
    "45",
    "-A",
    DEFAULT_USER_AGENT,
  ];
  if (proxy) {
    args.push("--proxy", proxy);
  }
  args.push(url);
  return args;
}

function findFirstVariantUrl(manifestText, baseUrl) {
  const lines = manifestText.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].startsWith("#EXT-X-STREAM-INF")) continue;
    const nextUri = findNextUri(lines, index + 1);
    return nextUri ? new URL(nextUri, baseUrl).href : null;
  }
  return null;
}

async function extractWindow(window, outDir, args) {
  const headersDir = join(outDir, "headers");
  const segmentsDir = join(outDir, args.keepSegments ? "segments" : ".segments-tmp");
  const localPlaylistPath = join(outDir, "selected-local.m3u8");
  const audioPath = join(outDir, "dialogue.m4a");
  const segmentListPath = join(outDir, "selected-segments.jsonl");

  await mkdir(headersDir, { recursive: true });
  await mkdir(segmentsDir, { recursive: true });

  const records = [];
  const segmentListStream = createWriteStream(segmentListPath, { flags: "w" });

  for (let index = 0; index < window.segments.length; index += 1) {
    const item = window.segments[index];
    const segmentPath = join(segmentsDir, `${String(index).padStart(5, "0")}-${basename(new URL(item.url).pathname)}`);
    const headerPath = join(headersDir, `segment-${String(index).padStart(5, "0")}.headers.txt`);
    await fetchToFile(item.url, segmentPath, headerPath, args.proxy);
    const segmentBuffer = await readFile(segmentPath);
    const record = {
      index,
      manifestIndex: item.index,
      url: item.url,
      startSeconds: item.startSeconds,
      durationSeconds: item.durationSeconds,
      path: args.keepSegments ? segmentPath : null,
      headerPath,
      sizeBytes: segmentBuffer.byteLength,
      sha256: sha256(segmentBuffer),
    };
    records.push(record);
    segmentListStream.write(`${JSON.stringify(record)}\n`);
  }
  segmentListStream.end();

  await writeLocalPlaylist(localPlaylistPath, window.segments, segmentsDir);
  await runFfmpeg(localPlaylistPath, audioPath);

  const audioBuffer = await readFile(audioPath);
  const summary = {
    windowIndex: window.index,
    windowStartSeconds: window.startSeconds,
    windowEndSeconds: window.endSeconds,
    localPlaylistPath,
    segmentListPath,
    audioPath,
    audioSha256: sha256(audioBuffer),
    audioSizeBytes: audioBuffer.byteLength,
    selectedSegments: records.length,
    selectedDurationSeconds: records.reduce((sum, item) => sum + item.durationSeconds, 0),
  };

  await writeFile(join(outDir, "summary.json"), JSON.stringify(summary, null, 2));

  if (!args.keepSegments) {
    await rm(segmentsDir, { recursive: true, force: true });
  }

  return summary;
}

function parseSegments(manifestText, baseUrl) {
  const lines = manifestText.split(/\r?\n/);
  const segments = [];
  let pendingDuration = null;
  let startSeconds = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#EXTINF:")) {
      pendingDuration = Number(line.slice("#EXTINF:".length).split(",")[0]);
      continue;
    }
    if (line.startsWith("#")) continue;
    if (pendingDuration == null) continue;

    const durationSeconds = pendingDuration;
    segments.push({
      index: segments.length,
      url: new URL(line, baseUrl).href,
      startSeconds,
      durationSeconds,
    });
    startSeconds += durationSeconds;
    pendingDuration = null;
  }

  return segments;
}

function selectSegmentsInRange(segments, startSeconds, endSeconds) {
  return segments.filter((segment) => {
    const segmentEnd = segment.startSeconds + segment.durationSeconds;
    return segmentEnd > startSeconds && segment.startSeconds < endSeconds;
  });
}

function buildWindows(segments, startSeconds, maxSeconds, windowSeconds) {
  const endSeconds = Math.min(totalDuration(segments), startSeconds + maxSeconds);
  const windows = [];
  let cursor = startSeconds;

  while (cursor < endSeconds) {
    const windowEnd = Math.min(cursor + windowSeconds, endSeconds);
    windows.push({
      index: windows.length,
      startSeconds: cursor,
      endSeconds: windowEnd,
      segments: selectSegmentsStartingInRange(segments, cursor, windowEnd),
    });
    cursor = windowEnd;
  }

  return windows;
}

function selectSegmentsStartingInRange(segments, startSeconds, endSeconds) {
  return segments.filter((segment) => segment.startSeconds >= startSeconds && segment.startSeconds < endSeconds);
}

function totalDuration(segments) {
  if (segments.length === 0) return 0;
  const last = segments[segments.length - 1];
  return last.startSeconds + last.durationSeconds;
}

function findNextUri(lines, startIndex) {
  for (let index = startIndex; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line && !line.startsWith("#")) return line;
  }
  return null;
}

async function writeLocalPlaylist(localPlaylistPath, selected, segmentsDir) {
  const targetDuration = Math.ceil(Math.max(...selected.map((item) => item.durationSeconds)));
  const lines = ["#EXTM3U", "#EXT-X-VERSION:3", `#EXT-X-TARGETDURATION:${targetDuration}`, "#EXT-X-MEDIA-SEQUENCE:0"];

  for (let index = 0; index < selected.length; index += 1) {
    const localPath = join(segmentsDir, `${String(index).padStart(5, "0")}-${basename(new URL(selected[index].url).pathname)}`);
    lines.push(`#EXTINF:${selected[index].durationSeconds.toFixed(6)},`);
    lines.push(localPath);
  }

  lines.push("#EXT-X-ENDLIST", "");
  await writeFile(localPlaylistPath, lines.join("\n"));
}

async function runFfmpeg(localPlaylistPath, audioPath) {
  await run(
    "ffmpeg",
    [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-allowed_extensions",
      "ALL",
      "-i",
      localPlaylistPath,
      "-vn",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "aac",
      "-b:a",
      "48k",
      audioPath,
    ],
    { timeoutMs: 120000 },
  );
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
