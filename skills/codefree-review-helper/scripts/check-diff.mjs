#!/usr/bin/env node
// check-diff.mjs — 主路径（git 直取）：manifest 与 git diff 对账 + 生成 review.diff。
//
// 定位（design.md §3.2.1）：研发云 MR 的 diff 语义 = git diff <targetCommitId>...<resourceCommitId>。
// 本脚本在**本地仓库**里用该窗口生成 unified diff，并与研发云 manifest（merge_file_changes
// 落盘的 manifest-<n>.json）做三层对账——文件集全等、每文件 +/- 行数全等、manifest 的
// compare/current 与 --base/--head 一致。对账通过（match: true）才允许进入 index → split。
//
// 为什么对账（不轻信）：防止本地仓库不对、fetch 未取到正确对象、commit 端点拿错、
// MR 评审过程中 manifest 窗口与 get_mr_info 不一致等任何一环出错——任何不一致都以
// 精确差异暴露（文件名 + expected/actual），禁止静默放行。
//
// 用法：
//   node check-diff.mjs <data-dir> --repo <repo-path> --base <sha> --head <sha> [-o review.diff]
//
//   <data-dir>    必填：manifest-<n>.json 所在目录（save-raw.mjs 落盘，n 从 1 起按页码升序）
//   --repo        必填：本地仓库路径（在该仓库执行 git 命令）
//   --base        必填：diff 基线 = get_mr_info.targetCommitId（**不得**用 startSourceCommitId）
//   --head        必填：MR head = get_mr_info.resourceCommitId
//   -o            可选：输出 review.diff（生成全量 diff 后按段过滤 ignored/SDD 文件）；
//                 同目录另落盘 ignored.json（[{ file, add, del, kind }]，render 占位组用）
//
// 退出码：0 对账通过；1 参数/读取/git/一致性/对账失败。
// 成功时 stdout 一行 JSON 摘要；match=false 时摘要含 missing[]/extra[]/lineMismatch[]
// （每项含文件名与 expected/actual），review.diff 仍写出便于人工比对，但退出码 1。
//
// 编码约定（实测踩坑）：diff 一律用 git 原生 `--output=<file>` 生成（git 直接写文件，
// 零编码转换）；**禁止**经 PowerShell 管道 `| Out-File`——UTF-8 输出会按 console GBK
// 解码产生 mojibake。numstat 输出加 `-c core.quotepath=false`（中文路径原样不转义）。

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isIgnoredFile, isSddFile } from "./lib/ignore-rules.mjs";

