# 使用说明

## 面板里直接建 / 绑定（不走 Agent）

- 右上「＋ 新建」：需求名 + 勾选本地仓库（从项目根的主检出自动列出）+ 可选粘贴 Gitee URL/本地路径 +
  分支（留空 = 自动 `feat/<需求>`，填了 = 复用已有分支）+「创建后进入」。
- 任意仓库行右侧的「绑定」：把这个会话的工作目录切到该工作树（等价于 `working_directory` 到该目录）。
- 两个动作都走 Host 路由（`/create`、`/bind`），校验和工具完全一致，失败信息直接显示在面板里。

## Session 绑定规则

一个 Session 只有一个 cwd，因此只能绑定一组 Workspace。再次点击「绑定」会替换旧绑定，不会叠加多个绑定。
点击卡片右上「解绑」只把 cwd 切回项目根目录，不删除工作树、分支或文档。

## 删除 Workspace

面板卡片右上「删除」→ 两个选项：

- **移除工作树（保留 docs）**：只 `git worktree remove` 每个仓库的目录，`docs/` 与 `WORKSPACE.md` 保留；分支默认保留。
- **全部删除**：连需求目录一起删；只要有工作树移除失败就拒绝，不会留下失效的 Git 登记。

有未提交改动会拒绝（面板会显示原因）；真要丢弃用工具传 `force: true`。

**已经在分支提交过代码**：删除照样会移除工作树目录，但提交保存在分支里，分支默认保留（结果里会提示哪些分支有未合入的提交）。
想继续开发就重新用同名分支建工作树；只有传 `deleteBranch: true` 才会删分支，未合并的分支先 push/合并更稳妥。

只想换开发目标、不想删东西 → 卡片右上「解绑」（把会话 cwd 切回项目根，不动文件）。

## 同一需求、多个仓库分支不同

一个需求目录里各仓库可以分别在不同分支：

- 面板新建表单：已选仓库每个都有独立分支输入；
- 工具：`repos[].branch` 按仓库传；
- 存量工作树：`workspace_migrate` 加 `workspace` 把多个不同分支的工作树并进同一个需求目录，
  分支不变；`paths` 限定范围，先 dry-run 看每个仓库的分支：

```json
{ "dryRun": true, "workspace": "feat-monitor", "paths": ["taichu-infra-monitor", "taichu-infra-api-card"] }
```

## 新建的安全性

创建只补缺，不覆盖：

- 已存在的同名普通目录（没有 `WORKSPACE.md`）→ 直接报错，不动里面文件；
- 已存在的 `<需求>/<仓库>` → 只在它是已登记工作树时复用，否则报错；
- `docs/README.md`、`docs/prd.md` 只在缺失时写入，`WORKSPACE.md` 会重新生成；
- URL clone 仅在本地没有 `<项目>/<仓库>` 时发生；
- 只有 `adopt` / `migrate` 会移动已有目录。

## 会话 Workspace

你属于哪组 Workspace = 当前 Session 工作目录所在的需求。进入 `<项目>/<需求>/<仓库>` 后：

- 面板顶部就是「本会话 Workspace」，其它需求折叠；
- `workspace_docs_write` 不传 `workspace` 自动写到本需求；
- `workspace_list` 传 `{ "scope": "session" }` 只看自己的。

创建时传 `enter` 即完成绑定，例如：

```json
{ "workspace": "feat-dcu-mlu", "repos": [{ "source": "https://gitee.com/acme/taichu-info.git" }], "enter": "taichu-info" }
```

`source` 也可以是本地路径；是 URL 且本地没有检出时，先 clone 到 `<项目>/<仓库>` 再建工作树。
私有仓的 URL clone 走 git 自身凭据（SSH key / credential helper），插件不会把面板 token 写进 clone URL。

## 典型流程

1. **开需求**：让 Agent 调用 `workspace_create`：

   ```json
   {
     "workspace": "feat-dcu-mlu",
     "repos": [{ "name": "taichu-info" }, { "name": "taichu-info-api" }]
   }
   ```

   得到 `ai-platform/feat-dcu-mlu/taichu-info` 与 `.../taichu-info-api`，分支都是 `feat/dcu-mlu`。
   仓库主检出不改变，各自在对应工作树里开发、提交、提 PR。建完 Agent 默认接着问基本信息（见「基本信息：AGENTS.md 与问答」），
   不想现在答就传 `"interview": false`。

