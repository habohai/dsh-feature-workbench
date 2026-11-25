<p align="center">
  <img src="docs/icon.png" width="88" height="88" alt="Feature workbench icon">
</p>

<p align="center"><sub>DeepSeek Harness 插件 · 一个需求一个 Workspace · 会话级绑定 · Gitee / GitHub PR</sub></p>

# 特性工作台（Feature workbench）

给每个需求一个目录：`<项目>/<需求>/<仓库>` 放各仓库自己的 Git 工作树，分支与仓库名保持不变；
PRD、PR 评审提问、QA 记录、Bug 详情统一收进 `<需求>/docs/`，排查问题时不用再翻会话记录。

## PR 列：Gitee 与 GitHub

面板按远端地址自动选 provider：

| 远端 | API | token（存凭据，不入配置） |
| --- | --- | --- |
| `gitee.com` / 企业版 Gitee | `https://<host>/api/v5` | `GITEE_TOKEN`（多实例派生子名） |
| `github.com` / GitHub Enterprise | `https://api.github.com` 或 `https://<host>/api/v3` | `GITHUB_TOKEN`（多实例派生子名） |

在「设置 → Workspace」里各填一个 host 列表，再为每个 host 填 token；GitHub 用 Personal Access Token（只读 `repo` 即可）。
`github.com 不在 PR 实例列表里` 这类提示表示该 host 没有出现在两个列表中。

### 绑定缓存的自愈

缓存（`~/.dsh/dsh-feature-workbench/sessions.json`）在每次插件启动时会归一一次：删掉项目已不存在的会话、把指向仓库工作树的旧条目折叠到 Workspace 目录、去重、裁剪到上限。
所以升级后不需要手动清理；写文件是排队 + 原子替换的，不会因为并发写坏掉。

### 从旧名字迁移

只有本插件自己用过这些名字，所以 0.11 做了彻底重命名：

| 旧 | 新 |
| --- | --- |
| `feature_worktree_create/list/remove/adopt/migrate` | `workspace_create/list/worktree_remove/adopt/migrate` |
| `feature_worktrees_remove` | `workspace_remove` |
| `feature_docs_write` | `workspace_docs_write` |
| `/feature-workbench/api`、`/feature-workbench/settings-api` | `/workspace/api`、`/workspace/settings-api` |
| `<需求>/FEATURE.md` | `<需求>/WORKSPACE.md` |
| agent 约定段落 `feature-workbench:conventions` | `workspace:conventions` |

旧目录里的 `FEATURE.md` 仍能被识别；下一次写文档或增删工作树时会自动生成 `WORKSPACE.md` 并删掉旧文件。

仍未改名（不可见或会牵动 profile）：npm 包名与安装目录 `dsh-feature-workbench`、配置行 id `feature-workbench`、页签 id。

## 会话标题

面板第一行显示 `会话 <标题>`（id 只在悬停提示里）。页脚的 `插件 x.y.z` 是**本插件**的版本，不是 DSH 的版本；排查「界面没更新」时先看它。

标题不在 Session header 里，读取顺序：

1. `ctx.sessionTitle.get(session).title`（Host 有该服务时最快）；
2. 会话日志里的 `session/title` 事件——日志是多帧 zstd，逐帧解码取最后一条，结果缓存 5 秒；
3. DSH 投影缓存 `overview-cache.v3`；
4. 都没有时显示「未命名会话」。

每次面板请求都会重读一次，所以会话改名后切换会话或刷新即可看到。

## 性能

面板打开会触发一次项目扫描（读取 Git 状态、PR、标题），做了这些优化：

