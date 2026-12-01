# codefree-review-helper 设计文档

> **前身**：fork 自 neutree-ai 的 reviewdeck（基于 ClaudeCode + GitHub/GitLab 的大 diff 评审工具）。2026-11 起转型为 **CodeFree + 研发云** 本地评审工具并更名；NAP 多用户形态与 serve 服务端已删除，仅保留本地 CLI。
>
> **文档地位**：本仓库唯一设计文档，作为单一事实源，承载需求、方案、任务、AC 与验收结果；实测结论直接回填本文件，禁止新建其他设计/验收文档。

## 1. 定位

把大型 PR/MR diff 按 LLM 分组切成有序、可评审的子补丁，配套本地浏览器评审界面；评审提交后由 agent 把评论发回研发云 MR。

- 主场景：研发云 MR 评审（输入 MR 链接或 `repoFullName + mergeId`）；
- 次场景：本地仓库 diff、直接提供 `.diff` 文件；
- 非目标：不做服务端/多用户模式；不创建/合并/关闭 MR；不推送代码；
- **仅限 CodeFree 环境**：skill 与工具面向 CodeFree 会话（本地 CLI），其他 agent 软件不提供支持。

## 2. 端到端流程

```
用户："帮我 review 这个 MR：<链接 / repoFullName+mergeId>"
  ① 定位 MR ──── 研发云 MCP：get_mr_info（标题/状态/分支/repoFullName/targetCommitId/resourceCommitId）
  ② 获取 diff ── 双路径（自动选择，见 §3.2）：
       主路径（本地有该 MR 的仓库 clone）：manifest 落盘（save-raw，量小）
         → git fetch 源分支 → scripts/check-diff.mjs（numstat 对账 + 三类分流 + 生成 review.diff）
       回退路径（fetch 失败 / 对账失败）：MCP 逐文件
         → merge_file_changes（分页）→ merge_file_diff 逐文件
         → scripts/save-raw.mjs 强制原样落盘（校验）→ scripts/to-diff.mjs 转 unified diff → review.diff
       两条路径产物一致：review.diff + ignored.json（同类分流：正常 / 通用大文件 / SDD 规范文件）
  ③ 索引 ─────── codefree-review-helper index review.diff > pr.index.txt
  ④ 切分 ─────── CodeFree 按 references/split.md 生成 split.json（groups + draftComments）
  ⑤ 验证渲染 ─── codefree-review-helper split review.diff split.json -o output/
                  → render output/（后台，浏览器评审界面）
  ⑥ 评审提交 ─── 用户浏览器逐组评审 → output/submission.json 落盘（agent 轮询）
  ⑦ 回帖 ─────── 研发云 MCP：去重（marker）→ additions 行内 → 失败/deletions 全局 → 简报
```

## 3. 关键设计

### 3.1 MR 定位

- 输入优先级：`repoFullName + mergeId` > MR 链接（正则提取 `mergeId`，链接形如 `/code/{projId}/CodeMergeView/{mergeId}/...`）> 模糊描述（列候选让用户确认）；
- 一律 `get_mr_info(mergeId)` 直查：**列表接口 status 枚举与实际值失配**（实测 MR 状态 7，按文档枚举 0/1/2 查不到），状态按原始值向用户报告；
- MR 不存在/无权限（`code 3068`）→ 报错停止。

### 3.2 diff 获取与转换：双路径（主路径 = git 直取（强烈建议），回退路径 = MCP 逐文件）

#### 3.2.1 主路径：git 直取（T25 引入，实测 MR 1761298 全链路通过）

**动机（现有 MCP 路径慢的根因，实测确认）**：`merge_file_diff` 返回的是**全文级上下文**——实测某文件实际变更仅 13+/5-，MCP 却返回几乎整个文件（`ab` 数组数百行），数据量比实际变更大 1~2 个数量级；且 MCP 返回必须经 LLM 转录落盘（save-raw stdin 透传），20 个文件的 MR 半小时无法完成。git 直取只输出紧凑 hunk，毫秒级、零转录。

**路径选择（用户确认制，skill 指令层实现）**：

| 场景                                                                                                   | 行为                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 当前工作目录（或用户显式给的路径）是 git 仓库，且 `git remote -v` 某个 remote 的 URL 含 `repoFullName` | 主路径（默认，无需额外确认）                                                                                                                    |
| 当前目录不是该 MR 的仓库                                                                               | **优先建议用户在 clone 的仓库内执行本评审**（或提供 clone 路径）；用户确无本地 clone → 向用户如实告知回退路径的缺点，**用户确认后**才走回退路径 |
| 主路径中途失败（fetch×2 / check-diff 一致性失败 / match=false×2）                                      | **禁止自动回退**：停下报告失败步骤与具体原因，向用户告知回退路径的缺点，询问是否回退；用户确认后才回退                                          |

**回退路径的缺点（每次询问时必须如实告知，不粉饰）**：a) **慢**——`merge_file_diff` 返回全文级上下文且需 LLM 逐字符转录落盘，20 个文件量级的 MR 需半小时以上；b) **大文件易失败**——超大文件转录易截断/抄错，超限文件（`codeLineExceed=true`）只能跳过并转人工到 MR 页面评审。

