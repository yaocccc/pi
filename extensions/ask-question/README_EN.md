# ask-question capability

[中文](README.md) · [Installation](../README_EN.md)

## Copy just this capability and its UI

Copy these **two complete directories**, keeping the relative layout below. No `shared/`, whole repository, top-level `pi-ui/index.ts`, or build step is required. Thin support code is already included.

~~~sh
SRC=/path/to/repository/extensions
DEST=/path/to/my-extensions
mkdir -p "$DEST/ask-question" "$DEST/ui/ask-question"
cp -R "$SRC/ask-question/." "$DEST/ask-question/"
cp -R "$SRC/pi-ui/ask-question/." "$DEST/ui/ask-question/"
~~~

**Native Pi, explicit entry points:**

~~~sh
pi --no-extensions -e "$DEST/ask-question/index.ts" -e "$DEST/ui/ask-question/index.ts"
~~~

**Or register native UI yourself**, for example in `$DEST/my-ui.ts`:

~~~ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerUI from "./ui/ask-question/index.ts";
export default function (pi: ExtensionAPI) {
  registerUI(pi); // does not register/replace the capability
}
~~~

Load the capability and `my-ui.ts` instead of the UI entry above; do not load both registration paths or the whole-package adapter too. With automatic capability discovery, only add the UI registration. Without this UI, the capability still owns execution/validation; unsupported interactions must remain unavailable, never implicit consent.

[pi-ui](../pi-ui/README_EN.md) uses a questionnaire in the TUI. In Pi’s RPC mode it asks one question at a time using standard `select` and `input` dialogs, including multiple choices and custom answers. For a `questions` group, a final `confirm` dialog reviews all answers. Cancelling discards the whole group.

Pi 1.5.2 supplies the SDK, `pi-tui` and `typebox`; you do not need this repository's `node_modules` for these two directories. Use your own authentication, models and capability settings; copying source is not configuration. Keep directory names/layout as shown, or adjust imports yourself.

Load `ask-question/index.ts` for the `ask_question` tool and the matching UI entry shown above (or your own interaction port). No separate configuration file is required.

The capability owns normalization, FIFO ordering, pending counts, cancellation, session shutdown and authoritative validation for every frontend. Without a compatible adapter, the tool returns unanswered details with `unavailable: true`, not cancellation or consent.

## Tool usage

Call `ask_question` with `question` + `options` for one question, or `questions` for 1–8 questions. Each question has 1–8 options, optional `multiSelect` (default false), and an optional short `label` inside `questions`. Custom input is added by the UI.

~~~json
{"questions":[{"question":"Choose a target","options":["A","B"],"label":"Target","multiSelect":false}]}
~~~

## Interface

Discover `ask-question:v1` with `getCapability(pi, ASK_QUESTION_SERVICE)` from `./capabilities.ts`; interfaces are in `api.ts`.

- `ask({ questions, review, context, signal })` returns validated answers; undefined means unavailable, cancellation returns `{cancelled:true, answers:[]}`.
- `pending()` includes active and queued requests.
- `ask-question:pending` publishes counts, never answers; waiting does not extend task deadlines.
- Register `ask-question.interaction:v1` with `supports(context)` and `ask(request)`; it receives a defensive copy of normalized questions and a cancellation signal.
- Submit one answer per question in order, specifying completion, selected answers and custom-input provenance. The capability checks every submission and rejects sparse arrays in `answers`, `answers[i].answers` or `answers[i].customAnswers`.

Adapters close their own surface on abort. A broken adapter cannot indefinitely hold pending state or shutdown open. Drafts are not consent. Retain all files in both copied directories.

## Custom in-process adapter

Only a TypeScript extension running in the **same Pi process** can use this port. Do not load pi-ui's questionnaire adapter at the same time as your replacement. Import paths below refer to this installed package:
~~~ts
import { registerCapability, getCapability } from "/path/to/my-extensions/ask-question/capabilities.ts";
import { ASK_QUESTION_INTERACTION, ASK_QUESTION_SERVICE, type QuestionInteractionPort, type AskQuestionService } from "/path/to/my-extensions/ask-question/api.ts";
// Inside your default extension factory(pi):
registerCapability<QuestionInteractionPort>(pi, ASK_QUESTION_INTERACTION, {
  supports: (context) => myFrontend.isConnected(context),
  ask: ({ questions, review, context, signal }) =>
    myFrontend.showForm({ questions, review, context, signal }),
});
const service = getCapability<AskQuestionService>(pi, ASK_QUESTION_SERVICE);
~~~

`myFrontend` is your UI, not a Pi API. `showForm` must return the answers in question order and close on abort. `ask-question:pending` publishes only an in-process count, not answers.
