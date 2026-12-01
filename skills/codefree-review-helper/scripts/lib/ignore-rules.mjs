// ignore-rules.mjs — 通用大文件 / 编辑器配置的忽略规则（共享模块）。
//
// 被 to-diff.mjs（回退路径：MCP 逐文件）与 check-diff.mjs（主路径：git 直取）共同引用，
// 保证两条路径对"哪些文件不进 review.diff"的判断完全一致。
//
// 规则命中即跳过转换/生成：不进 review.diff、不做 AI 分析；调用方负责把
// { file, add, del } 信息落盘 ignored.json（render 以"仅展示·不评审"占位组展示，见 T24）。
//
// 注意：SDD 过程文档（docs/sdd-state.yaml、docs/prd-index.md、docs/specs/**）**不在此列**——
// 它们必须出现在 diff 与评审页面上，仅由 SKILL 指令约束不生成 AI 评论。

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

/** 把 glob（支持 `*`、`**`）转成正则；`*` 不跨目录段，`**` 跨。
 *  不带前导 `**` 与斜杠的 glob 也匹配任意层级的相对路径：例如 `.vscode/*`
 *  命中 `frontend/.vscode/settings.json`，`pnpm-lock.yaml` 命中 `web/pnpm-lock.yaml`。
 *  因此统一允许任意前置目录段，`**` 用于匹配 0..n 个目录段。 */
export function globToRegExp(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  // 先处理 `**`（跨目录段），再处理 `*`（不跨目录段）。
  const pattern = escaped.replace(/\*\*/g, ".*").replace(/\*/g, "[^/]*");
  // `**` 跨目录段匹配时会吃掉前置段，故先试"完整相对路径"再试"任意前缀"。
  return new RegExp(`^(?:${pattern}|.*/${pattern})$`);
}

const IGNORE_PATTERNS = IGNORE_GLOBS.map(globToRegExp);

/** 文件相对路径（正斜杠）是否命中忽略规则。 */
export function isIgnoredFile(fileName) {
  const norm = fileName.replace(/\\/g, "/");
  return IGNORE_PATTERNS.some((re) => re.test(norm));
}
