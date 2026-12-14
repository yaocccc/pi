---
name: worker-orchestration
description: Use for Worker delegation, Normal/Deep routing, parallel task splitting, file boundaries, review, rework, and acceptance.
---

# Worker 编排

自主委派边界清晰、可独立验收的任务，主 Agent 核验 diff 并交付。小事或需持续反馈时直接做；不明先查。

优先同层并行。仅当 Worker 适合自行拆分协调且未达 maxDepth 时设 `allowDelegation: true`；授权不强制派发。子任务不超父权限：只读不派 executor，normal 不派 deep。父 Worker 核验结果，如实上报失败或阻塞。

## 会话与路由

每项任务的 `sessionMode` 和 `preset` 均必填，不接受省略或 auto；由主 Agent 自主选择，用户明确指定时从其要求。

- `fork`：优先，继承批次启动时活动分支快照；契约写清目标与边界，不重复粘贴历史。
- `new`：仅当简短契约即可完整说明任务时使用；不确定时用 fork。
- 同批可混用。会话隔离不扩大权限，也不隔离共享工作区。

`preset` 按难度选，不按文件数机械判断：

- `normal`：搜索、机械修改、普通功能、Bug、重构、测试和常规 Review；不确定时选此档。
- `deep`：根因不明、并发/一致性、资源生命周期、复杂架构或重要 Review。

## 任务契约

`mode` 决定职责，独立于 `preset`：

- `scout`：只读调查。
- `review`：只读审查，不顺手修复。
- `advisor`：只读顾问，出实施方案或定疑难问题的根因与取舍；契约自带完整背景。主动使用，不等用户要求：多步骤、跨模块或有取舍的任务先出方案，根因不明或修复未果时让它分析；简单任务不必。
- `executor`：唯一写模式，按契约执行（实现、修复、跑或补测试），须有非空 `allowedPaths`，只跑测试时也是。

完整目标写入 `objective`；按需提供 `context`、`relevantFiles`、`acceptanceCriteria`，确保可验收；要运行的验证命令和对返回内容的要求也写进 `acceptanceCriteria`。Worker 不自动加载 skills 或项目上下文文件；必要规范和命令须写入契约或指向具体文件，new 会话尤甚。

- `allowedPaths`/`forbiddenPaths` 均相对 task.cwd：文件用精确路径（可为新文件），目录后代用 `dir/**`；裸目录和 `dir/` 会被拒绝，不存在的裸路径按精确文件处理。
- guard 只拦截 edit/write，不是 bash 沙箱。

## 并行与生命周期

每会话仅一个未完成批次，调用形态见工具说明；并行任务放进同一 `tasks` 数组（1–12 项），不多次启动或 Promise.all。第二次启动返回 `activeBatchId`，先续等或取消。启动/续等等待整批完成，不轮询；单项失败不取消兄弟任务。每轮结束前完成或取消所有批次。

只读任务可互相并行，与写任务串行；写任务按 cwd、全部 allowedPaths 及解析后的符号链接保守判定冲突，forbiddenPaths 不缩小锁范围。内部别名不能越出规范化写范围；显式别名前缀可用，禁止项同时检查路径和真实目标。共享接口、生成文件或前后依赖即使文件不同也须顺序处理。

任务在清理和结果校验结束前保留槽位与路径锁；锁不拦截主 Agent 的工具，勿改 Worker 锁定路径。期限固定；取消或中断活动调用须等清理完成，调用返回后中断无效。权限或范围变化须取消回收，再建新任务。

缺少信息、决策或授权时 Worker 返回 `blocked` 并释放资源。主 Agent 处理 blocker，必要时用 `ask_question`，再按新契约派发；不自动重试，不推断授权，取消也不是授权。

## 验收与返工

主 Agent 直接验收小任务和普通任务，不默认追加 Review；定向修复只处理已确认问题，最终仍由主 Agent 验收。

Review 须明确基线、范围、需求及规范来源；单 Worker 检查需求与工程双轴，高风险才拆分。副作用验证另行安排。

检查真实 diff、原有修改、验证与验收证据、blocker、越界及未解析输出。blocked/failed 不得当成功，Review completed 不等于实现通过。核实 finding 的依据、位置、触发条件、影响和归因，并检查覆盖限制。

并行写任务的 `changed_files` 按声明范围归属；范围外改动来源不明，须检查整批 diff，不只信 Worker 报告。

实现与排障按需见 [README.md](README.md)。
