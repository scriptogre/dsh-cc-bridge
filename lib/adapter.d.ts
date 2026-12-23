import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import type { GenerateOptions, LlmImageRequestPricing, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm';
import type { BridgeConfig } from './config.ts';
import type { ImageAttachments, ImageRef, ImageTarget } from './images.ts';
type OptionsWithAnyPurpose = Omit<GenerateOptions, 'purpose'> & {
    readonly purpose?: string;
};
export declare class ClaudeBridgeAdapter extends LlmAdapter {
    private readonly sessions;
    private readonly records;
    private catalogue;
    private models;
    private hold;
    private readonly config;
    private readonly log;
    private readonly attachments;
    constructor(config: BridgeConfig, log?: (line: string) => void, attachments?: () => ImageAttachments | undefined);
    dispose(): Promise<void>;
    providerInfo(provider: string): LlmProviderInfo;
    private loadModels;
    private fetchModels;
    listModels(provider: string): Promise<readonly LlmModelInfo[]>;
    resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo>;
    imageRequestPricing(_provider: string, model: string): LlmImageRequestPricing;
    imageRequestTarget(_provider: string, model: string, image: ImageRef): ImageTarget;
    prepareCall(provider: string, model: string, _signal?: AbortSignal): Promise<{
        model: LlmResolvedModelInfo;
        stream: (options: OptionsWithAnyPurpose) => AsyncIterable<StreamChunk>;
    }>;
    stream(options: OptionsWithAnyPurpose): AsyncIterable<StreamChunk>;
    private readImages;
    private serve;
    private send;
    private begin;
    private recordFor;
    private noteMessage;
    private forget;
    private closeTakeChecks;
    private consume;
    private holdUntil;
}
export {};
//# sourceMappingURL=adapter.d.ts.map