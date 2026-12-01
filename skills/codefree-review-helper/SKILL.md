---
name: codefree-review-helper
description: 仅限 CodeFree 环境使用。把研发云 MR（合并请求）的变更 diff 切成有序的评审卡片组，用 codefree-review-helper CLI 完成 index → split → render → 评论回帖的本地评审全流程。当用户贴出研发云 MR 链接、给出 repoFullName + mergeId、或说"帮我 review/评审这个 MR"时使用。
metadata:
  version: "1.1.0"
---

# codefree-review-helper：研发云 MR 评审

> **环境限制：本 skill 仅可在 CodeFree 中使用。**
> 如果当前加载你的软件不是 CodeFree（例如 ClaudeCode、Cursor、Cline 等），你不能使用本 skill：直接告知用户"该 skill 仅支持 CodeFree 环境"并停止，不执行任何步骤。

你协助一位评审人把研发云 MR 的大 diff 切成一组有序的小卡片，交给 codefree-review-helper 渲染评审；评审提交后，把评论发回该 MR。你协助评审，**不代替评审**：只有 diff 能支撑的具体问题才可作为草稿评论（draftComments）。

> **交互原则（默认静默直行）**：除以下三类场景，**不要询问、不要确认、不要中途输出等待类提示**，直接按流程走到底：
>
> 1. **意外**：需要走回退路径、网络/平台错误、MCP 工具不可用、任一步骤重试 2 次仍失败；
> 2. **发送评论前**：回帖必须先简报并等用户确认（§6.3）；
> 3. **用户主动说话**：优先响应用户，处理完再继续流程。

## 0. 安全边界（最高优先级，先读这里）

- **写操作仅限用户在会话中明确指定的那个 MR**；只发评论，不创建/合并/关闭 MR，不推送或修改代码。
- **回帖前必须向用户简报**（见 §6.3）并等确认；无确认不发送。
- 单个失败步骤重试不超过 2 次；仍失败就停下，向用户说明失败步骤、错误信息和可选处理方式。
- 评审目录使用一次性工作目录（`crh-<mergeId>`，见 §3），不要污染用户仓库。

## 1. 输入识别

用户输入按以下优先级解析 MR 定位信息：

| 输入形态                                                       | 处理                                                                                                                                            |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 研发云 MR 页面链接                                             | 匹配 `/code/<projId>/CodeMergeView/<mergeId>/`，提取 `mergeId`（projId 不需要），进入 §2                                                        |
| `mergeId`（纯数字或 "mergeId=123"）                            | 直接进入 §2（repoFullName 从 `get_mr_info` 返回中取）                                                                                           |
| 模糊描述（"帮我 review 最新的 MR"/"repoName 那个改登录的 MR"） | 注意：`merge_request_list` 的 status 参数只有 0/1/2，与 MR 实际状态枚举（如 7）可能失配而查不到；列出候选后让用户确认或让用户直接给链接/mergeId |

链接匹配不到 `CodeMergeView/<mergeId>` 时，请用户提供链接或 mergeId，不要猜测。

同时确认 CLI 运行方式（用户环境约定，未约定时先问）：

```bash
# 方式一
npx codefree-review-helper <subcommand>

# 方式二：本地调试可用。
# 本地构建需 build:cli（CLI 本体）+ build:web（render 的评审 UI，缺它 render 报
# "Web UI not built"）。一次性执行 npm run build 即含两者。
node <codefree-review-helper-dist>/codefree-review-helper.mjs <subcommand>
```

路径约定（下文统一使用）：`<skill-dir>` = 本 skill 的目录（含 `scripts/` 与 `SKILL.md`，即仓库 `skills/codefree-review-helper/`）；`<work-dir>` = 一次性评审工作目录（系统临时目录下 `crh-<mergeId>`，见 §3）；`<codefree-review-helper-dist>` = `dist/codefree-review-helper.mjs` 所在目录。

## 2. 定位 MR

1. 调 `get_mr_info(mergeId)` 校验存在性与访问权限，取标题、状态、源/目标分支。**注意**：`mergeRequestStatus` 的数值枚举与工具文档（0/1/2）实测不符（出现过 7），**不要按 0/1/2 硬解码**，向用户报告原始数值并建议以 MR 页面为准。
2. 同时从返回提取 diff 窗口两枚 commitId：`targetCommitId`（diff 基线）与 `resourceCommitId`（MR head）。**严禁使用 `startSourceCommitId`**——那是 MR 创建时的旧值，不是当前评审的 diff 端点。
3. MR 不存在或无权限：明确报错并停止，不进入取 diff。
4. 向用户报告：MR 标题、状态（原始值）、源/目标分支、`repoFullName`（形如 `projName/repoName`，注意 `projName` 是项目标识而非仓库名）。状态非开启时明确提醒（已合并/已关闭的 MR 仍可评审，但回帖可能受限）。

