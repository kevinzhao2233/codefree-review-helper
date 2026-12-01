import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("./to-diff.mjs", import.meta.url));

const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeFixture(files) {
  const dir = mkdtempSync(join(tmpdir(), "to-diff-test-"));
  dirs.push(dir);
  mkdirSync(join(dir, "diffs"));
  writeFileSync(
    join(dir, "manifest-1.json"),
    JSON.stringify({ data: { dataList: files.map((f) => ({ diffType: "E", ...f })) } }),
  );
  // diffs/<i> 只给正常文件写（SDD / 通用大文件在分流处直接 continue，不读 diffs）
  files.forEach((f, i) => {
    if (f.diff === undefined) return;
    writeFileSync(
      join(dir, "diffs", `${i}.json`),
      JSON.stringify({
        data: {
          content: f.diff,
          metaA: { name: f.fileName },
          metaB: { name: f.fileName },
        },
      }),
    );
  });
  return dir;
}

function run(dir) {
  const res = spawnSync(process.execPath, [SCRIPT, dir, "-o", join(dir, "review.diff")], {
    encoding: "utf8",
  });
  return { res, summary: JSON.parse(res.stdout.trim()) };
}

const ONE_HUNK = [{ ab: ["ctx"], a: [], b: ["added"], hunk: { newEnd: 2 } }];

describe("to-diff：三类分流（SDD 物理隔离）", () => {
  it("SDD 文件进 ignored.json（kind=sdd），不进 review.diff", () => {
    const dir = makeFixture([
      { fileName: "docs/sdd-state.yaml", addLines: 2, delLines: 1 },
      { fileName: "pnpm-lock.yaml", addLines: 10, delLines: 0 },
      { fileName: "src/app.ts", addLines: 1, delLines: 0, diff: ONE_HUNK },
    ]);
    const { res, summary } = run(dir);
    expect(res.status).toBe(0);
    expect(summary.sddIgnored).toEqual(["docs/sdd-state.yaml"]);
    expect(summary.ignored).toEqual(["pnpm-lock.yaml"]);

    const diff = readFileSync(join(dir, "review.diff"), "utf8");
    expect(diff).toContain("b/src/app.ts");
    expect(diff).not.toContain("sdd-state.yaml");
    expect(diff).not.toContain("pnpm-lock.yaml");

    const ignored = JSON.parse(readFileSync(join(dir, "ignored.json"), "utf8"));
    expect(ignored).toEqual([
      { file: "docs/sdd-state.yaml", add: 2, del: 1, kind: "sdd" },
      { file: "pnpm-lock.yaml", add: 10, del: 0, kind: "generic" },
    ]);
  });

  it("SDD 深层路径（items/<uuid>/reports）同样分流", () => {
    const dir = makeFixture([
      {
        fileName: "docs/specs/SPEC-1/items/abc/reports/gate3-report.md",
        addLines: 5,
        delLines: 0,
      },
      { fileName: "src/app.ts", addLines: 1, delLines: 0, diff: ONE_HUNK },
    ]);
    const { summary } = run(dir);
    expect(summary.sddIgnored).toEqual(["docs/specs/SPEC-1/items/abc/reports/gate3-report.md"]);
    expect(readFileSync(join(dir, "review.diff"), "utf8")).not.toContain("gate3-report");
  });

  it("无 SDD / 无忽略文件时空数组落盘（回归）", () => {
    const dir = makeFixture([{ fileName: "src/app.ts", addLines: 1, delLines: 0, diff: ONE_HUNK }]);
    const { res, summary } = run(dir);
    expect(res.status).toBe(0);
    expect(summary.sddIgnored).toEqual([]);
    expect(summary.ignored).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, "ignored.json"), "utf8"))).toEqual([]);
  });

  it("docs/specs/<SPEC>/tasks.md 仍进入 review.diff（不误伤）", () => {
    const dir = makeFixture([
      { fileName: "docs/specs/SPEC-1/tasks.md", addLines: 1, delLines: 0, diff: ONE_HUNK },
    ]);
    const { summary } = run(dir);
    expect(summary.sddIgnored).toEqual([]);
    expect(readFileSync(join(dir, "review.diff"), "utf8")).toContain("docs/specs/SPEC-1/tasks.md");
  });
});
