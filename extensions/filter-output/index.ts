import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { notifyFrontendEvent } from './frontend.ts';

// A missing footer rules out all later headers of the same type. Don't
// rescan the rest of the block for every unmatched BEGIN line.
function redactPrivateKeys(text: string) {
    // A malformed header can share its trailing dashes with the next one.
    const header = /-----BEGIN (RSA |EC |OPENSSH |)PRIVATE KEY(?=-----)/g;
    const missing = new Set<string>();
    let output = '';
    let start = 0;
    for (let match; (match = header.exec(text));) {
        const footer = `-----END ${match[1]}PRIVATE KEY-----`;
        if (missing.has(footer)) continue;
        const end = text.indexOf(footer, header.lastIndex + 5);
        if (end === -1) {
            missing.add(footer);
            continue;
        }
        output += text.slice(start, match.index) + '[PRIVATE_KEY_REDACTED]';
        start = end + footer.length;
        header.lastIndex = start;
    }
    return start ? output + text.slice(start) : text;
}

/**
 * Filter or transform tool results before the LLM sees them.
 * Redacts sensitive data like API keys, tokens, passwords, etc.
 */
export default (pi: ExtensionAPI) => {
    const web3Mask = '[WEB3_PRIVATE_KEY_REDACTED]';
    const jsonField = /("(api[_-]?key|secret|token|password|passwd|pwd)"\s*:\s*")((?:[^"\\\r\n]|\\.){8,})"/gi;
    // A hyphen-delimited segment can already be a token or Web3 marker.
    // Include it so neither end of the project key is left visible.
    const projectKey = /\bsk-(?:proj|svcacct)-((?:[\w-]|\[[A-Z0-9_]+_REDACTED\])+)/g;
    const sensitivePatterns = [
        { pattern: /\bsk-[a-zA-Z0-9]{20,}\b/g, replacement: '[OPENAI_KEY_REDACTED]' },
        { pattern: /\bsk-ant-[\w-]{20,}\b/g, replacement: '[ANTHROPIC_KEY_REDACTED]' },
        { pattern: /\bsk-or-v1-[\w-]{20,}\b/g, replacement: '[OPENROUTER_KEY_REDACTED]' },
        { pattern: /\bAIza[\w-]{30,}\b/g, replacement: '[GOOGLE_KEY_REDACTED]' },
        { pattern: /\bcf(?:k|ut|at)_[\w-]{41,}\b/g, replacement: '[CLOUDFLARE_TOKEN_REDACTED]' },
        {
            pattern: /\b((?:CLOUDFLARE|CF)_API_TOKEN)\s*=\s*['"]?[\w-]{40,}['"]?/gi,
            replacement: '$1=[CLOUDFLARE_TOKEN_REDACTED]',
        },
        {
            pattern: /\b((?:CLOUDFLARE|CF)_API_KEY)\s*=\s*['"]?[a-f0-9]{37,45}['"]?/gi,
            replacement: '$1=[CLOUDFLARE_KEY_REDACTED]',
        },
        { pattern: /\bnpm_[a-zA-Z0-9]{20,}\b/g, replacement: '[NPM_TOKEN_REDACTED]' },
        { pattern: /\bglpat-[\w-]{20,}\b/g, replacement: '[GITLAB_TOKEN_REDACTED]' },
        { pattern: /\bgh[pousr]_[a-zA-Z0-9]{36,}\b/g, replacement: '[GITHUB_TOKEN_REDACTED]' },
        { pattern: /\bxox[baprs]-[a-zA-Z0-9-]{10,}\b/g, replacement: '[SLACK_TOKEN_REDACTED]' },
        { pattern: /\bAKIA[A-Z0-9]{16}\b/g, replacement: '[AWS_KEY_REDACTED]' },
        // Tool-derived 32-byte hex values are treated conservatively, including
        // public hashes/bytes32: their shape cannot distinguish them from keys.
        // This hook never processes user messages.
        { pattern: /\b(?:0x)?[a-f0-9]{64}\b/gi, replacement: web3Mask },
        {
            pattern: /\b(api[_-]?key)\s*[=:]\s*['"]?[\w-]{20,}['"]?/gi,
            replacement: '$1=[REDACTED]',
        },
        {
            pattern: /\b(secret|token|password|passwd|pwd)\s*[=:]\s*['"]?[^\s'"]{8,}['"]?/gi,
            replacement: '$1=[REDACTED]',
        },
        { pattern: /\bbearer\s+[\w.-]{20,}\b/gi, replacement: 'Bearer [REDACTED]' },
        // Later eyJ starts in the same segment share its suffix. Consume the
        // segment even on failure so neither candidate nor replace retries them.
        {
            pattern: /\beyJ[\w-]{10,}(?:\.[\w-]{10,}\.[\w-]{10,}\b)?/g,
            transform: (value: string) => value.includes('.') ? '[JWT_REDACTED]' : value,
        },
        // Stay inside one authority: in particular, a failed match cannot
        // scan through the next :// prefix looking for a distant @.
        {
            pattern: /((?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis):\/\/[^:/?#"\s]+:)[^/?#@"\s]+@/gi,
            replacement: '$1[REDACTED]@',
        },
        // Mask new token prefixes after whole assignments and JWTs so an
        // embedded token cannot interrupt redaction of the enclosing value.
        { pattern: /\bgithub_pat_\w{36,}/g, replacement: '[GITHUB_TOKEN_REDACTED]' },
    ];
    const candidate = new RegExp([
        '-----BEGIN ', jsonField.source, projectKey.source, ...sensitivePatterns.map(({ pattern }) => pattern.source),
    ].join('|'), 'i');
    const sensitiveFiles = [
        /(^|\/)\.env(?:\.(?!example$)[^/]+)?$/,
        /(^|\/)\.dev\.vars(?:\.[^/]+)?$/,
        /(^|\/)secrets?\.(json|ya?ml|toml)$/i,
        /(^|\/)credentials/i,
    ];

    pi.on('tool_result', async (event, ctx) => {
        if (!event.isError && event.toolName === 'read' && typeof event.input.path === 'string') {
            const filePath = event.input.path;
            const path = filePath.replaceAll('\\', '/');
            if (sensitiveFiles.some(pattern => pattern.test(path))) {
                notifyFrontendEvent(pi, ctx, { name: 'filter.redacted', data: { path: filePath } });
                return {
                    content: [{ type: 'text', text: `[Contents of ${filePath} redacted for security]` }],
                };
            }
        }

        let content: typeof event.content | undefined;
        for (let index = 0; index < event.content.length; index++) {
            const item = event.content[index];
            if (item?.type !== 'text' || !candidate.test(item.text)) continue;
            let text = item.text.includes('-----BEGIN ') ? redactPrivateKeys(item.text) : item.text;
            // Mask the complete string before other rules can split it or
            // consume its closing quote. Keep the specific 32-byte hex mask.
            text = text.replace(jsonField, (field, prefix, key, value) => {
                if (value.length < 20 && /^api/i.test(key)) return field;
                if (value === web3Mask || /^(?:0x)?[a-f0-9]{64}$/i.test(value)) return field;
                return `${prefix}[REDACTED]"`;
            });
            for (const { pattern, replacement, transform } of sensitivePatterns) {
                text = transform ? text.replace(pattern, transform) : text.replace(pattern, replacement);
            }
            text = text.replace(projectKey, (key, body) => body.length >= 20 ? '[OPENAI_KEY_REDACTED]' : key);
            if (text === item.text) continue;
            content ??= event.content.slice();
            content[index] = { ...item, text };
        }
        if (content) return { content };
    });
};
