---
name: worker-orchestration
description: Use for Worker delegation, Normal/Deep routing, parallel task splitting, file boundaries, review, rework, and acceptance.
---

# Worker 编排

自主委派边界清晰、可独立验收的任务，主 Agent 核验 diff 并交付。单次读取、简单查询或需持续反馈时直接做；不明先查。

同目标、同权限的小检查合成一项；独立审查、不同权限不合并。独立任务并行，仅主 Agent 可派发，Worker 不再派发。

## 会话与路由

每项任务的 `sessionMode` 和 `preset` 均必填，不接受 auto；主 Agent 自选，用户指定优先。

- `new`：短契约和路径足以交接时首选，如独立搜索、局部修改、测试。
- `fork`：依赖历史决策、排查过程时继承入队分支快照，不重复粘贴历史。
- 同批可混用。会话隔离不扩大权限，也不隔离共享工作区。

`preset` 按难度选，不按文件数机械判断：

- `normal`：搜索、机械修改、普通功能、Bug、重构、测试和常规审查；不确定时选此档。
- `deep`：根因不明、并发/一致性、资源生命周期、复杂架构或重要审查。

## 任务契约

`mode` 决定职责，独立于 `preset`：

- `planner`：探索、调查、分析与设计。可只返回调研结果。多步骤、跨模块或有取舍的任务先出方案，根因不明或修复未果时让它分析。
- `executor`：按契约实现、修复、跑或补测试，须有非空 `allowedPaths`，只跑测试时也是。
- `reviewer`：独立审查、复现、验证并给建议，不顺手修复。

Planner 和 Reviewer 可用全部基础工具（含 edit、write、bash），仅靠提示词严禁直接或间接修改项目工作区和 Git 状态，包括命令、脚本、构建或测试的副作用。可在项目外自建临时目录实验、测试、编译和复现，用后自行清理。

`objective` 写清目标；按需给 `context`、`relevantFiles`，验证命令和返回要求写入 `acceptanceCriteria`。Worker 不自动加载 skills 或项目上下文文件；必要规范和命令须写入契约或指向具体文件，new 会话尤甚。

- `allowedPaths`/`forbiddenPaths` 均相对 task.cwd：文件用精确路径（可为新文件），目录后代用 `dir/**`；裸目录和 `dir/` 会被拒绝，不存在的裸路径按精确文件处理。
- Executor 仅检查 edit/write 路径，bash 靠提示约束。

## 并行与生命周期

每会话限一个未完成批次。并行任务放同一 `tasks`（1–12 项），重复启动返回 `activeBatchId`。单项失败不取消其他任务。

只读任务可并行，与写任务串行。写锁按 cwd、全部 allowedPaths 及符号链接真实目标判定，forbiddenPaths 不缩小范围。内部别名不得越界，显式别名前缀可用，禁止项同时检查原路径和真实目标。共享接口、生成文件或有依赖须串行。

下一步依赖结果时默认同步等待；独立工作可用 `worker({tasks, background:true})`，立即返回 batchId 和 running，可继续工作或结束本轮。后台完成时由宿主发隐藏通知，忙时排队、空闲唤醒。收到通知或需要结果时用 `worker({batchId})` 等整批并只取一次，不轮询。主动等待或取消不再通知。

后台派发返回后中断主轮不取消任务。`worker({batchId, cancel:true})` 或中断等待会取消并等清理；会话关闭或切换即清理，不跨会话恢复。期限固定，清理与校验结束前不释放槽位和锁。锁不拦截主 Agent，勿写入后台 Executor 范围。权限或范围变化须先取消回收。

缺信息、决策或授权时返回 `blocked` 并释放资源。主 Agent 必要时用 `ask_question`，再按新契约派发；不自动重试，不推断授权。

## 验收与返工

主 Agent 验收，不默认追加审查；定向修复只处理已确认问题。

审查须明确基线、范围、需求及规范来源；单 Worker 检查需求与工程双轴，高风险才拆分。需写项目时用 Executor。

检查真实 diff、原有修改、验收证据、阻塞、越界及未解析输出。blocked/failed 非成功，审查完成不等于实现通过。核实问题依据、位置、触发条件、影响、归因和覆盖限制。

`changed_files` 按声明范围归属，须查整批 diff，不只信报告。

实现与排障按需见 [README.md](README.md)。
