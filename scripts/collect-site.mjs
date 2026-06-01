#!/usr/bin/env node

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0 Safari/537.36";

function usage() {
  console.log(`Usage:
  npm run collect:site -- <start-url> [options]

Options:
  --out <dir>            Output directory. Default: evidence/<host>-<timestamp>
  --limit <n>            Maximum pages to fetch. Default: 20
  --depth <n>            Maximum crawl depth from start URL. Default: 2
  --delay-ms <n>         Delay between page fetches. Default: 1500
  --detail-regex <re>    Only enqueue same-origin links matching this regex.
  --include-regex <re>   Only enqueue same-origin URLs matching this regex.
  --proxy <url>          Proxy URL passed directly to curl, e.g. http://127.0.0.1:7897.
  --ignore-robots        Record robots.txt but do not block disallowed paths.
  --json                 Print the final summary as JSON.

Proxy:
  This script uses curl, so HTTPS_PROXY/HTTP_PROXY/ALL_PROXY env vars are honored.

Examples:
  npm run collect:site -- https://www.example.com/list-1.htm --limit 10
  npm run collect:site -- https://hsex.tv/list-1.htm --proxy http://127.0.0.1:7897 --limit 5
  HTTPS_PROXY=http://127.0.0.1:7890 npm run collect:site -- https://hsex.tv/list-1.htm --limit 5
`);
}

function parseArgs(argv) {
  const args = {
    startUrl: null,
    out: null,
    limit: 20,
    depth: 2,
    delayMs: 1500,
    detailRegex: null,
    includeRegex: null,
    proxy: null,
    respectRobots: true,
    json: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === "--help" || item === "-h") {
      usage();
      process.exit(0);
    }
    if (item === "--out") {
      args.out = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--limit") {
      args.limit = Number(argv[index + 1]);
      index += 1;
      continue;
    }
    if (item === "--depth") {
      args.depth = Number(argv[index + 1]);
      index += 1;
      continue;
    }
    if (item === "--delay-ms") {
      args.delayMs = Number(argv[index + 1]);
      index += 1;
      continue;
    }
    if (item === "--detail-regex") {
      args.detailRegex = new RegExp(argv[index + 1], "i");
      index += 1;
      continue;
    }
    if (item === "--include-regex") {
      args.includeRegex = new RegExp(argv[index + 1], "i");
      index += 1;
      continue;
    }
    if (item === "--proxy") {
      args.proxy = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--ignore-robots") {
      args.respectRobots = false;
      continue;
    }
    if (item === "--json") {
      args.json = true;
      continue;
    }
    if (!args.startUrl) {
      args.startUrl = item;
      continue;
    }
    throw new Error(`Unknown argument: ${item}`);
  }

  if (!args.startUrl) {
    usage();
    process.exit(1);
  }
  for (const [name, value] of [
    ["--limit", args.limit],
    ["--depth", args.depth],
    ["--delay-ms", args.delayMs],
  ]) {
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`${name} must be a non-negative integer`);
    }
  }

  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const start = new URL(args.startUrl);
  const host = start.host.replace(/[^a-z0-9.-]+/gi, "_");
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = args.out ?? join("evidence", `${host}-${timestamp}`);
  const pagesDir = join(outDir, "pages");
  const headersDir = join(outDir, "headers");
  const tmpDir = join(outDir, ".tmp");
  const manifestPath = join(outDir, "manifest.jsonl");

  await mkdir(pagesDir, { recursive: true });
  await mkdir(headersDir, { recursive: true });
  await mkdir(tmpDir, { recursive: true });

  const manifestStream = createWriteStream(manifestPath, { flags: "a" });
  const robots = await fetchRobots(start, outDir, args);
  const robotsRules = parseRobots(robots.text);

  const queue = [{ url: start.href, depth: 0, source: "start" }];
  const seen = new Set();
  const summary = {
    startUrl: start.href,
    outputDir: outDir,
    manifestPath,
    startedAt: new Date().toISOString(),
    pagesFetched: 0,
    pagesFailed: 0,
    mediaUrlsFound: 0,
    robots,
  };

  while (queue.length > 0 && summary.pagesFetched < args.limit) {
    const next = queue.shift();
    const normalized = normalizeCrawlUrl(next.url);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);

    const url = new URL(normalized);
    if (url.origin !== start.origin) continue;
    if (!shouldInclude(url.href, args)) continue;

    const disallowed = args.respectRobots && isDisallowed(url, robotsRules);
    if (disallowed) {
      writeJsonl(manifestStream, {
        type: "skipped",
        reason: "robots.txt disallow",
        url: url.href,
        source: next.source,
        depth: next.depth,
        capturedAt: new Date().toISOString(),
      });
      continue;
    }

    await sleep(args.delayMs);

    const pageId = String(summary.pagesFetched + summary.pagesFailed + 1).padStart(5, "0");
    const bodyPath = join(pagesDir, `${pageId}.html`);
    const headerPath = join(headersDir, `${pageId}.headers.txt`);

    try {
      const fetched = await fetchToFiles(url.href, bodyPath, headerPath, tmpDir, {
        proxy: args.proxy,
      });
      const html = await readFile(bodyPath, "utf8");
      const bodyHash = sha256(await readFile(bodyPath));
      const headerHash = sha256(await readFile(headerPath));
      const links = extractLinks(html, url.href);
      const mediaUrls = extractMediaUrls(html, url.href);
      const pageTitle = extractPageTitle(html);
      const videoEntries = extractVideoEntries(html, url.href);
      const enqueuedLinks = [];

      for (const link of links) {
        if (next.depth + 1 > args.depth) continue;
        const linkUrl = new URL(link);
        if (linkUrl.origin !== start.origin) continue;
        if (!shouldInclude(link, args)) continue;
        enqueuedLinks.push(link);
        queue.push({ url: link, depth: next.depth + 1, source: url.href });
      }

      summary.pagesFetched += 1;
      summary.mediaUrlsFound += mediaUrls.length;

      writeJsonl(manifestStream, {
        type: "page",
        url: url.href,
        source: next.source,
        depth: next.depth,
        status: fetched.status,
        finalUrl: fetched.finalUrl,
        contentType: fetched.contentType,
        bodyPath,
        headerPath,
        bodySha256: bodyHash,
        headerSha256: headerHash,
        pageTitle,
        videoEntries,
        linksFound: links.length,
        linksEnqueued: enqueuedLinks.length,
        mediaUrls,
        capturedAt: new Date().toISOString(),
      });
    } catch (error) {
      summary.pagesFailed += 1;
      writeJsonl(manifestStream, {
        type: "error",
        url: url.href,
        source: next.source,
        depth: next.depth,
        error: error.message,
        capturedAt: new Date().toISOString(),
      });
    }
  }

  summary.finishedAt = new Date().toISOString();
  await writeFile(join(outDir, "summary.json"), JSON.stringify(summary, null, 2));
  manifestStream.end();
  await rm(tmpDir, { recursive: true, force: true });

  if (args.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log(`Output: ${outDir}`);
  console.log(`Manifest: ${manifestPath}`);
  console.log(`Fetched pages: ${summary.pagesFetched}`);
  console.log(`Failed pages: ${summary.pagesFailed}`);
  console.log(`Media URLs found: ${summary.mediaUrlsFound}`);
  if (robots.error) {
    console.log(`robots.txt: unavailable (${robots.error})`);
  } else {
    console.log(`robots.txt: ${robots.path}`);
  }
}

