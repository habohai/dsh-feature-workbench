# 特性工作台（Feature Workbench）

> 把「一个需求」变成 Workspace：里面是各仓库的 git worktree 和不断沉淀的文档。
> DSH Session 绑定 Workspace，换一个 Session 接着干时，靠这些文档**无缝继承之前的开发记忆**。

## 它解决什么

- Git worktree 散落在项目根目录，越积越乱，分不清哪个目录属于哪个需求；
- 关掉会话就"失忆"：需求背景、评审结论、踩过的坑只留在聊天记录里；
- 一个需求经常横跨多个仓库，每个仓库各有分支，PR 和文档要来回找。

本插件把这三件事收进一个目录：**Workbench 管理工作台，Workspace 是需求工作区，git worktree 是单仓库检出，Session 绑定 Workspace。**

```text
Workbench（本插件）
└── Workspace  feat-dcu-mlu/            ← 一个需求 = 一个 Workspace
    ├── taichu-info/                   ← git worktree（仓库 A，分支 feat/dcu-mlu）
    ├── taichu-info-api/               ← git worktree（仓库 B，分支 feat/dcu-mlu）
    ├── docs/                          ← 跨 Session 的开发记忆
    └── WORKSPACE.md                   ← 自动生成的索引
```

## 核心模型

| 层 | 是什么 | 谁绑定它 |
| --- | --- | --- |
| **Workbench** | 插件本身（页签、工具、设置） | 无 |
| **Workspace** | `<项目>/<需求>/`，一个需求一个 | **DSH Session**（同一时刻绑定一个） |
| **git worktree** | `Workspace/<仓库>/`，单仓库的一次检出 | 不绑定，属于 Workspace |

- **一个 Session 可以拥有多个 Workspace**：用同一套仓库分支做一个需求的不同部分，或在几个需求之间来回切换；
- **同一时刻只有一个“生效”的 Workspace**：会话工作目录（cwd）落在哪个 Workspace 里，它就是当前生效的那个；`workspace_docs_write` 默认写它的 `docs/`，代码也改它的仓库。切到另一个 Workspace 就是切换 cwd；不在任何 Workspace 里时，写文档必须显式传 `workspace`；
- **一个 Workspace 同一时刻只属于一个 Session**：绑定是排他的，别的 Session 要用必须先接管；
- 接管 = 显式确认后把对方从这个 Workspace 上解绑（它的工作目录回到项目根目录），再接过来；
- **解绑留墓碑**：解绑后账本里保留 `owner: ''` + `releasedFrom` 的条目——否则面板每次加载都会按会话投影里的 cwd 重建归属，而那个会话的 header 本来就是这个目录，解绑会被立刻撤销；只有真的有活会话在里面干活时才会重新认领；
- 切换只改工作目录，不动任何文件；一个 Workspace 里已完成的代码和文档都留给下一个接管的 Session。

## 记忆怎么继承

文档是唯一跨 Session 的事实来源。所有材料写在 `Workspace/docs/`：

| 位置 | 内容 | 写入方式 |
| --- | --- | --- |
| `docs/prd.md` | 背景、目标、范围、验收标准 | `workspace_docs_write` `kind: prd` |
| `docs/design.md` | 技术方案、接口与数据变更、风险 | `kind: design` |
| `docs/pr/<pr>/review-<agent>.md` | 某个 PR 上评审 Agent 的提问与结论 | `kind: pr-review` + `pr` + `author` |
| `docs/pr/<pr>/qa-<agent>.md` | 某个 PR 的验证记录 | `kind: qa` + `pr` + `author` |
| `docs/bugs/<日期>-<标题>.md` | Bug 现象、根因、修复、验证 | `kind: bug` |
| `docs/notes/<标题>.md` | 调研、临时笔记 | `kind: note` |

`WORKSPACE.md` 是自动生成的索引（仓库、分支、文档清单），插件还会向每个 Agent 注入一段目录约定，所以：

1. 新 Session 进入同一个 Workspace 后，读 `WORKSPACE.md` 和 `docs/` 就知道之前做到哪、为什么这么做；
2. 继续写 `workspace_docs_write`，追加而不是覆盖，下一个 Session 又接得上；
3. 评审、QA、Bug 按 PR 归档，定位问题时不用翻会话记录。

## 快速开始

