import type { ExtensionContext, ToolRenderers } from '@earendil-works/pi-coding-agent';
import { CURSOR_MARKER, Editor, type EditorTheme, Key, matchesKey, sliceByColumn, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { frameBorder } from './frame.ts';
import { customQuestion } from './dialog.ts';
import { normalizeOptions, formatList, type AskQuestionInput, type AskQuestionDetails, type QuestionnaireDetails, type QuestionnaireAnswer } from '../../ask-question/model.ts';

const border = (text: string, edge: Parameters<typeof frameBorder>[1]) => frameBorder(text, edge, 'input');
const left = border('│', 'left');
const right = border('│', 'right');

const padToWidth = (text: string, width: number): string => {
    const safeWidth = Math.max(0, width);
    const truncated = truncateToWidth(text, safeWidth, '');
    return truncated + ' '.repeat(Math.max(0, safeWidth - visibleWidth(truncated)));
};

// Both entry forms share selection, custom input and rendering. Only questionnaires
// expose navigation and require a final review; a single question submits immediately.
export const showQuestions = (questions: AskQuestionInput[], review: boolean, ctx: ExtensionContext, signal?: AbortSignal) =>
    customQuestion<{ answers: Array<QuestionnaireAnswer | undefined>; cancelled: boolean }>(ctx, signal, (tui, theme, _keybindings, done) => {
        let currentTab = 0;
        let inputMode = false;
        let warning: string | undefined;
        let cache: { width: number; lines: string[] } | undefined;
        let headingCache: { text: string; width: number; lines: string[] } | undefined;
        const drafts = questions.map((question, index) => ({
            question,
            label: question.label || `问题 ${index + 1}`,
            cursor: 0,
            checked: new Set<number>(),
            custom: new Set<string>(),
            answer: undefined as QuestionnaireAnswer | undefined,
        }));

        const editorTheme: EditorTheme = {
            borderColor: (text: string) => text,
            selectList: {
                selectedPrefix: (s) => theme.fg('accent', s),
                selectedText: (s) => theme.fg('accent', s),
                description: (s) => theme.fg('muted', s),
                scrollInfo: (s) => theme.fg('dim', s),
                noMatch: (s) => theme.fg('warning', s),
            },
        };
        const editor = new Editor(tui, editorTheme);

        const refresh = () => {
            cache = undefined;
            tui.requestRender();
        };
        const finish = (cancelled: boolean) => done({ answers: drafts.map(draft => draft.answer), cancelled });
        const switchTab = (direction: number) => {
            const count = drafts.length + 1; // The final tab reviews all drafts.
            currentTab = (currentTab + direction + count) % count;
            warning = undefined;
            refresh();
        };
        const save = (values: string[], customAnswers?: string[]) => {
            drafts[currentTab].answer = {
                answers: values,
                wasCustom: customAnswers?.length === values.length,
                customAnswers,
                completed: true,
            };
            if (review) switchTab(1);
            else finish(false);
        };
        const selectedValues = () => {
            const { question, checked, custom } = drafts[currentTab];
            if (!checked.size) return custom;
            const values = new Set(question.options.filter((_, i) => checked.has(i)));
            for (const value of custom) values.add(value);
            return values;
        };

        editor.onSubmit = (value) => {
            const answer = value.trim();
            inputMode = false;
            editor.setText('');
            if (answer) {
                const draft = drafts[currentTab];
                if (!draft.question.multiSelect) return save([answer], [answer]);
                draft.custom.add(answer);
                draft.answer = undefined;
            }
            refresh();
        };

        const handleInput = (data: string) => {
            if (inputMode) {
                if (matchesKey(data, Key.escape)) {
                    inputMode = false;
                    editor.setText('');
                } else editor.handleInput(data);
                return refresh();
            }
            if (matchesKey(data, Key.escape)) return finish(true);
            if (review && (matchesKey(data, Key.left) || matchesKey(data, Key.shift('tab')))) return switchTab(-1);
            if (review && (matchesKey(data, Key.right) || matchesKey(data, Key.tab))) return switchTab(1);
            const draft = drafts[currentTab];
            if (!draft) {
                if (!matchesKey(data, Key.enter)) return;
                const missing = drafts.filter(item => !item.answer).map(item => item.label);
                if (!missing.length) return finish(false);
                warning = `尚未回答：${missing.join('、')}`;
                return refresh();
            }

            const { options, multiSelect } = draft.question;
            const { cursor, checked, custom } = draft;
            const move = matchesKey(data, Key.up) ? -1 : matchesKey(data, Key.down) ? 1 : 0;
            if (move) {
                draft.cursor = Math.max(0, Math.min(options.length, cursor + move));
                warning = undefined;
                return refresh();
            }

            const space = matchesKey(data, Key.space);
            if (!space && !matchesKey(data, Key.enter)) return;
            warning = undefined;
            if (cursor === options.length) {
                inputMode = true;
                editor.setText('');
            } else if (!multiSelect) {
                return save([options[cursor]!]);
            } else if (space) {
                if (!checked.delete(cursor)) checked.add(cursor);
                draft.answer = undefined;
            } else {
                const selected = selectedValues();
                if (selected.size) return save([...selected], [...custom]);
                warning = '请至少勾选一项，或选择“自己输入…”。';
            }
            refresh();
        };

        // 当前项仅用强调色和粗体区分。
        const tab = (active: boolean, text: string, color: 'success' | 'muted' | 'dim') =>
            active ? theme.fg('accent', theme.bold(text)) : theme.fg(color, text);

        const render = (outerWidth: number): string[] => {
            if (cache?.width === outerWidth) return cache.lines;
            if (outerWidth < 1) return [];
            const framed = outerWidth >= 3;
            const width = framed ? outerWidth - 2 : outerWidth;
            const lines: string[] = [];
            const addLine = (text = '') => lines.push(padToWidth(text, width));

            const draft = drafts[currentTab];
            if (review) {
                const tabs = drafts.map(item => {
                    const text = ` ${item.answer ? '■' : '□'} ${item.label} `;
                    return tab(item === draft, text, item.answer ? 'success' : 'muted');
                });
                tabs.push(tab(!draft, ' ✓ 提交 ', drafts.every(item => item.answer) ? 'success' : 'dim'));
                addLine(tabs.join(theme.fg('dim', '│')));
                addLine();
            }

            let help: string;
            if (!draft) {
                addLine(theme.fg('accent', ' 提交前确认'));
                addLine();
                for (const { label, answer } of drafts) {
                    const value = answer ? formatList(answer.answers) : '尚未回答';
                    addLine(theme.fg(answer ? 'text' : 'warning', `    ${label}：${value}`));
                }
                if (warning) addLine(theme.fg('warning', `    ${warning}`));
                help = ' ←→ 返回问题 • Enter 提交 • Esc 取消';
            } else {
                const { question, cursor, checked, custom } = draft;
                const heading = theme.fg('accent', ` ${review ? draft.label : '？'}`) + theme.fg('text', ` ${question.question}`);
                // Cursor and editor changes invalidate the frame, not the wrapped title.
                if (headingCache?.text !== heading || headingCache.width !== width) {
                    const wrapped = wrapTextWithAnsi(heading, width).map(line => padToWidth(line, width));
                    headingCache = { text: heading, width, lines: wrapped };
                }
                for (const line of headingCache.lines) lines.push(line);
                if (question.multiSelect) addLine(theme.fg('dim', ` 多选模式：已选 ${selectedValues().size} 项`));
                addLine();
                const option = (index: number, label: string) => {
                    const active = index === cursor;
                    const color = active ? 'accent' : index === question.options.length ? 'muted' : 'text';
                    addLine((active ? theme.fg('accent', '> ') : '  ') + theme.fg(color, label));
                };
                question.options.forEach((label, index) => {
                    const mark = checked.has(index) ? '[✓]' : '[ ]';
                    option(index, question.multiSelect ? `${mark} ${label}` : label);
                });
                option(question.options.length, `${question.multiSelect ? '[+] ' : ''}自己输入…${inputMode ? ' ✎' : ''}`);
                if (question.multiSelect) {
                    for (const answer of custom) addLine(`     ${theme.fg('success', '[✓]')} ${theme.fg('text', answer)}`);
                }
                if (inputMode) {
                    addLine();
                    addLine(theme.fg('muted', ' 请输入你的答案：'));
                    // Reserve a safe native width for wide graphemes, then clip tiny terminals.
                    // Only the outer panel supplies borders; the native content keeps its cursor.
                    for (const line of editor.render(Math.max(4, width - 1)).slice(1, -1)) {
                        let content = width > 1 ? ` ${line}` : line;
                        const marker = content.indexOf(CURSOR_MARKER);
                        const cursorColumn = marker < 0 ? -1 : visibleWidth(content.slice(0, marker));
                        if (cursorColumn >= width) content = sliceByColumn(content, cursorColumn - width + 1, width, true) + '\x1b[0m';
                        addLine(content);
                    }
                    help = ' Enter 提交 • Esc 返回选项';
                } else {
                    const selection = question.multiSelect ? ' • 空格勾选' : '';
                    const action = !review && question.multiSelect ? '完成/自定义' : '确认';
                    help = `${review ? ' ←→ 切换 •' : ''} ↑↓ 选择${selection} • Enter ${action} • Esc 取消`;
                }
                if (warning) {
                    if (!review) addLine();
                    addLine(theme.fg('warning', ` ${warning}`));
                }
            }
            addLine();
            addLine(theme.fg('dim', help));
            const rendered = framed ? [
                border('╭', 'topLeft') + border('─'.repeat(width), 'top') + border('╮', 'topRight'),
                ...lines.map(line => left + line + right),
                border('╰', 'bottomLeft') + border('─'.repeat(width), 'bottom') + border('╯', 'bottomRight'),
            ] : lines;
            cache = { width: outerWidth, lines: rendered };
            return rendered;
        };

        return {
            get focused() { return editor.focused; },
            set focused(value: boolean) { editor.focused = value; cache = undefined; },
            render,
            invalidate: () => { cache = headingCache = undefined; editor.invalidate(); },
            handleInput,
        };
    });


/** Native Pi rendering only; RPC clients render the structured tool details. */
export const nativeRenderers: ToolRenderers = {
        renderCall(input, theme) {
            const args = (input && typeof input === 'object' ? input : {}) as Partial<AskQuestionInput> & { questions?: AskQuestionInput[] };
            const title = theme.fg('toolTitle', theme.bold('ask_question '));
            if (Array.isArray(args.questions) && args.questions.length) {
                const labels = args.questions.map((q, i) => q.label || `问题 ${i + 1}`).join('、');
                const count = theme.fg('muted', `问卷（${args.questions.length} 题）`);
                return new Text(title + count + theme.fg('dim', ` ${labels}`), 0, 0);
            }
            const options = Array.isArray(args.options) ? normalizeOptions(args.options) : [];
            const multiSelect = args.multiSelect === true;
            const labels = multiSelect ? options.map(option => `[ ] ${option}`) : options;
            labels.push('自己输入…');
            const question = theme.fg('muted', (multiSelect ? '[多选] ' : '') + (args.question ?? ''));
            return new Text(title + question + '\n' + theme.fg('dim', `  ${labels.join('  ')}`), 0, 0);
        },

        renderResult(result, _options, theme) {
            const questionnaire = result.details as QuestionnaireDetails | undefined;
            if (questionnaire?.questions) {
                if (questionnaire.cancelled) return new Text(theme.fg('warning', '已取消问卷'), 0, 0);
                const lines = questionnaire.questions.map((question, index) => {
                    const label = question.label || `问题 ${index + 1}`;
                    const answer = question.answer;
                    if (answer === null) return theme.fg('warning', `! ${label}：尚未回答`);
                    const value = Array.isArray(answer) ? formatList(answer) : answer;
                    return theme.fg('success', '✓ ') + theme.fg('muted', `${label}：`) + theme.fg('accent', value);
                });
                return new Text(lines.join('\n'), 0, 0);
            }
            const details = result.details as AskQuestionDetails | undefined;
            if (!details) {
                const first = result.content[0];
                return new Text(first?.type === 'text' ? first.text : '', 0, 0);
            }
            if (details.answer === null) {
                return new Text(theme.fg('warning', details.unavailable ? '尚未回答（未提供交互界面）' : '已取消'), 0, 0);
            }
            if (Array.isArray(details.answer)) {
                const lines = details.answer.map((answer) => `${theme.fg('success', '✓ ')}${theme.fg('accent', answer)}`);
                return new Text(lines.join('\n'), 0, 0);
            }
            const custom = details.wasCustom ? theme.fg('muted', '自己输入：') : '';
            return new Text(theme.fg('success', '✓ ') + custom + theme.fg('accent', details.answer), 0, 0);
        },
};
