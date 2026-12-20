# Worker 子任务

[English](README_EN.md) · [安装](../README.md)

## 单模块复制与注册

复制两个完整目录；无需 shared、构建或生成辅助文件。Pi 1.5.2 提供 SDK 依赖，使用 Node 22.19+ 和自己的认证、模型配置。
~~~sh
SRC=/path/to/repository/extensions
DEST=/path/to/my-extensions
mkdir -p "$DEST/worker" "$DEST/ui/worker"
cp -R "$SRC/worker/." "$DEST/worker/"
cp -R "$SRC/pi-ui/worker/." "$DEST/ui/worker/"
pi --no-extensions -e "$DEST/worker/index.ts" -e "$DEST/ui/worker/index.ts"
~~~
也可加载能力与自己的 UI 入口，勿同时重复注册两套 UI：
~~~ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerUI from "./ui/worker/index.ts";
export default function (pi: ExtensionAPI) { registerUI(pi); }
~~~
UI 可选，执行与校验仍归能力层；不支持的交互必须不可用，不能视为同意。增加 `--mode rpc` 使用结构化 UI；通用发现/传输规则见 [pi-ui](../pi-ui/README.md)。

## 调度契约

[SKILL.md](SKILL.md) 定义委派策略。每次启动子进程前，`prompt.ts` 从实际模块所在目录注入 `agents/worker.md` 及 `agents/{mode}.md`，Planner 和 Reviewer 另加载 `agents/investigation.md`，不依赖 agent 目录中的固定安装路径；缺失即失败，复制时不可丢弃。配置和历史仍归 agent 目录。提示修改只影响后续任务；任务契约独立传入。

仅主会话可派发 Worker。`PI_WORKER_MODE` 非空即为子会话，不提供 `worker` 工具。`mode` 只可选以下三种角色：

- **Planner**（`planner`）：探索、调研、分析或设计方案，可只交付调研结果。
- **Executor**（`executor`）：实现、修改、修复、编写或运行测试并验证结果。只有此角色可修改工作区。
- **Reviewer**（`reviewer`）：独立审查、复现问题、验证结论并提出建议。

每任务必须提供 objective、mode、显式 `preset: normal|deep` 和 `sessionMode: new|fork`，由调度模型选择，不需例行询问用户。可选 title 是简短有意义的标签；空缺时显示完整 objective，不改变执行目标。
~~~js
worker({ background: true, tasks: [{ mode: "planner", objective: "Trace the call chain in src/router.ts", preset: "normal", sessionMode: "new" }] })
worker({ batchId: "<returned batchId>" })
// 或改为取消，不与上一行先后调用：
// worker({ batchId: "<returned batchId>", cancel: true })
~~~
- 启动接受 1–12 项 tasks，不接受旧 task；继续/取消必须有 batchId，cancel 只能为 true。未知或混用字段在接收前拒绝。每会话仅一个未完成批次：二次启动返回 blocked、active_batch、activeBatchId，不取消现有工作；并行任务放同一个数组。
- 只有启动时可传批次级布尔参数 `background`。下一步依赖结果时用默认值 `false`，同步等待整批完成。独立工作可设为 `true`，立即返回 `{batchId, status:"running"}`。主 Agent 可继续工作或结束本轮，但不得写入后台 Executor 的工作范围，路径锁不会拦截主 Agent。
- 后台完成后由宿主发隐藏通知，主 Agent 忙时排队、空闲时唤醒。收到通知或需要结果时（以先到者为准）调用一次 `worker({batchId})`，等待整批完成，不创建任务或重载路由，不轮询。主动等待或取消会抑制尚未发送的通知。
- 最终响应含 batchId、status（completed/partial）及压缩的 result:{status,results:[…]}。结果按输入顺序，一项失败/阻塞不取消其他任务。后台结果只交付一次，重复领取返回 `already_collected`。同步结果仍可重复查询（每会话最多保留 64 批次）。
- 取消会中止排队和运行中的任务并等待清理，清理完成后才释放锁。取消已完成批次无害。中止活动的启动/继续调用也取消批次；预先中止的启动不接收任务，预先中止的继续取消已有任务。中止取消调用不会打断清理。关闭或切换会话会清理任务，不跨会话恢复。
- 主轮自然结束后，后台任务继续执行，完成时仍会发隐藏通知。主 Agent 运行期间手动中止主轮，会取消后台运行和排队中的任务（即使派发已返回），并抑制待发送的完成唤醒。
- 主 Agent 空闲时，宿主的中止操作不会触发 SDK 的活动运行事件。此时可在 pi-ui 输入 `/worker_stop`，取消当前后台批次并等待清理完成。这是用户命令，不是新工具或 RPC。
- 缺信息、决策或授权即返回 blocked。子 Worker 不与用户沟通；主 Agent 处理阻塞并审核证据、完整 diff 后交付。失败不自动重试。范围变化须取消、清理并派发新完整契约。