1. **安装**：DSH 插件页添加本目录（或 `plugin_manager` 安装本仓库），重启应用；
2. **建 Workspace**：聊天视图「工作台」→ `＋ 新建`，填需求名（如 `feat-dcu-mlu`），勾选仓库、选分支，创建。
   **调查类会话可以不勾仓库**：直接「仅创建 Workspace」，只生成 `docs/` 与 `WORKSPACE.md`，等真正开发时再对这张卡片点「添加仓库」（工具侧是 `workspace_create` 补传 `repos`，或 `workspace_adopt` 收编已有工作树）。
3. **做事**：在 `Workspace/<仓库>/` 里改代码，用 `workspace_docs_write` 把方案/评审/QA 写进 `docs/`；
4. **交接**：另一个 Session 打开同一个项目 →「绑定已有」选这个 Workspace（被占用时确认接管）→ 读文档继续。

## 面板

**工作台**是会话视图里的一个页签（和「轨迹」「统计」并列），**管理**在右侧栏：

- **工作台**（聊天视图页签）：本会话拥有的 Workspace（来自账本，不要求 cwd 正好在里面）。当前所在的那个标「当前」，操作行里有「取消激活」（把 cwd 移回项目根，但**保留归属**，之后可再「激活这个 Workspace」）；其余卡片操作行里有「激活这个 Workspace」和「解绑」；如果 cwd 在一个**属于别的会话**的 Workspace 里，卡片标「被占用」并给出接管提示，不再显示成「当前」。
- **管理**（右侧栏页签）：与当前会话无关的统一管理页（标题是「管理工作台」），管项目里所有 Workspace + 项目根目录遗留的 git worktree；本会话所在的 Workspace 排最前，其次是本会话拥有的，其余按名字排序。每张卡片显示归属：`已绑定 · <会话名>` 或 `未绑定`。归属来源依次是：会话当前的 cwd、DSH 的 Session 投影（`session_projcache`，保存每个会话最新的 cwd 与标题，已关闭会话也算）、会话的记住列表。所以历史会话的绑定和名字都能显示。未绑定的卡片只有「绑定到会话」（卡片内展开可搜索的会话选择器）；已绑定的卡片显示「解绑」和「切换当前会话」——切换即把该 Workspace 的工作目录交接到当前会话（被别的会话占用时先确认接管），解绑则释放它回到项目根目录。

其他行为：