| 优化 | 效果 |
| --- | --- |
| 每个工作树只跑一次 `git status --porcelain=v2 --branch` | 原来 branch 和 dirty 各一次 Git 调用，减半 |
| 扫描按 3~6 并发（`mapLimit`） | 工作树和仓库并行读取，不再串行 |
| 面板与 PR 列共享扫描缓存（10 秒，含在途去重） | 一次打开只扫一遍项目 |
| 遗留工作树只由「管理」页签请求 | 本会话页签跳过全根目录的工作树探测 |
| PR 查询 8 路并发、单请求 3.5 秒超时 | 原来串行，慢实例上会拖到十几秒 |
| PR 结果按 Workspace 查询 + 陈旧返回（stale-while-revalidate） | 本会话只查绑定 Workspace 的仓库；已有结果立即返回，后台再刷新 |

实测（本项目 78 个目录、3 个 Workspace）：

```text
全量扫描（状态 + 遗留）   ~310ms
本会话页签（状态）        ~110ms
PR 列复用缓存后的扫描     ~35ms
```

## 界面

右侧栏有两个页签，职责分开：

- **本会话**：只显示当前 Session 绑定的那组 Workspace，仓库、分支、PR、文档都在这里看；
- **管理**：项目里其它需求的 Workspace、以及还躺在项目根目录的遗留 git worktree，迁移/删除/绑定都在这个页签操作。

本会话：

![面板](docs/preview-panel.png)

管理：

![管理](docs/preview-admin.png)

新建 / 添加仓库表单：先勾选仓库，再在「已选」里配置开发分支、目录名和起始分支。

- **开发分支** 是带搜索的下拉：能搜到仓库已有的本地分支（标「本地」「主检出」），选中它就是**直接挂到这条分支**，不新建、不移动；
- 下拉右边的「自定义」用于输入一个**新分支名**（此时才新建，并从「起始分支」拉）；
- 只有填一个**新的分支名**时才会新建，此时才需要「起始分支」决定从哪条分支拉；
- 如果选中的分支正被主检出占用，Git 不允许同一分支同时挂两个工作树；此时勾选「从主检出释放这条分支」，
  插件会先在主检出切回主干（要求主检出无未提交改动），再把分支挂到新工作树；
- 分支被**另一个目录的工作树**占用时不会被抢；创建结果里会给出「移到 <需求>/<仓库>（保留改动）」按钮，
  点一下就把那个已有目录移进当前需求（分支不变、未提交改动一起带走），多个被占用时还有「全部移到 …」。

![新建](docs/preview-create.png)

## 契约仓：同一需求内的多个分支

`repos[].slot` 指定工作树目录，省略时仍用仓库名。一个仓库可有多个 slot，各自指定不同分支：

```json
{
  "workspace": "feat-api",
  "repos": [
    { "name": "taichu-contract", "slot": "contract-user", "branch": "feat/contract-user" },
    { "name": "taichu-contract", "slot": "contract-order", "branch": "feat/contract-order" }
  ],
  "enter": "contract-user"
}
```

结果分别放在 `feat-api/contract-user`、`feat-api/contract-order`，共享同一个主仓库的 Git 数据，提交与 PR 独立。
面板的新建表单支持 slot 输入；要一次加入同仓多个分支，可在地址栏重复粘贴同一个本地路径或 URL（一行一个），逐行填不同 slot 和分支。也可以先建一个，后续对相同需求名追加第二个 slot。

单独移除时，`workspace_worktree_remove` 的 `repo` 传 **slot 目录名**，不会删除其它 slot。Session 仍只绑定一组需求。
PR 按各 slot 的 origin 与分支查询。合并主干、打 tag 仍是显式的仓库发布操作，本插件不自动合并或打 tag，也尚未提供 tag 状态追踪。

## 命名一致性（0.13 审计结论）

层级只有三个，代码、工具、API、UI 都对齐到它：

| 层 | 名字 | 出现在 |
| --- | --- | --- |
| 插件 | **Workbench** | 包名 `dsh-feature-workbench`、配置行 `feature-workbench`、页签「工作台」、设置分区「工作台」 |
| 绑定单位 | **Workspace** | `Workspace` 类型、`workspace_*` 工具（参数 `workspace`）、`/workspace/api/workspaces`、`WORKSPACE.md`、`snapshot.workspaces`/`boundWorkspace` |
| 单仓库检出 | **git worktree** | 目录 `<Workspace>/<仓库>`、`workspace_worktree_remove`、面板里的「工作树」「移除工作树」 |

