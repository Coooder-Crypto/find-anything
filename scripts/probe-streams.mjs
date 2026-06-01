#!/usr/bin/env node

import { spawn } from "node:child_process";

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0 Safari/537.36";

function usage() {
  console.log(`Usage:
  npm run probe:streams -- <list-url> [options]

Options:
  --limit <n>          Number of detail pages to probe. Default: 3
  --detail-regex <re>  Regex used to keep detail-page links.
  --proxy <url>        Proxy URL passed directly to curl, e.g. http://127.0.0.1:7897.
  --json               Print JSON only.
  --no-ffprobe         Do not inspect direct video URLs with ffprobe.

Examples:
  npm run probe:streams -- https://www.example.com/list-1.htm --limit 3
  npm run probe:streams -- https://hsex.tv/list-1.htm --proxy http://127.0.0.1:7897 --limit 3
  npm run probe:streams -- https://www.example.com/list-1.htm --detail-regex '/video|/play'
`);
}

function parseArgs(argv) {
  const args = {
    url: null,
    limit: 3,
    detailRegex: null,
    proxy: null,
    json: false,
    ffprobe: true,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === "--help" || item === "-h") {
      usage();
      process.exit(0);
    }
    if (item === "--limit") {
      args.limit = Number(argv[index + 1]);
      index += 1;
      continue;
    }
    if (item === "--detail-regex") {
      args.detailRegex = new RegExp(argv[index + 1], "i");
      index += 1;
      continue;
    }
    if (item === "--proxy") {
      args.proxy = argv[index + 1];
      index += 1;
      continue;
    }
    if (item === "--json") {
      args.json = true;
      continue;
    }
    if (item === "--no-ffprobe") {
      args.ffprobe = false;
      continue;
    }
    if (!args.url) {
      args.url = item;
      continue;
    }
    throw new Error(`Unknown argument: ${item}`);
  }

  if (!args.url) {
    usage();
    process.exit(1);
  }
  if (!Number.isInteger(args.limit) || args.limit < 1) {
    throw new Error("--limit must be a positive integer");
  }

  return args;
}

async function fetchText(url, options = {}) {
  const timeoutSeconds = Math.ceil((options.timeoutMs ?? 15000) / 1000);
  const headers = options.headers ?? {};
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
  ];

  const accept =
    headers.accept ?? "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
  args.push("-H", `Accept: ${accept}`);

  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === "accept") continue;
    args.push("-H", `${name}: ${value}`);
  }

  if (options.proxy) {
    args.push("--proxy", options.proxy);
  }

  args.push(url);

  const result = await runCommand("curl", args, { timeoutMs: options.timeoutMs ?? 15000 });
  return result.stdout;
}

function unique(items) {
  return [...new Set(items)];
}

function normalizeUrl(raw, baseUrl) {
  const cleaned = htmlDecode(raw).replaceAll("\\/", "/").trim();
  try {
    return new URL(cleaned, baseUrl).href;
  } catch {
    return null;
  }
}

function htmlDecode(value) {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&#039;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">");
}

function extractLinks(html, baseUrl, detailRegex) {
  const links = [];
  const anchorPattern = /<a\b[^>]*?\bhref\s*=\s*["']([^"']+)["'][^>]*>/gi;
  for (const match of html.matchAll(anchorPattern)) {
    const url = normalizeUrl(match[1], baseUrl);
    if (!url) continue;
    if (!url.startsWith(new URL(baseUrl).origin)) continue;
    if (detailRegex && !detailRegex.test(url)) continue;
    if (!detailRegex && !looksLikeDetailPage(url, baseUrl)) continue;
    links.push(url);
  }
  return unique(links);
}

function looksLikeDetailPage(url, baseUrl) {
  const target = new URL(url);
  const base = new URL(baseUrl);
  if (target.pathname === base.pathname) return false;
  if (/\/list[-_/]?\d*\.?html?$/i.test(target.pathname)) return false;
  if (/(page|list|category|tag|search|login|signup|register)/i.test(target.pathname)) {
    return false;
  }
  return /\.(html?|php)$/i.test(target.pathname) || /\/(video|play|watch|view)\b/i.test(target.pathname);
}