- **创建表单**：勾选仓库后逐个配置「开发分支」（已有分支 = 直接使用，自定义 = 新建）、「目录名」（同仓多分支用不同 slot）、「起始分支」；分支被主检出占用时勾选「从主检出释放」；
- **粘贴 Git URL**：项目根已有同名仓库时直接复用并 fetch（普通 clone、linked worktree、bare 都算），新 feat 分支从 fetch 后的 `origin/<主干>` 起，不动本地主检出；不存在才 clone 到项目根；同名空目录会被 clone 填充，非空非 Git 目录明确报错，不覆盖；
- **接管**：「绑定已有」和「最近使用 → 切换」遇到被别的会话占用的 Workspace 都会先列出会话名并确认，确认后解绑原会话再切/绑过来；错误信息不再暴露 `takeover` 等接口参数；
- **会话以名字出现**：占用提示、卡片归属、绑定选择器都显示会话标题，不显示 id；标题缺失时显示「未命名会话」；
- **会话列表**：列出所有用过的会话（排除从未发过消息的空会话），运行中的排最前、其余按最近使用排序；选运行中的会话立即切换，选未运行的记「待生效」（标「未运行，选中后待生效」），等它打开时自动切过去；
- **占用实时刷新**：没有定时轮询，Host 通过 SSE 推送绑定/归属变化，别的会话一旦绑定立即刷新；
- **新建会话（推荐流程）**：卡片上的「新建会话」走 **DSH 自己的会话创建路径** `sessionController.create({ workspaceId })`——目录、默认模型路由、Agent 预设、`attachSession` 全由 Host 完成，不再自己拼（Host 没挂 session-controller 时才退回 `agents.create` + 手动 attach；面板提示会写明走的是「DSH 原生创建」还是兼容路径）；并**遵守绑定排他**：这个 Workspace 若已绑定在别的会话上，会先弹确认页列出原会话，确认后先解绑原会话（工作目录回到项目根）再新建，不会出现两个会话共用一个 Workspace——左侧项目分组、文件页签根目录、runtime-context 三者从第一刻就是同一个 Workspace，不再出现“会话 header 在项目根、cwd 在 Workspace”的割裂。推荐流程：先建 Workspace，再在这里新建会话开始开发；
- **迁移旧绑定**：如果某个 Workspace 绑定的会话是「先有会话、后激活」的老形态（会话创建目录仍是项目根），卡片操作行会出现一个「迁移」按钮（说明在 tooltip 里，不占版面）；「管理工作台」不依赖当前会话，没有会话也能列出项目与迁移入口（项目根由任一在跑的会话推出）：用 `sessionController.create({ workspaceId })` 在 Workspace 里建会话（目录/项目归属/模型路由由 Host 保证），把**最近 3 轮对话摘要**带过去；迁移成功后**自动切到新会话**（Host 提供 `uiWorkspace` 时用 `openSession` 导航，否则提示去左侧分组里打开），不用自己在列表里找；旧会话顶部会一直显示「本会话已迁移到「X」」，带「打开新会话」和「归档本会话」，重启也不会丢——这条记录缺失时用新会话 header 里的 `parentSession` 反推补上；迁移和「新建会话」都会把原会话的**模型路由（provider/model/reasoning effort）**带过去（否则新会话首轮直接报 `has no provider/model`），并带上原会话的**沙箱模式与审批策略**（否则新会话退回 Host 默认的 workspace-write / ask，原来能写的目录会被拦）；标题走 Host 的 `sessionTitle.rename`（`messageSeqs`/`source` 由它填），摘要消息带 `id`+`source`，都不再手写缺字段的裸事件——缺 `messageSeqs` 的 `session/title` 会让整份日志报 `title messageSeqs requires an array`，缺 `id` 的 `user/message` 会报 `event at seq N lacks an identified message`，两种都会让整个会话历史打不开；旧版本迁移出来、没有模型选择的会话，在面板加载时自动补一条 `model/selection`；账本 owner 会向「实际在这个目录里干活的会话」收敛（owner 已经不在这里、或这里已有以它为创建目录的**在跑**会话时自动改绑，绝不随便挑）；判断是否提示迁移只看一件事——**owner 的创建目录是不是这个 Workspace**。只是存着、没在跑的「自家会话」不算数，否则它就永远修不好分组（分组目的已经达到，再迁只会又造一个会话）；owner 没在运行（只是存储态）也会给「迁移」按钮，此时读不到历史，确认后只新建会话并接管绑定、不复制历史；未绑定会话的 Workspace 卡片直接有「新建会话」（在该目录创建，左侧归到这个项目；点完**自动切到那个会话**，因为 DSH 会把还没发过消息的会话藏出会话树，不切过去看起来就像没建成；同一个 Workspace 若已有空白会话会直接复用，不会越点越多）；**Workspace 路径就是 DSH 项目路径**：`/workspaces` 会带上该目录对应项目的 `projectSessions`，「绑定到会话」只列这些会话（DSH 的 `attachSession` 会拒绝 header 不在该目录的会话，列别的只会制造“绑了但不在项目里”的错位）；项目为空或不存在时只给「新建会话」/「迁移」；正在执行任务的会话不显示迁移入口；
- **切换工作目录**：卡片上的「激活这个 Workspace」切到 Workspace 根，仓库行的「进入」切到该仓库的 worktree；切换成功后面板顶部提示新路径（下一轮上下文生效）；会话正在执行任务时**拒绝切换**并提示等这一轮结束（避免后续工具调用换根出错）；「取消激活」把 cwd 移回项目根但保留归属；
- **提交与改动**：点击仓库行的**分支名**（如 `feat/finetune-v2`）打开右侧「提交与改动」页签，列出最近 20 条提交（sha/作者/时间/标题，可继续加载，每次 +20）和未提交改动（已暂存 / 未暂存 / 未跟踪三组，含未跟踪整文件新增）；点提交进入该提交的详情：`← 提交列表` 返回（固定在工具栏、蓝色高亮）、提交信息 + 可折叠目录树形式的改动文件（+/−），点文件看局部 diff；查看提交时「最近提交」仍留在列表栏（选中行高亮并自动滚入视口），点下一条直接换 diff，列表栏可用「列表在右」固定到右侧；合并提交按第一父提交比较，展示这次合并带进分支的改动；点未提交条目看工作区 diff。切换查看的仓库时会清掉已选提交（否则会拿旧提交 id 去新工作树里 show，报 `bad object`）；万一提交确实不在本地，会自动 `fetch --all` 重试一次，仍没有就给「本地没有这个提交…点刷新重新拉取」的提示，而不是抛原始 git 错误。
- **PR 列**：默认只列「进行中」的 PR，已合并/已关闭折叠为「已合并/已关闭 N 个」可展开；按远端自动选 Gitee / GitHub，设置里填实例与 token（token 只进系统凭据）；请求超时 9s 且失败自动重试一次，并发限制 4，工作区增删不再强制刷新或清空 PR 缓存；
- **变更审查**：点击 PR 行在右侧「变更审查」页签查看这条 PR 的本地改动——文件列表来自 `git diff origin/<目标分支>...<源分支>`，点文件看 unified/并排 diff，不调用 Gitee 的文件/patch 接口；已合入/已关闭的 PR 自动改用合并提交（`--ancestry-path` / PR 号匹配）的 diff，squash/rebase 合入无法本地还原时会明确提示；
  - 列表与 diff 布局统一：**宽屏/全屏时文件树固定右侧（可拖宽）**，窄屏时在 diff 上方；工具栏有「列表在右 / 列表在上」手动兜底；
  - 文件树按目录分层、可折叠，带每文件 `+N −M`；支持搜索、统一/并排、换行；并排且不换行时两侧各自横向滚动（行号固定），两侧始终同时可见；
  - 点击 diff 行高亮并显示「第 N 行」，`高亮第 N 行` 让 DSH 原生预览再次闪一下该行，`打开整个文件` 直接打开 DSH 文档预览并跳到该行；
  - 每个 PR 记住选中的文件、滚动位置、视图模式与点击行，切走再切回即时恢复；
  - PR 行右键菜单仍是：在 DSH 浏览器打开 PR / 在系统浏览器打开 / 复制链接；
