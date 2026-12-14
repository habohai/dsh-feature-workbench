# 编码标准

评审时读这份文件，实现时不必。属于机械规则的已经交给 `pnpm check` 和提交钩子，
这里只留**判断题**：没有哪个检查能替你判断的那种。

## 超时只能约束会让出的工作

`withTimeout`、`AbortSignal` 包住一个**同步**调用是装饰品：定时器要等事件循环空闲才
能触发，而同步调用正是占着事件循环的那个。

判断：这段代码在超时窗口内会 `await` 吗？不会，就不要给它加超时，去找真正的
边界（缓存、预算、跳过）。

现场：标题解析给查询服务设了 1500ms 预算并降到 150ms，实测仍花 1688ms——`readTitleSnapshots`
折日志是同步的。

## 验收标准必须能被真正断言

每条验收标准配一个"实现改坏了它就会红"的断言。三处具体的坑：

1. **恒真断言**：断言在缓存命中路径上，值恒为 0。必须同时断言未命中路径（例如先断言
   `gitCallStats().total > 0`，再断言第二轮为 0）。
2. **公式替代边界**：用"每个 worktree 预算 N 次"代替"总数 ≤ 15"，等于没有断言那条边界。
3. **只断言没有崩**：`assert.ok(x !== undefined)` 挡不住"返回了错误的值"。

## 测试等异步状态要等条件，不要赌时间

测试在等渲染、请求、状态切换时，用「条件成立 + 有界超时」：轮询一个可观察的谓词，
超时就失败。固定 sleep 和空转 `setImmediate` 只在确实要等时间流逝的场景里用——观察
「某件事不该发生」的窗口、模拟事件之间的间隔——并在调用处写明在等哪段时间、为什么
不能改成条件。数字再大也只是这台机器上的余量，机器一忙就会在状态到达前断言。

判断：这个等待等的是某个状态成立（首屏、数据到达、元素出现），还是必须有一段时间
过去？前者写条件并有界超时；后者写注释说明原因。

再判断两层：

1. **等待谓词在「还没完成」时一定为假吗？** 等的是完成态，不是加载中也会出现的字样。
   先用断言钉住完成态此刻不存在，或用可控 gate 把加载卡住，再等它出现。
2. **你拿什么证明竞态修好了？** 用可控 gate 与反状态断言验收；连续 N 次 `pnpm check`
   全绿只能当附加证据，不能作为竞态修复的验收标准。

现场：上一轮 env-guardrails 的票 03 与票 07 都栽在等待方式上——固定 sleep 等三路请求的
首屏、空转 `setImmediate` 等一次启动写，后者本机连跑 5 次全绿却在 GitHub 上红（修于
`ffd5236`）。证据与同次复查数出的 27 处固定 sleep 见
`docs/notes/2026-12-14-env-guardrails-retro.md` 第 1 条。

又一现场：CI 运行 `49305963235` 在 `test/panel-render.test.mjs` 失败，本地与提交钩子的
`pnpm check` 却 273/273 全绿。测试等的「还没有 Workspace」在列表返回前的加载中页面就
已为真（同时出现「正在扫描项目…」）；修于 `1a903e6`——admin 空状态加
`snapshot !== undefined`，并新增 `listGate` 先断言加载中只有 spinner、没有空状态。
上一轮要求的「连跑 10 次全绿」没有抓到它。见
`docs/notes/2026-12-14-env-guardrails-3-retro.md` 第 1 条。

## 持久化 UI 状态按界面分区

两个页签（会话 / 管理）各有自己的展开状态，就必须各有自己的 key
（`…expanded.session` / `…expanded.admin`）。共用一个 key 时，一个页签的展开状态会
污染另一个，而这种 bug 在截图里几乎看不出来。

## 性能结论要有阶段耗时

说"慢了"或"好了"必须附证据，二选一：

- `?perf=1` 返回的 `scan / titles / projection / serialize` 前后数字；
- `<pluginHome>/perf.jsonl` 里对应的请求条目。

没有数字的性能改动是猜测。这个仓库为此付过两次代价：先改"列表扫全部工作区"、再改
"事件风暴"，都不是主因，第三次才靠阶段耗时找到真正的那一层。

## 评审结论要落到后来的人能找到的地方

两轴评审的结论如果只留在对话里，PR 一关就没了——而插件的一个前提是「PR 关了以后，
查 bug 的人还能读到当时提了什么问题」。所以这里不写"必须落盘"，只留一个判断：

1. **该不该落盘**：这条结论是"改代码的人自己看不出来"的（边界在哪、为什么这样取舍、
   哪个方案被否掉了），还是机械问题（格式、拼写、`pnpm check` 会拦的）？只有前者值得
   写；后者落盘只是给检查做备份，还占后来人的阅读时间。

判断该写之后，评审记录的落盘时机、预 PR 与 PR 两处位置、文件归属与追加规则，以工作区
`docs/agents/review.md` 为唯一权威（目录与工具见工作区 `docs/README.md`）；本文件不复述
这些操作细节，也不在别处再写一份。