**主流程**：

1. `get_mr_info(mergeId)` → 取 `repoFullName`、`resourceBranchName`、`targetCommitId`（diff 基线）、`resourceCommitId`（MR head）。**不得用 `startSourceCommitId`**（MR 创建时的旧值）；
2. 定位本地仓库：优先当前工作目录；不是目标仓库时**优先建议用户切到 clone 仓库内执行（或给出 clone 路径）**；用户确无 clone → 告知回退缺点并经用户确认后走回退路径；
3. `merge_file_changes` 分页（建议 `pageSize=50` 减页数）→ 每页经 `save-raw.mjs manifest` 落盘 `manifest-<n>.json`（量小，仅文件名+行数+commit 元数据）；
4. `git fetch <remote> <resourceBranchName>`（在用户仓库执行；仅更新 remote-tracking refs 与对象库，**不动工作区、不 pull/push/checkout**）。源分支头前移无碍——MR 的 `resourceCommitId` 在分支历史里可达（实测已合并 MR 1761298 仍可达）。分支已删时尝试 `git fetch <remote> <resourceCommitId>`（fetch by SHA，不保证成功）；fetch 重试 ≤2 次，**仍失败不自动回退**——报告错误原因、告知回退缺点、经用户确认后才回退；
5. `node scripts/check-diff.mjs <data-dir> --repo <repo-path> --base <targetCommitId> --head <resourceCommitId> -o review.diff`，脚本做四件事：
   - **一致性校验**：manifest 所有条目的 `compareCommitId`/`currentCommitId` 必须全等且等于 `--base`/`--head`（不等 → 报错并停止，不猜；经用户确认后才回退）；
   - **对账（不轻信，三层）**：a) `git cat-file -e` 确认 base/head 对象本地存在；b) `git diff --numstat --no-renames <base>...<head>` 的文件集与 manifest 非 ignored 文件集**全等**（missing/extra 均为空）；c) 每文件 adds/dels 行数与 manifest `addLines`/`delLines` **全等**；
   - **ignored 分流**：按共享的 IGNORE_GLOBS（§3.2.3）把 lock/编辑器配置文件从 review.diff 剔除，`{ file, add, del }` 记入 `ignored.json`（与 MCP 路径产物一致，render 底部占位组复用 T24 行为）；
   - **生成 review.diff**：`git -c core.quotepath=false diff --no-renames <base>...<head> --output=<full.diff>`（**必须用 git 原生 `--output`，禁止 PowerShell 管道 `| Out-File`——实测 UTF-8 输出被按 GBK 解码产生 mojibake**；`--output` 由 git 直接写文件，零编码转换），再按 `diff --git` 边界切分、过滤 ignored 文件后拼出 `review.diff`；
   - stdout 一行 JSON 摘要 `{ files, ignored[], binary[], missing[], extra[], lineMismatch[], expectedAdd, expectedDel, actualAdd, actualDel, match }`；`match=false` 退出码 1 并列明每个不一致文件的 expected/actual。binary 文件（numstat 为 `-`）单独列入 `binary[]` 提示人工关注，行数不参与对账；
   - `match=false` 重试 ≤2 次（重 fetch/核对 manifest 落盘）仍失败 → **不自动回退**——列出全部差异明细，经用户确认后才回退；
6. `match=true` → CLI `index`（§3 索引步骤）→ 后续与现有流程完全一致。

**实测关键数据（MR 1761298，fzp-next，已合并）**：manifest 2 文件 `docs/sdd-state.yaml`(+18/-13)、`approval.tsx`(+13/-5)；`merge-base(target, resource) = targetCommitId`；git diff hunk 行号与 MCP hunk（66-71→66-74 / 73-83→76-91 / 127-133→135-141）逐项全等；CLI index 49 条变更 = 31+18 零误差。

#### 3.2.2 回退路径：MCP 逐文件（现状保留，SKILL.md 现有 §3 MCP 流程不变）

`merge_file_diff` 返回 **Gerrit 风格结构化 JSON**（`ab`/`a`/`b` 行数组 + `hunk` 行号），不是文本 diff。转换算法（实测 440/440 行对账通过）：

**落盘通道（save-raw.mjs）**：MCP 返回落在会话上下文，若让 LLM 用 write 工具"重写"这段 JSON 落盘，等于逐字符转录超大文本——又慢又易错（实测 0.json/3.json 因 LLM 转录缺引号/截断导致 JSON.parse 失败，to-diff 对账 `match:false` 才暴露）。save-raw.mjs 把"转录"改为"透传 + 校验"：LLM 把 MCP 返回的**完整字符串经 stdin 原样**交给脚本，脚本负责 `JSON.parse` 合法性、结构校验（manifest 校验 `data.dataList`，diff 校验 `data.content` 含 `ab/a/b`）、规范化落盘；失败带精确错误（非法 JSON 给 position + 片段，结构错误给缺哪个字段）。

to-diff 转换（实测 440/440 行对账通过）：

