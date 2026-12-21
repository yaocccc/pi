# 问卷能力

[English](README_EN.md) · [安装](../README.md)

## 只复制本模块与对应 UI

仅需复制以下**两个完整目录**并保持相对布局，不需要 `shared/`、整个仓库、顶层 `pi-ui/index.ts` 或构建步骤；必要的辅助代码已随目录附带。

~~~sh
SRC=/path/to/repository/extensions
DEST=/path/to/my-extensions
mkdir -p "$DEST/ask-question" "$DEST/ui/ask-question"
cp -R "$SRC/ask-question/." "$DEST/ask-question/"
cp -R "$SRC/pi-ui/ask-question/." "$DEST/ui/ask-question/"
~~~

**原生 Pi：直接加载两个入口：**

~~~sh
pi --no-extensions -e "$DEST/ask-question/index.ts" -e "$DEST/ui/ask-question/index.ts"
~~~

**也可由使用者自行注册原生 UI**，例如在 `$DEST/my-ui.ts` 中：

~~~ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerUI from "./ui/ask-question/index.ts";
export default function (pi: ExtensionAPI) {
  registerUI(pi); // 不注册或替换能力本身
}
~~~

此时加载能力入口与 `my-ui.ts`，不要再加载上述 UI 入口或整包适配器；若能力已自动发现，只补 UI 注册。能力缺少 UI 仍负责执行/校验，不支持的交互应返回不可用，不能默认同意。

[pi-ui](../pi-ui/README.md) 在 TUI 中使用问卷界面。在 Pi 的 RPC 模式下，它逐题调用标准 `select` 和 `input`，支持多选和自定义输入。使用 `questions` 提交一组问题时，最后通过 `confirm` 复核全部答案；取消则整组不提交。

Pi 1.5.2 提供 SDK、`pi-tui`、`typebox`，这两个目录运行不需要复制本仓库的 `node_modules`。认证、模型与能力配置仍由使用者自行设置，复制源码不代表零配置。保持上述目录名和相对层级，改变布局须自行调整导入。

加载 `ask-question/index.ts` 提供 `ask_question` 工具；交互需同时加载上方对应 UI 入口，或注册自己的交互端口。不需要独立配置文件。

能力层拥有输入规范化、FIFO、pending、取消、会话关闭与所有前端答案的权威校验，不依赖原生 UI。没有可用适配器时返回未回答问题和 `unavailable: true`，不是用户取消，更不是默认同意。

## 工具用法

调用 `ask_question`：单题用 `question` + `options`，多题用 `questions`（1–8 题）。每题提供 1–8 个选项、可选 `multiSelect`（默认 false）；`questions` 内可加简短 `label`。UI 自动提供自定义输入。

~~~json
{"questions":[{"question":"Choose a target","options":["A","B"],"label":"Target","multiSelect":false}]}
~~~

## 接口

通过 `./capabilities.ts` 的 `getCapability(pi, ASK_QUESTION_SERVICE)` 发现 `ask-question:v1`；接口定义在 `api.ts`。

- `ask({ questions, review, context, signal })` 返回已校验答案；undefined 表示没有适配器，取消返回 `{cancelled:true, answers:[]}`。
- `pending()` 统计正在处理与排队的请求。
- `ask-question:pending` 仅发布数量，不广播答案；等待不会延长任务期限。
- 前端注册 `ask-question.interaction:v1`，实现 `supports(context)` 与 `ask(request)`；收到规范化问题的副本和取消信号。
- 提交时须按题目顺序逐题声明完成状态、选项与自定义输入来源。能力层会重新校验，不允许 `answers`、`answers[i].answers` 或 `answers[i].customAnswers` 中有空位（稀疏数组）。

适配器负责关闭自身界面。失效或不响应取消的适配器不能无限占用能力 pending 状态。用户草稿不等于授权。保留本模块与对应 UI 两个目录内的全部文件，而不是单独复制入口文件。

## 自定义进程内适配器

只有运行在**同一个 Pi 进程**内的 TypeScript 扩展能使用以下端口。替换时不要同时加载 pi-ui 的问卷适配器。导入路径指向已安装包：
~~~ts
import { registerCapability, getCapability } from "/path/to/my-extensions/ask-question/capabilities.ts";
import { ASK_QUESTION_INTERACTION, ASK_QUESTION_SERVICE, type QuestionInteractionPort, type AskQuestionService } from "/path/to/my-extensions/ask-question/api.ts";
// 在你的 default extension factory(pi) 中：
registerCapability<QuestionInteractionPort>(pi, ASK_QUESTION_INTERACTION, {
  supports: (context) => myFrontend.isConnected(context),
  ask: ({ questions, review, context, signal }) =>
    myFrontend.showForm({ questions, review, context, signal }),
});
const service = getCapability<AskQuestionService>(pi, ASK_QUESTION_SERVICE);
~~~

`myFrontend` 是自定义界面，不是 Pi API。`showForm` 必须按题目顺序返回答案，并在 `signal` 中止时关闭界面。`ask-question:pending` 只发布进程内计数，不广播答案。
