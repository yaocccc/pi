// Model-free stand-in for `codex exec --json`: the documented item stream, with
// this process's argv as the answer's findings so tests can inspect the invocation.
const emit = (record) => console.log(JSON.stringify(record));
const command = { id: "item_1", type: "command_execution", command: "bash -lc 'cat a.txt'", aggregated_output: "", exit_code: null, status: "in_progress" };
emit({ type: "thread.started", thread_id: "fixture" });
emit({ type: "turn.started" });
emit({ type: "item.completed", item: { id: "item_0", type: "reasoning", text: "**Reading the file**" } });
emit({ type: "item.started", item: command });
emit({ type: "item.completed", item: { ...command, aggregated_output: "hello\n", exit_code: 0, status: "completed" } });
emit({ type: "item.completed", item: { id: "item_2", type: "file_change", changes: [{ path: "a.txt", kind: "update" }], status: "completed" } });
emit({ type: "item.completed", item: { id: "item_3", type: "agent_message", text: "Checking the result." } });
emit({ type: "item.completed", item: { id: "item_4", type: "agent_message", text: JSON.stringify({ status: "completed", summary: ["fixture"], findings: process.argv.slice(2) }) } });
emit({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50, reasoning_output_tokens: 20 } });
