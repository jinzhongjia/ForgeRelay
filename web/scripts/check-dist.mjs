#!/usr/bin/env node
// Dist check for the production bundle (docs/panel-spa-plan.md §2 gates):
// - no .map files anywhere in web/dist
// - index.html has no inline <script> body and no style= attributes
// - authored app JS chunks contain none of the banned HTML-injection APIs
// Vendor chunks (framework code split out by the Vite manualChunks rule)
// are reported but do not fail the check.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const distDir = fileURLToPath(new URL("../dist", import.meta.url));
const failures = [];
const vendorReports = [];

if (!existsSync(distDir)) {
  console.error(`check-dist: ${distDir} does not exist; run "pnpm web:build" first`);
  process.exit(1);
}

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const files = walk(distDir);

// 1. No source maps in the production build.
const maps = files.filter((f) => f.endsWith(".map"));
for (const map of maps) failures.push(`source map present: ${relative(distDir, map)}`);

// 2. Built index.html: no inline script content, no style= attributes.
const indexPath = join(distDir, "index.html");
if (!existsSync(indexPath)) {
  failures.push("web/dist/index.html missing");
} else {
  const html = readFileSync(indexPath, "utf8");
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let match;
  while ((match = scriptRe.exec(html)) !== null) {
    const attrs = match[1] ?? "";
    const body = (match[2] ?? "").trim();
    if (!/\bsrc\s*=/.test(attrs) && body !== "") {
      failures.push("index.html contains an inline <script> with content");
    }
  }
  if (/\sstyle\s*=/i.test(html)) {
    failures.push("index.html contains a style= attribute");
  }
}

// 3. Banned DOM HTML-injection APIs in authored chunks.
const banned = ["innerHTML", "insertAdjacentHTML", "document.write", "new Function", "eval("];
const jsFiles = files.filter((f) => f.endsWith(".js") || f.endsWith(".mjs"));
for (const file of jsFiles) {
  const name = relative(distDir, file);
  const text = readFileSync(file, "utf8");
  const isVendor = /(^|[\\/])vendor[^\\/]*\.js$/.test(name) || name.includes("vendor");
  for (const needle of banned) {
    if (!text.includes(needle)) continue;
    if (isVendor) {
      vendorReports.push(`${name}: contains ${JSON.stringify(needle)}`);
    } else {
      failures.push(`${name}: authored chunk contains banned string ${JSON.stringify(needle)}`);
    }
  }
}

if (vendorReports.length > 0) {
  console.warn("check-dist: vendor chunk notes (not failures):");
  for (const line of vendorReports) console.warn(`  ${line}`);
} else {
  console.log("check-dist: vendor chunks contain no banned strings");
}

if (failures.length > 0) {
  console.error("check-dist: FAILED");
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}

console.log(
  `check-dist: ok (${jsFiles.length} JS file(s), ${files.length} file(s) total, no .map files, index.html clean)`,
);
