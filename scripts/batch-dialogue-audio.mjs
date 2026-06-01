#!/usr/bin/env node

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node:child_process";

function usage() {
  console.log(`Usage:
  npm run batch:dialogue-audio -- --manifest <manifest.jsonl> [options]
  npm run batch:dialogue-audio -- --input <urls.txt|urls.jsonl> [options]

Options:
  --manifest <file>       Read collect:site manifest.jsonl and extract mediaUrls.
  --input <file>          Read plain URLs or JSONL records with url/mediaUrl/m3u8Url.
  --out <dir>             Output directory. Default: evidence/batch-audio-<timestamp>
  --proxy <url>           Proxy URL passed to extract:dialogue-audio.
  --limit <n>             Maximum media URLs to process.
  --start-seconds <n>     Start offset passed through.
  --max-seconds <n>       Maximum duration passed through.
  --all-windows           Extract each video as multiple windows.
  --window-seconds <n>    Window size passed through. Default: 600
  --keep-segments         Retain TS fragments.

Examples:
  npm run batch:dialogue-audio -- \\
    --manifest evidence/site-run/manifest.jsonl \\
    --proxy http://127.0.0.1:7897 \\
    --limit 10 \\
    --all-windows \\
    --window-seconds 600
`);
}

function parseArgs(argv) {
  const args = {
    manifest: null,
    input: null,
    out: null,
    proxy: null,
    limit: null,
    startSeconds: null,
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
    if (item === "--manifest") {
      args.manifest = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--input") {
      args.input = argv[index + 1];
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
    if (item === "--limit") {
      args.limit = Number(argv[index + 1]);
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

  if (!args.manifest && !args.input) {
    throw new Error("Provide --manifest or --input");
  }
  if (args.manifest && args.input) {
    throw new Error("Use only one of --manifest or --input");
  }
  if (args.limit != null && (!Number.isInteger(args.limit) || args.limit < 1)) {
    throw new Error("--limit must be a positive integer");
  }

  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = args.out ?? join("evidence", `batch-audio-${timestamp}`);
  await mkdir(outDir, { recursive: true });

  const items = args.manifest
    ? await readCollectManifest(args.manifest)
    : await readInput(args.input);
  const selected = dedupeByUrl(items).slice(0, args.limit ?? items.length);
  const batchRecords = [];

  for (let index = 0; index < selected.length; index += 1) {
    const item = selected[index];
    const itemDir = join(outDir, `${String(index).padStart(4, "0")}-${safeId(item.id ?? item.url)}`);
    const extractArgs = [
      "scripts/extract-dialogue-audio.mjs",
      "--url",
      item.url,
      "--out",
      itemDir,
      "--window-seconds",
      String(args.windowSeconds),
    ];

    if (args.proxy) extractArgs.push("--proxy", args.proxy);
    if (args.startSeconds != null) extractArgs.push("--start-seconds", String(args.startSeconds));
    if (args.maxSeconds != null) extractArgs.push("--max-seconds", String(args.maxSeconds));
    if (args.allWindows) extractArgs.push("--all-windows");
    if (args.keepSegments) extractArgs.push("--keep-segments");

    const record = {
      index,
      url: item.url,
      pageUrl: item.pageUrl ?? null,
      title: item.title ?? null,
      outputDir: itemDir,
      startedAt: new Date().toISOString(),
    };

    try {
      const result = await run(process.execPath, extractArgs, { timeoutMs: 24 * 60 * 60 * 1000 });
      record.status = "completed";
      record.stdout = result.stdout.trim();
    } catch (error) {
      record.status = "failed";
      record.error = error.message;
    }

    record.finishedAt = new Date().toISOString();
    batchRecords.push(record);
    await writeFile(join(outDir, "batch.jsonl"), batchRecords.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  }

  const summary = {
    source: args.manifest ?? args.input,
    outputDir: outDir,
    itemsFound: items.length,
    itemsProcessed: selected.length,
    completed: batchRecords.filter((item) => item.status === "completed").length,
    failed: batchRecords.filter((item) => item.status === "failed").length,
    createdAt: new Date().toISOString(),
  };
  await writeFile(join(outDir, "summary.json"), JSON.stringify(summary, null, 2));
  console.log(`Output: ${outDir}`);
  console.log(`Processed: ${summary.itemsProcessed}`);
  console.log(`Completed: ${summary.completed}`);
  console.log(`Failed: ${summary.failed}`);
}

async function readCollectManifest(path) {
  const text = await readFile(path, "utf8");
  const items = [];

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const record = JSON.parse(line);
    if (record.type !== "page") continue;
    for (const mediaUrl of record.mediaUrls ?? []) {
      if (!/\.m3u8(?:$|\?)/i.test(mediaUrl)) continue;
      items.push({
        id: hashShort(mediaUrl),
        url: mediaUrl,
        pageUrl: record.url,
        title: record.pageTitle ?? null,
      });
    }
  }

  return items;
}

async function readInput(path) {
  const text = await readFile(path, "utf8");
  const items = [];

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("{")) {
      const record = JSON.parse(trimmed);
      const url = record.url ?? record.mediaUrl ?? record.m3u8Url;
      if (!url) continue;
      items.push({
        id: record.id ?? hashShort(url),
        url,
        pageUrl: record.pageUrl ?? null,
        title: record.title ?? null,
      });
      continue;
    }
    items.push({
      id: hashShort(trimmed),
      url: trimmed,
    });
  }

  return items;
}

function dedupeByUrl(items) {
  const seen = new Set();
  const deduped = [];
  for (const item of items) {
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    deduped.push(item);
  }
  return deduped;
}

function safeId(value) {
  return hashShort(value);
}

function hashShort(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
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