1. **尾部空串修正**：`sum(ab+b)` 超过 `hunk.newEnd` 时从尾部丢弃空串；
2. **顺序指针遍历**：每块按 `ab → a → b` 输出 context/-/+ 行，行号累进；
3. **文件头外壳**：按 `diffType`（A/D/E）生成 `diff --git` + `new/deleted file mode` + `---`/`+++` 头；
4. **硬约定**：新增文件 hunk 头必须 `@@ -0,0 ...`、删除文件必须 `@@ ... +0,0`——切分器依赖该信号计算子 hunk 行号，错误格式会导致 split 验证错位 1 行；
5. 对账：转换后 `+/-` 行数必须等于源数据行数，不等即报错。

要点：`pageSize` 默认 10 按分页循环取全量；`codeLineExceed=true`（超限截断）的文件跳过并提示人工评审；空 MR 报错停止。

#### 3.2.3 双路径统一的文件分流与共享忽略规则（T29 起为三类）

两条路径对"哪些文件进 review.diff"的判断必须一致，由共享模块 `skills/codefree-review-helper/scripts/lib/ignore-rules.mjs` 保证（`to-diff.mjs` 回退路径与 `check-diff.mjs` 主路径共同引用，随 npm 包 `files` 中的 `skills/` 发布）。分流为三类：

| 类别         | 判定                                    | 去向                                                                                                             |
| ------------ | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 正常文件     | 其余全部                                | 进 review.diff → index → 评审卡片组                                                                              |
| 通用大文件   | `IGNORE_GLOBS`（lock/编辑器配置）       | 不进 review.diff；`ignored.json`（`kind=generic`）；render「通用文件（仅展示，不评审）」占位组                   |
| SDD 规范文件 | `SDD_GLOBS`（SDD 数字员工固定产出位置） | 不进 review.diff；`ignored.json`（`kind=sdd`）；render「SDD 规范文件（仅展示，不评审）」占位组（排在通用组之前） |

**glob 语义（T29 实测定案）**：

- `globToRegExp`：`*` 不跨目录段（`[^/]*`），`**` 跨（`.*`）。**初版实现的 `**` 转换有 bug**——`**` 先被替换成 `.*`，随后 `.replace(/\*/g, "[^/]*")` 又把其中的 `*` 二次替换成 `.[^/]*`，实际**不跨段**；现有 `IGNORE_GLOBS` 无 `**` 故从未暴露。改为占位符法：`**`→占位符、`*`→`[^/]*`、占位符→`.*`；
- 通用 `IGNORE`：**任意层级命中**（`web/pnpm-lock.yaml` 命中 `pnpm-lock.yaml`）——monorepo 每个子包的 lock 都需排除；
- SDD：**根锚定**（`^pattern$`，不带"任意前缀"分支）——SDD 产物位置固定在仓库根 `docs/`，`frontend/docs/sdd-state.yaml` 不应算 SDD 文件。

**SDD_GLOBS（5 条）**：

```
docs/sdd-state.yaml
docs/prd-index.md
docs/specs/*/adrs/**
docs/specs/*/api/**
docs/specs/*/items/**
```

末段用 `**` 才能覆盖深层文件（如 `items/<uuid>/reports/gate3-report.md`）；实测 MR 1747319 的 `gate3-report.md` 正因清单字面 `items/*` 漏匹配而进入评审。`docs/specs/<SPEC>/tasks.md`、`spec.md`、`design.md` 等仍可评审（不命中）。

**ignored.json 结构**：`[{ file, add, del, kind?: "generic" | "sdd" }]`，`kind` 缺省 `generic`（兼容旧落盘与手写文件）；无忽略文件时落空数组 `[]`（render 不追加任何占位组）。

**物理隔离取代"指令约束不评论"**：SDD 文件不进 review.diff → 不在 `pr.index.txt` → split 的 change 编号里不存在 → agent 没有物理机会为其生成 `draftComments`。初版设计（T23）靠 SKILL 指令约束"SDD 不生成 AI 评论"，实测 MR 1747319 有 4 条草稿全部锚在 SDD 文件上（`docs/sdd-state.yaml` ×2、`items/*/reports/gate3-report.md` ×2），例外条款（"字段/结构明显错误"）失控，故改为物理隔离。

### 3.3 切分与浏览器评审

- `index` 输出 `## <file>` + `[index] +/- L<lineNo>: <content>` 编号清单；切分规则见 `skills/codefree-review-helper/references/split.md`（`deps-first` 默认、每组中文 description、draftComments 锚定同组 change）；
- `split` 自带组合验证（子 patch 按序应用 == 原 diff），失败修正 split.json 重试 ≤2 次；
- `render` 启动本地 HTTP 服务渲染评审界面（依赖 `dist/web` 产物，需先 `npm run build`）；
- **只读占位组（T24/T29）**：`render` 读取 `output/ignored.json`，按 `kind` 分组追加占位组（`SubPatch.referenceFiles` 标记、`referenceKind` 区分、diff 为空）：
  - `kind=sdd` → 「SDD 规范文件（仅展示，不评审）」，**排在通用组之前**（SDD 状态是本次评审的上下文基线）；
  - `kind=generic`（或 `kind` 缺省）→ 「通用文件（仅展示，不评审）」，即 T24 行为。
    UI 按文件占位列表渲染（文件名 + 新增/删除行数），禁用评论/评审入口；不参与评论计数与提交。两组说明文案按 kind 区分：SDD 组注明"SDD 数字员工生成的过程文档，不参与 AI 分析与评审，如需查看具体改动请到 MR 页面"。