async function fetchRobots(startUrl, outDir, args) {
  const robotsUrl = new URL("/robots.txt", startUrl).href;
  const bodyPath = join(outDir, "robots.txt");
  const headerPath = join(outDir, "robots.headers.txt");
  const tmpDir = join(outDir, ".tmp");
  await mkdir(tmpDir, { recursive: true });

  try {
    await fetchToFiles(robotsUrl, bodyPath, headerPath, tmpDir, {
      proxy: args.proxy,
      timeoutSeconds: 20,
    });
    return {
      url: robotsUrl,
      path: bodyPath,
      headersPath: headerPath,
      text: await readFile(bodyPath, "utf8"),
    };
  } catch (error) {
    return {
      url: robotsUrl,
      error: error.message,
      text: "",
    };
  }
}

function parseRobots(text) {
  const rules = [];
  let appliesToStar = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*/, "").trim();
    if (!line) continue;

    const [rawKey, ...rawValue] = line.split(":");
    const key = rawKey.trim().toLowerCase();
    const value = rawValue.join(":").trim();

    if (key === "user-agent") {
      appliesToStar = value === "*";
      continue;
    }
    if (appliesToStar && key === "disallow" && value) {
      rules.push(value);
    }
  }

  return rules;
}

function isDisallowed(url, rules) {
  return rules.some((rule) => url.pathname.startsWith(rule));
}

function shouldInclude(url, args) {
  if (args.includeRegex && !args.includeRegex.test(url)) return false;
  if (args.detailRegex && !args.detailRegex.test(url) && url !== args.startUrl) return false;
  return true;
}

