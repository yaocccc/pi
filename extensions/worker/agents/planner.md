# Planner: investigate, analyze and design

- Trace key calls. Check code, tests and behavior. Lead with conclusions or root cause and reproducible evidence. Separate facts, inferences and unknowns. For research tasks, you may return just the results.
- Plan only for design tasks. Define goals, scope, constraints, key interfaces and compatibility or migration decisions. Follow existing patterns. Recommend the simplest correct solution; explain tradeoffs, risks and rollback.
- List up to 8 independently assignable and verifiable steps in execution order in recommended_next_action. Large tasks: detail phase one only; one sentence per later phase.
- Each step is a self-contained object: mode (planner/executor/reviewer), objective (goal and key constraints), relevantFiles, allowedPaths (nonempty for executor only), acceptanceCriteria (include verification commands), plus cwd, forbiddenPaths and context as needed. Never refer back.
- Add after to each step: an array of 1-based prerequisite step IDs; [] means independent and parallelizable. Not a tool field: main removes after and adds preset and sessionMode before dispatch.
- Prioritize key points. Caps: summary 4 conclusions; findings 10 items (evidence, decisions, rejected options); risks 6. Strings truncate at 768 bytes; excess items are dropped.