function extractMediaUrls(html, baseUrl) {
  const candidates = [];
  const decoded = htmlDecode(html).replaceAll("\\/", "/");
  const urlPattern =
    /(?:https?:)?\/\/[^\s"'<>]+?\.(?:m3u8|mpd|mp4|m4v|webm|mkv)(?:\?[^\s"'<>]*)?/gi;
  for (const match of decoded.matchAll(urlPattern)) {
    const raw = match[0].startsWith("//") ? `https:${match[0]}` : match[0];
    const url = normalizeUrl(raw, baseUrl);
    if (url) candidates.push(url);
  }

  const attrPattern =
    /\b(?:src|data-src|data-video|file)\s*=\s*["']([^"']+\.(?:m3u8|mpd|mp4|m4v|webm|mkv)(?:\?[^"']*)?)["']/gi;
  for (const match of decoded.matchAll(attrPattern)) {
    const url = normalizeUrl(match[1], baseUrl);
    if (url) candidates.push(url);
  }

  return unique(candidates);
}

async function inspectMedia(url, args) {
  const lower = new URL(url).pathname.toLowerCase();
  if (lower.endsWith(".m3u8")) {
    return inspectHls(url, args);
  }
  if (lower.endsWith(".mpd")) {
    return inspectDash(url, args);
  }
  if (/\.(mp4|m4v|webm|mkv)$/i.test(lower)) {
    if (!args.ffprobe) {
      return { kind: "direct-video", audioSeparated: "unknown", reason: "ffprobe disabled" };
    }
    return inspectWithFfprobe(url, args);
  }
  return { kind: "unknown", audioSeparated: "unknown", reason: "unsupported media URL" };
}

function parseAttributes(line) {
  const attrs = {};
  const attrPattern = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi;
  for (const match of line.matchAll(attrPattern)) {
    attrs[match[1].toUpperCase()] = match[2].replace(/^"|"$/g, "");
  }
  return attrs;
}

async function inspectHls(url, args) {
  const manifest = await fetchText(url, {
    proxy: args.proxy,
    timeoutMs: 15000,
    headers: { accept: "application/vnd.apple.mpegurl,application/x-mpegURL,*/*" },
  });
  const audioLines = manifest
    .split(/\r?\n/)
    .filter((line) => line.startsWith("#EXT-X-MEDIA") && /TYPE=AUDIO/i.test(line));
  const renditions = audioLines.map(parseAttributes);
  const audioRenditionsWithUri = renditions.filter((item) => item.URI);

  if (audioRenditionsWithUri.length > 0) {
    return {
      kind: "hls-master",
      audioSeparated: true,
      reason: "manifest declares EXT-X-MEDIA TYPE=AUDIO with URI",
      audioRenditions: audioRenditionsWithUri.map((item) => ({
        groupId: item["GROUP-ID"] ?? null,
        name: item.NAME ?? null,
        uri: new URL(item.URI, url).href,
        language: item.LANGUAGE ?? null,
      })),
    };
  }

  if (audioLines.length > 0) {
    return {
      kind: "hls-master",
      audioSeparated: false,
      reason: "manifest declares audio media but no audio URI, likely muxed in variants",
      audioRenditions: renditions,
    };
  }

  if (manifest.includes("#EXT-X-STREAM-INF")) {
    return {
      kind: "hls-master",
      audioSeparated: false,
      reason: "master playlist has video variants but no separate audio rendition",
    };
  }

  return {
    kind: "hls-media",
    audioSeparated: false,
    reason: "media playlist; audio/video separation is not declared here",
  };
}

