import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentDir, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { registerCapability } from './capabilities.ts';
import { CODEX_FAST_CAPABILITY, CODEX_FAST_CHANGED, InvalidFastLevelError, type CodexFastService, type FastLevel } from './api.ts';

const levels: readonly FastLevel[] = Object.freeze(['normal', 'fast', 'ultrafast']);

const configPath = join(getAgentDir(), 'codex-fast.json');

function loadLevel(): FastLevel {
    try {
        const config = JSON.parse(readFileSync(configPath, 'utf8'));
        if (!config || typeof config !== 'object' || Array.isArray(config)) return 'normal';
        if (Object.hasOwn(config, 'level')) return levels.includes(config.level) ? config.level : 'normal';
        return config.ultrafast === true ? 'ultrafast' : config.fast === true ? 'fast' : 'normal';
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`读取 Fast 配置失败: ${error}`);
        return 'normal';
    }
}

function checkedLevel(value: unknown): FastLevel {
    const level = levels.find(item => item === value);
    if (!level) throw new InvalidFastLevelError(value);
    return level;
}

export default function (pi: ExtensionAPI) {
    // The shared file supplies startup defaults; live settings belong to this instance.
    let level = loadLevel();
    const getConfig = () => ({ level });
    const service: CodexFastService = {
        levels,
        getConfig,
        applyLevel(value) {
            level = checkedLevel(value);
            return getConfig();
        },
        setLevel(value) {
            const next = checkedLevel(value);
            const tempPath = `${configPath}.${process.pid}.tmp`;
            writeFileSync(tempPath, `${JSON.stringify({ level: next }, null, 2)}\n`, { mode: 0o600 });
            renameSync(tempPath, configPath);
            level = next;
            // Observers cannot turn a successful commit into a reported failure.
            try { pi.events.emit(CODEX_FAST_CHANGED, Object.freeze(getConfig())); } catch {}
            return getConfig();
        },
    };
    registerCapability(pi, CODEX_FAST_CAPABILITY, service);

    pi.on('before_provider_request', (event, ctx) => {
        if (level === 'normal') return;
        const model = ctx.model;
        if (
            model?.provider !== 'openai-codex' ||
            model.api !== 'openai-codex-responses' ||
            !event.payload ||
            typeof event.payload !== 'object' ||
            Array.isArray(event.payload)
        ) {
            return;
        }

        return {
            ...event.payload,
            service_tier: level === 'ultrafast' && model.id?.endsWith('astra') ? 'ultrafast' : 'priority',
        };
    });
}