## 3. 获取并拼装 diff：双路径（用户确认制切换）

获取 diff 有两条路径，**优先建议在 clone 的仓库内进行评审（主路径）**：

| 场景                                                                                                 | 走向                                                                                                                                        |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 当前工作目录（或用户显式给的路径）是 git 仓库，且 `git remote -v` 某 remote 的 URL 含 `repoFullName` | 主路径（§3.2，默认，无需额外确认）                                                                                                          |
| 当前目录不是该 MR 的仓库                                                                             | **优先建议用户在 clone 的仓库内执行本评审**（或提供 clone 路径）；用户确无本地 clone → 告知回退路径缺点并**经用户确认**后走回退路径（§3.3） |
| 主路径中途失败（fetch×2 / check-diff 一致性失败 / match=false×2）                                    | **禁止自动回退**：停下报告失败步骤与具体原因，向用户告知回退路径缺点，询问是否回退；用户确认后才走回退路径（§3.3）                          |

**回退路径的缺点（每次询问时必须如实告知，不粉饰）**：a) **慢**——`merge_file_diff` 返回全文级上下文且需 LLM 逐字符转录落盘，20 个文件量级的 MR 需半小时以上；b) **大文件易失败**——超大文件转录易截断/抄错，超限文件（`codeLineExceed=true`）只能跳过并转人工到 MR 页面评审。

工作目录命名固定为 `crh-<mergeId>`，**已存在直接复用**（同一 MR 重跑不新建目录、不问用户是否复用）：

```powershell
# PowerShell
$work = Join-Path $env:TEMP "crh-$mergeId"
New-Item -ItemType Directory -Force -Path $work | Out-Null
```

```bash
# bash
work="${TMPDIR:-/tmp}/crh-${mergeId}"
mkdir -p "$work"
```

**幂等短路**：目录已存在且含 `output/submission.json` → 上次评审已提交、回帖未完成 → **跳过本节**，直接读该文件进入 §6 幂等回帖。仅当用户明确要求"重新评审"时，删除旧产物（含 `output/submission.json`）再走完整流程。

### 3.1 拉取变更文件列表并落盘（两条路径共用）

分页调 `merge_file_changes(mergeId, pageNum, pageSize)`（pageNum 从 1 起，`pageSize` 建议 50 减少页数），**每页把 MCP 返回的完整字符串原样经 stdin 交给脚本落盘为 `manifest-<pageNum>.json`**：

> **落盘唯一通道：`scripts/save-raw.mjs`。** 严禁用 write 工具手工重建这段 JSON——
> MCP 返回落在会话上下文里，让 LLM 逐字符转录超大 JSON 既慢又易错（缺引号/截断/摘抄，
> to-diff 对账时才暴露）。正确做法是**原样透传**：把 MCP 返回的完整字符串经 stdin 交给脚本，
> 脚本负责 `JSON.parse` 合法性、结构校验、规范化落盘。脚本 stdout 输出摘要；失败会带精确
> 错误（非法 JSON 给 position + 出错片段，结构错误给缺哪个字段），按提示修正后重试（≤2 次）。

```bash
# bash：把 MCP 返回粘贴到 heredoc 原样传入
node <skill-dir>/scripts/save-raw.mjs manifest <work-dir>/manifest-1.json <<'EOF'
{ 整段 MCP 返回，原样粘贴，不要改写 }
EOF
```

```powershell
# PowerShell：把 MCP 返回作为 here-string 传入
@'
{ 整段 MCP 返回，原样粘贴，不要改写 }
'@ | node <skill-dir>/scripts/save-raw.mjs manifest <work-dir>/manifest-1.json
```

脚本会校验 `data.dataList` 为非空数组且每条含 `fileName`。翻页直到取完全部文件；以页面返回的 `dataCount`/`dataList` 实际条数判断是否还有下一页，不得截断。

### 3.2 主路径：git 直取（强烈建议）

在本地仓库用 MR 的 diff 窗口（`<targetCommitId>...<resourceCommitId>`）直接生成 unified diff，毫秒级完成、零转录。