### 3.4 提交交接（agent 与用户之间的可靠通道）

**submission.json 落盘**（`render` 核心机制，取代"读 stdout"）：

- 目录模式默认写 `<dir>/submission.json`，`-o <文件>` 可覆盖；stdin 模式仅显式 `-o` 时落盘（否则 stderr 警告）；
- 落盘在 HTTP 响应前，原子写（`.tmp` → 删旧 → rename），覆盖旧文件；
- `POST /api/submit`：非法 JSON → `400`；落盘失败 → `500` 且**服务器保持存活**可重试；成功 → `200` → 500ms 后关服务退出；stdout JSON 输出行为保留（后台运行重定向留存）。

**前端失败处理**：`submitReview` 非 2xx 抛含状态码错误；界面显示"评审提交失败"提示（评论保留在页面 state）+ "重试"按钮 + 提交中防重复点击。评论全量 POST，服务重启后重试无碍。

**agent 工作流**（SKILL.md §5，硬性约束）：

- 评审工作目录必须在系统临时目录，命名固定 `crh-<mergeId>`（已存在直接复用，不新建、不问用户）；禁止进用户仓库（防 git 污染）；
- **幂等短路**：目录已存在且含 `output/submission.json` → 上次评审已提交、回帖未完成 → 直接进回帖（§3.5）；仅用户明确要求"重新评审"时才删旧产物重走；
- render 必须**后台静默启动**（前台会被会话超时杀掉），记录 PID；**不输出"评审界面已启动…"类等待提示**（render 默认自动开浏览器）；
- **提交后 render 进程自动退出是设计行为**（提交落盘 → 500ms 后关服务退出），"进程不存在 + 端口拒绝"不是故障；
- **分段阻塞轮询** `submission.json`（单轮 ≤100s，未命中自动下一轮，直到出现/进程退出/用户说话）；进程退出先查文件：存在 → 正常提交，不存在 → 异常（报告用户，禁止擅自重启）；
- 回帖完成前不删该文件（幂等重跑依据）；
- **重启服务必须加 `--no-open`**：用户旧界面还开着（评论在旧 Tab 内存里），重复开新 Tab 是空白界面；仅界面已关闭才去掉 `--no-open`；
- 重启顺序：删旧 `submission.json` → 确认端口 → 后台启动 → 请用户在原界面点"重试"；
- **交互原则**：除意外（回退路径/网络/平台错误/MCP 不可用/重试 2 次仍失败）与发送评论前确认、用户主动说话外，不询问、不确认、不输出等待提示，直接按流程走完。

### 3.5 评论回帖

submission `comments[]`（用户评论 + 已接受草稿）→ 研发云 MCP：

| submission 字段 | 研发云参数                                                                          |
| --------------- | ----------------------------------------------------------------------------------- |
| `file`          | `filePath`（行内）/ 正文标注（全局）                                                |
| `line`          | `startLine` = `endLine`（新文件 1-based，实测落点正确）                             |
| `side`          | additions → 行内；deletions / 行内失败 → 全局（正文 `**<file>:<line>（删除侧）**`） |
| `body`          | `rowComment`（正文 + 去重 marker）                                                  |

- 必填元数据：`repoFullName`、`mergeId`、`branchName`（`get_mr_info.resourceBranchName`）、`commitId`（`currentCommitId`）、`diffType`；**`newThread=1` 是隐藏必填**（schema 未标注，缺省报 `code 2005`）；
- 去重 marker：sha256(`sub|file|line|side|body`) 前 16 位 hex，以 `<!-- codefree-review-helper:<marker> -->` 附正文尾部；发送前查已有评论 marker 集合，命中跳过 → 幂等（实测复跑 2/2 计 duplicates，零新增）；
- 单条失败不中断其余，最终简报成功/降级/重复/失败计数；发送前向用户简报并确认。

### 3.6 安全边界（硬性）

- 写操作（发评论）仅限用户在会话中明确指定的 MR；
- 不创建/合并/关闭 MR，不推送代码，不修改仓库内容。

## 4. 实测关键结论（研发云 MCP）

### 4.1 fzp-next MR 1735339（2026-11-17/18）

- `merge_file_diff` 返回结构化 JSON（转换器已覆盖 E/A/空文件三种类型）；
- `merge_request_list` status 枚举失配 → 定位一律 `get_mr_info` 直查；
- `projName` 是项目标识（如 `gsyw-fqzyjczxt`），`repoFullName` = `项目标识/仓库名`；
- 行内评论落点实测正确（服务端回查 startLine 与 submission 一致，marker 落库）；
- 不存在的 mergeId → `code 3068`；
- 界面 bug：`expandUnchanged: true` 触发 `@pierre/diffs` 的 `loadDiffFiles is required` 崩溃，已改 `false` 规避；"展开更多上下文"按钮仍会崩（上游库限制，不阻塞主流程）。

