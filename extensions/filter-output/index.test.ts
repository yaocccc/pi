import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExtensionAPI, ExtensionContext, ToolResultEvent, ToolResultEventResult } from '@earendil-works/pi-coding-agent';
import extension from './index.ts';

type Handler = (event: ToolResultEvent, ctx: ExtensionContext) => Promise<ToolResultEventResult | void>;

function setup() {
    let handler: Handler | undefined;
    extension({
        on: (name: string, callback: Handler) => {
            assert.equal(name, 'tool_result');
            handler = callback;
            return () => {};
        },
        events: { emit: () => {} },
    } as unknown as ExtensionAPI);
    assert.ok(handler);
    const run = handler;
    return async (text: string, overrides: Partial<ToolResultEvent> = {}) => {
        const event: ToolResultEvent = {
            type: 'tool_result', toolCallId: 'offline-fixture', toolName: 'bash',
            input: {}, content: [{ type: 'text', text }], details: undefined, isError: false,
            ...overrides,
        };
        const original = structuredClone(event);
        const result = await run(event, {} as ExtensionContext);
        assert.deepEqual(event, original, 'filter must not mutate the source event');
        const content = result?.content ?? event.content;
        const block = content[0];
        assert.equal(block?.type, 'text');
        if (block?.type !== 'text') throw new Error('Expected a text result');
        return { text: block.text, result };
    };
}

const hex = 'a1'.repeat(32);

test('all tools mask bare and prefixed 32-byte hex values, including public hashes', async () => {
    const filter = setup();
    for (const toolName of ['read', 'bash', 'web_fetch', 'custom_tool', 'codemode']) {
        for (const value of [hex, hex.toUpperCase()]) {
            const text = [
                `transaction_hash=0x${value}`, `block_hash=0X${value}`, `topic=0x${value}`,
                `bytes32=0x${value}`, `SHA-256=${value}`, JSON.stringify({ transactionHash: `0x${value}` }),
                value, `0x${value}`,
            ].join('\n');
            const expected = [
                'transaction_hash=[WEB3_PRIVATE_KEY_REDACTED]', 'block_hash=[WEB3_PRIVATE_KEY_REDACTED]',
                'topic=[WEB3_PRIVATE_KEY_REDACTED]', 'bytes32=[WEB3_PRIVATE_KEY_REDACTED]',
                'SHA-256=[WEB3_PRIVATE_KEY_REDACTED]', '{"transactionHash":"[WEB3_PRIVATE_KEY_REDACTED]"}',
                '[WEB3_PRIVATE_KEY_REDACTED]', '[WEB3_PRIVATE_KEY_REDACTED]',
            ].join('\n');
            assert.equal((await filter(text, { toolName })).text, expected);
        }
    }
});

test('tool_result masks explicitly private hex keys, including JSON, and adjacent hashes', async () => {
    const filter = setup();
    const inputs = [
        [`private_key=0x${hex}`, 'private_key=[WEB3_PRIVATE_KEY_REDACTED]'],
        [`wallet_key: '${hex}'`, "wallet_key: '[WEB3_PRIVATE_KEY_REDACTED]'"],
        [`evm_private_key = "0x${hex}"`, 'evm_private_key = "[WEB3_PRIVATE_KEY_REDACTED]"'],
        [JSON.stringify({ privateKey: `0x${hex}` }), '{"privateKey":"[WEB3_PRIVATE_KEY_REDACTED]"}'],
        [`'wallet-key': '${hex}'`, "'wallet-key': '[WEB3_PRIVATE_KEY_REDACTED]'"],
    ];
    for (const [input, expected] of inputs) {
        const output = await filter(`${input}\ntransaction_hash=0x${hex}`);
        assert.equal(output.text, `${expected}\ntransaction_hash=[WEB3_PRIVATE_KEY_REDACTED]`);
    }
});