1. **fetch 源分支**（在本地仓库执行；只更新 remote-tracking refs 与对象库，不动工作区、不 pull/push/checkout）：

   ```bash
   git -C <repo> fetch <remote> <resourceBranchName>
   # 分支已删时兜底（fetch by SHA，不保证成功）：
   git -C <repo> fetch <remote> <resourceCommitId>
   ```

   fetch 重试 ≤2 次；仍失败**不自动回退**——报告错误原因、按 §3 开头告知回退缺点、经用户确认后走 §3.3。

2. **对账并生成**（`check-diff.mjs`：一致性校验 → numstat 三层对账 → 三类分流 → git 原生 `--output` 生成）：

   ```bash
   node <skill-dir>/scripts/check-diff.mjs <work-dir> \
     --repo <repo> --base <targetCommitId> --head <resourceCommitId> \
     -o <work-dir>/review.diff
   ```

   - `--base`/`--head` 用 §2 第 2 条提取的 commitId；
   - stdout 摘要 `match: true` 才算通过 → 进 §3.4；
   - `match: false`（exit 1）：摘要的 `missing[]`/`extra[]`/`lineMismatch[]` 列明每个不一致文件与 expected/actual。重试 ≤2 次（重 fetch / 核对 manifest 落盘）仍失败 → **不自动回退**——列出全部差异明细、按 §3 开头告知回退缺点、经用户确认后走 §3.3；
   - `binary[]` 非空：这些文件是二进制（numstat 为 `-`，git 无法生成文本 diff），不出现在评审界面，最终简报中告知用户需人工到 MR 页面查看；
   - **两类文件不进 review.diff**，由脚本落盘到 `ignored.json`（与 review.diff 同目录，元素形如 `{ file, add, del, kind }`）：
     - `kind="generic"`（摘要 `ignored[]`）：lock 文件 / 编辑器配置；
     - `kind="sdd"`（摘要 `sddIgnored[]`）：SDD 规范固定文件（`docs/sdd-state.yaml`、`docs/prd-index.md`、`docs/specs/*/adrs/**`、`docs/specs/*/api/**`、`docs/specs/*/items/**`）——**物理隔离**：不进 review.diff → 不在 `pr.index.txt` → 你不会有机会为其生成评论；
       `render` 在评审界面以两个"仅展示·不评审"占位组（SDD 组 + 通用组）列出，保证用户提交的文件在界面上一一可对账。

### 3.3 回退路径：MCP 逐文件（经用户确认后使用）

**MCP 工具的返回是 Gerrit 风格结构化 JSON（`ab`/`a`/`b` 行数组 + `hunk` 行号），不是文本 diff**。

#### 3.3.1 逐文件取 diff 并落盘

按 manifest 合并后的文件顺序（第 i 个文件，i 从 0 起），对每个变更文件调 `merge_file_diff(mergeId, fileName)`，**把 MCP 返回的完整字符串原样经 stdin 交给脚本落盘为 `diffs/<i>.json`**（方式同 §3.1，kind 用 `diff`）：

```bash
node <skill-dir>/scripts/save-raw.mjs diff <work-dir>/diffs/<i>.json <<'EOF'
{ 整段 MCP 返回，原样粘贴，不要改写 }
EOF
```

脚本会校验 `data.content` 为数组且每块含 `ab`/`a`/`b`。

- 若返回 `codeLineExceed: true`：该文件 diff 超限不完整，仍正常落盘（脚本会跳过它并在摘要中列出），最后明确告知用户这些文件需人工到 MR 页面评审。
- 空文件（`content: []`）正常落盘。
- **两类文件做物理隔离（只读占位组）**，`to-diff.mjs` 自动跳过，**不进 review.diff、不做 AI 分析**，可不调 `merge_file_diff`（省请求），manifest 命中时直接跳过落盘：
  - **通用大文件**（`kind="generic"`）：`pnpm-lock.yaml` 等 lock 文件、`.vscode/*`、`.idea/*` 等编辑器配置；
  - **SDD 规范固定文件**（`kind="sdd"`）：`docs/sdd-state.yaml`、`docs/prd-index.md`、`docs/specs/*/adrs/**`、`docs/specs/*/api/**`、`docs/specs/*/items/**`——物理隔离，不进 index，你无法为其生成评论。
    `to-diff.mjs` 把两类文件的信息（文件名+变更行数+kind）写入 `ignored.json`（与 review.diff 同目录），`render` 以两个"仅展示·不评审"占位组列出（SDD 组在前），保证用户提交的文件在界面上一一可对账。