async function fetchToFiles(url, bodyPath, headerPath, tmpDir, options = {}) {
  await mkdir(dirname(bodyPath), { recursive: true });
  await mkdir(dirname(headerPath), { recursive: true });

  const tmpBody = join(tmpDir, `${Date.now()}-${Math.random().toString(16).slice(2)}.body`);
  const tmpHeaders = join(tmpDir, `${Date.now()}-${Math.random().toString(16).slice(2)}.headers`);
  const timeoutSeconds = options.timeoutSeconds ?? 45;

  const args = [
    "-sS",
    "-L",
    "--compressed",
    "--connect-timeout",
    "12",
    "--max-time",
    String(timeoutSeconds),
    "-A",
    DEFAULT_USER_AGENT,
    "-H",
    "Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "-D",
    tmpHeaders,
    "-o",
    tmpBody,
    "-w",
    "\n%{http_code}\n%{url_effective}\n%{content_type}\n",
    url,
  ];

  if (options.proxy) {
    args.splice(args.length - 1, 0, "--proxy", options.proxy);
  }

  const result = await run("curl", args, { timeoutMs: (timeoutSeconds + 5) * 1000 });
  const [status, finalUrl, contentType] = result.stdout.trim().split(/\r?\n/).slice(-3);

  await rename(tmpBody, bodyPath);
  await rename(tmpHeaders, headerPath);

  return { status, finalUrl, contentType };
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

function normalizeCrawlUrl(raw) {
  try {
    const url = new URL(raw);
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

function extractLinks(html, baseUrl) {
  const links = [];
  const anchorPattern = /<a\b[^>]*?\bhref\s*=\s*["']([^"']+)["'][^>]*>/gi;
  for (const match of html.matchAll(anchorPattern)) {
    const url = normalizeUrl(match[1], baseUrl);
    if (url) links.push(url);
  }
  return unique(links);
}

function extractMediaUrls(html, baseUrl) {
  const candidates = [];
  const decoded = htmlDecode(html).replaceAll("\\/", "/");
  const urlPattern =
    /(?:https?:)?\/\/[^\s"'<>]+?\.(?:m3u8|mpd|mp4|m4v|webm|mkv|vtt|srt)(?:\?[^\s"'<>]*)?/gi;
  for (const match of decoded.matchAll(urlPattern)) {
    const raw = match[0].startsWith("//") ? `https:${match[0]}` : match[0];
    const url = normalizeUrl(raw, baseUrl);
    if (url) candidates.push(url);
  }

  const attrPattern =
    /\b(?:src|data-src|data-video|file|href)\s*=\s*["']([^"']+\.(?:m3u8|mpd|mp4|m4v|webm|mkv|vtt|srt)(?:\?[^"']*)?)["']/gi;
  for (const match of decoded.matchAll(attrPattern)) {
    const url = normalizeUrl(match[1], baseUrl);
    if (url) candidates.push(url);
  }

  return unique(candidates);
}

function extractPageTitle(html) {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? cleanText(match[1]) : null;
}

function extractVideoEntries(html, baseUrl) {
  const entries = [];
  const seen = new Set();
  const blockPattern = /<div class="thumbnail">([\s\S]*?)<\/div>\s*<\/div>/gi;

  for (const blockMatch of html.matchAll(blockPattern)) {
    const block = blockMatch[1];
    const hrefMatch = block.match(/\bhref\s*=\s*["']([^"']*video-\d+\.htm[^"']*)["']/i);
    if (!hrefMatch) continue;

    const url = normalizeUrl(hrefMatch[1], baseUrl);
    if (!url || seen.has(url)) continue;
    seen.add(url);

    const titleMatch =
      block.match(/<div class="caption title">[\s\S]*?<a\b[^>]*>([\s\S]*?)<\/a>/i) ??
      block.match(/\btitle\s*=\s*["']([^"']+)["']/i);
    const durationMatch = block.match(/<var class="duration">\s*([^<]+?)\s*<\/var>/i);
    const thumbMatch = block.match(/background-image:\s*url\(['"]?([^'")]+)['"]?\)/i);
    const authorMatch = block.match(/user\.htm\?author=[^"']*["'][^>]*>\s*&nbsp;?([^<]+)<\/a>/i);

    entries.push({
      url,
      title: titleMatch ? cleanText(titleMatch[1]) : null,
      duration: durationMatch ? cleanText(durationMatch[1]) : null,
      thumbnailUrl: thumbMatch ? normalizeUrl(thumbMatch[1], baseUrl) : null,
      author: authorMatch ? cleanText(authorMatch[1]) : null,
    });
  }

  return entries;
}

function normalizeUrl(raw, baseUrl) {
  const cleaned = htmlDecode(raw).replaceAll("\\/", "/").trim();
  if (!cleaned || cleaned.startsWith("javascript:") || cleaned.startsWith("mailto:")) {
    return null;
  }
  try {
    const url = new URL(cleaned, baseUrl);
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

function cleanText(value) {
  return htmlDecode(value).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function htmlDecode(value) {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&#039;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">");
}

function unique(items) {
  return [...new Set(items)];
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function writeJsonl(stream, value) {
  stream.write(`${JSON.stringify(value)}\n`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
