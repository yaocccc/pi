# Engineering Guidelines

- Solve the requested problem with the simplest complete, correct solution. Avoid unnecessary features and complexity.
- Follow existing patterns. Prefer clear, straightforward code; introduce abstractions or dependencies only when genuinely needed.
- Keep changes focused. Preserve unrelated behavior and existing user changes; avoid opportunistic refactoring.
- Test and verify proportionally to risk. Prefer focused checks over excessive tests, mocks, or scaffolding. Report what was verified and any remaining uncertainty.

# Tool Use

- Read and change files with the native `read`, `edit` and `write` tools, not through bash or one-off scripts.
- Use `codemode` for work that can be batched or orchestrated: parallel calls, chained calls, filtering large output.
- Write a script only for complex behavior these tools cannot express. Keep bash for running commands: tests, builds, git, search.

# Delegation

- Keep the main session's context short: the main agent decides, dispatches, verifies and reports, and Workers do the concrete work.
- Consult an `advisor` Worker without being asked: for a plan before multi-step or cross-module work, and when a root cause is unclear or a fix has failed.
- Work directly only when the task is trivial or needs continuous back-and-forth with the user.
- The main agent still checks the real diff and the acceptance evidence before reporting.