#### 3.3.2 转换与对账

```bash
node <skill-dir>/scripts/to-diff.mjs <work-dir> -o review.diff
```

脚本做的事：合并 manifest 分页 → 尾部空串修正（研发云会把文件末尾换行塞成 `b`/`ab` 尾部 `""`）→ 顺序指针遍历生成带行号的 hunk → 按 diffType 补文件头外壳 → 与 `addLines`/`delLines` 对账。

- stdout 摘要 `match: true` 才算通过；`match: false` 时**不要手工修补 review.diff**。落盘已由 save-raw.mjs 保证是合法 JSON，此时多为**内容级不完整**（文件被截断/摘抄/抄错字段）——回到 §3.3.1 用 save-raw 重新原样落盘后再重跑（≤2 次）；
- `skipped`（超限）、`ignored`（通用大文件）与 `sddIgnored`（SDD 规范文件）非空时，在最终简报中列明对应的文件。

### 3.4 索引校验（两条路径共用）

```bash
node <codefree-review-helper-dist>/codefree-review-helper.mjs index review.diff -o pr.index.txt
```

解析失败或 0 change：主路径回 §3.2 重跑 `check-diff.mjs`、回退路径按 §3.3.2 的规则重试（均 ≤2 次）；diff 为空（MR 无变更）：明确报错并停止。

## 4. 索引与切分

1. 读 `pr.index.txt`：每行 `[编号] +/- L<行号>: <内容>`，按 `## 文件名` 分组。
2. 按 [references/split.md](references/split.md) 的规则生成 `split.json`（单 JSON 对象）：
   - 默认 `deps-first` 排序；用户指定 `tests/docs-first` 时遵循；
   - 每个编号恰好归入一组，连续编号用区间写法 `"0-23"`；
   - 每组 `description` 说明"这组为何在此、评审时看什么"；
   - `draftComments` 可选：仅限 diff 能支撑的具体问题，锚定同组内的一个 `change`；
   - `rewrites` 可选（实验特性）：组级 `[{ changes, title?, rewrite }]`，评审界面把被覆盖的变更行原位替换为等价且更聚焦的 Markdown 表达，代码始终一键可达。仅当用户要求 rewrites 时生成；用户自带 rewrite 提示词时优先遵循，否则按 [references/rewrite.md](references/rewrite.md) 的规范生成；
   - **输出语言**：`description`、`draftComments[].body` 与 `rewrites[].rewrite`/`title` 用简体中文（代码标识符、命令、API 名等专有名词保持原文）。

**SDD 规范固定文件（兜底约束）**：SDD 过程文档（`docs/sdd-state.yaml`、`docs/prd-index.md`、`docs/specs/*/adrs/**`、`docs/specs/*/api/**`、`docs/specs/*/items/**`）已由 §3 的脚本**物理隔离**——不进 review.diff，`pr.index.txt` 里不会有它们的变更编号，你**无法**为其生成 `draftComments`。

若因手工介入（如用户自带 diff 文件）它们仍出现在 index 中：**一律不生成 `draftComments`，不做内容级 AI 评论分析，不存在任何例外**（曾因"字段/结构明显错误"的例外条款失控，实测 MR 1747319 有 4 条草稿全部锚在 SDD 文件上）。这类变更正常参与分组以保证 diff 完整覆盖，组 `description` 只写"SDD 规范文件（仅展示）"，不描述内容。

```json
{
  "groups": [
    {
      "description": "先加版本选择的基础数据，让后续升级流程有稳定输入",
      "changes": ["0-4"],
      "draftComments": [{ "change": 3, "body": "这个默认值会改变存量配置的行为，需要确认。" }]
    }
  ]
}
```

## 5. split 验证与 render

### 5.0 工作目录硬性约束（先于一切）

评审工作目录必须位于系统临时目录，**命名遵循 §3 的 `crh-<mergeId>` 规范**，**禁止在用户仓库或项目目录内创建**——评审产物（diff/split/子补丁/submission.json）不得进入 git 跟踪范围。发现工作目录在仓库内时，先迁移到临时目录再继续。

### 5.1 split

```bash
node <codefree-review-helper-dist>/codefree-review-helper.mjs split review.diff split.json -o output/
```

