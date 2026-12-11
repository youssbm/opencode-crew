import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { resolveBin } from "../src/config";

const root = mkdtempSync(join(tmpdir(), "resolve-bin-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function dir(name: string, ...files: string[]): string {
  const path = join(root, name);
  mkdirSync(path);
  for (const file of files) writeFileSync(join(path, file), "");
  return path;
}

const native = dir("native", "opencode.exe");
const npm = dir("npm", "opencode", "opencode.cmd");
const PATH = [native, npm].join(delimiter);

describe("resolveBin", () => {
  test("Windows: an earlier opencode.exe wins over a later npm shim", () => {
    expect(resolveBin({ PATH }, "win32")).toBe(join(native, "opencode.exe"));
  });

  test("Windows: an npm-only install resolves to the .cmd shim", () => {
    expect(resolveBin({ PATH: npm }, "win32")).toBe(join(npm, "opencode.cmd"));
  });

  test("other platforms match the extensionless name", () => {
    expect(resolveBin({ PATH }, "linux")).toBe(join(npm, "opencode"));
  });

  test("OPENCODE_BIN overrides the search", () => {
    expect(resolveBin({ PATH, OPENCODE_BIN: "custom" }, "win32")).toBe("custom");
  });
});