仍然保留 `feature` 字样的只有三处，都是有意为之：包名/配置行的产品标识、旧索引 `FEATURE.md` 常量（兼容旧目录）、以及会话缓存里旧字段的读取兼容。

## 名词

| 词 | 指什么 |
| --- | --- |
| **工作台（Workbench）** | 插件的产品名：`特性工作台 / Feature Workbench`，页签与设置分区都叫这个 |
| **Workspace** | 本插件的核心抽象：`<项目>/<需求>/` 这个目录，一个需求一个；里面放各仓库的 git worktree 和 `docs/` |
| **git worktree** | 单个仓库的一个检出，即 `Workspace/<仓库>/`，有自己的分支 |

所以：**一个 Session 绑定一个 Workspace**；一个 Workspace 下面有多个 git worktree。
工具名也统一成 `workspace_*`；它们操作的是 Workspace 里的 git worktree。

## 目录布局

```
ai-platform/                        # Session 打开的项目目录
├── taichu-info/                    # 主检出（不动）
├── taichu-info-api/                # 主检出（不动）
└── feat-dcu-mlu/                   # 一个需求一个目录
    ├── WORKSPACE.md                  # 自动生成的索引：仓库 / 分支 / 文档
    ├── taichu-info/                # 工作树，分支 feat/dcu-mlu
    ├── taichu-info-api/            # 工作树，分支 feat/dcu-mlu
    └── docs/
        ├── README.md               # 文档目录规范
        ├── prd.md                  # 需求说明
        ├── design.md              # 技术方案（按需）
        ├── pr/
        │   └── 128/
        │       ├── review-code-review.md
        │       └── qa-agent.md
        └── bugs/
            └── 20261124-pool-leak.md
```

不再出现 `taichu-info-dcu-mlu`、`taichu-studio_test-quant-adapt` 这类同级散落目录；
存量目录用 `workspace_adopt` 移进对应的需求目录。

## 工具

| 工具 | 作用 |
| --- | --- |
| `workspace_create` | 建需求目录 + 每个仓库的工作树（默认分支 `feat/<需求>`，`fix-` 前缀自动变 `fix/`），并初始化 `docs/` 与 `WORKSPACE.md` |
| `workspace_list` | 列出现有需求、各仓库工作树与文档；同时列出仍散落在项目根目录的旧工作树 |
| `workspace_docs_write` | 按 kind 写到固定位置：`prd`、`design`、`pr-review`、`qa`、`bug`、`note`，默认追加并刷新索引 |
| `workspace_adopt` | 把已有的旧工作树 `git worktree move` 进 `<需求>/<仓库>` |
| `workspace_worktree_remove` | 移除需求里的某个工作树；默认保留分支，有未提交改动需要 `force` |
| `workspace_remove` | 删除整个 Workspace：`mode: worktrees`（默认）只移除工作树、保留 `docs/` 与 `WORKSPACE.md`；`mode: all` 连目录一起删 |
| `workspace_migrate` | 批量迁移项目根目录下的遗留 git worktree：默认 dry-run 出计划，执行时 `git worktree move` 进 `<需求>/<仓库>`，并把正在这些目录里的 Session 工作目录自动切到新路径。`paths` 可只迁指定几个（目录名或绝对路径），省略 = 全部；`workspace` 可把多个不同分支的旧工作树并进一个 Workspace |

此外插件会向所有 Agent 注入一段约定，说明上述布局与文档目录，新会话无需重复交代。

## 会话 Workspace（一个会话一个 Workspace）

会话属于哪组 Workspace，完全**跟着 Session 的工作目录走**，不额外存状态：

