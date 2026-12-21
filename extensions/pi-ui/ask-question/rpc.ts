import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { showQuestions } from './native-ui.ts';
import { normalizeOptions, type AskQuestionInput, type AskQuestionResult, type QuestionnaireAnswer } from '../../ask-question/model.ts';

const askRpcQuestion = async (question: AskQuestionInput, ctx: ExtensionContext, signal?: AbortSignal): Promise<AskQuestionResult | null> => {
    let customLabel = '自己输入…';
    const options = normalizeOptions(question.options);
    const title = question.label ? `${question.label} · ${question.question}` : question.question;
    const dialogOptions = signal ? { signal } : undefined;

    if (!question.multiSelect) {
        // RPC select returns display text, so reserve an unambiguous action label
        // without changing or restricting any caller-provided option.
        for (let suffix = 2; options.includes(customLabel); suffix++) customLabel = `自己输入…（${suffix}）`;
        const selected = await ctx.ui.select(title, [...options, customLabel], dialogOptions);
        if (!selected) return null;
        if (selected !== customLabel) return { answers: [selected], wasCustom: false };
        const custom = (await ctx.ui.input(question.question, '请输入你的答案', dialogOptions))?.trim();
        return custom ? { answers: [custom], wasCustom: true, customAnswers: [custom] } : null;
    }

    const selected = new Set<string>();
    const customAnswers = new Set<string>();
    while (true) {
        const fixedOnly = [...selected].filter(option => !customAnswers.has(option)).length;
        const choices = [
            ...options.map((option) => `${selected.has(option) ? '[✓]' : '[ ]'} ${option}`),
            customLabel,
            `完成（已选 ${fixedOnly + customAnswers.size} 项）`,
        ];
        const choice = await ctx.ui.select(title, choices, dialogOptions);
        if (!choice || !choices.includes(choice)) return null;
        if (choice === customLabel) {
            const custom = (await ctx.ui.input(question.question, '请输入你的答案', dialogOptions))?.trim();
            if (!custom) return null;
            customAnswers.add(custom);
            continue;
        }
        if (choice.startsWith('完成（')) {
            const answers = [...new Set([...options.filter((option) => selected.has(option)), ...customAnswers])];
            if (answers.length > 0) return {
                answers,
                wasCustom: customAnswers.size === answers.length,
                customAnswers: customAnswers.size ? [...customAnswers] : undefined,
            };
            ctx.ui.notify('请至少选择或输入一项。', 'warning');
            continue;
        }
        const option = choice.slice(4);
        if (!selected.delete(option)) selected.add(option);
    }
};

export const askQuestions = async (questions: AskQuestionInput[], review: boolean, ctx: ExtensionContext, signal?: AbortSignal) => {
    if (ctx.mode === 'tui') return await showQuestions(questions, review, ctx, signal) ?? { answers: [], cancelled: true };
    const answers: QuestionnaireAnswer[] = [];
    for (const question of questions) {
        const answer = await askRpcQuestion(question, ctx, signal);
        if (!answer) return { answers: [], cancelled: true };
        answers.push({ ...answer, completed: true });
    }
    if (review) {
        const summary = questions.map((q, i) => `${q.question}：${answers[i].answers.join('、')}`).join('\n');
        if (!await ctx.ui.confirm('确认提交答案？', summary, signal ? { signal } : undefined)) {
            return { answers: [], cancelled: true };
        }
    }
    return { answers, cancelled: false };
};
