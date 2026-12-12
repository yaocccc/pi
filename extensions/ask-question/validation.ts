import { normalizeOptions, type AskQuestionInput, type QuestionnaireAnswer } from './model.ts';
import type { QuestionSubmission } from './api.ts';

const invalidResponse = (): never => { throw new Error('Invalid questionnaire response'); };
const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
function answerList(value: unknown) {
    if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && item.trim())) return invalidResponse();
    const items = new Set<string>(value);
    if (items.size !== value.length) return invalidResponse();
    return { list: value as string[], items };
}

/** Validate every adapter equally; cancellation discards all unsubmitted drafts. */
export function validateQuestionResponse(value: unknown, questions: AskQuestionInput[]): QuestionSubmission {
    if (!isRecord(value) || typeof value.cancelled !== 'boolean') return invalidResponse();
    if (value.cancelled) return { answers: [], cancelled: true };
    if (!Array.isArray(value.answers) || value.answers.length !== questions.length) return invalidResponse();
    const answers = value.answers.map((answer: unknown, index: number): QuestionnaireAnswer => {
        if (!isRecord(answer) || answer.completed !== true) return invalidResponse();
        const selected = answerList(answer.answers);
        if (!selected.items.size || (!questions[index]!.multiSelect && selected.items.size !== 1)) return invalidResponse();
        const custom = answer.customAnswers === undefined ? undefined : answerList(answer.customAnswers);
        const options = normalizeOptions(questions[index]!.options);
        if (custom?.list.some(item => !selected.items.has(item))
            || selected.list.some(item => !options.includes(item) && !custom?.items.has(item))) return invalidResponse();
        const wasCustom = custom?.items.size === selected.items.size;
        if (answer.wasCustom !== undefined && answer.wasCustom !== wasCustom) return invalidResponse();
        return { answers: [...selected.list], customAnswers: custom?.items.size ? [...custom.list] : undefined, wasCustom, completed: true };
    });
    return { answers, cancelled: false };
}