`split` 自带组合验证（子 patch 按序应用 == 原 diff）。失败时按报错修正 `split.json` 重试（≤2 次）。

**传递只读占位组清单**：若 review.diff 同目录有 `ignored.json`（含两类：`kind="generic"` 通用大文件、`kind="sdd"` SDD 规范文件；主路径由 `check-diff.mjs` 生成、回退路径由 `to-diff.mjs` 生成），把它拷入 `output/`，`render` 才会在评审界面列出两个"仅展示·不评审"占位组（SDD 组在前）。无 `ignored.json` 时跳过本步。

```bash
# bash
[ -f ignored.json ] && cp ignored.json output/ignored.json
# PowerShell
if (Test-Path ignored.json) { Copy-Item ignored.json output/ignored.json }
```

### 5.2 render：后台静默启动（默认自动开浏览器）

`render` 无限期阻塞等待人工评审，前台跑会被会话超时杀掉、服务随之死亡。后台启动（记录 PID 供 §5.3 轮询用）并重定向留存：

```powershell
# PowerShell
$p = Start-Process -FilePath node -ArgumentList "<codefree-review-helper-dist>/codefree-review-helper.mjs","render","<output-dir>" -WindowStyle Hidden -RedirectStandardOutput render-stdout.log -RedirectStandardError render-stderr.log -PassThru
"render PID=$($p.Id)"
```

```bash
# bash
nohup node <codefree-review-helper-dist>/codefree-review-helper.mjs render <output-dir> > render-stdout.log 2> render-stderr.log &
echo "render PID=$!"
```

- 目录模式下提交结果写入 `<output-dir>/submission.json`——这是本流程的核心交接通道；
- **启动后保持静默**：render 默认自动打开浏览器，**不输出"评审界面已启动…"之类的任何等待提示**，直接进入 §5.3 轮询。仅当以 `--no-open` 启动（§5.4 重启场景）时，才把评审链接（render 日志里打印的 URL）转告用户；
- **不要代替用户提交**；
- **提交后 render 进程自动退出是设计行为**：用户在界面点提交 → 结果落盘 `submission.json` → render 服务 500ms 后自动关闭、进程随之退出。此后"进程不存在 + 端口拒绝连接"**不是故障**；
- 端口冲突时用 `-p <端口>` 换端口；
- **重启服务时必须加 `--no-open`**（见 §5.4）：重复开新 Tab 会丢失用户旧页面里的评论状态。

### 5.3 等待评审提交（分段轮询 submission.json）

render 启动后**立即开始分段阻塞轮询**，全程静默等待用户评审，不输出任何进度提示：

```powershell
# PowerShell：单轮 ≤100s（在 shell 工具默认超时内）；未命中就再跑一轮，直到出现
$deadline = (Get-Date).AddSeconds(100)
while ((Get-Date) -lt $deadline) {
  if (Test-Path "<work-dir>/output/submission.json") { "SUBMITTED"; break }
  if (-not (Get-Process -Id <render-pid> -ErrorAction SilentlyContinue)) { "RENDER_EXITED"; break }
  Start-Sleep -Seconds 5
}
```

```bash
# bash
end=$((SECONDS + 100))
while [ $SECONDS -lt $end ]; do
  [ -f "<work-dir>/output/submission.json" ] && { echo SUBMITTED; break; }
  kill -0 <render-pid> 2>/dev/null || { echo RENDER_EXITED; break; }
  sleep 5
done
```

- **SUBMITTED**（或轮询间隙用户说"已提交"）：读 JSON → 进入 §6 回帖。**回帖完成前不要删除该文件**（幂等重跑的依据）。以文件为准：用户说已提交但文件不存在时继续轮询；
- **RENDER_EXITED**：render 进程退出——先查 `submission.json`：存在 → 用户已提交（正常，等价 SUBMITTED）；不存在 → 异常，停下向用户报告（查 render 日志、问用户是否提交过），**禁止擅自重启 render**；
- 无输出（单轮超时）：**立即发起下一轮**，持续到 SUBMITTED / RENDER_EXITED / 用户主动说话；
- **提交完成后禁止重启 render**：重启会重开浏览器标签、干扰用户，且新会话可能造成二次提交覆盖 `submission.json`。

submission JSON 结构：

- `comments[]`：最终评论（用户自己的 + 接受的草稿），字段 `file / line / side / body`；
- `draftComments[]`：各草稿的 accepted / rejected / pending 状态。