### 4.2 git 直取主路径可行性（fzp-next MR 1761298，已合并，2026-11-26/27）

- `get_mr_info` 提供 `targetCommitId`（diff 基线）/ `resourceCommitId`（MR head）/ `resourceBranchName`；`startSourceCommitId` 是 MR 创建时的旧值，**不得用作 diff 端点**；
- `merge_file_changes` 每文件条目提供 `compareCommitId`/`currentCommitId`（diff 窗口）+ `addLines`/`delLines`，实测与 `get_mr_info` 的 target/resource 一致；
- 已合并 MR 的 `resourceCommitId` 在远端源分支历史里**仍可达**（源分支头前移到 `9070c54a` ≠ MR 的 `0b47ea0d`，但对象可达）——**必须用 commitId 定位，禁止用分支头**；
- `git diff <target>...<resource>` 与研发云 MR diff 语义逐项全等：文件集、+31/-18 行数、hunk 行号（66-71→66-74 / 73-83→76-91 / 127-133→135-141）；CLI index 49 条变更零误差；
- `merge_file_diff` 返回**全文级上下文**（实测 approval.tsx 变更 13+/5-，返回含几乎整个文件）——这是 MCP 逐文件路径慢的根因（数据量差 1~2 个数量级 + LLM 转录）；
- 编码坑：PowerShell 管道 `git diff | Out-File -Encoding utf8NoBOM` 产生 mojibake（UTF-8 输出按 console GBK 解码）；**必须 `git -c core.quotepath=false diff --output=<file>`**（git 原生写文件，零转换；`core.quotepath=false` 防中文文件名转义）；
- **子 agent 并行方案不采纳**（决策记录）：主路径（git 直取）毫秒级覆盖"本地有仓库"的主场景；回退路径低频且保持现状即可；子 agent 并行（调度 + 转录分散 + 校验开销）复杂度高、收益低，列为后续可选优化（若回退路径高频再考虑）。

## 5. 评审界面

- `lang="zh-CN"`，全界面中文（工具专有词保留：patch/diff/Split/Unified/Rewrite/Code/Wrap）；CLI stderr/fallback 输出同步中文；
- 主题：**shadcn neutral dark**——深色背景（`oklch(0.145 0 0)`）+ 白色主色（`primary oklch(0.922 0 0)` ≈ #e5e5e5），`color-scheme: dark` 使 diff 高亮走 github-dark；语义色（成功绿/待定黄/危险红）深底可读；
- 侧栏：patch 描述多行完整展示 + 悬停 tooltip；"评审 N 个 patch"单行；进度图例带文字（已接受/待定/已拒绝 + 悬停语义说明）；
- 侧栏宽度：可拖动调节（指针手柄），最小 240px、最大 720px，默认 320px，localStorage 持久化；
- 侧栏顶部：评审 Logo（白底大圆角矩形 + diff 评审抽象图形），同图用作 favicon（`src/web/public/favicon.svg`）；
- 设置：评审标题行右侧齿轮 popover（自动换行开关、对比视图分栏/合并；手写实现零新依赖；localStorage 持久化，key 前缀 `codefree-review-helper:review:*`）；
- 快捷键提示双平台（`⌘↵ / Ctrl+↵`）；
- LLM 输出中文：split/rewrite 参考文档与 SKILL.md 均有"输出语言"要求（description/draftComments 一律简体中文）。

## 6. 工程约定