- **会话标题**：来自 `ctx.sessionTitle`；没有该服务时读会话日志里的 `session/title` 事件，仍没有则显示「未命名会话」。
- **基本信息角标**：卡片上「基本信息 N 项待补」，展开后是缺项清单与「在会话里说『补全这个需求的基本信息』」。只读提示，点击不发起问答；每次请求现场读 `AGENTS.md` 与 `WORKSPACE.md` 推导，不存状态、不碰 Git。

## 工具

工具名统一为 `workspace_*`，参数里的 `workspace` 就是 Workspace 目录名。

| 工具 | 作用 |
| --- | --- |
| `workspace_create` | 建 Workspace 和每个仓库的工作树，并落 `AGENTS.md` / `GLOSSARY.md`；`repos` 可省略/传空 = 只建 docs（调查用），之后可再调一次补仓库；分支不存在则新建（默认 `feat/<需求>`），存在则直接挂上；默认建完就问基本信息，`interview: false` 关掉 |
| `workspace_interview` | 问还缺的基本信息并回填 `<Workspace>/AGENTS.md` 的槽位；只在 Agent 回合内可调，5 条人答 + 1 条启动命令确认共一次 10 分钟等待，超时什么都不写 |
| `workspace_list` | 列出 Workspace、各仓库工作树与文档；也能列项目根目录遗留的 worktree |
| `workspace_docs_write` | 按 kind 写到固定位置，默认追加并刷新 `WORKSPACE.md` |
| `workspace_configure` | 参考仓库增删/刷新；集成发布分支设置/清除/批量应用/刷新远端 |
| `workspace_adopt` | 把一个已有 worktree `git worktree move` 进 Workspace |
| `workspace_worktree_remove` | 移除某个工作树；默认保留分支，脏工作树需 `force` |
| `workspace_remove` | 删除整个 Workspace：默认只移除工作树、保留文档；`mode: all` 连目录一起删 |
| `workspace_migrate` | 批量把根目录遗留 worktree 迁进 Workspace；默认 dry-run，`workspace` 可把多分支并进同一个 Workspace |

示例：

```json
{ "workspace": "feat-dcu-mlu",
  "repos": [{ "name": "taichu-info" }, { "name": "taichu-info-api" }],
  "enter": "taichu-info" }
```

```json
{ "dryRun": true, "workspace": "feat-monitor", "paths": ["taichu-infra-monitor", "taichu-infra-api-card"] }
```

## 参考仓库、契约仓库与集成发布分支

