# Engineering Guidelines

- Solve the requested problem with the simplest complete, correct solution. Avoid unnecessary features and complexity.
- Follow existing patterns. Prefer clear, straightforward code; introduce abstractions or dependencies only when genuinely needed.
- Keep changes focused. Preserve unrelated behavior and existing user changes; avoid opportunistic refactoring.
- Write model-facing prompts, including Worker task instructions, in English. Preserve quoted input, identifiers and requested output languages.
- Test and verify proportionally to risk. Prefer focused checks over excessive tests, mocks, or scaffolding. Report what was verified and any remaining uncertainty.

# Tool Use

- Read and change files with the native `read`, `edit` and `write` tools, not through bash or one-off scripts.
- Use `codemode` for work that can be batched or orchestrated: parallel calls, chained calls, filtering large output.
- Write a script only for complex behavior these tools cannot express. Keep bash for running commands: tests, builds, git, search.

# Delegation

- Keep the main session lean. The main agent decides, verifies and reports. Only the main session dispatches Workers.
- Handle simple tasks, ongoing user interaction and authorized non-delegable operations directly. Delegate the rest under explicit contracts.
- Consult a `planner` for material uncertainty, significant trade-offs, unclear root causes or failed fixes. Ask for research alone if sufficient. Don't replan a clear approach across steps or modules.
- Use a `reviewer` for independent judgment or high-risk acceptance checks, not by default.
- Planners and reviewers have all base tools (`edit`, `write`, `bash` included). Prompts alone forbid direct or indirect changes to the project workspace or Git state, including command, script, build and test side effects. Use temporary directories outside the project for experiments, builds, tests and reproductions; clean up afterward. Among Workers, only executors may modify the project, and only within authorized paths.
- Protect existing user changes. Check the full diff and acceptance evidence before reporting.