2. **写 PRD**：

   ```json
   {
     "workspace": "feat-dcu-mlu",
     "kind": "prd",
     "title": "DCU MLU 多池监控",
     "content": "## 背景\n...\n## 验收标准\n- [ ] ..."
   }
   ```

   写入 `feat-dcu-mlu/docs/prd.md`。

3. **PR 评审提问**：每个评审 Agent 用自己的 `author`：

   ```json
   {
     "workspace": "feat-dcu-mlu",
     "kind": "pr-review",
     "pr": "128",
     "author": "code-review",
     "title": "Standards",
     "content": "Handler 吞掉了 repo.Save 的错误。"
   }
   ```

   写入 `docs/pr/128/review-code-review.md`；再次调用会追加一节，历史提问保留。

4. **修 Bug 时**：先 `workspace_list` 找到对应需求与工作树，再读
   `docs/pr/<pr>/review-*.md` 与 `docs/bugs/*.md`，必要时把结论写回：

   ```json
   {
     "workspace": "feat-dcu-mlu",
     "kind": "bug",
     "title": "DCU 监控指标抖动",
     "content": "## 现象\n...\n## 根因\n...\n## 验证\n..."
   }
   ```

5. **收尾**：合并后 `workspace_worktree_remove`（`deleteBranch: true` 才会删本地分支）。
   需求目录与 `docs/` 建议保留，作为后续排查依据。

## 基本信息：AGENTS.md 与问答

建完 Workspace，需求根目录会出现 `AGENTS.md` 与 `GLOSSARY.md`。`AGENTS.md` 只有 5 段
（它是什么 / 产品原型 / 测试环境 / 怎么启动 / 约定与禁忌）加一行指针；需要人回答的位置是 `<!-- wb:key -->` 槽位。
它会被 DSH 自动注入到该目录打开的会话，所以仓库表与文档清单不抄进来——那两样只在 `WORKSPACE.md` 与 `docs/`。
已存在的 `AGENTS.md` 不会被创建流程覆盖。

- 建完默认接着调 `workspace_interview`：问 5 条人答题（原型、前端地址、后端地址、账号来源、约定与禁忌）
  + 1 条启动命令确认（候选从 `package.json` 脚本 / `Makefile` / Compose 探测出来，可另填或跳过）。一次 10 分钟等待覆盖整批。
- 不想现在答：`workspace_create` 传 `interview: false`（面板创建也不弹）；之后在会话里单独调 `workspace_interview` 即可。
- 超时什么都不写；迟到的答案以新消息回来，不会自动回填。要重答先删掉那个槽位的值再让 Agent 重跑，没有 `force` 参数。
- 只问还会被填的槽位：空槽，或值后面仍带 `<!-- TODO -->` 的槽位。已有值不动；把 `<!-- wb:key -->` 标记删掉即视为「这块归人管」，
  之后既不问也不写。回填前会重新读一次文件再填，所以等待期间你手写的值不会被覆盖、删掉的标记不会复活。同一份答案填两次，文件不变。
- 面板只读显示「基本信息 N 项待补」：`AGENTS.md` 的槽位 + `WORKSPACE.md` 的仓库表（表整体缺失才算 1 项；空表是纯文档 Workspace 的正常形态），
  prd 与 design 不计。看到角标就在会话里说「补全这个需求的基本信息」，Agent 会调 `workspace_interview`；面板本身没有写入口。

## 批量迁移存量目录

```json
{ "dryRun": true }
```

先出计划：每条给出 仓库 / 推断出的需求名 / 目标路径 / 会被切目录的 Session。确认后：

```json
{ "dryRun": false }
```

执行时对每个遗留工作树做 `git worktree move`，分支与未提交改动一起搬，然后把 cwd 在旧目录里的 Session 切到新路径
（`ctx.workingDirectory.set`），最后补齐 `docs/` 与 `WORKSPACE.md`。

- 需求名推断：分支有 `feat/`、`fix/` 等前缀时用分支；否则用「目录名去掉仓库名前缀」并标 `inferred=directory`；
  都不行就跳过，用 `groups` 指定：

