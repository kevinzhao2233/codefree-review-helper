// ignore-rules.mjs — 文件分流规则（共享模块）。
//
// 被 to-diff.mjs（回退路径：MCP 逐文件）与 check-diff.mjs（主路径：git 直取）共同引用，
// 保证两条路径对"哪些文件不进 review.diff"的判断完全一致。分流三类（见 design.md §3.2.3）：
//   1. 正常文件      → 进 review.diff / index / 评审卡片组；
//   2. 通用大文件    → isIgnoredFile（IGNORE_GLOBS），进 ignored.json（kind=generic）；
//   3. SDD 规范文件  → isSddFile（SDD_GLOBS），进 ignored.json（kind=sdd）。
//
// render 以"仅展示·不评审"占位组展示后两类（T24/T29）；调用方负责落盘
// { file, add, del, kind } 信息。

export const IGNORE_GLOBS = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lockb",
  "composer.lock",
  "Cargo.lock",
  "poetry.lock",
  "Gemfile.lock",
  "Pipfile.lock",
  "uv.lock",
  ".vscode/*",
  ".vscode-server/*",
  ".idea/*",
];

/** SDD 数字员工的固定产出位置（机器生成的过程文档，不需要逐行评审）。
 *  末段用 `**` 覆盖深层文件（如 items/<uuid>/reports/gate3-report.md）。
 *  SDD 产物固定在仓库根 docs/ 下，故 isSddFile 用根锚定匹配。 */
export const SDD_GLOBS = [
  "docs/sdd-state.yaml",
  "docs/prd-index.md",
  "docs/specs/*/adrs/**",
  "docs/specs/*/api/**",
  "docs/specs/*/items/**",
];

/** glob → 正则片段：`*` 不跨目录段，`**` 跨。
 *  必须一次替换完成（`\*\*|\*` 交替优先匹配 `**`）——分两步替换会让第二步的
 *  `*` 规则吃掉第一步产出的 `.*` 里的星号，导致 `**` 实际不跨段。 */
function compileGlob(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return escaped.replace(/\*\*|\*/g, (m) => (m === "**" ? ".*" : "[^/]*"));
}

/** 任意层级匹配：`pnpm-lock.yaml` 命中 `web/pnpm-lock.yaml`（monorepo 各子包的 lock 都要排除）。 */
export function globToRegExp(glob) {
  const pattern = compileGlob(glob);
  return new RegExp(`^(?:${pattern}|.*/${pattern})$`);
}

/** 根锚定匹配：从仓库根路径开始（SDD 固定位置语义，`frontend/docs/x` 不算）。 */
export function anchoredGlobToRegExp(glob) {
  return new RegExp(`^${compileGlob(glob)}$`);
}

const IGNORE_PATTERNS = IGNORE_GLOBS.map(globToRegExp);
const SDD_PATTERNS = SDD_GLOBS.map(anchoredGlobToRegExp);

function normalize(fileName) {
  return fileName.replace(/\\/g, "/");
}

/** 通用大文件（lock / 编辑器配置）判定。 */
export function isIgnoredFile(fileName) {
  const norm = normalize(fileName);
  return IGNORE_PATTERNS.some((re) => re.test(norm));
}

/** SDD 规范文件判定。与 isIgnoredFile 互斥使用：调用方先判 SDD，再判 IGNORE。 */
export function isSddFile(fileName) {
  const norm = normalize(fileName);
  return SDD_PATTERNS.some((re) => re.test(norm));
}