test('tool_result masks database passwords while retaining the URI address and separators', async () => {
    const filter = setup();
    for (const scheme of ['mysql', 'redis', 'mongodb', 'MongoDB+srv', 'postgresql', 'postgres']) {
        const input = `${scheme}://user:fixture-password@localhost:6379/0?option=yes`;
        const output = await filter(input);
        assert.equal(output.text, `${scheme}://user:[REDACTED]@localhost:6379/0?option=yes`);
        assert.ok(!output.text.includes('$3'));
    }
    const prefix = 'postgres://user%40tenant:';
    assert.equal((await filter(`${prefix}p:a%2Fs%23s%3F!$&'()*+,;=@host`)).text, `${prefix}[REDACTED]@host`);
});

test('unauthenticated database URLs stop at the authority, not a later @', async () => {
    const filter = setup();
    const text = [
        'redis://localhost:6379\r\nkeep this line: user@example.test',
        'mysql://host postgres://host:5432 contact@example.test',
        'mongodb://host:27017/mail@example.test',
        'redis://host:6379?user=a@b mysql://host:123#owner@example.test',
        '{"uri":"mysql://host:123","email":"name@example.test"}',
    ].join('\n');
    assert.equal((await filter(text)).result, undefined);
    assert.equal((await filter(`${text}\nredis://user:test@host`)).text, `${text}\nredis://user:[REDACTED]@host`);
});

test('JWT masking preserves boundaries and skips repeated incomplete prefixes', async () => {
    const filter = setup();
    const part = 'abc-DEF_12';
    const short = part.slice(1);
    const jwt = `eyJ${part}.${part}.${part}`;
    const repeated = 'eyJ-'.repeat(1000);
    const unchanged = [
        repeated, `${repeated}.${part}`, `x${jwt}`, `eyJ${short}.${part}.${part}`,
        `eyJ${part}.${short}.${part}`, `eyJ${part}.${part}.${short}-`,
    ].join('\n');
    assert.equal((await filter(unchanged)).result, undefined);
    assert.equal((await filter(`x-${jwt}-`)).text, 'x-[JWT_REDACTED]-');
    const log = `INFO start\n${unchanged}\n${repeated}${jwt} ${jwt}\nINFO done`;
    assert.equal((await filter(log)).text, `INFO start\n${unchanged}\n[JWT_REDACTED] [JWT_REDACTED]\nINFO done`);
});

test('project, service-account and fine-grained tokens are masked in full', async () => {
    const filter = setup();
    const body = 'X'.repeat(22);
    const tokens = [`sk-proj-${body}_A-${body}-`, `sk-svcacct-${body}-${body}_`, `github_pat_${body}_${body}`];
    assert.equal((await filter(tokens.join(' '))).text,
        '[OPENAI_KEY_REDACTED] [OPENAI_KEY_REDACTED] [GITHUB_TOKEN_REDACTED]');
    for (const embedded of [hex, tokens[2]]) {
        assert.equal((await filter(`sk-proj-head-${embedded}-suffix`)).text, '[OPENAI_KEY_REDACTED]');
    }
    for (const token of tokens) {
        assert.equal((await filter(`api_key=prefix-${token}-suffix`)).text, 'api_key=[REDACTED]');
    }
    assert.equal((await filter(`sk-proj-short github_pat_short id_sk-proj-${body}`)).result, undefined);
});

test('JSON assignments mask complete escaped strings without consuming adjacent fields', async () => {
    const filter = setup();
    const data = {
        apiKey: `sk-proj-${'z'.repeat(22)}:extra`, 'api-key': 'x'.repeat(20),
        token: 'password=fixture-value', password: 'before "quote" \\ after',
        secret: `0x${hex}`, pwd: 'short', count: 3,
    };
    const expected = {
        apiKey: '[REDACTED]', 'api-key': '[REDACTED]', token: '[REDACTED]', password: '[REDACTED]',
        secret: '[WEB3_PRIVATE_KEY_REDACTED]', pwd: 'short', count: 3,
    };
    const output = await filter(JSON.stringify(data, null, 2));
    assert.equal(output.text, JSON.stringify(expected, null, 2));
    assert.equal((await filter(output.text)).result, undefined);
});