```json
{ "dryRun": true, "groups": [{ "workspace": "feat-monitor", "paths": ["taichu-infra-monitor"] }] }
```

只迁其中几个（不写 = 全部）：

```json
{ "dryRun": false, "paths": ["taichu-infra-monitor", "/abs/path/taichu-studio-quant"] }
```

`paths` 接受目录名或绝对路径；`[]` 表示一个都不迁；写错的路径会在结果里以 skip 行说明。
注意 `groups` 只覆盖需求名，**不缩小迁移集合**，缩范围请用 `paths`。

- 主检出、已锁定的工作树、目标目录已存在的条目会跳过并在结果里说明原因。
- 已在运行的 shell 进程 cwd 不会跟随移动；迁移后新命令请用新路径。

## 单个收编

```json
{ "workspace": "feat-dcu-mlu", "path": "/Users/me/code/ai-platform/taichu-infra-dcu-mlu" }
```

`workspace_adopt` 会把该工作树移动到 `feat-dcu-mlu/taichu-infra`（`repo` 默认取目录名），
分支与未提交改动一起移动。目标已存在时拒绝执行。

## 命名规则

| 需求目录 | 默认分支 |
| --- | --- |
| `feat-dcu-mlu` | `feat/dcu-mlu` |
| `fix-login-timeout` | `fix/login-timeout` |
| `dcu-mlu` | `feat/dcu-mlu` |

仓库目录名始终等于仓库名，便于对照主检出与 PR。

## 右侧面板

右侧栏 → 引导页里的「需求工作台」，或之前打开过该页签时直接切换过去。

- **需求卡片**：需求名、仓库数、文档数；每个仓库一行（仓库名 / 分支 / 脏标记）；目录绝对路径。
- **基本信息角标**：卡片上好「基本信息 N 项待补」，展开后是缺项清单与一句「在会话里说『补全这个需求的基本信息』」。
  只读提示，点它不会开问答，也不写任何文件。
- **文档分组**：PRD、设计、`PR <号>`（review 与 qa）、Bug、笔记。点一行在面板内读正文，`复制路径` 复制 `<需求>/docs/...`。
- **遗留工作树**：项目根目录下仍散落的工作树。打开面板不会扫描，点「扫描遗留工作树」才扫；
  结果落盘缓存 24 小时，同一窗口内重复点击不跑 Git，迁移/收编后自动失效。附 `workspace_adopt` / `workspace_migrate` 提示。
- **刷新**：重新扫描；Host 侧 10 秒缓存，任一写工具调用后自动失效，所以创建/收编后马上刷新就能看到。

面板只读，且不依赖其他插件：文档正文由本插件自己的 Host 路由读取（`/workspace/api/doc`），只允许读 `<需求>/docs/**.md`，单文件最多 512 KB。

## 设置页与 Gitee PR

「设置」→「需求工作台」：

- **项目根目录**：留空时用会话打开目录；填了就固定用它。
- **分支前缀 / 文档目录 / Git 超时**：与 `cordis.patch.yml` 同名配置。
- **Agent 约定 / 创建后进入**：两个开关。
- **Gitee 实例**：一行一个域名，默认 `gitee.com`；企业版/私有化填部署域名即可，API 依次走 `https://<host>/api/v5`。
- **Gitee token**：每个实例一份，存在凭据存储（`gitee.com` → `GITEE_TOKEN`，其它 → `GITEE_TOKEN_<HOST>`），可单独清除；页面只显示「已配置 / 来源 / 可否修改」。

保存配置会写进 profile patch 并让插件立即用新配置重载；token 只影响 PR 列，不触发重载。

面板的 PR 列按工作树的 `origin` 找仓库，只处理「Gitee 实例」列表里的域名；只显示 head 分支等于该工作树分支的 PR；点 `#号` 在浏览器打开 PR。
私有化部署若用自签证书，设置 `NODE_EXTRA_CA_CERTS=/path/ca.pem` 后重启应用。
每个 PR 旁会标出已经写了多少篇 review/qa 记录，方便从 PR 直接跳到 `docs/pr/<pr>/`。

## 排查命令