- 会话进入 `<项目>/<需求>/<仓库>`（或 `<项目>/<需求>`）就绑定到该需求；
- 面板把它显示成「本会话 Workspace」并置顶，其它需求折叠进「项目其他 Workspace」；
- `workspace_docs_write` 可以省略 `workspace`（默认写到本会话 Workspace），`workspace_list({ scope: 'session' })` 只看自己的；
- `workspace_create` 传 `enter`（或开 `autoEnter`）即完成绑定。

## 仓库地址：本地路径或 Git URL

`repos[].source` 既可以是本地检出路径，也可以是 Git URL（`https://gitee.com/...`、`git@gitee.com:...`、`ssh://`、`file://`）：

- 有分支 → 在该分支上建工作树（复用同分支的已有工作树）；
- 没有分支 → 从 `base` 新建 `feat/<需求>` 分支再建工作树；`base` 默认取仓库**默认主干**（`origin/HEAD` → `main` → `master`，都没有才回退 `HEAD`），传 `base` 则按传入值；`fetch: true` 会先 `git fetch --prune origin`；
- **本地没有检出时自动 clone 到 `<项目>/<仓库>`**，再在需求目录里建工作树；`name` 可省略，从 URL 尾部取；
- clone 用 git 自己的凭据（SSH key / credential helper），插件**不会**把面板 token 塞进 URL——否则 token 会写进新仓库的 `.git/config`。

## 管理已有 Workspace

- **绑定已有**：本会话页签顶部「绑定已有」列出项目里其它 Workspace，选一组即可绑定；
- **谁在用**：列表和「管理」页签都会标出这个 Workspace / 每个工作树当前被哪些会话使用（会话名做了截短，悬停看完整 id）；
- **接管**：如果目标正被别的会话使用，会先列出那些会话，确认后把它们解绑回项目根目录，再绑定到当前会话（一键接管）；
- **解绑**：在「本会话 Workspace」卡片点击「解绑」，回到项目根目录，不动文件或分支。
- **重新绑定**：在项目其它 Workspace 展开目标卡片，在具体仓库/slot 行点击「绑定」，替换当前 Session 的唯一绑定。
- **添加仓库**：卡片右上「添加仓库」打开预填并锁定需求名的表单，选择仓库、分支、可选 slot；默认不改变当前 Session 的目录。
- **移除某个仓库**：仓库/slot 行点击「移除」，再次确认；只移除这一工作树，保留分支、docs 和其它仓库。有未提交改动会拒绝。当前 Session 若正在被移除的目录内，成功后回到项目根目录。

## 一个 Session 可以记住多个 Workspace，同时只生效一个

- **绑定单位是一个 Workspace**（`<项目>/<需求>/` 这个目录），不是其中某个仓库的工作树；切换时 cwd 落在需求目录；
- **生效的那组**永远以 Session 的 cwd 为准，物理上只有一个；
- **记住的那组**是插件缓存（`~/.dsh/dsh-feature-workbench/sessions.json`，最多 10 条），用于快速切换；
- 仓库行只展示（分支、PR、谁在用），不再提供“绑定/切到此”，绑定只发生在需求层；
- 本会话页签顶部显示「已绑定 N」：**一个需求一行**（同一需求下绑定过多个仓库也只算一行，行内标出当前是哪个工作树），
  点「切换」只改 cwd，不动文件；「移除记录」删除这个需求的缓存条目；
- 解绑（cwd 回项目根）**保留**记住的列表，方便再切回来；
- 删掉缓存文件只会丢快捷入口，active 绑定仍然正确。

多个 Session 可以同时绑定同一个工作树：管理页会显示每个 Workspace 正被几个会话使用。
删除/迁移一个正被别的会话使用的工作树时会被拒绝，除非显式 `force: true`（随后那些会话的 cwd 会切回项目根目录）。

## 一个 Session 绑定一个 Workspace

绑定关系不是插件额外维护的多选列表，而是 Session 的一个工作目录（cwd）：

