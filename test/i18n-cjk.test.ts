import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

// Every user-facing string must live in a catalog under **/i18n/**.
// This guard fails if CJK text leaks back into other non-test source files.
const ROOTS = ["src", "web/src"];
const ROOT = new URL("..", import.meta.url).pathname;
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u;
const EXTENSIONS = [".ts", ".tsx", ".js", ".mjs", ".css", ".html"];

function isCatalogPath(path: string): boolean {
  return path.split(/[\\/]/u).includes("i18n");
}

function isTestFile(name: string): boolean {
  return /\.(test|spec)\.[cm]?[jt]sx?$/u.test(name);
}

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "node_modules" || entry === "dist") continue;
      files.push(...sourceFiles(full));
      continue;
    }
    if (isTestFile(entry)) continue;
    if (!EXTENSIONS.some((extension) => entry.endsWith(extension))) continue;
    const normalized = relative(ROOT, full).split(sep).join("/");
    if (isCatalogPath(normalized)) continue;
    files.push(full);
  }
  return files;
}

describe("i18n CJK guard", () => {
  it("has no CJK characters outside **/i18n/** catalogs and tests", () => {
    const offenders: string[] = [];
    for (const root of ROOTS) {
      for (const file of sourceFiles(join(ROOT, root))) {
        const text = readFileSync(file, "utf8");
        text.split("\n").forEach((line, index) => {
          if (CJK.test(line)) {
            offenders.push(`${relative(ROOT, file)}:${index + 1}: ${line.trim().slice(0, 100)}`);
          }
        });
      }
    }
    expect(offenders).toEqual([]);
  });
});