## 会话、路径与生命周期

短契约和路径足够时首选 `new`；需要先前决策或排查过程时才用 `fork`。同目标、同权限的小检查合成一项，保留独立并行和独立审查。只调整派发指引，不改写提交的任务或权限。

new 使用 --no-session。fork 在批次接收时复制父会话活动分支，含已落定上下文、压缩和分支摘要，不含尚未记录的流式输出或其他分支；排队任务仍使用该快照，内存父会话也支持，不改父 entries/leaf/file。fork 的历史敏感内容会发送给所选模型。子任务获得新 ID 的私有临时会话（0600），结束/启动失败/超时/取消时删除；SIGKILL 可能留下敏感文件。历史不扩大授权：契约、Executor 写入检查、--no-skills、--no-context-files 仍生效。

**同模型缓存提示（本地实验）**：仅对 Pi 内置 OpenAI Codex 接口，入队时记录父请求使用的默认缓存键。同模型 `fork` 从首轮起沿用该路由提示，只改请求体的 `prompt_cache_key`；子会话 ID、请求头和 WebSocket 续传状态仍独立。`new`、模型不符、缓存关闭或自定义键均不覆盖。前缀仍可能因角色和工具不同而分叉；同键不保证命中。用相似任务对比未缓存输入、缓存写入、费用和质量。回退时停止在 `process.ts` 传递 `FORK_CACHE_ENV`（显式设为 `undefined`）。