- 绑定到新的 worktree 会**替换**旧绑定，不会同时拥有两组；
- 面板卡片上的「解绑」会把 cwd 切回项目根目录，**不删文件、不删分支、不删 docs**；
- 绑定成功的接口会返回 `previousFeature` / `previousRepo`，方便 UI 和日志确认替换了什么。

## 删除：删目录 vs 只解绑

两层删除，默认那层是「可恢复」的：

| 操作 | 删什么 | 保留什么 |
| --- | --- | --- |
| `workspace_remove`（默认 `mode: worktrees`，面板「删除 → 移除工作树」） | 每个仓库的工作树（`git worktree remove`） | `docs/`、`WORKSPACE.md`、分支 |
| `mode: all`（面板「删除 → 全部删除」） | 上面这些 + 需求目录本身 | 分支（除非 `deleteBranch: true`） |
| `workspace_worktree_remove`（单个仓库） | 一个 `<需求>/<仓库>` | 同目录其它工作树、docs、分支 |
| 解绑（面板「解绑」，或把会话 cwd 切回项目根） | 不删任何文件 | 全部 |

**删除看的是「未提交改动」，不是提交历史**：已经在分支上提交过的代码不会阻止删除，工作树目录照样会被移除；提交本身留在分支 ref 里，
分支默认保留，所以代码不丢，随时可以重新挂回同名分支继续开发。删除结果会提示「分支 feat/x 有 N 个提交未合入 main（分支已保留）」。
只有 `deleteBranch: true` 才会连分支一起删——未合并的分支删掉后提交可能被 GC，先 push/合并再删。

**可以删目录的条件**：工作树都没有未提交改动（否则要显式 `force: true`）；没有锁定的工作树；需求目录是本插件管理的（有 `WORKSPACE.md`）；
`mode: all` 还要求每个工作树都移除成功，否则拒绝——避免 Git 留下指向已删路径的登记。主检出永远不动。

**只该解绑、不该删的情况**：还想继续开发、只是不想让这个会话绑着它；有未提交改动不想丢；别的会话还在用这些工作树；
docs 还要留着查；或者只是要换开发目标。解绑只改会话工作目录，一个文件都不碰。

## 多个仓库分支不同怎么办

一个 Workspace 目录本来就允许各仓库工作在不同的分支上——分支是按仓库存的，不是按需求存的：

- **新建**：面板「＋ 新建」里每个已选仓库都有独立的「分支」输入（留空 = 自动 `feat/<需求>`，填已有分支 = 直接挂上去）；
  工具调用同样按仓库传：`repos: [{ name: 'a', branch: 'feat/old' }, { name: 'b' }]`。
- **已有的、散落在根目录的工作树分支不同**：用迁移把它们收进同一个需求目录，分支保持原样：

```json
{ "dryRun": true, "workspace": "feat-monitor", "paths": ["taichu-infra-monitor", "taichu-infra-api-card"] }
```

`workspace` 参数表示「都放进这个需求」，`paths` 限定只搬哪几个；dry-run 输出里每个仓库会带自己的分支。
确认后再传 `dryRun: false`。单个仓库也可以继续用 `workspace_adopt`。

## 新建会不会动到已有目录

不会。`workspace_create` 只做「缺什么补什么」，逐条对应实现：

| 场景 | 行为 |
| --- | --- |
| 需求目录不存在 | 只 `mkdir` 新建 |
| 需求目录已存在、是本插件建的（有 `WORKSPACE.md`） | 复用，往里加新仓库 |
| 需求目录已存在、是别人的普通目录 | **直接拒绝并报错**，里面一个文件都不动 |
| `<需求>/<仓库>` 目录已存在 | 是已登记工作树 → 复用；否则拒绝，不覆盖 |
| 主检出（如 `taichu-info/`） | 只读它的 git 元数据与 origin，不改工作区文件 |
| 分支已存在 | 挂到该分支建工作树；已被别的工作树占用 → git 拒绝，不留改动 |
| 分支不存在 | 新建 `feat/<需求>` 后再建工作树 |
| `docs/` | 只写缺失的 `README.md` / `prd.md`，已有文件不覆盖 |
| `WORKSPACE.md` | 唯一会重新生成的文件（它就是索引） |
| git URL 且本地没有检出 | 只在 `<项目>/<仓库>` 不存在时 clone，从不 reset / 覆盖 |