- **参考仓库**（只读）：和开发仓库是**两个独立页面**（标题分别是「添加开发仓库」「添加参考仓库」），但共用同一套选择仓库的交互：勾选本地仓库 / 先 fetch（**默认开**，取消勾选就不 fetch，离线也能用；打开表单**不** fetch，秒开；点「刷新」和真正创建时才 fetch）/ 刷新 / 粘贴 Git URL，列表都在固定高度内滚动；参考仓库页只多一步：为每个仓库选一个**已存在的分支**（不提供新建）；挂在 `<Workspace>/refs/<目录名>`，用 `git worktree --detach` 实现，**不创建任何本地分支**；不参与 PR、发布与“移除工作树”。面板卡片「参考仓库」区可刷新/移除。
- **契约仓库**（可改代码，但不进本 Workspace 的发布流程）：创建/添加仓库时勾「契约仓库」，工作树照常建在 `<Workspace>/<目录名>`，但**默认不建分支**——工作树是 detached 在「起始分支」上，因为没有改契约之前不需要任何分支；真到要改的时候，卡片上会多一个「建开发分支」（也可在表单里显式填分支，那就当场建）。它的生命周期是「改契约 → 自己的 feat 分支 → 提 PR → 合并 → 打 tag → 开发仓库按 tag 用」，所以**不参与这里的集成发布/发布状态**：卡片上显示蓝色「契约」标签、隐藏「设置集成发布分支」和发布状态；`workspace_create` 里用 `repos[].kind: "contract"` 标记，`repos[].integrationBranch` 对契约仓库会被忽略；对已标记的槽位再设集成分支会直接报错。标记存在 `.dsh-workspace.json` 的 `repos.<slot>.kind`。
- **集成发布分支**（可选，按仓库）：创建表单里即可为每个开发仓库选「集成发布分支」；卡片上可随时改、清除、一键应用到全部，并可「刷新」让 `origin/<分支>` 保持最新。多个同事共用一个 dev 环境时，从 main/master 拉出的共享发布分支（如 `dev`）。特性分支合入它再发布。
  - 未设置：显示 `直接发布`，发布目标就是本 Workspace 的 feat 分支；
  - 已设置：只读比较 `feat` 与 **`origin/<分支>`**，状态是 `待合并 / 已合入 / 远端不存在 / 无需合并`，刷新后才显示领先/落后提交数；
  - 插件**不创建**该分支、不 merge、不 push；每个开发仓库行右侧（与仓库名同行）有「设置/修改集成发布分支」和「刷新」，仓库名那一行固定显示 `集成发布：<分支> · 待合并（领先/落后）`（未设置时显示 `直接发布`）；可从已有分支选也可手动输入，可清除或应用到全部；

## 目录与命名

```text
<项目>/feat-dcu-mlu/
├── AGENTS.md             # 需求入口：5 段 + 基本信息槽位（由问答回填，手改有效）
├── GLOSSARY.md           # 词汇表：只定义容易被说岔的词
├── WORKSPACE.md          # 自动生成：仓库 / 分支 / 文档索引
├── taichu-info/          # git worktree，分支 feat/dcu-mlu
├── taichu-info-api/      # git worktree，分支 feat/dcu-mlu
└── docs/
    ├── README.md         # 文档目录规范
    ├── prd.md
    ├── design.md
    ├── pr/128/review-code-review.md
    ├── pr/128/qa-agent.md
    └── bugs/20261124-pool-leak.md
```

`AGENTS.md` 会随会话自动进入上下文，所以只放**只有它才知道的事**：这是什么、去哪连、怎么起、别碰什么。
仓库表与文档索引只此一处（`WORKSPACE.md` / `docs/`），它顶部只有一行指针——两份清单抄进来会各自漂移，而且每轮都占上下文。

| 层 | 名字 | 出现在 |
| --- | --- | --- |
| 插件 | **Workbench** | 包名 `dsh-feature-workbench`、配置行 `feature-workbench`、页签「工作台」、设置分区「工作台」 |
| 绑定单位 | **Workspace** | `Workspace` 类型、`workspace_*` 工具（参数 `workspace`）、`/workspace/api/workspaces`、`WORKSPACE.md` |
| 单仓库检出 | **git worktree** | `<Workspace>/<仓库>`、「移除工作树」 |

仍保留 `feature` 字样的只有产品标识（包名/配置行）、旧索引 `FEATURE.md`（读取旧目录）和旧缓存字段（读兼容）。

## 基本信息问答与 AGENTS.md

新 Workspace 根目录会出现 `AGENTS.md` 与 `GLOSSARY.md`；已存在的 `AGENTS.md` 不会被覆盖。

| 段 | 槽位键 | 谁回答 |
| --- | --- | --- |
| 产品原型 | `proto.link` | 人 |
| 测试环境 · 前端 / 后端 / 账号 | `test.env.front` / `test.env.back` / `test.env.creds` | 人 |
| 怎么启动 | `repo.start` | Agent 先探测候选（`package.json` 脚本 / `Makefile` / Compose），人确认 |
| 约定与禁忌 | `conventions` | 人 |

