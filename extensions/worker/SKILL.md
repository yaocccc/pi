---
name: worker-orchestration
description: Use for Worker delegation, Normal/Deep routing, parallel task splitting, file boundaries, review, rework, and acceptance.
---

# Worker 编排

仅主 Agent 按契约派发。同目标、同权限的小检查合成一项；独立审查、不同权限不合并。独立任务并行，保护用户已有修改。

## 会话与路由

每项 `sessionMode` 和 `preset` 均必填，不接受 auto。主 Agent 自选，用户指定优先。

- `new`：契约自足或历史敏感、多余时首选，只给必要上下文。
- `fork`：需历史时用入队分支快照，勿重复背景。
- 同批可混用。会话隔离不扩权，工作区共享。

按难度而非文件数选档：

- `normal`：搜索、机械修改、常规开发、修复、重构、测试和审查；不确定时选此档。
- `deep`：根因不明、并发/一致性、资源生命周期、复杂架构或重要审查。

## 任务契约

`mode` 与 `preset` 独立：

- `planner`：存在实质不确定性、重要取舍、根因不明或修复失败时咨询，可只返回调研结果。方案清楚不重复规划。
- `executor`：实现、修复、跑或补测试，须有非空 `allowedPaths`，只跑测试时也是。
- `reviewer`：独立审查、复现、验证并给建议，不修复。用于独立判断或高风险验收，不默认追加审查。

Planner 和 Reviewer 有全部基础工具（含 edit、write、bash），仅靠提示词禁止直接或间接修改项目工作区和 Git 状态，含命令、脚本、构建和测试副作用。实验、测试、编译和复现用项目外临时目录，用后清理。

主 Agent 派发 `new`/`fork` 均须显式传递本任务的用户禁令、授权边界和必要验收条件，不依赖历史继承。

`objective` 写目标，`acceptanceCriteria` 写验证命令和返回要求；`context` 按需，`relevantFiles` 不授写权限。Worker 不自动加载 skills 或项目上下文文件；须给出必要规范或路径。

- `allowedPaths`/`forbiddenPaths` 相对 task.cwd：精确文件（可新建）或 `dir/**`。拒绝裸目录和 `dir/`；不存在的裸路径视为文件。
- Executor 仅检查 edit/write 路径，bash 靠提示约束。

按 Planner 的 `after`（前置步骤编号数组，从 1 起）分批。派发前移除 `after`，补齐 `preset`、`sessionMode`，核对 cwd 和路径。

## 并行与生命周期

每会话限一个未完成批次，重复启动返回 `activeBatchId`。并行任务放同一 `tasks`（1–12 项），单项失败不取消其他任务。

只读可并行，读写串行。写锁按 cwd、全部 allowedPaths 及符号链接真实目标判定，forbiddenPaths 不缩小范围。内部别名不得越界，显式别名前缀可用，禁止项同时检查原路径和真实目标。共享接口、生成文件或有依赖须串行。

依赖结果时默认同步等待；独立工作可用 `worker({tasks, background:true})`，立即返回 batchId 和 running，可继续工作或结束本轮。后台完成时宿主发隐藏通知，忙时排队、空闲唤醒。收到通知或需要结果时用 `worker({batchId})` 等整批并只取一次，不轮询。主动等待或取消不再通知。

后台派发返回后中断主轮不取消任务。`worker({batchId, cancel:true})` 或中断等待会取消并等清理；会话关闭或切换即清理，不跨会话恢复。期限固定，清理与校验结束前不释放槽位和锁。锁不拦截主 Agent，勿写入后台 Executor 范围。权限或范围变化须先取消回收。

缺信息、决策或授权时返回 `blocked` 并释放资源。主 Agent 必要时用 `ask_question`，再按新契约派发；不自动重试，不推断授权。

## 验收与返工

审查明确基线、范围、需求及规范来源；单 Worker 查需求与工程双轴，高风险才拆分。核实依据、位置、触发条件、影响、归因和覆盖限制。委派项目写入时仅交 Executor，定向修复仅限已确认问题。

主 Agent 核对验收证据、阻塞、越界、未解析输出及 `truncated`/`omitted`。缺关键证据须补齐，不得照残缺计划派发或宣称成功。blocked/failed 非成功，审查完成不等于实现通过。

`changed_files` 是宿主观测的 Git 差量，后台任务或写入可能重叠时仅保留声明写入范围内的路径。为空不证明无修改，主 Agent 须核实整批真实完整 diff。

详见 [README.md](README.md)。
