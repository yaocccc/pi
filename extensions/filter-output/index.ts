import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { notifyFrontendEvent } from './frontend.ts';

/**
 * Filter or transform tool results before the LLM sees them.
 * Redacts sensitive data like API keys, tokens, passwords, etc.
 */
export default (pi: ExtensionAPI) => {
    const sensitivePatterns = [
        { pattern: /\b(sk-[a-zA-Z0-9]{20,})\b/g, replacement: '[OPENAI_KEY_REDACTED]' },
        { pattern: /\b(sk-ant-[a-zA-Z0-9_-]{20,})\b/g, replacement: '[ANTHROPIC_KEY_REDACTED]' },
        { pattern: /\b(sk-or-v1-[a-zA-Z0-9_-]{20,})\b/g, replacement: '[OPENROUTER_KEY_REDACTED]' },
        { pattern: /\b(AIza[a-zA-Z0-9_-]{30,})\b/g, replacement: '[GOOGLE_KEY_REDACTED]' },
        {
            pattern: /\b(cf(?:k|ut|at)_[a-zA-Z0-9_-]{41,})\b/g,
            replacement: '[CLOUDFLARE_TOKEN_REDACTED]',
        },
        {
            pattern: /\b(CLOUDFLARE_API_TOKEN|CF_API_TOKEN)\s*=\s*['"]?[a-zA-Z0-9_-]{40,}['"]?/gi,
            replacement: '$1=[CLOUDFLARE_TOKEN_REDACTED]',
        },
        {
            pattern: /\b(CLOUDFLARE_API_KEY|CF_API_KEY)\s*=\s*['"]?[a-f0-9]{37,45}['"]?/gi,
            replacement: '$1=[CLOUDFLARE_KEY_REDACTED]',
        },
        { pattern: /\b(npm_[a-zA-Z0-9]{20,})\b/g, replacement: '[NPM_TOKEN_REDACTED]' },
        { pattern: /\b(glpat-[a-zA-Z0-9_-]{20,})\b/g, replacement: '[GITLAB_TOKEN_REDACTED]' },
        { pattern: /\b(gh[pousr]_[a-zA-Z0-9]{36,})\b/g, replacement: '[GITHUB_TOKEN_REDACTED]' },
        { pattern: /\b(xox[baprs]-[a-zA-Z0-9-]{10,})\b/g, replacement: '[SLACK_TOKEN_REDACTED]' },
        { pattern: /\b(AKIA[A-Z0-9]{16})\b/g, replacement: '[AWS_KEY_REDACTED]' },
        // Tool-derived 32-byte hex values are treated conservatively, including
        // public hashes/bytes32: their shape cannot distinguish them from keys.
        // This hook never processes user messages.
        { pattern: /\b(?:0x)?[a-f0-9]{64}\b/gi, replacement: '[WEB3_PRIVATE_KEY_REDACTED]' },
        {
            pattern: /\b(api[_-]?key|apikey)\s*[=:]\s*['"]?([a-zA-Z0-9_-]{20,})['"]?/gi,
            replacement: '$1=[REDACTED]',
        },
        {
            pattern: /\b(secret|token|password|passwd|pwd)\s*[=:]\s*['"]?([^\s'"]{8,})['"]?/gi,
            replacement: '$1=[REDACTED]',
        },
        { pattern: /\b(bearer)\s+([a-zA-Z0-9._-]{20,})\b/gi, replacement: 'Bearer [REDACTED]' },
        {
            pattern: /\beyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\b/g,
            replacement: '[JWT_REDACTED]',
        },
        { pattern: /(mongodb(\+srv)?:\/\/[^:]+:)[^@]+(@)/gi, replacement: '$1[REDACTED]$3' },
        { pattern: /(postgres(ql)?:\/\/[^:]+:)[^@]+(@)/gi, replacement: '$1[REDACTED]$3' },
        { pattern: /(mysql:\/\/[^:]+:)[^@]+(@)/gi, replacement: '$1[REDACTED]$2' },
        { pattern: /(redis:\/\/[^:]+:)[^@]+(@)/gi, replacement: '$1[REDACTED]$2' },
    ];
    const pem = {
        pattern: /-----BEGIN (RSA |EC |OPENSSH |)PRIVATE KEY-----[\s\S]*?-----END \1PRIVATE KEY-----/g,
        replacement: '[PRIVATE_KEY_REDACTED]',
    };

    // Case-insensitive preflight may overmatch; only the original ordered rules redact.
    // PEM uses the sole backreference: first in the alternation, last in redaction.
    const candidate = new RegExp([pem, ...sensitivePatterns].map(({ pattern }) => pattern.source).join('|'), 'i');
    sensitivePatterns.push(pem);

    const sensitiveFiles = [
        /(^|\/)\.env$/,
        /(^|\/)\.env\.(?!example$)[^/]+$/,
        /(^|\/)\.dev\.vars($|\.[^/]+$)/,
        /(^|\/)secrets?\.(json|ya?ml|toml)$/i,
        /(^|\/)credentials/i,
    ];

    pi.on('tool_result', async (event, ctx) => {
        if (!event.isError && event.toolName === 'read' && typeof event.input.path === 'string') {
            const filePath = event.input.path;
            for (const pattern of sensitiveFiles) {
                if (pattern.test(filePath)) {
                    notifyFrontendEvent(pi, ctx, { name: 'filter.redacted', data: { path: filePath } });
                    return {
                        content: [{ type: 'text', text: `[Contents of ${filePath} redacted for security]` }],
                    };
                }
            }
        }

        let content: typeof event.content | undefined;
        for (let index = 0; index < event.content.length; index++) {
            const item = event.content[index];
            if (item?.type !== 'text' || !candidate.test(item.text)) continue;
            let text = item.text;
            for (const { pattern, replacement } of sensitivePatterns) {
                text = text.replace(pattern, replacement);
            }
            if (text === item.text) continue;
            content ??= event.content.slice();
            content[index] = { ...item, text };
        }
        if (content) return { content };
    });
};