test('Windows sensitive paths hide only successful reads and keep the original path', async () => {
    const filter = setup();
    for (const name of ['.env', '.env.local', '.dev.vars.test', 'secret.yml', 'credentials.json']) {
        const path = `C:\\fixtures\\${name}`;
        const read = { toolName: 'read', input: { path } };
        assert.equal((await filter('fixture', read)).text, `[Contents of ${path} redacted for security]`);
        assert.equal((await filter('fixture', { ...read, isError: true })).result, undefined);
    }
    const path = 'C:\\fixtures\\.env.example';
    assert.equal((await filter(hex, { toolName: 'read', input: { path } })).text, '[WEB3_PRIVATE_KEY_REDACTED]');
});

test('tool_result keeps representative token, password and PEM protections, including failed results', async () => {
    const filter = setup();
    const text = [
        `api_key=sk-${'z'.repeat(24)}`, 'token=fixture-token', 'password="fixture-password"',
        'Authorization: Bearer fixture-bearer-token-for-test',
        '-----BEGIN RSA PRIVATE KEY-----\nfixture-not-a-real-key\n-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const output = await filter(text);
    for (const secret of [`sk-${'z'.repeat(24)}`, 'fixture-token', 'fixture-password', 'fixture-bearer-token-for-test', 'fixture-not-a-real-key']) {
        assert.ok(!output.text.includes(secret), `must redact ${secret}`);
    }
    assert.ok(output.text.includes('[PRIVATE_KEY_REDACTED]'));
    assert.equal((await filter(text, { isError: true })).text, output.text);
});

test('unmatched PEM headers do not suppress later complete blocks of other types', async () => {
    const filter = setup();
    const incomplete = '-----BEGIN RSA PRIVATE KEY-----\n'.repeat(32);
    const blocks = ['EC ', 'OPENSSH ', ''].map(type =>
        `-----BEGIN ${type}PRIVATE KEY-----\nfixture\n-----END ${type}PRIVATE KEY-----`);
    assert.equal((await filter(incomplete)).result, undefined);
    assert.equal((await filter(incomplete + blocks.join(' '))).text,
        incomplete + blocks.map(() => '[PRIVATE_KEY_REDACTED]').join(' '));
});

test('hex protection applies to failed tools and example files without hiding the entire example', async () => {
    const filter = setup();
    const text = `example=0x${hex}`;
    const expected = 'example=[WEB3_PRIVATE_KEY_REDACTED]';
    assert.equal((await filter(text, { isError: true })).text, expected);
    assert.equal((await filter(text, { toolName: 'read', input: { path: '.env.example' } })).text, expected);
    assert.equal((await filter('ordinary example', { toolName: 'read', input: { path: '.env.example' } })).text, 'ordinary example');
});

test('only exact 64-digit hex tokens are masked', async () => {
    const filter = setup();
    for (const text of ['a'.repeat(63), 'a'.repeat(65), `0x${'a'.repeat(65)}`, `id_${hex}`]) {
        assert.equal((await filter(text)).text, text);
    }
});

test('extension has no user-message hook and leaves user hex unchanged', () => {
    const callbacks = new Map<string, unknown>();
    extension({
        on(name: string, callback: unknown) { callbacks.set(name, callback); return () => {}; },
        events: { emit: () => {} },
    } as unknown as ExtensionAPI);
    assert.deepEqual([...callbacks.keys()], ['tool_result']);
    const message = { role: 'user', content: `private_key=0x${hex}` };
    const original = structuredClone(message);
    for (const name of ['input', 'before_agent_start', 'context']) {
        assert.equal(callbacks.has(name), false, `no ${name} hook may transform user input`);
    }
    assert.deepEqual(message, original);
});
