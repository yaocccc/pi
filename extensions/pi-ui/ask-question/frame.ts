// Bundled support from pi-ui/shared/frame.ts; update via npm run sync:portable.
// Self-contained at runtime: consumers do not need the source template.
// Pure border colors shared by active extensions; no legacy UI hooks.
const fg = (rgb: number) => `\x1b[38;2;${rgb >> 16};${(rgb >> 8) & 255};${rgb & 255}m`;
const tool = fg(0x71899f);
const frameAnsi = {
    user: {
        topLeft: fg(0x68d3ae), top: fg(0x6ed8b4), topRight: fg(0x79dcbc), right: fg(0x87dec3),
        bottomRight: fg(0x7bd4b8), bottom: fg(0x6ccdaf), bottomLeft: fg(0x5fc6a5), left: fg(0x62ccaa),
    },
    assistant: {
        topLeft: fg(0x78b5ef), top: fg(0x80bff5), topRight: fg(0x8ac7f6), right: fg(0x91c8ef),
        bottomRight: fg(0x85bbe8), bottom: fg(0x77afe0), bottomLeft: fg(0x6ea6dc), left: fg(0x71afe6),
    },
    tool: {
        topLeft: tool, top: tool, topRight: tool, right: tool,
        bottomRight: tool, bottom: tool, bottomLeft: tool, left: tool,
    },
    input: {
        topLeft: fg(0xb6a0e8), top: fg(0xbca8ee), topRight: fg(0xc4b0f2), right: fg(0xc8b5ef),
        bottomRight: fg(0xbda9e7), bottom: fg(0xb19ddd), bottomLeft: fg(0xa892d8), left: fg(0xad97df),
    },
};
export type FrameKind = keyof typeof frameAnsi;
export type FrameEdge = keyof typeof frameAnsi.assistant;

export const frameBorder = (text: string, edge: FrameEdge, kind: FrameKind = 'assistant'): string => frameAnsi[kind][edge] + text + '\x1b[39m';