- Planner 和 Reviewer 可用全部基础工具（含 `edit`、`write`、`bash`）。仅靠角色提示严禁直接或间接修改项目工作区和 Git 状态，包括命令、脚本、构建或测试的副作用。
- 可在项目外自建临时目录实验、测试、编译和复现；按需复制材料，将产物和缓存留在其中，用后自行清理。
- 仅 Executor 的写入守卫检查 `edit`、`write` 的路径，任务策略缺失或无效时拒绝执行。**bash 仅受提示词约束**，不经过该守卫。
- Executor 必须声明 allowedPaths，相对 task.cwd：file.ts 为精确文件（可新建），dir/** 为目录后代；forbiddenPaths 同理。已有裸目录和尾斜杠在任何任务启动前拒绝，文件名空白有意义。relevantFiles 仅为读取提示，可在 cwd 外，不授予写权限。
- edit/write 必须同时满足词法与规范路径；禁止路径匹配两者。显式别名前缀可用，glob 内符号链接不能扩权。冲突锁规范化 cwd、符号链接及全部允许路径，排除项不缩小锁范围；只读任务因未声明完整读集也与写任务冲突。
- 共享 Git 工作区、路径锁和 edit/write 检查**不是文件系统/bash 沙箱，也不是跨窗口锁**。保护已有修改。后台任务及并发重叠的写任务，宿主 `changed_files` 仅归入声明写入范围内的变更（后台 Planner/Reviewer 为空），被过滤的范围外路径数量写入风险说明（来源无法判定，需查 git status）；主 Agent 必须审核完整 diff。
- 对任务前后 Git 列出的变更路径取并集，比较变更状态、工作区内容和文件模式，以及暂存区的对象 ID、模式和冲突阶段。若路径枚举、工作区文件读取或暂存区读取失败，启动前会阻塞任务，结束校验时则不会将任务判为成功。若任务前后解析到的 Git 工作树根目录不同（如任务目录被初始化为嵌套仓库），变更就无法可靠比较，最终校验会报告证据不可用，不合并不同根目录下的路径。
- 调度槽和子进程槽都按批次入队时的 `maxConcurrentWorkers` 限流，改设置只影响后续批次。子进程槽在最终校验前释放；调度槽和路径锁保留到清理、校验结束。独立任务可绕过冲突排队项，但不能越过更早冲突任务。直接调用子进程接口不受会话调度器约束，也没有跨调用方的全局限额。
- 任务时限包括 Git 检查和校验，但最终 Git 采证不随任务信号立即中止。若开始时已取消或超时，从采证开始算；若校验中才取消或超时，从收到信号算。整次采证有约 2 秒宽限，会话关闭可提前中断。命令清理、同步哈希还会耗时，不保证 2 秒内返回。采证失败会写入 `risks`（输出预算不足时可能省略）；空的 `changed_files` 不能证明没有改动。
- Unix 使用有界进程组 TERM/KILL 清理，包括主进程退出后的后代及辅助 Git 命令；并行 Git 检查等待全部收敛，非零退出使证据无效。Windows 仅终止直接子进程。会话关闭/替换/树导航清理而非恢复任务，不影响其他会话的运行时。

## 设置与进度

可选 UI 的 /worker_settings 或同进程能力 API 编辑配置。worker-settings.json 位于配置的 agent 目录。必须配置 normal/deep 两档模型路由，**没有可移植默认模型 ID**，无关键词推断、auto 档位或 manual 参数。运行默认项：并发 **3**、超时 **900000 ms**、输出 **65536 字节**。Thinking 原样使用 off/minimal/low/medium/high/xhigh/max，须模型支持；换模型不自动换 Thinking，也不静默降级。旧顶层 max 路由迁移，automaticDelegationEnabled 废弃项删除。

原先的 `fast` 档已移除：任务里的 `preset: "fast"` 被拒绝；旧配置文件中的 `fast` 和 `overrides.*.fast` 在加载时删除并写回，设置保存接口则拒绝带 `fast` 的配置。

在原生 `/worker_settings` → “模式覆盖” → 选择类型 → “停用”或“启用”，然后保存。也可以在 `worker-settings.json` 设置 `overrides.<mode>.enabled`（布尔值，默认 `true`）。例如规划模型额度用完时，给现有的 `planner` 对象加上 `"enabled": false`，保留原有模型和 Thinking。停用同时作用于 normal 和 deep；包含停用类型的新批次整批不启动，已接收的批次不受影响。

如需单独控制后台启动，在原生 `/worker_settings` → “模式覆盖” 中选择角色，调整后台权限并保存，或在 JSON 设置布尔值 `overrides.<mode>.allowBackground`。executor 默认 `false`，planner 和 reviewer 默认 `true`，与 `enabled` 相互独立。只要有一个角色不允许后台执行，整批后台启动就会被拒绝，不会静默改为同步。对于已启用的角色，可省略 `background` 或设为 `false`，改用同步执行。已有批次的领取和取消不受限制。

可选 `overrides` 按 `mode × preset` 覆盖路由，例如让 `reviewer + deep` 使用另一模型；未覆盖的组合沿用该 preset 的路由，不做字段级继承。每个角色可为两档分别指定模型和 Thinking。

配置文件是严格 JSON，下例注释仅作说明，实际文件不能带注释：

~~~jsonc
{
  // 可选别名：名称仅限字母、数字、_、-。每个别名固定一组模型和 Thinking。
  "aliases": {
    "opus": "anthropic/claude-opus-5-5:medium",
    "astra-medium": "openai-codex/gpt-6.3-astra:medium",
    "astra-high": "openai-codex/gpt-6.3-astra:high",
    "fable-medium": "anthropic/claude-fable-5-2:medium",
    "fable-high": "anthropic/claude-fable-5-2:high"
  },
  // 两档全局路由，均必填
  "preset": { "normal": "opus", "deep": "astra-high" },
  // 可选：按 mode × preset 覆盖；enabled 默认 true
  "overrides": {
    "executor": { "allowBackground": true },
    "reviewer": { "allowBackground": false, "normal": "astra-medium", "deep": "astra-high" },
    "planner": { "enabled": true, "normal": "fable-medium", "deep": "fable-high" }
  },
  "maxConcurrentWorkers": 3,
  "defaultTimeoutMs": 900000,
  "maxOutputBytes": 65536
}
~~~

每个别名固定一个模型和一个 Thinking 等级。引用时只写名称，例如 `fable-medium` 或 `fable-high`，不能写 `fable:high`。别名不能省略强度，也不能引用其他别名。在设置菜单中修改别名路由的 Thinking 时，如果新组合恰好匹配一个别名，就改用它；否则保存完整路由。

直接指定路由和定义别名都可写 `provider/model:thinking`。只有最后一个冒号后的 off/minimal/low/medium/high/xhigh/max 才表示强度，例如 `provider/model:free:high` 中的 `:free` 属于模型 ID。也可以写成对象 `{ "model": "provider/model:high", "thinking": "medium" }`，原样保留模型 ID。

**角色迁移**：旧配置的 `overrides` 按字段（`enabled`、`allowBackground`、`normal`、`deep`）分别取首个已设置的值，优先级为 `planner` > `advisor` > `scout`、`reviewer` > `review`。旧角色键和 `maxDepth` 均丢弃。

兼容旧写法：`version: 2`、顶层 `normal`/`deep` 和 model/thinking 对象仍可加载；同一档位同时出现在顶层和 `preset` 中时报错。设置保存时写入上述新结构、不写 `version`，引用别名的路由保留别名。
保存时停用类型的覆盖项只校验格式，启用时与两档路由同样校验模型可用性和 Thinking 支持，错误字段形如 `overrides.reviewer.deep`；格式错误的覆盖项报错而不被忽略。原生 TUI 的“模式覆盖”菜单可新增、修改、清除覆盖。

所有路由均由 Pi 子进程（`pi --mode json --print`）执行，model 为模型注册表中的 `provider/id`。原先的外部 CLI 后端（codex/claude）已移除：旧配置中各路由的 `backend: "pi"` 在加载时删除并写回；其他 backend 值报错并保留原文件，需手动改为 Pi 模型并删除该字段；设置保存接口拒绝任何 `backend` 字段。

首次没有配置文件时，设置界面提供模型为空、Thinking 为 off 的未保存草稿。分别为 normal/deep 选择可用模型和兼容 Thinking，再保存；取消不创建文件。执行任务仍要求完整配置；已有损坏配置报错并保留原文件，不会作为首次安装重置。

执行抛出异常时，摘要与成功结果一样经过净化并限制长度。结果字段达到数量上限时带 `truncated: true` 和 `omitted` 省略计数（`.bytes`/`.keys` 表示文本字节/对象字段裁剪）；明确失败及高严重度项优先保留。后续字节压缩保留截断提示，完整输出可通过现有 Worker transcript 入口查看。

模型可见的任务结果省略空数组字段：completed 的 execution 仅保留非空 warnings，否则省略；blocked/failed 保留完整 execution。executor 始终含 changed_files；只读任务仅在 Git 观测到改动时列出文件。宿主不填充 recommended_next_action 占位，失败指引只在 failure.next_action。界面 details 保留完整结果（模型、thinking、用量、文件列表）。

通过本模块 capabilities.ts/api.ts 按需发现 worker:v1，提供 getSettings/getModels/saveSettings/getSession/stopBackground/readTranscript。会话 lookup/history 返回脱离运行时的快照，subscribe 事件为 changed/history/batch/closed；关闭/替换时取消订阅，不跨会话保留所有权。观察者不能阻止清理或接管执行。

## 第三方 UI

先发现 source=extension 的 worker_settings、worker_stop 与 pi-ui-rpc，再发送命令；缺失能力/命令则禁用入口。不发送未知斜杠命令（可能成为模型输入）。**没有 worker.start、worker.cancel、worker.settings.get、worker.settings.save RPC**。Worker 是 Agent 工具，不是 /worker 命令；Pi abort 不是指定批次控制 API。

初始和进度 `onUpdate`（`tool_execution_update.partialResult.details`）只推送轻量 `worker-ui` 卡片。`objective` 固定为 `""`，不含 `task.result`、`payload` 或 `controlErrors`。保留标题、状态（含已完成任务）、阶段、时间、模型与预设、用量及 `transcript` 引用。每个任务的 `activities` 为空或仅含最后一条；`label` 和 `detail` 先净化，再取首行，各最多 384 UTF-8 字节。示例：
~~~json
{"kind":"worker-ui","batchId":"batch-1","originToolCallId":"call-1","revision":3,"snapshotAt":1730000001000,"startedAt":1730000000000,"limit":2,"total":1,"completed":0,"tasks":[{"index":0,"mode":"planner","title":"Project overview","objective":"","status":"running","requestedPreset":"normal","sessionMode":"fork","attempt":1,"phase":"Waiting for a slot","phaseCode":"waiting_slot","activities":[],"toolCalls":0,"usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"contextTokens":0,"turns":0},"transcript":{"version":1,"id":"11111111-1111-4111-8111-111111111111"}}]}
~~~

`tool_execution_end.result.details`、历史 `toolResult.details`、`worker-snapshot-v1` 条目和会话 `lookup` 仍提供原有的净化快照（含任务正文、有界活动历史及可用的结果与控制错误）。不要用实时占位符清空已有详情。

按 kind=worker-ui、batchId/originToolCallId/revision 合并活动分支最新快照（worker-snapshot-v1 自定义条目的 data 同形），忽略过期 revision/废弃分支，不猜标签。任务 status 为 queued/running/completed/blocked/failed；逻辑使用稳定 phaseCode（如 cleanup、cancelling、timed_out），不解析翻译文案。`waiting_slot` 表示等待子进程槽，不是调度排队；`slot_acquired` 表示已获槽，不代表子进程已启动。未知码仍可显示，未知 details 回退通用工具。时间戳为 epoch ms，历史计时冻结于 snapshotAt/finishedAt；activities/usage 是有界摘要而非全文记录。原卡片显示进度与 controlErrors，继续/取消卡片不重复显示，未知批次错误单独保留；渲染失败不能悬挂执行。

### 设置事务

发现后打开：
~~~json
{"id":"settings-open","type":"prompt","message":"/worker_settings"}
~~~

~~~json
{"type":"extension_ui_request","id":"settings-1","method":"input","title":"pi-goui:worker-settings:v1","placeholder":"{\"config\":{\"version\":2,\"normal\":{\"model\":\"provider/model\",\"thinking\":\"medium\"},\"deep\":{\"model\":\"provider/model\",\"thinking\":\"high\"},\"maxConcurrentWorkers\":2,\"defaultTimeoutMs\":300000,\"maxOutputBytes\":65536},\"original\":{\"version\":2,\"normal\":{\"model\":\"provider/model\",\"thinking\":\"medium\"},\"deep\":{\"model\":\"provider/model\",\"thinking\":\"high\"},\"maxConcurrentWorkers\":2,\"defaultTimeoutMs\":300000,\"maxOutputBytes\":65536},\"models\":[{\"id\":\"provider/model\",\"thinking\":[\"off\",\"low\",\"medium\",\"high\"]}]}"}
~~~

解析 placeholder：config 为草稿，original 为已提交基线，models 给出精确 ID/Thinking 选项，error 可选。示例模型只是占位符，不是默认值。返回**整个配置的 JSON 字符串**，不加包装；config 可能带 `overrides`，响应省略该键时保留已有覆盖，带该键时以响应为准：
~~~json
{"type":"extension_ui_response","id":"settings-1","value":"{\"version\":2,\"normal\":{\"model\":\"provider/model\",\"thinking\":\"medium\"},\"deep\":{\"model\":\"provider/model\",\"thinking\":\"high\"},\"maxConcurrentWorkers\":2,\"defaultTimeoutMs\":300000,\"maxOutputBytes\":65536}"}
~~~

~~~json
{"type":"extension_ui_response","id":"settings-1","cancelled":true}
~~~

RPC config 为展开后的格式：version=2，normal/deep 为 model/thinking 对象；引用别名的路由另带 `ref`（如 `"opus"`、`"astra-medium"`），config 另可带 `aliases`。响应保留它们即可在保存时保留别名，`ref` 须与展开后的 model/thinking 一致。除可选的 `overrides`、`aliases` 外，不接受示例以外的顶层字段。整数范围：并发 1–16、超时 1000–3600000 ms、输出 8192–1048576 字节。后端 schema、模型/Thinking 校验及原子保存具有权威性，UI 不直接写文件。无效提交以新 id 重开，保留草稿并替换请求 id；error 为 {code,field?,model?,thinking?,message?}，码为 invalid-config/invalid-number/model-unavailable/thinking-unsupported/save-failed。变更成功保存才通知 pi-goui:event:v1: + {"name":"worker.settings-saved","data":{}}，无变化不发；命令失败可通知 worker.settings-error {message}。普通 prompt 响应仅确认命令，不返回配置。

### 只读记录 RPC

只使用宿主任务的 transcript:{version:1,id:UUID}，绝不使用模型返回的路径；可选 incomplete/error 标识 size_limit/io_error/protocol_error。
~~~json
{"id":"rpc-1","type":"prompt","message":"/pi-ui-rpc {\"id\":\"read-1\",\"method\":\"worker.transcript\",\"params\":{\"descriptor\":{\"version\":1,\"id\":\"11111111-1111-4111-8111-111111111111\"}}}"}
~~~

外层 rpc-1 仅确认命令；另一条 extension_ui_request/method notify 的 message 为 pi-ui:rpc:v1: 加：
~~~json
{"id":"read-1","result":{"cursor":"22222222-2222-4222-8222-222222222222","reset":true,"records":[{"type":"worker_transcript_header","version":1,"id":"11111111-1111-4111-8111-111111111111","cwd":"/project","entries":[]},{"type":"message_end","message":{"role":"user","content":"Inspect the project","timestamp":1730000000000}},{"type":"worker_transcript_end","status":"completed","complete":true}],"more":false,"partial":false}}
~~~

关联内层 read-1，忽略通知 id。下次 params 为 `{descriptor:{version:1,id:"…"},cursor:"RETURNED_CURSOR"}`。后端校验 UUID/版本/路径及游标；不得制造偏移/游标或跨记录复用。单次最多读 4 MiB，游标闲置五分钟过期，重载/淘汰可 reset。
- reset:true 先丢弃旧回放再应用有序 JSON 对象 records。头包含 version/id/cwd/entries，随后为正常 Pi 事件；新 entries 为空，旧继承条目可读但不作为本任务内容显示。
- more:true 表示已有未读字节，应继续；more:false 不代表任务完成。需要时有界间隔轮询。partial:true 表示后端保留不完整 LF 行，不是完整事件；终止记录、关闭查看器或所有者后端/会话变化时停止。
- 错误为 {id,error:{code,message}}，含 unavailable/invalid-transcript/transcript-not-found/transcript-permission/transcript-read-failed/response-too-large。保留已显示消息并标注缺失，回退任务快照，**不自行读取私有文件**；显式重试，不无限循环。关闭/取消查看器不会取消 Worker。

## 记录隐私与保留

记录是独立只追加 UTF-8/LF 事件文件，**不是原生会话**，禁止传给 --session、恢复执行或交另一写入 Agent 打开。根目录为 path.join(path.dirname(agentDir()),"worker-transcripts")，通常 ~/.pi/worker-transcripts；agentDir 取 PI_CODING_AGENT_DIR 或 SDK getAgentDir。UUID 文件独占创建为 0600，根目录 0700；拒绝符号链接根、文件及逃逸。私有权限不等于加密。

仅保留本任务真实用户/助手/工具消息（含完整参数、结果、图片、流式增量和生命周期/重试/压缩/自定义事件），不复制继承 fork 历史、系统提示或环境转储。两种模式新头均 entries:[]。SDK 未发用户事件时，在输出/结束前补一次精确任务提示；这是预期输入，不证明失败启动实际执行过。未知诊断不是第二协议，损坏 JSON 标记不完整；跨块 UTF-8 和 LF 尾行不能当作完整事件。

终止 status 为 completed/failed/cancelled/timed_out/incomplete；complete:true 只表示录制正常结束，不等于验收成功。缺终止记录可能仍运行或已中断，绝不证明成功；刷新失败以最新终止标记/描述符错误为准。有界同步顺序追加，无无限写队列，正常结束 fsync；录制 IO 失败不使 Worker 失败/取消。单记录 **64 MiB**，预留终止标记空间，超限明确报告 size_limit，不伪装完整历史。

记录跨完成、取消、会话切换保留。仅新根/文件 ENOENT 才回退旧 agentDir()/worker-transcripts，危险/不可读/损坏文件不回退；游标打开新副本后，即使删除也不能重放旧同 ID 副本。旧记录不迁移、不自动删除、不计入新预算。无描述符不能重建，查看器须容忍文件被回收。

保留采用 **10 GiB 软预算**，统计规则 UUID JSONL 文件；不超预算不按年龄/数量删除，超预算才按 mtime 最旧优先（UUID 打破平局）删除合格已完成/死所有者记录，并复核身份和活动状态。启动/结束触发异步有界扫描；持久 0600 .retention.lock 的 mtime 节流 24 小时，失败也保留时间戳。无每日到期、常驻定时器或全文扫描（旧记录尾部最多 4 KiB）；过期锁接管仅尽力而为，不是分布式协调。

独占 UUID.active 标记保护活宿主直到任务执行结束，即使提前达到录制上限。PID 加 Linux boot/start 标识防 PID 复用；其他平台保守保留复用的活 PID。宿主 finally 在异常/取消时释放或结束租约；死所有者以后可回收，畸形/不可验证标记保守占用空间，扫描清理孤立非活动租约。标记只防删除，不阻塞新任务/查看器；SIGKILL 可留残余。清理仅超预算才删日志，避开链接/未知名称，活动或不确定数据可能使软预算暂时超限。
