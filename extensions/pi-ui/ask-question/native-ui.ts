import type { ExtensionContext, ToolRenderers } from '@earendil-works/pi-coding-agent';
import { CURSOR_MARKER, Editor, Key, matchesKey, sliceByColumn, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { frameBorder } from './frame.ts';
import { customQuestion } from './dialog.ts';
import { normalizeOptions, formatList, type AskQuestionInput, type AskQuestionDetails, type QuestionnaireDetails, type QuestionnaireAnswer } from '../../ask-question/model.ts';

const border = (text: string, edge: Parameters<typeof frameBorder>[1]) => frameBorder(text, edge, 'input');
const left = border('│', 'left');
const right = border('│', 'right');

// Both entry forms share selection, custom input and rendering. Only questionnaires
// expose navigation and require a final review; a single question submits immediately.
export const showQuestions = (questions: AskQuestionInput[], review: boolean, ctx: ExtensionContext, signal?: AbortSignal) =>
    customQuestion<{ answers: Array<QuestionnaireAnswer | undefined>; cancelled: boolean }>(ctx, signal, (tui, theme, _keybindings, done) => {
        let currentTab = 0;
        let inputMode = false;
        let warning: string | undefined;
        let cache: { width: number; lines: string[] } | undefined;
        let headingCache: { tab: number; width: number; lines: string[] } | undefined;
        const drafts = questions.map((question, index) => ({
            ...question,
            label: review ? question.label || `问题 ${index + 1}` : '？',
            cursor: 0,
            checked: new Set<number>(),
            custom: new Set<string>(),
            selected: new Set<string>(),
            answer: undefined as QuestionnaireAnswer | undefined,
        }));

        const editor = new Editor(tui, {
            borderColor: text => text,
            selectList: {
                selectedPrefix: (s) => theme.fg('accent', s),
                selectedText: (s) => theme.fg('accent', s),
                description: (s) => theme.fg('muted', s),
                scrollInfo: (s) => theme.fg('dim', s),
                noMatch: (s) => theme.fg('warning', s),
            },
        });

        const refresh = (message?: string) => {
            warning = message;
            cache = undefined;
            tui.requestRender();
        };
        const finish = (cancelled: boolean) => done({ answers: drafts.map(draft => draft.answer), cancelled });
        const switchTab = (direction: number) => {
            const count = drafts.length + 1; // The final tab reviews all drafts.
            currentTab = (currentTab + direction + count) % count;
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
        // Only edits change the ordered union used for both the count and submission.
        const updateSelection = (draft: typeof drafts[number]) => {
            draft.answer = undefined;
            const fixed = draft.options.filter((_, i) => draft.checked.has(i));
            draft.selected = fixed.length ? new Set([...fixed, ...draft.custom]) : draft.custom;
        };

        const leaveInput = (value = '') => {
            inputMode = false;
            editor.setText('');
            const answer = value.trim();
            if (!answer) return refresh();
            const draft = drafts[currentTab];
            if (!draft.multiSelect) return save([answer], [answer]);
            draft.custom.add(answer);
            updateSelection(draft);
            refresh();
        };
        editor.onSubmit = leaveInput;

        const handleInput = (data: string) => {
            if (inputMode) {
                if (matchesKey(data, Key.escape)) return leaveInput();
                editor.handleInput(data);
                if (inputMode) refresh();
                return;
            }
            if (matchesKey(data, Key.escape)) return finish(true);
            if (review && (matchesKey(data, Key.left) || matchesKey(data, Key.shift('tab')))) return switchTab(-1);
            if (review && (matchesKey(data, Key.right) || matchesKey(data, Key.tab))) return switchTab(1);
            const draft = drafts[currentTab];
            if (!draft) {
                if (!matchesKey(data, Key.enter)) return;
                const missing = drafts.filter(item => !item.answer).map(item => item.label);
                if (!missing.length) return finish(false);
                return refresh(`尚未回答：${missing.join('、')}`);
            }

            const { options, multiSelect, cursor, checked, selected, custom } = draft;
            const move = matchesKey(data, Key.up) ? -1 : matchesKey(data, Key.down) ? 1 : 0;
            if (move) {
                draft.cursor = Math.max(0, Math.min(options.length, cursor + move));
                return refresh();
            }

            const space = matchesKey(data, Key.space);
            if (!space && !matchesKey(data, Key.enter)) return;
            if (cursor === options.length) {
                inputMode = true;
                editor.setText('');
            } else if (!multiSelect) {
                return save([options[cursor]!]);
            } else if (space) {
                if (!checked.delete(cursor)) checked.add(cursor);
                updateSelection(draft);
            } else {
                if (selected.size) return save([...selected], [...custom]);
                return refresh('请至少勾选一项，或选择“自己输入…”。');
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
            const panelLine = (text: string) => {
                const clipped = truncateToWidth(text, width, '');
                const padded = clipped + ' '.repeat(Math.max(0, width - visibleWidth(clipped)));
                return framed ? left + padded + right : padded;
            };
            const addLine = (text = '') => lines.push(panelLine(text));
            if (framed) lines.push(border('╭', 'topLeft') + border('─'.repeat(width), 'top') + border('╮', 'topRight'));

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
                help = ' ←→ 返回问题 • Enter 提交 • Esc 取消';
            } else {
                const { question, options, multiSelect, cursor, checked, custom } = draft;
                // Cursor and editor changes invalidate the frame, not the wrapped title.
                if (headingCache?.tab !== currentTab || headingCache.width !== outerWidth) {
                    const heading = theme.fg('accent', ` ${draft.label}`) + theme.fg('text', ` ${question}`);
                    const wrapped = wrapTextWithAnsi(heading, width).map(panelLine);
                    headingCache = { tab: currentTab, width: outerWidth, lines: wrapped };
                }
                for (const line of headingCache.lines) lines.push(line);
                if (multiSelect) addLine(theme.fg('dim', ` 多选模式：已选 ${draft.selected.size} 项`));
                addLine();
                const option = (index: number, label: string) => {
                    const active = index === cursor;
                    const color = active ? 'accent' : index === options.length ? 'muted' : 'text';
                    addLine((active ? theme.fg('accent', '> ') : '  ') + theme.fg(color, label));
                };
                options.forEach((label, index) => {
                    const mark = checked.has(index) ? '[✓]' : '[ ]';
                    option(index, multiSelect ? `${mark} ${label}` : label);
                });
                option(options.length, `${multiSelect ? '[+] ' : ''}自己输入…${inputMode ? ' ✎' : ''}`);
                for (const answer of custom) addLine(`     ${theme.fg('success', '[✓]')} ${theme.fg('text', answer)}`);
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
                    const selection = multiSelect ? ' • 空格勾选' : '';
                    const action = !review && multiSelect ? '完成/自定义' : '确认';
                    help = `${review ? ' ←→ 切换 •' : ''} ↑↓ 选择${selection} • Enter ${action} • Esc 取消`;
                }
            }
            if (warning) {
                if (!review) addLine();
                addLine(theme.fg('warning', (draft ? ' ' : '    ') + warning));
            }
            addLine();
            addLine(theme.fg('dim', help));
            if (framed) lines.push(border('╰', 'bottomLeft') + border('─'.repeat(width), 'bottom') + border('╯', 'bottomRight'));
            cache = { width: outerWidth, lines };
            return lines;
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