会「动已有目录」的只有两个显式操作：`workspace_adopt`（搬一个）和 `workspace_migrate`（批量搬，默认 dry-run）。

## 右侧面板

插件在右侧栏注册一个「Workspace」页签（也出现在右侧栏引导页的入口列表里）：

- 只把**本插件创建的目录**（含 `WORKSPACE.md`）当需求；`frontend-workspaces` 这类普通文件夹不会被误判，但里面的仓库会出现在新建表单的仓库列表里（按父目录分组）；
- 树形展示：需求 → 仓库 → 分支 / PR / 文档（需求节点可折叠），不再平铺；
- **右上「＋ 新建」**：勾选本地仓库或粘贴 git URL / 路径，填需求名与分支（留空自动 `feat/<需求>`），可选「创建后进入」——不经过 Agent 就能建工作区；
- 每个仓库行右侧的 **「绑定」**：把本会话工作目录切到该工作树，面板即切到「本会话工作区」；
- 创建失败会**逐仓显示原因**（例如分支已被别的工作树占用，会带上占用它的路径），不会静默什么都没建；
- 文档按用途分组（PRD / 设计 / PR <号> 的 review、QA / Bug / 笔记），点开即在面板内读正文，可复制相对路径；
- 面板和设置页外面包了错误边界：组件抛错时显示「渲染失败：<原因> + 重试」，不再整块空白；
- 单独一栏列出仍直接躺在项目根目录的 **遗留 git worktree**，提示用 `workspace_migrate` 批量迁移（或 `workspace_adopt` 单个收编）；
- 右上角「刷新」重新扫描（Host 侧默认缓存 10 秒，工具改动后自动失效）。

面板只读：不改分支、不写文档，写操作仍走工具。安装或更新本插件后需要重启 DeepSeek Harness 才会加载新的 Host 与前端产物。

排查：面板显示「接口未注册（404）」= Host 端仍是旧进程，重启应用即可；面板取不到项目目录 = 当前没有选中的会话，或在配置里显式设置 `root`；PR 列报 401/403 = token 过期或权限不足；PR 列提示「origin 不是 Gitee 仓库」= 该工作树的 origin 不是 gitee.com。

## 安装

```
pnpm install && pnpm build
```

然后在 **插件** → **添加插件** 里选择本目录，或在会话中由 Agent 调用 `plugin_manager`
`install_bundle`。安装后所有会话生效，重启保留。

## 设置页

「设置」→「Workspace」里可以直接改插件配置，保存后写进当前 profile 的 patch 并立即生效：

| 字段 | 说明 |
| --- | --- |
| 项目根目录 | 需求目录的父目录；留空 = 当前会话打开时的项目目录 |
| 分支前缀 / 文档目录名 / Git 超时 | 同下表的配置项 |
| Agent 约定 | 是否向所有 Agent 注入目录规范段落 |
| 创建后进入 | `workspace_create` 是否自动 cd 到第一个工作树 |
| Gitee 实例 | 一行一个域名；`gitee.com`（SaaS）之外可填企业版 / 私有化部署域名，如 `git.corp.example` |
| Gitee token | 每个实例一份，保存在系统凭据存储（`GITEE_TOKEN`、`GITEE_TOKEN_<HOST>`），只显示状态不回显值 |

token 不写进配置文件：Host 通过凭据 seam 存取，设置页只拿到 `configured / source / writable`。

## Gitee PR 列

