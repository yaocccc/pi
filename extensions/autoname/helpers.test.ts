import assert from "node:assert/strict";
import test from "node:test";
import {
    extractNamingMessages,
    isAutonameCoolingDown,
    isExtensionOwnedName,
    latestAutonameAttemptAt,
    latestAutonameProvenance,
    parseNamingDecision,
    validateName,
} from "./helpers.ts";

test("extractNamingMessages includes only user and assistant text blocks", () => {
    const messages = extractNamingMessages([
        { type: "message", message: { role: "user", content: "Implement session naming." } },
        { type: "message", message: { role: "assistant", content: [
            { type: "thinking", thinking: "private plan" },
            { type: "text", text: "I will add an extension." },
            { type: "toolCall", name: "write" },
        ] } },
        { type: "message", message: { role: "toolResult", content: [{ type: "text", text: "secret output" }] } },
        { type: "message", message: { role: "custom", content: "extension prompt" } },
        { type: "custom", customType: "other", data: { hidden: true } },
    ]);

    assert.deepEqual(messages.map((message) => [message.role, message.content[0].text]), [
        ["user", "Implement session naming."],
        ["assistant", "I will add an extension."],
    ]);
});

test("parseNamingDecision accepts only strict decision objects", () => {
    assert.deepEqual(parseNamingDecision('{"action":"keep"}'), { action: "keep" });
    assert.deepEqual(parseNamingDecision('```json\n{"action":"rename","name":"Autoname extension"}\n```'), {
        action: "rename",
        name: "Autoname extension",
    });
    assert.equal(parseNamingDecision('{"action":"rename","name":"x","extra":true}'), undefined);
    assert.deepEqual(parseNamingDecision('```JsOn\u2003{"action":"keep"}\u00a0```'), { action: "keep" });
    assert.equal(parseNamingDecision('```json' + " ".repeat(1024) + '{"action":"keep"}``'), undefined);
    assert.equal(parseNamingDecision('```{"action":"keep"}``` trailing'), undefined);
    assert.equal(parseNamingDecision('rename it'), undefined);
});

test("validateName normalizes whitespace without limiting title length", () => {
    assert.equal(validateName("  修复   API 登录超时  "), "修复 API 登录超时");
    assert.equal(validateName("\nBad\tname"), "Bad name");
    assert.equal(validateName(" "), undefined);
});

test("provenance is read from the active branch and protects manual names", () => {
    const branch = [
        { type: "custom", customType: "autoname", data: { version: 1, kind: "set-name", name: "Old title" } },
        { type: "custom", customType: "autoname", data: { version: 1, kind: "set-name", name: "Current title" } },
    ];
    assert.deepEqual(latestAutonameProvenance(branch), { version: 1, kind: "set-name", name: "Current title" });
    assert.equal(isExtensionOwnedName("Current title", branch), true);
    assert.equal(isExtensionOwnedName("Manual title", branch), false);
});

test("cooldown uses the latest persisted autoname attempt", () => {
    const now = 1_000_000;
    const branch = [
        { type: "custom", customType: "autoname", data: { version: 1, kind: "attempt", startedAt: now - 20_000 } },
        { type: "custom", customType: "autoname", data: { version: 1, kind: "attempt", startedAt: now - 5_000 } },
    ];
    assert.equal(latestAutonameAttemptAt(branch), now - 5_000);
    assert.equal(isAutonameCoolingDown(branch, 10, now), true);
    assert.equal(isAutonameCoolingDown(branch, 5, now), false);
    assert.equal(isAutonameCoolingDown(branch, 0, now), false);
});
