import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk';
import type { LlmModelReasoningInfo, ModelModality } from '@deepseek-ai/dsh-llm';
type LongContext = 'default' | 'opt-in' | 'none';
declare const EFFORTS: readonly ["low", "medium", "high", "xhigh", "max"];
export type Effort = (typeof EFFORTS)[number];
type Resolution = 'high' | 'standard';
export type Model = {
    id: string;
    name: string;
    contextWindow: number;
    longContext: LongContext;
    resolution: Resolution;
} & ({
    efforts: readonly [];
    defaultEffort?: undefined;
} | {
    efforts: readonly Effort[];
    defaultEffort: Effort;
});
export declare const modelFromInfo: (info: ModelInfo) => Model | undefined;
export declare const catalogueFromModels: (infos: readonly ModelInfo[]) => readonly Model[];
export declare function cliModelId(model: string, longContext: boolean): string;
export declare function contextWindowFor(model: string, longContext: boolean): number;
export declare function reasoningFor(model: Model | undefined): LlmModelReasoningInfo | undefined;
export declare function offeredEffort(model: Model | undefined, requested: string): string | undefined;
export declare function imageTierFor(model: string): {
    readonly longEdge: number;
    readonly visualTokens: number;
};
export declare function inputModalitiesFor(model: Model | undefined): readonly ModelModality[] | undefined;
export {};
//# sourceMappingURL=models.d.ts.map