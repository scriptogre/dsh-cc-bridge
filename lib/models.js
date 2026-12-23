import { ReasoningEffortId } from '@deepseek-ai/dsh-llm';
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const BASE_WINDOW = 200_000;
const LONG_CONTEXT_WINDOW = 1_000_000;
const CLAUDE_ID = /^claude-(?:fable|opus|sonnet|haiku)-/;
const MODERN_TRAITS = { contextWindow: BASE_WINDOW, longContext: 'default', resolution: 'high' };
const OTHER_TRAITS = { contextWindow: BASE_WINDOW, longContext: 'none', resolution: 'standard' };
const SPECIAL_TRAITS = {
    'claude-opus-4-6': { longContext: 'opt-in', resolution: 'standard' },
    'claude-sonnet-4-6': { longContext: 'opt-in', resolution: 'standard' },
    'claude-haiku-4-5': { longContext: 'none', resolution: 'standard' },
};
const DEFAULT_EFFORTS = {
    'claude-fable-5-2': 'medium',
    'claude-opus-5-6': 'medium',
    'claude-sonnet-5-6': 'medium',
    'claude-opus-5-5': 'medium',
    'claude-sonnet-5-5': 'medium',
    'claude-haiku-5-5': 'medium',
    'claude-opus-5': 'high',
    'claude-sonnet-5': 'high',
    'claude-fable-5': 'high',
    'claude-opus-4-8': 'high',
    'claude-opus-4-7': 'xhigh',
};
const baseId = (model) => model.replace(/-\d{8}$/, '');
const traitsFor = (model) => {
    const id = baseId(model);
    const base = CLAUDE_ID.test(id) ? MODERN_TRAITS : OTHER_TRAITS;
    return { ...base, ...SPECIAL_TRAITS[id] };
};
const isEffort = (value) => EFFORTS.includes(value);
const defaultEffortFor = (model, efforts) => {
    if (efforts.length === 0)
        return undefined;
    const preferred = DEFAULT_EFFORTS[baseId(model)] ?? 'high';
    if (efforts.includes(preferred))
        return preferred;
    if (efforts.includes('medium'))
        return 'medium';
    return efforts[efforts.length - 1];
};
export const modelFromInfo = (info) => {
    if (info.value === 'default')
        return undefined;
    const id = info.resolvedModel ?? info.value;
    if (id === 'default')
        return undefined;
    const name = info.displayName.startsWith('Claude ') ? info.displayName : `Claude ${info.displayName}`;
    const efforts = info.supportsEffort === false
        ? []
        : (info.supportedEffortLevels ?? []).filter(isEffort);
    const traits = traitsFor(id);
    const defaultEffort = defaultEffortFor(id, efforts);
    if (defaultEffort === undefined) {
        return { id, name, ...traits, efforts: [] };
    }
    return { id, name, ...traits, efforts, defaultEffort };
};
export const catalogueFromModels = (infos) => {
    const seen = new Set();
    const models = [];
    for (const info of infos) {
        const model = modelFromInfo(info);
        if (model === undefined || seen.has(model.id))
            continue;
        seen.add(model.id);
        models.push(model);
    }
    return models;
};
export function cliModelId(model, longContext) {
    const mode = traitsFor(model).longContext;
    const long = mode === 'default' || (mode === 'opt-in' && longContext);
    return long ? `${model}[1m]` : model;
}
export function contextWindowFor(model, longContext) {
    const traits = traitsFor(model);
    const long = traits.longContext === 'default' || (traits.longContext === 'opt-in' && longContext);
    return long ? LONG_CONTEXT_WINDOW : traits.contextWindow;
}
export function reasoningFor(model) {
    if (model === undefined || model.defaultEffort === undefined)
        return undefined;
    return {
        efforts: model.efforts.map(effort => ({ id: ReasoningEffortId(effort), name: effort })),
        defaultEffort: ReasoningEffortId(model.defaultEffort),
    };
}
export function offeredEffort(model, requested) {
    const efforts = model?.efforts ?? [];
    return efforts.includes(requested) ? requested : undefined;
}
const IMAGE_TIERS = {
    high: { longEdge: 2000, visualTokens: 4784 },
    standard: { longEdge: 1568, visualTokens: 1568 },
};
export function imageTierFor(model) {
    return IMAGE_TIERS[traitsFor(model).resolution];
}
export function inputModalitiesFor(model) {
    return model === undefined ? undefined : ['text', 'image'];
}
//# sourceMappingURL=models.js.map