- 问答只在 Agent 回合内由 `workspace_interview` 发起，面板不发起；`workspace_create` 建完默认接着问，`interview: false` 跳过。
- 一次 10 分钟等待覆盖整批；超时什么都不写，迟到的答案不会自动回填——要重答先删掉对应槽位的值再让 Agent 重跑。
- 只问还会被填的槽位：空槽，或值后面仍带 `<!-- TODO -->` 的槽位。已有值不动；把 `<!-- wb:key -->` 标记删掉即视为「这块归人管」，之后不再问也不写。
- 回填前会重新读一次文件再填，所以等待期间你手写的值不会被覆盖、删掉的标记不会复活。同一份答案填两次，文件不变。
- 面板只读地显示「基本信息 N 项待补」与缺项清单（`AGENTS.md` 槽位 + `WORKSPACE.md` 的仓库表；prd/design 不计），角标本身不提供写入口。

## 绑定账本与缓存

**归属以插件自己的账本为准**（`~/.dsh/dsh-feature-workbench/bindings.json`），按项目根目录隔离：

```json
{
  "version": 2,
  "projects": {
    "/Users/…/ai-platform": {
      "workspaces": {
        "feat-dcu-mlu-monitor": {
          "owner": "session-ee9d164a…",
          "ownerTitle": "飞书·生产DCU/MLU算力池监控支持",
          "source": "assign"
        }
      },
      "sessions": { "session-ee9d164a…": { "title": "…", "lastSeenAt": "…" } }
    }
  }
}
```

- **写**：建/绑/切换/接管/解绑/迁移都先写账本，再改 cwd；写失败不改 cwd；
- **读**：面板归属只读账本，`ownerTitle` 保证会话关闭后也有名字；
- **占用（occupancy）只认两件事**：账本 owner，或**活会话的真实 cwd** 在目录里；「最近使用」缓存不参与占用判断，避免未绑定的 Workspace 被旧记录挡住；
- **对账**：打开面板时，活会话的**真实 cwd**落在 Workspace 里而账本没记录，会补记；DSH 投影只用于**已关闭会话**的归属恢复（活会话的投影可能滞后，不能拿来补记，否则解绑会被旧数据立刻“复活”）；目录已删除的绑定会被清理；
- **DSH 投影只做补充**：`session_projcache` 用来刷新标题和对账，不再是归属依据，DSH 升级不会丢绑定；
- `sessions.json` 降级为「最近使用」快捷列表，删掉它不会改变归属；
- 启动时会把旧缓存里的条目一次性导入账本。

## 绑定与缓存

- 绑定的**权威**是插件账本；Session 的 cwd 用于对账：cwd 在 `<Workspace>` 内即视为绑定它（直接在某 Workspace 目录里开会话也一样，项目根会自动上溯一层）；
- 记住哪些 Workspace 是**缓存**（`~/.dsh/dsh-feature-workbench/sessions.json`，每个会话最多 10 个，只生效一个），删掉只会丢快捷入口；
- 缓存每次启动自动归一：删掉项目已不存在的会话、把仓库级条目折叠到 Workspace、去重、裁剪；
- 写入是排队 + 原子替换，并发写不会写坏。

## 删除与迁移

| 操作 | 删什么 | 保留什么 |
| --- | --- | --- |
| `workspace_worktree_remove` | 一个工作树 | 同组其它工作树、docs、分支 |
| `workspace_remove`（默认 `worktrees`） | 所有工作树 | `docs/`、`WORKSPACE.md`、分支 |
| `workspace_remove` `mode: all` | 目录本身 | 分支（除非 `deleteBranch`） |
| 解绑 | 不删文件 | 全部 |
| 有未提交改动 | 拒绝，需 `force: true` | — |
| 其它会话正在使用 | 拒绝，需确认接管 | — |

迁移/收编会保留分支和未提交改动，并把正在旧目录里的 Session cwd 一起切到新路径。

## 性能

| 优化 | 效果 |
| --- | --- |
| 每个工作树一次 `git status --porcelain=v2 --branch` | branch + dirty 一次拿到 |
| 扫描按 3~6 并发 | 不再串行读 Git |
| 面板与 PR 列共享扫描缓存（30 秒内直接复用，最长 10 分钟陈旧返回） | 切页签立即出内容，后台再刷新 |
| 客户端保留上次快照（按页签 + 会话） | 重新打开页签不再闪「扫描中」 |
| 遗留 worktree 只在「管理工作台」点「扫描遗留工作树」才扫，结果落盘缓存 24 小时 | 打开页签不再逐个目录跑 Git |
| 没有定时轮询：Host 通过 SSE 推送变更（绑定/解绑/文档/配置） | 只有真正变化时才刷新，空闲时零开销 |
| 完整会话列表只在打开选择器时加载 | 常态不解析 17MB 的会话投影文件 |
| PR 按 Workspace 查询、4 路并发、9 秒超时并自动重试一次 | 降低限流概率，慢实例不再直接失败 |
| PR 陈旧返回（stale-while-revalidate）+ 工作区增删不再清空 PR 缓存 | 有缓存立即显示，后台刷新 |
| 变更审查/提交与改动全部本地 git diff | 不依赖远端接口，打开即出文件列表 |
| 宽屏文件树固定右侧、ResizeObserver + 手动兜底 | 全屏/放大布局稳定 |

