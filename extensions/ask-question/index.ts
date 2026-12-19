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
    `${question}\n${multiSelect ? 'Select one or more: ' : 'Options: '}${options.join(' / ')}`;

const executeQuestionnaire = async (inputs: AskQuestionInput[], ctx: ExtensionContext, service: AskQuestionService, signal?: AbortSignal) => {
    const questions = inputs.map(normalizeQuestion);
    const result = await service.ask({ questions, review: true, context: ctx, signal });
    // Esc cancels the submission, including any unsubmitted draft choices.
    const details = questionnaireDetails(questions, result && !result.cancelled ? result.answers : []);
    if (result === undefined) {
        details.unavailable = true;
        const prompts = questions.map((q, i) => `${q.label || `Question ${i + 1}`}: ${describe(q)}`);
        return reply(`User input unavailable (${questions.length} questions):\n${prompts.join('\n')}`, details);
    }
    details.cancelled = !result || result.cancelled;
    if (details.cancelled) return reply('The user cancelled the questionnaire.', details);
    const summary = details.questions.map((q, i) =>
        `${q.label || `Question ${i + 1}`} (${q.question}): ${Array.isArray(q.answer) ? formatList(q.answer) : q.answer}`);
    return reply(`The user answered ${questions.length} questions:\n${summary.join('\n')}`, details);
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
        description: 'Ask user; queued, timers run.',
        promptSnippet: 'Ask user',
        promptGuidelines: [
            'Need input? Main must use ask_question, not chat; else skip. Workers never ask; report blocked.',
            'Cancel/no valid reply/unavailable: no consent/retry.',
            '2-6 options (e.g. "Pi decides"); custom added. Multi-pick: multiSelect: true. Group: questions.',
        ],
        parameters: AskQuestionParams,

        async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
            if (params.questions && params.questions.length > 0) {
                return executeQuestionnaire(params.questions, ctx, service, _signal);
            }

            if (typeof params.question !== 'string' || !Array.isArray(params.options)) {
                throw new Error('ask_question requires question and options, or a nonempty questions array.');
            }

            const options = normalizeOptions(params.options);
            const multiSelect = params.multiSelect === true;
            const question = { question: params.question, options, multiSelect };
            const submission = await service.ask({ questions: [question], review: false, context: ctx, signal: _signal });
            const details: AskQuestionDetails = { question: params.question, options, answer: null, multiSelect };
            if (submission === undefined) {
                details.unavailable = true;
                return reply(`User input unavailable: ${describe(question)}`, details);
            }
            const result = submission && !submission.cancelled ? submission.answers[0] : null;
            if (!result) return reply('The user cancelled the selection.', details);

            if (multiSelect) {
                details.answer = result.answers;
                details.wasCustom = result.wasCustom;
                details.customAnswers = result.customAnswers;
                return reply(`The user selected ${result.answers.length} items:\n${formatList(result.answers)}`, details);
            }
            details.answer = result.answers[0] ?? '';
            details.wasCustom = Boolean(result.wasCustom);
            return reply(`${details.wasCustom ? 'User entered' : 'User selected'}: ${details.answer}`, details);
        },
    });
};

export default askQuestion;