现场：写这条之前 `docs/pr/` 是空的——PR #4 与 #5 的两轴评审只留在对话和 `.scratch` 的票里，
这条标准就是为它们补的。

## 证据引用优先稳定标识，票号要带 feature

引用证据时优先写能独立定位的东西：提交哈希、PR 号、测试名、文件路径（需要时带行号）。
票号只在各自 feature 的 `.scratch/<feature>/issues/` 下唯一，跨轮、跨 PR 甚至同一工作区
并行几轮时，裸「票 03」会指到别的票。确实要写票号时写清是哪个 feature 的票：
`env-guardrails/票 03` 或 `env-guardrails 的票 03`，不写裸「票 NN」。引述旧文可以保留
引文原样，但要在旁边补上真实出处。

判断：这个标识离开这份对话、这一轮，还能找到同一处证据吗？能就只用它；只剩票号时才
补 feature 前缀。

现场：`CODING_STANDARDS.md` 原来的「现场」写「票 03」「票 07」——本轮
`env-guardrails-2` 的票号也覆盖 03/04 且没有 07，Spec 轴评审指出会指错；真实出处是上一轮
`env-guardrails` 的票 03 与票 07（`1b8f5fc`、`docs/notes/2026-12-14-env-guardrails-retro.md`
第 1 条）。

## 外部工具的生效值用工具自己的入口

门禁要解释「为什么 Git 生效的身份是这个」，或者要判断用户设的是配置还是环境变量时，
不要自己重算 config/env 的优先级。用那个工具自己的生效值入口：`git var GIT_AUTHOR_IDENT`、
`git config --show-scope` / `--show-origin` 等。值和它来自哪一层只有上游知道，自己按
优先级模拟出来的结果会和工具的实际行为分叉。

测试也从真实调用入口进入：`git commit` 的 pre-commit 钩子、CLI、`doctor`，并把调用方会
注入的环境变量当成输入——例如 `git commit` 会把解析后的 `GIT_AUTHOR_NAME/EMAIL/DATE`
放进钩子环境，那不是用户设的 env。断言要落到输出里的来源标签与修法，而且要断言「不该
出现的修法」：只断言退出码或「某个修法存在」的话，来源标错、同时给出无效修法都照样是
绿的。

判断：你是在读外部工具自己的生效值入口，还是自己重算它的 config/env 优先级？测试是从
真实调用入口进入并断言来源与修法，还是只测了手工拼出来的输入？

现场：`env-guardrails-4`（PR #9）的 `scripts/identity.mjs` 原先按环境变量是否存在判
`env`，于是 repo-local 占位配置被标成 `env`，修法同时给出无效的 `unset GIT_AUTHOR_EMAIL`
与正确的 `git config --local --remove-section user`；`git -c user.email=…` 时 author 也
标 `env`。现有 repo-gate 测试虽然走真实 `git commit`，却只断言配置修法存在、退出码与
提交没有落地，没断言钩子环境里的来源标签，也没断言「不该出现哪个修法」，所以错误归层没
被抓到。修于 `2714cec`：改用 `git var` 的生效值与 config/env 归层对比。Prior art：真实
调用入口在 `test/repo-gate.test.ts`（真实 `git commit` 的 pre-commit 钩子与 `git -c`，
断言 `来源：repo-local`、`git config --local --remove-section user` 且不出现
`unset GIT_AUTHOR_EMAIL`；`-c` 用例断言 `email=command` 与 `-c user.email`）；
`test/identity.test.mjs` 在模块 seam 手工放入 Git 会导出的 `GIT_AUTHOR_*`，并用
`GIT_CONFIG_COUNT/KEY/VALUE` 模拟 command 作用域，覆盖同样的 env/command 输入。见
`docs/pr/9/review-rv-eg4-spec.md`。

## 一条操作规则只在一个权威文件写

写一条操作规则（怎么落盘、怎么命名、给谁看）之前，先确认它已经写在哪个文件里：只在
那一个权威处写完整规则，其他地方只给指针，不复述一遍。加指针前先打开目标确认它还在说
同一件事——不要拿印象中的旧名字、旧工具当目录权威；目标过期了先更新目标或换掉指针。

判断：后来的人改了规则，需要改几个文件才不矛盾？一个以上就说明规则被写重了，留一处权威，
其余改成指针。

现场：`env-guardrails-4` 新建的 `docs/agents/review.md` 把 `docs/README.md` 当目录权威，
但后者还写着 `feature_docs_write`、`../FEATURE.md`（当前是 `workspace_docs_write`、
`WORKSPACE.md`），也没有 `.scratch/<feature>/reviews/`；同时「一个 reviewer 一份、append
保历史」这条规则在 `review.md`、本文件、`docs/README.md` 三处各写一份。Standards 评审
记录在 `docs/pr/9/review-rv-eg4-standards.md`，修于 `2714cec`：`docs/README.md` 更新旧名，
操作细节收到 `review.md`，本文件与 `docs/README.md` 改成指针。本文件「评审结论要落到
后来的人能找到的地方」末尾那段就是指针的样子。