实测（78 个目录、3 个 Workspace）：全量扫描约 310ms，工作台页签约 110ms，PR 复用缓存后扫描约 35ms。

## 故障排查

- **界面没更新**：看页脚 `插件 x.y.z`；在 worktree 里开发时，profile 的 `link:` 必须指向正在改的检出，然后 `pnpm build` 并重启；
- **会话显示「未命名会话」**：该 profile 的 `sessionTitle` 服务未挂载，且会话日志里还没有 `session/title` 事件；发一条消息后标题会生成；
- **已合并 PR 没有文件**：squash/rebase 合入在本地无法还原合并提交，页签会给出说明；可改用分支名打开「提交与改动」查看提交；
- **PR 不显示**：设置里确认实例域名与 token；GitHub 需要 `repo` 读权限；`xxx 不在 PR 实例列表里` 表示 host 没配；
- **绑定没生效**：确认 cwd 在 `<Workspace>` 内；缓存只是快捷入口，可在页签里「移除记录」重置；
- **面板 404**：插件只读自己 `inject` 声明过的服务，用 `pnpm verify:routes` 复现。

## 开发

```bash
mise install          # 按仓根 mise.toml 装 node 与 pnpm（首次检出、或改了 mise.toml 之后）
pnpm install
pnpm build            # tsc（Host）+ tsc（Client 类型）+ esbuild（lib/client.js）
pnpm test             # 目录/文档约定、真实 Git 工作树、面板路由、设置与 token、Gitee/GitHub PR、前端产物，以及 jsdom 真实渲染面板
pnpm verify:routes    # 在真实 Cordis 容器里验证 Host 路由
pnpm pr-link          # 由 PR_BODY.md 生成预填 PR 链接：打开浏览器、正文进剪贴板，成功只打印一行确认
pnpm run doctor       # 环境体检：本地 main 漂移、上游配置多值、钩子状态、提交身份（默认离线）
```

**改了 host 的 `src/`**：`pnpm check` 只重建客户端产物；要 `pnpm build` 重建 host 的 `lib/`，再重启 DSH 才生效——顺序是先 build 再重启。

**工具链**：`node` 与 `pnpm` 的版本只写在仓根 `mise.toml`，本地与 CI 都从这一份读，workflow 和文档里不另写版本号。
没有 mise 先装（<https://mise.jdx.dev>），之后每次检出先 `mise install` 再 `pnpm install`。**升级版本**只改 `mise.toml`
里对应工具的那一行，再跑一次 `pnpm check`（它会重建客户端产物、类型检查并跑全部测试）；CI 不需要跟着改。

**Python**：本仓今天没有 Python。需要 Python 的仓在它自己的 `mise.toml` 里同样钉具体的 `python` 与 `uv` 版本，
虚拟环境一律用 `uv venv` 创建，不要裸 `python -m venv`。

`pnpm pr-link` 是给人用的绕行：**本仓库的 fine-grained PAT 没有 `Pull requests: write`，`gh pr create` 会被 GitHub 拒绝**，
而补这个权限只能由 token 所有者在 GitHub 设置里做，脚本代劳不了。于是脚本改走 compare 页面——读 `PR_BODY.md`（或第一个参数
指定的文件），拼 `compare/<base>...<head>?expand=1&quick_pull=1&title=…&body=…`，用 `open`（macOS）/`xdg-open`（Linux）
打开，同时把正文送进剪贴板（macOS `pbcopy`；Linux `xclip` / `wl-copy`，都没有就跳过并说明）。标题默认取正文第一行（去掉 `#`），
`--title` 可覆盖；`--base` 默认 `main`，`--head` 默认当前分支。正文编码后超过约 7KB（URL 长度上限所迫）时**降级为只预填标题**，
正文仍进剪贴板并打印降级原因；`--no-open` / `--no-clipboard` 让脚本在测试里运行而不弹浏览器、不动剪贴板。浏览器打开与剪贴板
复制都成功时只打印一行确认，不再输出整条 percent-encoded URL；`--no-open` / `--no-clipboard`、打开或复制失败、或
`--print-url` 时仍打印完整链接。要把链接留存到文件时加 `--print-url` 并重定向：
`pnpm pr-link --print-url > .scratch/<feature>/pr-link.txt`（成功时默认只输出确认行，重定向拿不到链接）。
同一份正文重复执行结果一致，不改任何文件。