async function inspectDash(url, args) {
  const manifest = await fetchText(url, {
    proxy: args.proxy,
    timeoutMs: 15000,
    headers: { accept: "application/dash+xml,*/*" },
  });
  const audioSets = [...manifest.matchAll(/<AdaptationSet\b[^>]*(?:contentType=["']audio["']|mimeType=["']audio\/[^"']+)("[^"]*"|'[^']*'|[^>])*>/gi)];
  const videoSets = [...manifest.matchAll(/<AdaptationSet\b[^>]*(?:contentType=["']video["']|mimeType=["']video\/[^"']+)("[^"]*"|'[^']*'|[^>])*>/gi)];

  return {
    kind: "dash",
    audioSeparated: audioSets.length > 0 && videoSets.length > 0,
    reason:
      audioSets.length > 0 && videoSets.length > 0
        ? "MPD has separate audio and video AdaptationSet entries"
        : "MPD did not expose separate audio and video AdaptationSet entries",
    audioAdaptationSets: audioSets.length,
    videoAdaptationSets: videoSets.length,
  };
}

async function inspectWithFfprobe(url, args) {
  try {
    const result = await runFfprobe(url, args.proxy);
    const streams = JSON.parse(result.stdout || "{}").streams ?? [];
    const audioStreams = streams.filter((stream) => stream.codec_type === "audio");
    const videoStreams = streams.filter((stream) => stream.codec_type === "video");
    return {
      kind: "direct-video",
      audioSeparated: false,
      reason: "direct container URL; audio is a stream inside the same media file",
      audioStreams: audioStreams.map(toStreamSummary),
      videoStreams: videoStreams.map(toStreamSummary),
    };
  } catch (error) {
    return {
      kind: "direct-video",
      audioSeparated: "unknown",
      reason: `ffprobe failed: ${error.message}`,
    };
  }
}

function toStreamSummary(stream) {
  return {
    index: stream.index,
    codecType: stream.codec_type,
    codecName: stream.codec_name,
  };
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`${command} timeout`));
    }, options.timeoutMs ?? 30000);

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

function runFfprobe(url, proxy) {
  const env = proxy
    ? {
        ...process.env,
        http_proxy: proxy,
        https_proxy: proxy,
      }
    : process.env;

  return runCommand(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "stream=index,codec_type,codec_name",
      "-of",
      "json",
      url,
    ],
    { env, timeoutMs: 20000 },
  );
}

async function probePage(pageUrl, args) {
  const html = await fetchText(pageUrl, { proxy: args.proxy });
  const mediaUrls = extractMediaUrls(html, pageUrl);
  const media = [];
  for (const mediaUrl of mediaUrls) {
    media.push({
      url: mediaUrl,
      inspection: await inspectMedia(mediaUrl, args),
    });
  }
  return { pageUrl, media };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const listHtml = await fetchText(args.url, { proxy: args.proxy });
  const detailLinks = extractLinks(listHtml, args.url, args.detailRegex).slice(0, args.limit);
  const pages = [];

  for (const detailUrl of detailLinks) {
    try {
      pages.push(await probePage(detailUrl, args));
    } catch (error) {
      pages.push({ pageUrl: detailUrl, error: error.message, media: [] });
    }
  }

  const result = {
    listUrl: args.url,
    checkedAt: new Date().toISOString(),
    detailPagesFound: detailLinks.length,
    pages,
  };

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  printReport(result);
}

function printReport(result) {
  console.log(`List URL: ${result.listUrl}`);
  console.log(`Detail pages probed: ${result.detailPagesFound}`);
  console.log("");

  for (const page of result.pages) {
    console.log(`Page: ${page.pageUrl}`);
    if (page.error) {
      console.log(`  error: ${page.error}`);
      continue;
    }
    if (page.media.length === 0) {
      console.log("  media: none found in static HTML");
      continue;
    }
    for (const item of page.media) {
      console.log(`  media: ${item.url}`);
      console.log(`    kind: ${item.inspection.kind}`);
      console.log(`    separate audio: ${item.inspection.audioSeparated}`);
      console.log(`    reason: ${item.inspection.reason}`);
      if (item.inspection.audioRenditions?.length) {
        for (const rendition of item.inspection.audioRenditions) {
          console.log(
            `    audio rendition: ${rendition.name ?? "-"} ${rendition.uri ?? ""}`.trim(),
          );
        }
      }
    }
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
