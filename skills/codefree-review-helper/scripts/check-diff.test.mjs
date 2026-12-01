import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("./check-diff.mjs", import.meta.url));

const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function writeFiles(root, files) {
  for (const [file, content] of Object.entries(files)) {
    const p = join(root, file);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
}

/** 造一个临时 git 仓库：base commit → head commit，返回两个 SHA。 */
function makeRepo(baseFiles, headFiles) {
  const root = mkdtempSync(join(tmpdir(), "check-diff-repo-"));
  dirs.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@t");
  git(root, "config", "user.name", "t");
  git(root, "config", "core.autocrlf", "false");
  writeFiles(root, baseFiles);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const base = git(root, "rev-parse", "HEAD");
  writeFiles(root, headFiles);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "head");
  const head = git(root, "rev-parse", "HEAD");
  return { root, base, head };
}

/** 按 numstat 造 manifest（避免手算行数出错）。 */
function makeManifest(dir, root, base, head) {
  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  const numstat = git(
    root,
    "-c",
    "core.quotepath=false",
    "diff",
    "--numstat",
    "--no-renames",
    `${base}...${head}`,
  );
  const dataList = numstat
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [add, del, fileName] = line.split("\t");
      return {
        fileName,
        diffType: "E",
        addLines: Number(add),
        delLines: Number(del),
        compareCommitId: base,
        currentCommitId: head,
      };
    });
  writeFileSync(join(dataDir, "manifest-1.json"), JSON.stringify({ data: { dataList } }));
  return dataDir;
}

function run(dataDir, repo, base, head) {
  const out = join(dataDir, "review.diff");
  const res = spawnSync(
    process.execPath,
    [SCRIPT, dataDir, "--repo", repo, "--base", base, "--head", head, "-o", out],
    { encoding: "utf8" },
  );
  return { res, summary: JSON.parse(res.stdout.trim()), out };
}

describe("check-diff：三类分流（SDD 物理隔离）", () => {
  it("SDD 文件与 lock 分流进 ignored.json，review.diff 只剩正常文件", () => {
    const { root, base, head } = makeRepo(
      {
        "docs/sdd-state.yaml": "state: G2\n",
        "pnpm-lock.yaml": "lock: 1\n",
        "src/app.ts": "export const a = 1;\n",
      },
      {
        "docs/sdd-state.yaml": "state: G3\nupdated: 1\n",
        "pnpm-lock.yaml": "lock: 2\nhash: x\n",
        "src/app.ts": "export const a = 2;\n",
      },
    );
    const dataDir = makeManifest(root, root, base, head);
    const { res, summary, out } = run(dataDir, root, base, head);

    expect(res.status).toBe(0);
    expect(summary.match).toBe(true);
    expect(summary.sddIgnored).toEqual(["docs/sdd-state.yaml"]);
    expect(summary.ignored).toEqual(["pnpm-lock.yaml"]);

    const diff = readFileSync(out, "utf8");
    expect(diff).toContain("b/src/app.ts");
    expect(diff).not.toContain("sdd-state.yaml");
    expect(diff).not.toContain("pnpm-lock.yaml");

    const ignored = JSON.parse(readFileSync(join(dataDir, "ignored.json"), "utf8"));
    expect(ignored).toEqual([
      { file: "pnpm-lock.yaml", add: 2, del: 1, kind: "generic" },
      { file: "docs/sdd-state.yaml", add: 2, del: 1, kind: "sdd" },
    ]);
  });

  it("SDD 深层报告（items/<uuid>/reports）分流，tasks.md 不误伤", () => {
    const deep = "docs/specs/SPEC-1/items/abc/reports/gate3-report.md";
    const { root, base, head } = makeRepo(
      { [deep]: "v1\n", "docs/specs/SPEC-1/tasks.md": "t1\n" },
      { [deep]: "v2\n", "docs/specs/SPEC-1/tasks.md": "t2\n" },
    );
    const dataDir = makeManifest(root, root, base, head);
    const { res, summary, out } = run(dataDir, root, base, head);

    expect(res.status).toBe(0);
    expect(summary.match).toBe(true);
    expect(summary.sddIgnored).toEqual([deep]);
    const diff = readFileSync(out, "utf8");
    expect(diff).toContain("docs/specs/SPEC-1/tasks.md");
    expect(diff).not.toContain("gate3-report");
  });

  it("对账仍拒绝不一致（numstat 与 manifest 行数不符 → exit 1）", () => {
    const { root, base, head } = makeRepo({ "src/app.ts": "a\n" }, { "src/app.ts": "a\nb\nc\n" });
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      join(dataDir, "manifest-1.json"),
      JSON.stringify({
        data: {
          dataList: [
            {
              fileName: "src/app.ts",
              diffType: "E",
              addLines: 1,
              delLines: 0,
              compareCommitId: base,
              currentCommitId: head,
            },
          ],
        },
      }),
    );
    const { res, summary } = run(dataDir, root, base, head);
    expect(res.status).toBe(1);
    expect(summary.match).toBe(false);
    expect(summary.lineMismatch).toHaveLength(1);
  });
});