`pnpm install` 会顺带跑 `prepare`（`scripts/install-hooks.sh`），把 `scripts/pre-commit` 链成 `.git/hooks/pre-commit`
与 `.git/hooks/pre-merge-commit`：提交与合并先过提交身份检查（占位邮箱拒绝，并按生效层给出修法：env 覆盖用
`unset` 对应变量，command 去掉 `-c` / `GIT_CONFIG_*` 覆盖，repo-local 清掉 `[user]`，global / system / worktree
改对应作用域），再跑 `pnpm check`。身份检查读的是 Git 实际生效的 ident（`git var GIT_AUTHOR_IDENT` /
`GIT_COMMITTER_IDENT`），作者与提交者分别判定；`GIT_AUTHOR_EMAIL` / `GIT_COMMITTER_EMAIL` 等环境覆盖也算生效身份，
配置仍按 system / global / repo-local / worktree 作用域生效。`git commit --author=…` 这类只对单次命令生效、
pre-commit 进程继承不到的参数覆盖不在检查范围内，不要把它当作已拦截。钩子找不到 `node` 或
`scripts/identity.mjs` 时报错并拒绝提交，不会静默跳过身份检查。身份检查只在本地钩子里，CI 不跑钩子、不受影响。CI 在 `.github/workflows/ci.yml`，
每次 push 与 PR 都先用 `jdx/mise-action` 按同一份 `mise.toml` 装工具链，再跑同一条
`pnpm install --frozen-lockfile && pnpm check`。`--no-verify` 能绕过本地钩子，
但绕过的是唯一挡在假绿前面的检查：红了就修，别静默跳过。

`pnpm run doctor` 检查四件已经真实发生过的事：本地 `main` 是否落后/领先/分叉于 `origin/main`（事故：`main`
卡在一个会清空 `src/` 的死提交上，存在了一整天）、每个分支的 `branch.<name>.remote` / `.merge` 是否单值
（事故：`.git/config` 里重复的 `[branch "main"]` 让 `git pull` 报 `Cannot rebase onto multiple branches`）、
`pre-commit` / `pre-merge-commit` 是否已装、解析到 `scripts/pre-commit` 且内容逐字节一致（Git 对跑不起来
的钩子静默跳过），以及生效的提交身份 author / committer `name <email>` 与来源（system / global / repo-local /
worktree / env / command；由 `git var GIT_AUTHOR_IDENT` / `GIT_COMMITTER_IDENT` 读取，含 `GIT_AUTHOR_*` /
`GIT_COMMITTER_*` 环境覆盖）：repo-local `[user]` 覆盖
global 时会在来源里标出；未设置时显示 `(未设置)` / `未配置` 并判通过（钩子同样留给 Git），占位邮箱
（`example.com`、`.invalid` 等保留示例/测试域，判定与钩子共用 `scripts/identity.mjs`）直接失败并给出按生效层
（system / global / repo-local / worktree / env / command）的修法，来源未知时用
`git config --show-origin --get user.email` 定位
（事故：共享 `.git/config` 的 repo-local `[user]` 覆盖成
`test <test@example.com>`，一批提交落在本人账号之外，而本地门禁与 CI 全绿）。每条一行结论，失败时给出修法并以非零退出；默认离线，只有加 `--fetch` 才会 `git fetch`。
**必须写 `pnpm run doctor`**：pnpm 自带同名的 `doctor`（检查 pnpm 安装本身），内置命令会先于同名脚本被派发。

在 `main` 之外的 worktree 开发时，DSH 加载的是 profile `link:` 指向的那个检出，记得指过来再构建：

```bash
ln -sfn "$PWD" ~/.dsh/profiles/desktop/node_modules/dsh-feature-workbench
pnpm build
```

## 限制

- 只做本地工作树与文档：不合并、不推送、不自动打 tag；
- `git worktree move` 不支持带子模块或已锁定的工作树，这类目录需要手工处理；
- 只有当前进程里活着的 Session 能被识别（占用提示、接管、标题）；
- 移动工作树后，正在旧目录里运行的 shell 进程不会跟着切换。

详细用法见 [docs/USAGE.md](docs/USAGE.md)。
