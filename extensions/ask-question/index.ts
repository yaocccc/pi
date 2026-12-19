import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { AskQuestionParams } from './schema.ts';
import { QuestionInteractions } from './interaction.ts';
import { registerCapability } from './capabilities.ts';
import { ASK_QUESTION_SERVICE, type AskQuestionService } from './api.ts';
import { createQuestionService } from './service.ts';
import { normalizeOptions, normalizeQuestion, formatList, questionnaireDetails, type AskQuestionInput, type AskQuestionDetails, type QuestionnaireDetails } from './model.ts';

const reply = (text: string, details: AskQuestionDetails | QuestionnaireDetails) => ({
    content: [{ type: 'text' as const, text }],
    details,
});

const describe = ({ question, options, multiSelect }: AskQuestionInput) =>
    `${question}\n${multiSelect ? '可多选：' : '选项：'}${options.join(' / ')}`;

const executeQuestionnaire = async (inputs: AskQuestionInput[], ctx: ExtensionContext, service: AskQuestionService, signal?: AbortSignal) => {
    const questions = inputs.map(normalizeQuestion);
    const result = await service.ask({ questions, review: true, context: ctx, signal });
    // Esc cancels the submission, including any unsubmitted draft choices.
    const details = questionnaireDetails(questions, result && !result.cancelled ? result.answers : []);
    if (result === undefined) {
        details.unavailable = true;
        const prompts = questions.map((q, i) => `${q.label || `问题 ${i + 1}`}：${describe(q)}`);
        return reply(`需要询问用户（${questions.length} 个问题）：\n${prompts.join('\n')}`, details);
    }
    details.cancelled = !result || result.cancelled;
    if (details.cancelled) return reply('用户取消了问卷。', details);
    const summary = details.questions.map((q, i) =>
        `${q.label || `问题 ${i + 1}`}（${q.question}）：${Array.isArray(q.answer) ? formatList(q.answer) : q.answer}`);
    return reply(`用户回答了 ${questions.length} 个问题：\n${summary.join('\n')}`, details);
};

const askQuestion = (pi: ExtensionAPI) => {
    const interactions = new QuestionInteractions((pending) => {
        pi.events?.emit("ask-question:pending", { pending });
    });
    const service = createQuestionService(pi, interactions);
    registerCapability(pi, ASK_QUESTION_SERVICE, service);
    pi.on('session_shutdown', () => interactions.shutdown());
    pi.on('session_tree', () => interactions.shutdown());
    pi.on('session_start', () => interactions.shutdown());
    pi.registerTool({
        name: 'ask_question',
        label: '提问用户',
        description: '向用户提问，支持单选、多选及自动追加的自定义输入。并发调用依次展示；排队和等待不延长 Worker 任务或问题超时。',
        promptSnippet: '向用户提问',
        promptGuidelines: [
            '主会话需用户决策、确认或补充信息时必须用 ask_question，不用普通文本反问；能继续则不问。',
            '取消、无有效答复或工具不可用均不视为同意，不重复追问。Worker 不询问，缺必要条件报 blocked。',
            '提供 2-6 个清晰选项；偏好不明可加“由 pi 自行判断”。允许多选须设 multiSelect: true；相关问题合并到 questions。',
        ],
        parameters: AskQuestionParams,

        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            if (params.questions && params.questions.length > 0) {
                return executeQuestionnaire(params.questions, ctx, service, _signal);
            }

            if (typeof params.question !== 'string' || !Array.isArray(params.options)) {
                throw new Error('ask_question 需要提供 question 和 options，或提供非空的 questions 数组。');
            }

            const options = normalizeOptions(params.options);
            const multiSelect = params.multiSelect === true;
            const question = { question: params.question, options, multiSelect };
            const submission = await service.ask({ questions: [question], review: false, context: ctx, signal: _signal });
            const details: AskQuestionDetails = { question: params.question, options, answer: null, multiSelect };
            if (submission === undefined) {
                details.unavailable = true;
                return reply(`需要询问用户：${describe(question)}`, details);
            }
            const result = submission && !submission.cancelled ? submission.answers[0] : null;
            if (!result) return reply('用户取消了选择。', details);

            if (multiSelect) {
                details.answer = result.answers;
                details.wasCustom = result.wasCustom;
                details.customAnswers = result.customAnswers;
                return reply(`用户选择了 ${result.answers.length} 项：\n${formatList(result.answers)}`, details);
            }
            details.answer = result.answers[0] ?? '';
            details.wasCustom = Boolean(result.wasCustom);
            return reply(`${details.wasCustom ? '用户输入' : '用户选择'}：${details.answer}`, details);
        },
    });
};

export default askQuestion;