function fail(msg) {
  console.error(`check-diff: ${msg}`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 参数解析
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);
if (args.length < 1 || args[0].startsWith("--")) {
  fail(
    "用法: node check-diff.mjs <data-dir> --repo <repo-path> --base <sha> --head <sha> [-o review.diff]",
  );
}
const dataDir = resolve(args[0]);

function argValue(name) {
  const i = args.indexOf(name);
  return i > 0 && i + 1 < args.length ? args[i + 1] : null;
}

const repo = argValue("--repo");
const base = argValue("--base");
const head = argValue("--head");
const outFileRaw = argValue("-o");

if (!repo) fail("缺少 --repo <repo-path>（本地仓库路径）");
if (!base) fail("缺少 --base <sha>（diff 基线，get_mr_info.targetCommitId）");
if (!head) fail("缺少 --head <sha>（MR head，get_mr_info.resourceCommitId）");
if (!existsSync(repo)) fail(`仓库路径不存在: ${repo}`);

// ---------------------------------------------------------------------------
// 1. 读 manifest 分页（按页码升序，fileName 去重）
// ---------------------------------------------------------------------------
const manifestFiles = readdirSync(dataDir)
  .filter((f) => /^manifest-\d+\.json$/.test(f))
  .sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
if (manifestFiles.length === 0) fail(`${dataDir} 下没有 manifest-<n>.json`);

const entries = [];
for (const f of manifestFiles) {
  let list;
  try {
    list = JSON.parse(readFileSync(join(dataDir, f), "utf8"))?.data?.dataList ?? [];
  } catch (err) {
    fail(`解析 ${f} 失败: ${err.message}`);
  }
  for (const e of list) {
    if (!e || typeof e.fileName !== "string")
      fail(`${f} 的 dataList 里有非法条目（缺少 fileName 字符串）`);
    if (!entries.some((x) => x.fileName === e.fileName)) entries.push(e);
  }
}
if (entries.length === 0) fail("合并后的 dataList 为空（MR 无变更文件？）");

// ---------------------------------------------------------------------------
// 2. 一致性校验：manifest 的 diff 窗口必须与 --base/--head 全等（不等 → 停止，不猜）
// ---------------------------------------------------------------------------
for (const e of entries) {
  if (e.compareCommitId !== base) {
    fail(
      `一致性校验失败: ${e.fileName} 的 compareCommitId=${e.compareCommitId} ≠ --base=${base}（核对 get_mr_info 的 targetCommitId）`,
    );
  }
  if (e.currentCommitId !== head) {
    fail(
      `一致性校验失败: ${e.fileName} 的 currentCommitId=${e.currentCommitId} ≠ --head=${head}（核对 get_mr_info 的 resourceCommitId）`,
    );
  }
}

// ---------------------------------------------------------------------------
// 3. git 工具
// ---------------------------------------------------------------------------
function git(...gitArgs) {
  try {
    return execFileSync("git", gitArgs, {
      cwd: repo,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch (err) {
    fail(`git ${gitArgs.join(" ")} 失败: ${String(err.stderr ?? err.message ?? err).trim()}`);
  }
}

for (const [name, sha] of [
  ["--base", base],
  ["--head", head],
]) {
  try {
    execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: repo, stdio: "ignore" });
  } catch {
    fail(`${name} 对象本地不存在: ${sha}（先 git fetch <remote> <resourceBranchName> 取回对象）`);
  }
}

// numstat：每文件 +/- 行数（binary 为 null）。--no-renames 保证与研发云 diffType E/A/D 语义一致。
const numstatRaw = git(
  "-c",
  "core.quotepath=false",
  "diff",
  "--numstat",
  "--no-renames",
  `${base}...${head}`,
);
const gitStats = new Map();
for (const line of numstatRaw.split("\n")) {
  if (!line) continue;
  const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
  if (!m) fail(`无法解析 numstat 行: ${JSON.stringify(line)}`);
  const [, a, d, file] = m;
  gitStats.set(
    file,
    a === "-" || d === "-"
      ? { add: null, del: null, binary: true }
      : { add: Number(a), del: Number(d), binary: false },
  );
}

// ---------------------------------------------------------------------------
// 4. 对账（不轻信，三层）：对象存在（§3 已查）→ 文件集全等 → 每文件行数全等
// ---------------------------------------------------------------------------
const genericEntries = entries.filter((e) => !isSddFile(e.fileName) && isIgnoredFile(e.fileName));
const sddEntries = entries.filter((e) => isSddFile(e.fileName));
const kept = entries.filter((e) => !isSddFile(e.fileName) && !isIgnoredFile(e.fileName));

const missing = [];
const extra = [];
const lineMismatch = [];
const binary = [];
let expectedAdd = 0;
let expectedDel = 0;
let actualAdd = 0;
let actualDel = 0;

for (const e of kept) {
  const s = gitStats.get(e.fileName);
  if (!s) {
    missing.push(e.fileName);
    continue;
  }
  if (s.binary) {
    // binary 不参与行数对账（numstat 为 "-"），单独提示人工关注
    binary.push(e.fileName);
    continue;
  }
  expectedAdd += e.addLines ?? 0;
  expectedDel += e.delLines ?? 0;
  actualAdd += s.add;
  actualDel += s.del;
  if (s.add !== (e.addLines ?? 0) || s.del !== (e.delLines ?? 0)) {
    lineMismatch.push({
      file: e.fileName,
      expectedAdd: e.addLines ?? 0,
      actualAdd: s.add,
      expectedDel: e.delLines ?? 0,
      actualDel: s.del,
    });
  }
}

const keptSet = new Set(kept.map((e) => e.fileName));
for (const file of gitStats.keys()) {
  if (!isIgnoredFile(file) && !isSddFile(file) && !keptSet.has(file)) extra.push(file);
}

const match = missing.length === 0 && extra.length === 0 && lineMismatch.length === 0;

// ---------------------------------------------------------------------------
// 5. 生成 review.diff（-o 时）：git 原生 --output 全量落盘 → 按 diff --git 分段
//    → 过滤 ignored 文件段 → 拼接。ignored.json 与 review.diff 同目录。
// ---------------------------------------------------------------------------
let outFile = null;
let ignoredOutFile = null;
if (outFileRaw) {
  outFile = resolve(outFileRaw);
  const fullFile = `${outFile}.full.tmp`;
  // git 原生写文件：零编码转换（禁止管道 | Out-File，见文件头编码约定）
  git(
    "-c",
    "core.quotepath=false",
    "diff",
    "--no-renames",
    `${base}...${head}`,
    `--output=${fullFile}`,
  );
  const full = readFileSync(fullFile, "utf8");

  // 按 `diff --git ` 行分段（git diff 无 prologue，每段必以 diff --git 开始）
  const segments = [];
  let seg = null;
  for (const line of full.split("\n")) {
    if (line.startsWith("diff --git ")) {
      seg = { lines: [line], file: null };
      segments.push(seg);
    } else if (seg) {
      seg.lines.push(line);
    }
  }

  // 段文件名：文件头区域（diff --git 之后、首个 @@ 之前）优先 `--- a/`（E/D 文件），
  // 否则 `+++ b/`（A 文件）。正文里也可能出现 `+++ `/`--- ` 前缀行，故只扫文件头。
  // binary 段无 @@ 与 ---/+++，回退到 diff --git 行解析 b/ 侧。
  for (const s of segments) {
    for (const line of s.lines) {
      if (line.startsWith("@@")) break;
      if (line.startsWith("--- a/")) {
        s.file = line.slice(6);
        break;
      }
      if (line.startsWith("+++ b/")) {
        s.file = line.slice(6);
        break;
      }
    }
    if (s.file === null) {
      const m = s.lines[0].match(/^diff --git a\/(.*) b\/(.*)$/);
      if (m) s.file = m[2];
    }
    if (s.file === null) fail(`无法解析 diff 段文件名: ${s.lines[0]}`);
  }

  const outSegments = segments.filter((s) => !isIgnoredFile(s.file) && !isSddFile(s.file));
  // split 的尾空串保留了 full 的末尾换行；join 恢复原换行，仅在缺失时补一个（防双换行）
  const body = outSegments.map((s) => s.lines.join("\n")).join("\n");
  writeFileSync(outFile, body.endsWith("\n") ? body : `${body}\n`, "utf8");
  rmSync(fullFile, { force: true });

  // 只读占位组清单（与回退路径 to-diff.mjs 行为一致：无忽略文件也落盘空数组）。
  // 两类分流各带 kind，render 按 kind 分组追加占位组（SDD 组在前，见 design.md §3.3）。
  ignoredOutFile = join(dirname(outFile), "ignored.json");
  const ignoredMeta = [
    ...genericEntries.map((e) => ({
      file: e.fileName,
      add: e.addLines ?? 0,
      del: e.delLines ?? 0,
      kind: "generic",
    })),
    ...sddEntries.map((e) => ({
      file: e.fileName,
      add: e.addLines ?? 0,
      del: e.delLines ?? 0,
      kind: "sdd",
    })),
  ];
  writeFileSync(ignoredOutFile, JSON.stringify(ignoredMeta, null, 2) + "\n", "utf8");
}

// ---------------------------------------------------------------------------
// 6. 摘要（stdout 一行 JSON）
// ---------------------------------------------------------------------------
console.log(
  JSON.stringify({
    files: entries.length,
    ignored: genericEntries.map((e) => e.fileName),
    sddIgnored: sddEntries.map((e) => e.fileName),
    binary,
    missing,
    extra,
    lineMismatch,
    expectedAdd,
    expectedDel,
    actualAdd,
    actualDel,
    match,
    outFile,
    ignoredOutFile,
  }),
);
if (!match) process.exit(1);
