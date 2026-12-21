import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import askQuestion from '../../ask-question/index.ts';
import { askQuestions } from './rpc.ts';
import { registerAskQuestionUI } from './index.ts';
import { nativeRenderers } from './native-ui.ts';

test('the adapter registers only presentation and leaves unrelated renderer resolution intact', () => {
    let resolver: any;
    registerAskQuestionUI({ events: new EventEmitter(), registerToolRenderer: (value: any) => { resolver = value; } } as any);
    const fallback = {};
    assert.equal(resolver('other', () => fallback), fallback);
    assert.equal(resolver('ask_question', () => { throw new Error('should resolve locally'); }), nativeRenderers);
});

for (const confirmed of [true, false]) {
    test(`standard RPC questionnaire reviews all answers (confirmed: ${confirmed})`, async () => {
        let tool: any;
        const pi = { events: new EventEmitter(), registerTool: (value: any) => { tool = value; }, registerToolRenderer() {}, on() {} };
        askQuestion(pi as any);
        registerAskQuestionUI(pi as any);
        const questions = [
            { question: '使用哪些语言？', label: '语言', options: ['Go', 'TS'], multiSelect: true },
            { question: '模式', options: ['快', '慢'] },
        ];
        const choices = ['[ ] Go', '自己输入…', '完成（已选 2 项）', '快'];
        const ctx = { hasUI: true, mode: 'rpc', ui: {
            select: async (title: string, options: string[], { signal }: { signal: AbortSignal }) => {
                assert.equal(signal.aborted, false);
                assert.equal(title, choices.length > 1 ? '语言 · 使用哪些语言？' : '模式');
                const choice = choices.shift()!;
                assert.ok(options.includes(choice));
                return choice;
            },
            input: async () => ' Rust ',
            confirm: async (_title: string, summary: string, { signal }: { signal: AbortSignal }) => {
                assert.equal(signal.aborted, false);
                assert.equal(summary, '使用哪些语言？：Go、Rust\n模式：快');
                return confirmed;
            },
        } };
        const result = await tool.execute('rpc-test', { questions }, new AbortController().signal, undefined, ctx);
        assert.equal(choices.length, 0);
        assert.equal(result.details.cancelled, !confirmed);
        assert.deepEqual(result.details.questions.map((q: any) => q.answer), confirmed ? [['Go', 'Rust'], '快'] : [null, null]);
    });
}

test('cancelling a multi-select discards earlier selections without retrying', async () => {
    const choices = ['[ ] Go', '自己输入…'];
    const ctx = { mode: 'rpc', ui: {
        select: async () => choices.shift() ?? assert.fail('unexpected retry'),
        input: async () => undefined,
    } } as any;
    const result = await askQuestions([{ question: '语言', multiSelect: true, options: ['Go', 'TS'] }], false, ctx);
    assert.deepEqual(result, { answers: [], cancelled: true });
});

test('basic UI keeps business choices distinct from the custom-input action', async (t) => {
    const controller = new AbortController();
    for (const options of [['A', 'B'], ['自己输入…', '普通项'], ['自己输入…', '自己输入…（2）', '自己输入…（3）']]) {
        await t.test(JSON.stringify(options), async () => {
            let selectedIndex: number | undefined = 0;
            let inputResult: string | undefined = '  自定义答案  ';
            let inputCalls = 0;
            const ctx = { mode: 'rpc', ui: {
                select: async (title: string, choices: string[], dialog?: { signal?: AbortSignal }) => {
                    assert.equal(title, '选择 · 问题');
                    assert.equal(dialog?.signal, controller.signal);
                    assert.deepEqual(choices.slice(0, -1), options);
                    assert.equal(new Set(choices).size, choices.length);
                    if (!options.includes('自己输入…')) assert.equal(choices.at(-1), '自己输入…');
                    return selectedIndex === undefined ? undefined : choices[selectedIndex];
                },
                input: async (title: string, placeholder: string, dialog?: { signal?: AbortSignal }) => {
                    assert.equal(title, '问题');
                    assert.equal(placeholder, '请输入你的答案');
                    assert.equal(dialog?.signal, controller.signal);
                    inputCalls++;
                    return inputResult;
                },
            } } as any;
            const ask = () => askQuestions([{ question: '问题', label: '选择', options }], false, ctx, controller.signal);
            for (selectedIndex = 0; selectedIndex < options.length; selectedIndex++) {
                assert.deepEqual(await ask(), { answers: [{ answers: [options[selectedIndex]], wasCustom: false, completed: true }], cancelled: false });
            }
            assert.equal(inputCalls, 0);
            // The final entry remains the action even when its usual label is a business value.
            selectedIndex = options.length;
            assert.deepEqual(await ask(), { answers: [{ answers: ['自定义答案'], wasCustom: true, customAnswers: ['自定义答案'], completed: true }], cancelled: false });
            assert.equal(inputCalls, 1);
            inputResult = undefined;
            assert.deepEqual(await ask(), { answers: [], cancelled: true });
            inputResult = '   ';
            assert.deepEqual(await ask(), { answers: [], cancelled: true });
            assert.equal(inputCalls, 3);
            selectedIndex = undefined;
            assert.deepEqual(await ask(), { answers: [], cancelled: true });
            assert.equal(inputCalls, 3);
        });
    }
});