```bash
git -C feat-dcu-mlu/taichu-info worktree list   # 该仓库登记的全部工作树
git -C feat-dcu-mlu/taichu-info status          # 该工作树是否有未提交改动
```

`workspace_list` 的 `legacy` 段列出仍直接躺在项目根目录的工作树，可直接 `adopt` 收编。

## 开发：工具链

- **先后顺序**：先 `mise install`（按仓根 `mise.toml` 装钉住的 `node` 与 `pnpm`），再 `pnpm install`
  （装依赖并跑 `prepare` 链好钩子）。版本只写在 `mise.toml`，本地与 CI 共用这一份，不要在 workflow 或文档里另写版本号。
- **Python 仓库**：需要 Python 的仓在它自己的 `mise.toml` 里钉 `python` 与 `uv` 的版本，虚拟环境一律用 `uv venv`
  创建，不要裸 `python -m venv`。
- **升级版本**：做法只写在 README 的「开发」一节，这里不重复。

## 开发：提交钩子与 CI

- **怎么装**：`pnpm install` 会通过 `prepare` 跑 `scripts/install-hooks.sh`，把 `scripts/pre-commit` 链成
  `.git/hooks/pre-commit` 与 `.git/hooks/pre-merge-commit`，新 clone 不用手工装；想单独重装就 `sh scripts/install-hooks.sh`
  （幂等，不在 Git 仓库里只打印一行提示并退出 0）。
- **提交身份**：钩子在 `pnpm check` 前用 `scripts/identity.mjs` 拒绝占位邮箱（保留示例/测试域）。检查的是
  Git 实际生效的 ident（`git var GIT_AUTHOR_IDENT` / `GIT_COMMITTER_IDENT`），作者与提交者分别判定：
  `GIT_AUTHOR_EMAIL` / `GIT_COMMITTER_EMAIL` 等 env 覆盖也参与，来源分为 system / global / repo-local /
  worktree / env / command；修法按生效层给出（env 用 `unset` 对应变量，command 去掉 `-c` /
  `GIT_CONFIG_*` 覆盖，repo-local 用 `git config --local --remove-section user`，global / system / worktree
  改对应作用域）。`git commit --author=…` 这类单次命令参数覆盖 pre-commit 进程继承不到，不在检查范围内。
  未设置身份留给 Git（doctor 显示 `(未设置)` / `未配置` 并判通过）；真实身份照常通过。找不到 `node` 或
  `scripts/identity.mjs` 时钩子报错并拒绝提交，不静默跳过身份检查。CI 不跑钩子，不受影响。
- **CI 在哪看**：`.github/workflows/ci.yml`，每次 push 与 PR 都用 `jdx/mise-action` 按同一份 `mise.toml` 装工具链，
  再跑 `pnpm install --frozen-lockfile && pnpm check`。
- **怎么绕过、为什么不该**：`git commit --no-verify` / `git merge --no-verify` 能跳过钩子，但本地钩子是唯一挡在
  假绿前面的检查。红了就修；确实与本次改动无关时也要先记录再绕过——把 `--no-verify` 当习惯，会把真红一起废掉。
- **环境体检**：`pnpm run doctor` 逐条检查本地 `main` 是否落后/领先/分叉于 `origin/main`、每个分支的
  `branch.<name>.remote` / `.merge` 是否单值、两个钩子是否已装且解析到 `scripts/pre-commit` 并内容一致、
  生效的提交身份 author / committer `name <email>` 与来源（system / global / repo-local / worktree / env /
  command，由 `git var GIT_AUTHOR_IDENT` / `GIT_COMMITTER_IDENT` 读取，含 `GIT_AUTHOR_*` /
  `GIT_COMMITTER_*` 环境覆盖；repo-local 覆盖 global 会标出；未设置显示 `(未设置)` / `未配置` 并判通过；
  占位邮箱 `example.com` / `.invalid` 等直接失败并给出按生效层的修法，
  来源未知时用 `git config --show-origin --get user.email` 定位，判定与钩子共用
  `scripts/identity.mjs`）。默认离线（用已有的 `origin/main` 比较），`--fetch` 才联网，`--json` 给机器读
  （包含 `identity` 一项）。注意 `pnpm doctor` 是 pnpm
  自带的环境诊断，必须用 `pnpm run doctor` 才会跑到本仓库的检查。