- 工具链：[Vite+](https://vite.plus)（`vp install` / `vp test` / `vp check` / `vp dev`）；测试 Vitest，用例与源码同目录 `*.test.ts`；
- 质量：`npm run lint` = `vp test && vp check && knip && depcruise`；提交前 `vp check --fix`；
- 架构分层（dependency-cruiser 强制）：`src/core/` 纯计算零 I/O → `src/cli/`（入口，文件 I/O/git/进程）→ `src/web/`（评审界面，可 import core 不可 import cli）；`skills/` 为 CodeFree skill；
- 构建：`npm run build` = CLI esbuild 单文件（`dist/codefree-review-helper.mjs`）+ 评审界面（`dist/web/`）+ UI 库（`dist/ui/codefree-review-helper-ui.js` + style.css）；**改源码后必须重新 build 再端到端**（render 依赖 dist 产物）；
- 协作：一任务一 commit（message 带任务编号）；需要用户协作的事项直接说明；依赖安装/发布/平台配置由用户处理。

## 7. npm 发布

包名 `codefree-review-helper`。

- `publish.yml` 幂等：发布前 `npm view` 检查版本，已存在则跳过；
- `repository.url` 必须与 GitHub 仓库完全一致；
- 旧上游 npm 包不做任何操作（不 deprecate/unpublish）。

## 8. 任务总账

一任务一 commit，全部完成（✅ = AC 验收通过）：

| 任务 | 内容                                                                                                                                                                                                      | commit            | 状态      |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | --------- |
| T0   | 设计文档与协作规则                                                                                                                                                                                        | d63c381           | ✅        |
| T1   | 研发云 MCP 实测（§4 结论来源）                                                                                                                                                                            | 01311aa           | ✅        |
| T2   | 编写 skill（SKILL.md + references + to-diff.mjs）                                                                                                                                                         | e4ef11f           | ✅        |
| T3   | 本地链路 dry-run（发现并修复 A/D hunk 头硬约定 bug）                                                                                                                                                      | ce76b77           | ✅        |
| T4   | 端到端验收（真实 MR 评审 + 回帖 + 幂等；修复 expandUnchanged 崩溃）                                                                                                                                       | 8e861b8 / 384f4a3 | ✅        |
| T5   | 界面中文化与主题改造设计                                                                                                                                                                                  | 73d90ff           | ✅        |
| T6   | 主题与 lang 中文化                                                                                                                                                                                        | 5dcfd44           | ✅        |
| T7   | 界面文案中文化                                                                                                                                                                                            | c1fbd4d           | ✅        |
| T8   | 侧栏布局与设置面板                                                                                                                                                                                        | c2b569f           | ✅        |
| T9   | LLM 输出中文指令                                                                                                                                                                                          | 14040fc / 470cf03 | ✅        |
| T10  | 浏览器验收修复（标题单行/主题反转 dark/popover 细节）                                                                                                                                                     | dd9e207 / 4809764 | ✅        |
| T11  | 删除 NAP 与 serve 服务端（-7423 行）                                                                                                                                                                      | 0082a04           | ✅        |
| T12  | 项目改名 + CLI usage 中文化                                                                                                                                                                               | 78e320b           | ✅        |
| T13  | skill 增加 CodeFree 环境限制                                                                                                                                                                              | aa22955           | ✅        |
| T14  | README 中文化与 AGENTS 架构更新                                                                                                                                                                           | 7917062 / 9348f0e | ✅        |
| T15  | render 提交结果落盘（submission.json + `-o` + 单测）                                                                                                                                                      | e57cede           | ✅        |
| T16  | 评审提交失败提示（重试/防重复点击 + 单测）                                                                                                                                                                | 4b01c10           | ✅        |
| T17  | skill 提交流程更新（§3.4 工作流）+ §18 验收回填                                                                                                                                                           | 7ea6b06 / f05b388 | ✅        |
| T18  | npm 包首发 1.0.0（版本/组件改名/lock/workflow 幂等/文档）                                                                                                                                                 | 5850b1d           | ✅ 代码侧 |
| T19  | `--no-open` 参数修复重启重复开 Tab                                                                                                                                                                        | 1d3bbbc           | ✅        |
| T20  | CI 测试自包含修复（distDir 注入 + RewriteCard lint 清理）                                                                                                                                                 | 17485ad           | ✅        |
| T21  | SKILL.md 补组级 rewrites 实验特性引用 + version 对齐 1.0.2                                                                                                                                                | 3b6a5fb           | ✅        |
| T22  | diff 落盘改 save-raw.mjs 透传+校验（杜绝 LLM 转录慢/错；SKILL §3 + design 回填）                                                                                                                          | 53a1395           | ✅        |
| T23  | v1.1.0：通用大文件跳过（to-diff）+ SDD 固定文件保留但跳过 AI 评论 + 侧栏可拖宽（≤720px）+ 去掉提交按钮下文案 + Logo（favicon + 侧栏）                                                                     | TBD               | 待验收    |
| T24  | v1.1.0：通用大文件改为"只读占位组"——ignored 清单落盘（ignored.json）+ render 底部占位组 + UI 占位渲染（文件名+行数，不评审）                                                                              | TBD               | 待验收    |
| T25  | git 直取主路径：可行性实测（MR 1761298，§4.2 回填）+ 双路径设计（§2/§3.2 改写）                                                                                                                           | c24d87a           | ✅        |
| T26  | `scripts/check-diff.mjs`（一致性校验 + numstat 三层对账 + ignored 分流 + `--output` 生成 review.diff）+ IGNORE_GLOBS 抽共享模块 `scripts/lib/ignore-rules.mjs`（to-diff 改引，行为不变）                  | c0a2ff4           | ✅        |
| T27  | SKILL.md §3 双路径改写：主路径（get_mr_info → manifest 落盘 → fetch → check-diff → index）+ 回退路径（现 §3.1-3.3 原样保留）+ 用户确认制降级规则（优先建议 clone 仓库内执行；回退前告知回退缺点并经确认） | c24b234           | ✅        |
| T28  | 端到端验收（T26+T27 完成后）：真实 MR 走主路径全链路（fetch → check-diff match:true → index → split → render），AC 见 §8.1                                                                                | e58be70           | ✅        |
| T29  | SDD 固定文件物理隔离（设计 + 规则层）：§2/§3.2.3/§3.3/§3.4 设计落文档；修复 `globToRegExp` 的 `**` 跨段 bug；新增 `SDD_GLOBS` + `isSddFile`（根锚定）+ 单测                                               | 4a189ab           | ✅        |
| T30  | 生成层三类分流：`check-diff.mjs` / `to-diff.mjs` 对账与 review.diff 过滤排除 SDD；`ignored.json` 元素加 `kind`；摘要加 `sddIgnored[]`                                                                     | d5bb5f9           | ✅        |
| T31  | 渲染层两占位组：`render.ts` 按 kind 追加 SDD 组（在前）+ 通用组；`SubPatch.referenceKind` + 前端按 kind 文案；单测                                                                                        | 5d0b3df           | ✅        |
| T32  | 指令同步：SKILL.md §3（三类分流 + SDD 清单改 `**`）、§4（SDD 规则降级为兜底说明）、§5.1 占位说明                                                                                                          | 8710860           | ✅        |
| T33  | 端到端验收：MR 1747319 重跑（review.diff 只含 tasks.md、两占位组、split 无 SDD change）+ AC 回填                                                                                                          | 45f385c           | ✅        |

### 8.1 T26-T28 验收标准（AC）

- **AC-1 主路径正确性**：fzp-next MR 1761298（已合并）走主路径：check-diff `match:true`，review.diff 文件集与行数和 MCP manifest 全等（`docs/sdd-state.yaml` +18/-13、`approval.tsx` +13/-5），CLI index 49 条变更，与 MCP 路径产物语义一致；**已验**（2026-12-01）：match:true +31/-18，index 49 条，与 T25 手工 `git diff --output` 产物哈希全等；
- **AC-2 ignored 分流**：构造含 lock 文件改动的场景（本地 fixture 仓库或真实 MR），lock 文件不出现在 review.diff，`ignored.json` 含 `{ file, add, del }`；`to-diff.mjs` 改引共享模块后回退路径行为不变（ignored 清单与改造前一致）；**已验**：fixture 仓库 `pnpm-lock.yaml`/`.vscode/settings.json` 进 ignored.json、不进 review.diff；to-diff 回归冒烟通过（files/ignored/skipped/match 行为不变）；
- **AC-3 不轻信**：构造 manifest 与 git 不一致的 fixture（行数错 1 / 缺文件 / 多文件），check-diff 退出码 1，stdout 摘要精确列出 `missing[]`/`extra[]`/`lineMismatch[]`（含文件名与 expected/actual）；**已验**：三种篡改（lineMismatch expectedAdd 3 vs actualAdd 2、extra `src/a.txt`、missing `src/ghost.txt`）全部 exit 1 精确报错；无 manifest 时拒绝盲跑（T28 实测）；
- **AC-4 编码**：diff 内中文内容与中文文件名无 mojibake（`--output` 生成，UTF-8）；**已验**：字节级验证 UTF-8 中文文件名与内容，无 U+FFFD（乱码仅为终端显示层 GBK console，产物文件正确）；
- **AC-5 降级（用户确认制）**：SKILL.md 指令含降级确认规则——非 clone 仓库场景**优先建议用户在 clone 的仓库内执行**；回退（无本地 clone / fetch 失败×2 / 一致性失败 / match=false×2）**禁止自动降级**，必须先告知回退缺点（慢：MCP 全文级返回 + LLM 转录，20 文件半小时级；大文件易失败：超限文件只能跳过转人工）**并经用户确认**；回退路径流程不回归；**已验**：SKILL.md §3 双路径 + 用户确认制落地（路径选择表、回退缺点告知、重试上限 ≤2），回退路径 §3.3 原样保留；
- **AC-6 质量**：`vp test` 全绿；`vp check` 通过；`knip`/`depcruise` 无新增违规；`pack:dry-run` 含 `skills/**/check-diff.mjs`、`skills/**/lib/ignore-rules.mjs`；**已验**：vp test 89/89、vp check 全绿、knip/depcruise 无违规、pack 包含两个新文件。

**T28 端到端实测（2026-12-01，主路径全链路）**：MR 1761298 按 SKILL.md §2-§5 完整走通——`get_mr_info` 取 commitId → `merge_file_changes` 落盘 manifest（save-raw，865 字节）→ fetch head → `check-diff` match:true → `index` 49 条 → split.json 三组（deps-first）→ `split` 组合校验通过（3 子补丁）→ `render` 启动监听（HTTP 200，界面待用户浏览器人工验收）。

质量基线：`vp test` 用例全绿；lint 全链通过（vp check + knip + depcruise 无违规）；`pack:dry-run` 包内容验证通过（name/version/bin/files/exports/四类产物）。

### 8.2 T29-T33 验收标准（AC，SDD 物理隔离）

- **AC-1 规则正确性（glob 矩阵）**：14 路径用例——`docs/sdd-state.yaml`、`docs/prd-index.md`、`adrs/*.md`、`adrs/templates/*.md`（深层）、`api/*.md`、`items/<uuid>/reports/gate3-report.md`（深层）、`items/<uuid>/tasks.md` 全部命中 SDD；`docs/specs/<SPEC>/tasks.md`、`spec.md`、`design.md`、`src/**`、`docs/other.md`、`docs/sdd-state.yaml.bak`、`frontend/docs/sdd-state.yaml`（根锚定）全部不命中；IGNORE 语义不变（`web/pnpm-lock.yaml` 命中 `pnpm-lock.yaml`）；`globToRegExp("**")` 转换结果为跨段 `.*`；**已验**（2026-12-01）：`scripts/lib/ignore-rules.test.mjs` 25 用例全绿（7 命中 + 7 不命中 + IGNORE 6 条行为不变 + `**` 跨段 3 条 + 根锚定 2 条），`vp test` 114/114；
- **AC-2 生成层分流（真实 MR 1747319）**：check-diff `match:true`；review.diff 只含 `docs/specs/SPEC-FZP-001/tasks.md`（+160/-2）；`ignored.json` 2 条且均 `kind=sdd`（`docs/sdd-state.yaml` +37/-11、`items/*/reports/gate3-report.md` +85/-0）；`index` 变更条数等于 tasks.md 的 162 条（SDD 文件零变更进入）；**已验**（2026-12-01）：真实仓库 + MR 1747319 manifest 跑 check-diff → `match:true`、`ignored:[]`、`sddIgnored` 2 条、`expectedAdd 160 / expectedDel 2`、review.diff 仅 `tasks.md` 一段；`check-diff.test.mjs` 3 用例（分流/深层不误伤/对账拒绝不一致）全绿；
- **AC-3 回退路径同构（to-diff）**：含 SDD 文件的 fixture 走回退路径，SDD 文件同样不进 review.diff、ignored.json 标 `kind=sdd`；**已验**（2026-12-01）：`to-diff.test.mjs` 4 用例（SDD+lock 分流、深层 reports、空数组回归、specs/<SPEC>/tasks.md 不误伤）全绿；
- **AC-4 渲染两占位组**：render 追加两个只读占位组——SDD 组（在前，描述含"SDD 规范文件（仅展示，不评审）"）+ 通用组（在后）；两组均不计入 patch 数、无评论/评审入口；SDD 组说明文案与通用组区分；**已验**（2026-12-01）：`/api/patches` 实测 3 patch（正常 tasks.md + `kind=sdd` 组 files=2 在前 + `kind=generic` 组 files=1 在后）；空组不追加；`render.test.ts` 3 用例（两组拆分与顺序、文件内顺序无关、无 kind 归 generic）；
- **AC-5 向后兼容**：旧 `ignored.json`（元素无 `kind`）全部归入通用组；空数组 `[]` 不追加任何占位组；**已验**（2026-12-01）：render 单测"treats entries without kind as generic"与"does not append a placeholder group when ignored.json is absent or empty"通过；check-diff/to-diff 空数组落盘回归用例通过；
- **AC-6 端到端（MR 1747319 重跑）**：全流程走通，split.json 的所有 change 均属 tasks.md（SDD 文件不在 index，agent 无物理机会生成 SDD draftComments）；评审界面只有 tasks.md 可评审 + 两个占位卡片；**已验**（2026-12-01）：`check-diff` → `match:true`、`ignored:[]`、`sddIgnored` 2 条（sdd-state.yaml + gate3-report.md）；`index` → 162 条、仅 `## docs/specs/SPEC-FZP-001/tasks.md` 一个分节；`split` 组合校验通过（1 组 0-161，`draftComments` 出现 0 次、无 sdd-state 引用）；render `/api/patches` → 2 patch = 1 正常 tasks.md 组 + 1 `kind=sdd` 占位组（files=2，在前）；本 MR 无 generic 文件故通用组不追加（两组并存已在 AC-4 验证）；
- **AC-7 质量**：`vp test` 全绿；`vp check` 通过；`knip`/`depcruise` 无新增违规；`pack:dry-run` 含 `skills/**/lib/ignore-rules.mjs`。**已验**（2026-12-01）：`vp test` 123/123、`vp check` 通过、`knip` 无新增、`depcruise` 54 模块 105 依赖 0 违规；`pack:dry-run` 含 `scripts/lib/ignore-rules.mjs`。

## 9. 遗留项

- 未实测场景（留待真实 MR）：已关闭 MR 的评审与回帖；deletions 侧全局评论；行内失败降级全局；空评论不调写接口；`codeLineExceed=true` 超限文件行为；
- git 直取主路径未实测场景：binary 文件（numstat 为 `-`）在研发云 manifest 中的 addLines/delLines 表现；MR 评审过程中 target 分支前移导致 manifest 逐文件 `compareCommitId` 不一致的极端场景（当前按"一致性校验失败 → 降级回退"处理）；源分支已删且 commit 对象被 GC（降级回退覆盖）；
- W-4：LLM 中文输出已落地指令，实际中文 draftComments 待下次真实评审验证；
- "展开更多上下文"按钮点击崩溃（`@pierre/diffs` 上游限制，主流程不受影响，待上游解决）；
- SDD 文件具体 diff 不可见（T29 取舍）：占位组只展示文件名 + 新增/删除行数，查看具体改动需到研发云 MR 页面；
- 依赖安装等环境问题由用户处理（历史遗留约定）。