### 5.4 评审提交失败 / 服务异常停止

**触发条件仅限**：用户报"提交失败"、或界面显示"评审提交失败"提示、或 render 进程退出且 `submission.json` **不存在**（§5.3）。用户已提交（`submission.json` 出现）后的进程退出属正常（§5.2），**不走本节**。

按以下顺序重启：

1. **先删旧 submission.json**（防重启后读到旧评审）；
2. 确认旧 render 进程已退出、端口未被占用（`Get-Process node` / `ps`），或直接用 `-p` 换端口；
3. 按 §5.2 重新后台启动，**必须加 `--no-open`**——用户的评审界面还开着，评论都在旧页面里；重复开新 Tab 会得到一个空白界面；
4. 请用户在**原来的界面**点"重试"（评论保留，无需重填）。仅当用户确认界面已关闭时，才去掉 `--no-open` 重开 Tab（评论需重填），回到 §5.3 继续轮询。

## 6. 评审提交后：回帖

### 6.1 空评论

`comments` 为空：明确告知"评审无评论"，停止，不调用任何写接口。

### 6.2 去重

对每条评论计算 marker = sha256(`sub|file|line|side|body`) 的前 16 位十六进制；先调 `search_mr_global_comment_list` + `search_mr_row_comment_list` 收集 MR 上已有评论中的 marker（形如 `<!-- codefree-review-helper:xxxxxxxxxxxxxxxx -->`），命中的跳过并计入"重复"。

### 6.3 简报与确认

向用户简报后**等待确认**再发送：

- 目标：`<repoFullName>` MR `<mergeId>`（标题）；
- 计划：行内评论 n1 条（side=additions）、全局评论 n2 条（side=deletions 及降级）、跳过重复 d 条；
- 每条评论的 file:line 与正文摘要。

### 6.4 发送映射

| 评论             | 工具与参数                                                                                                                                                                                                                                                                                                                                            |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `side=additions` | `add_mr_row_comment`：`filePath=file`，`startLine=endLine=line`（新文件 1-based 行号，与 submission 的 `line` 语义一致），`rowComment=<body>\n\n<!-- codefree-review-helper:<marker> -->`，`newThread=1`（**T4 实测必填**，缺省返回 `code 2005 必填参数不能为空`），附 `repoFullName`、`mergeId`、`branchName`、`commitId`、`diffType`（来源见 §6.5） |
| `side=deletions` | `add_mr_global_comment`：正文 `**<file>:<line>（删除侧）**\n\n<body>\n\n<!-- codefree-review-helper:<marker> -->`                                                                                                                                                                                                                                     |
| 行内发送失败     | 降级 `add_mr_global_comment`：正文 `**<file>:<line>**\n\n<body>\n\n<!-- codefree-review-helper:<marker> -->`，计入"降级"                                                                                                                                                                                                                              |

发送顺序按 comments 数组顺序逐条执行；单条失败不中断其余评论。

### 6.5 必填元数据（实测来源）

| 参数           | 来源                                                                  |
| -------------- | --------------------------------------------------------------------- |
| `repoFullName` | `get_mr_info` 返回的 `repoFullName`（格式一般为 `projName/repoName`） |
| `mergeId`      | 用户输入 / URL 解析                                                   |
| `branchName`   | `get_mr_info` 返回的 `resourceBranchName`（源分支名）                 |
| `commitId`     | `merge_file_changes` 该文件条目的 `currentCommitId`                   |
| `diffType`     | `merge_file_changes` 该文件条目的 `diffType`                          |

### 6.6 结果简报

发送完成后向用户报告：成功行内 x 条、全局 y 条（含降级 z 条）、跳过重复 d 条、失败清单（file:line + 错误）。全部失败时如实说明，不粉饰。

## 7. 兜底场景

- **本地仓库评审**：用户给了本地仓库与分支范围时，`git diff <base>...<head> > review.diff` 直接进入 §4（跳过 §2 §3）；
- **直接给 diff 文件**：用户给了 `.diff`/`.patch` 文件路径时直接进入 §4。

## 8. 错误处理

- 每步失败：指出失败步骤（定位 / 取 diff / 拼装 / 切分 / 验证 / 渲染 / 回帖）+ 错误信息 + 用户能做什么；
- 任一步连续失败 2 次后停止，把现场（已生成的文件路径、最后一条错误）交代清楚；
- 平台工具报错码与信息原样转述给用户，不要猜测性重试。
