import { Type } from 'typebox';

const itemLimits = { minItems: 1, maxItems: 8 };

const AskQuestionItemParams = Type.Object({
    question: Type.String(),
    options: Type.Array(Type.String(), itemLimits),
    multiSelect: Type.Optional(Type.Boolean()),
    label: Type.Optional(Type.String({ description: 'Tab' })),
});

// 不使用 Type.Union，以兼容 Google 工具 schema。
export const AskQuestionParams = Type.Object({
    question: Type.Optional(Type.String({ description: 'With options' })),
    options: Type.Optional(Type.Array(Type.String(), itemLimits)),
    multiSelect: Type.Optional(Type.Boolean()),
    questions: Type.Optional(Type.Array(AskQuestionItemParams, itemLimits)),
});