面板里每个仓库会列出**当前分支**对应的 Gitee PR（`#号`、状态、标题、已写几篇 review/qa 记录）。
仓库从工作树的 `origin` 自动识别（HTTPS / SSH 均可），**实例域名由设置页的「Gitee 实例」决定**：
`gitee.com` 用 SaaS API，其它域名按 Gitee v5 约定使用 `https://<host>/api/v5`，因此企业版与私有化部署同样可用。
只认 `origin` 的 head 分支等于该工作树分支的 PR；每次扫描最多查 20 个仓库、30 秒缓存、单请求 8 秒超时。
没有 token 时 PR 列显示提示，其余功能不受影响；私有仓库必须有 token。私有化部署若用自签证书，
设置 `NODE_EXTRA_CA_CERTS=/path/ca.pem` 后重启应用（Node 会读该变量）。

## 配置

`cordis.patch.yml` 的 `config`（都是可选项；用设置页修改后会由 profile patch 覆盖）：

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `root` | `''` | 需求目录的父目录；空表示 Session 打开时的项目目录 |
| `branchPrefix` | `feat` | 需求名没有 `feat-`/`fix-` 等前缀时使用的分支前缀 |
| `docsDir` | `docs` | 需求内部的文档目录名 |
| `promptSection` | `true` | 是否向所有 Agent 注入目录约定 |
| `autoEnter` | `false` | 创建后是否自动切入第一个工作树 |
| `gitTimeoutMs` | `120000` | 单条 git 命令超时 |

## 文档目录规范

- 一个评审 Agent 一份文件：`docs/pr/<pr>/review-<agent>.md`，不要把多人意见写进同一份。
- 同一 PR 的验证记录：`docs/pr/<pr>/qa-<agent>.md`。
- Bug 详情：`docs/bugs/<日期>-<标题>.md`，写明现象、根因、修复、验证。
- 默认 `append`，保留历史提问；只有整篇重写才用 `overwrite`。
- 写文档统一走 `workspace_docs_write`，路径与 `WORKSPACE.md` 索引才会保持一致。

## 限制

- 只做本地工作树与文档：不合并、不推送、不删远程分支。
- `workspace_worktree_remove` 删除分支需要显式 `deleteBranch`；有未提交改动时默认拒绝。
- `git worktree move` 不支持带子模块或已锁定的工作树，这类旧目录需要手工处理；迁移只切 Session 的工作目录，已在运行的 shell 进程 cwd 不会跟着变。
- `groups` 只改需求名，不缩小迁移集合；要缩小范围用 `paths`。
- 主检出目录不会被移动或删除。

## 开发

```bash
pnpm install
pnpm build            # tsc（Host）+ tsc（Client 类型）+ esbuild（lib/client.js）
pnpm test             # 59 个用例：目录/文档约定、真实 Git 工作树、面板路由、设置与 token、Gitee PR、前端产物，外加在 jsdom 里真实渲染面板（点文档、点新建、故意崩溃看错误边界）的两个用例
pnpm verify:routes    # 在真实 Cordis 容器里验证 Host 路由（需在 DSH shell 内运行）
```

**在 worktree 里开发时额外一步**：DSH 通过 profile 里的 `link:` 指向某一个检出，界面加载的是那个目录的产物：

```bash
ln -sfn "$PWD" ~/.dsh/profiles/desktop/node_modules/dsh-feature-workbench
pnpm build
```

漏了这一步，代码改了界面也不会变（profile 的 `package.json` 仍写着原路径，重新 `pnpm install` 会把它改回去）。

`verify:routes` 还会断言面板返回了「哪些会话在用某个需求」——面板路由的 `inject` 列表一旦漏掉 `agents`，
这个字段就会静默变成空，脚本会失败。

`verify:routes` 存在的原因：插件只能读取自己 `inject` 声明过的服务，未声明的服务读到 `undefined`，路由会静默消失、面板 404。脚本提供 `webServer` / `sessions` / `configEditor` / `credentials` 后加载插件，断言两条路由（面板、设置）均已注册，并实际调用 workspaces / doc / settings / token。

更详细的用法见 [docs/USAGE.md](docs/USAGE.md)。