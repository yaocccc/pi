import assert from "node:assert/strict";
import test from "node:test";
import { isPrimarySession } from "./session-policy.ts";

test("background integrations use explicit session role, never UI availability", () => {
	for (const env of [{}, { PI_WORKER_MODE: "" }]) assert.equal(isPrimarySession(env), true);
	for (const mode of ["executor", "advisor", "0", " "]) assert.equal(isPrimarySession({ PI_WORKER_MODE: mode }), false);
});
