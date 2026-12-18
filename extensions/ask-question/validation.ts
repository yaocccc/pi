import { normalizeOptions, type AskQuestionInput, type QuestionnaireAnswer } from './model.ts';
import type { QuestionSubmission } from './api.ts';

const invalidResponse = (): never => { throw new Error('Invalid questionnaire response'); };
const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
function answerSet(value: unknown) {
    if (!Array.isArray(value)) return invalidResponse();
    const items = new Set<string>();
    for (let i = 0; i < value.length; i++) {
        const item: unknown = value[i];
        if (typeof item !== 'string' || !item.trim()) return invalidResponse();
        items.add(item);
    }
    if (items.size !== value.length) return invalidResponse();
    return items;
}

/** Validate every adapter equally; cancellation discards all unsubmitted drafts. */
export function validateQuestionResponse(value: unknown, questions: AskQuestionInput[]): QuestionSubmission {
    if (!isRecord(value) || typeof value.cancelled !== 'boolean') return invalidResponse();
    if (value.cancelled) return { answers: [], cancelled: true };
    const submitted = value.answers;
    if (!Array.isArray(submitted) || submitted.length !== questions.length) return invalidResponse();
    // Iterate the expected questions: an in-process adapter can return a sparse array.
    const answers = Array.from(questions, (question, index): QuestionnaireAnswer => {
        const answer: unknown = submitted[index];
        if (!isRecord(answer) || answer.completed !== true) return invalidResponse();
        const selected = answerSet(answer.answers);
        if (!selected.size || (!question.multiSelect && selected.size !== 1)) return invalidResponse();
        const custom = answer.customAnswers === undefined ? undefined : answerSet(answer.customAnswers);
        const options = normalizeOptions(question.options);
        const values = [...selected];
        const customAnswers = custom?.size ? [...custom] : undefined;
        if (customAnswers?.some(item => !selected.has(item))
            || values.some(item => !options.includes(item) && !custom?.has(item))) return invalidResponse();
        const wasCustom = custom?.size === selected.size;
        if (answer.wasCustom !== undefined && answer.wasCustom !== wasCustom) return invalidResponse();
        return { answers: values, customAnswers, wasCustom, completed: true };
    });
    return { answers, cancelled: false };
}
