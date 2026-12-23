import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { LlmModelReasoningInfo, ModelModality } from '@deepseek-ai/dsh-llm'

type LongContext = 'default' | 'opt-in' | 'none'

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

export type Effort = (typeof EFFORTS)[number]

type Resolution = 'high' | 'standard'

export type Model = {
  id: string
  name: string
  contextWindow: number
  longContext: LongContext
  resolution: Resolution
} & (
  | { efforts: readonly []; defaultEffort?: undefined }
  | { efforts: readonly Effort[]; defaultEffort: Effort }
)

type Traits = {
  contextWindow: number
  longContext: LongContext
  resolution: Resolution
}

const BASE_WINDOW = 200_000
const LONG_CONTEXT_WINDOW = 1_000_000
const CLAUDE_ID = /^claude-(?:fable|opus|sonnet|haiku)-/

const MODERN_TRAITS: Traits = { contextWindow: BASE_WINDOW, longContext: 'default', resolution: 'high' }
const OTHER_TRAITS: Traits = { contextWindow: BASE_WINDOW, longContext: 'none', resolution: 'standard' }

const SPECIAL_TRAITS: Readonly<Record<string, Partial<Traits>>> = {
  'claude-opus-4-6': { longContext: 'opt-in', resolution: 'standard' },
  'claude-sonnet-4-6': { longContext: 'opt-in', resolution: 'standard' },
  'claude-haiku-4-5': { longContext: 'none', resolution: 'standard' },
}

const DEFAULT_EFFORTS: Readonly<Record<string, Effort>> = {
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
}

const baseId = (model: string): string => model.replace(/-\d{8}$/, '')

const traitsFor = (model: string): Traits => {
  const id = baseId(model)
  const base = CLAUDE_ID.test(id) ? MODERN_TRAITS : OTHER_TRAITS
  return { ...base, ...SPECIAL_TRAITS[id] }
}

const isEffort = (value: string): value is Effort => (EFFORTS as readonly string[]).includes(value)

const defaultEffortFor = (model: string, efforts: readonly Effort[]): Effort | undefined => {
  if (efforts.length === 0) return undefined
  const preferred = DEFAULT_EFFORTS[baseId(model)] ?? 'high'
  if (efforts.includes(preferred)) return preferred
  if (efforts.includes('medium')) return 'medium'
  return efforts[efforts.length - 1]
}

export const modelFromInfo = (info: ModelInfo): Model | undefined => {
  if (info.value === 'default') return undefined
  const id = info.resolvedModel ?? info.value
  if (id === 'default') return undefined
  const name = info.displayName.startsWith('Claude ') ? info.displayName : `Claude ${info.displayName}`
  const efforts = info.supportsEffort === false
    ? []
    : (info.supportedEffortLevels ?? []).filter(isEffort)
  const traits = traitsFor(id)
  const defaultEffort = defaultEffortFor(id, efforts)
  if (defaultEffort === undefined) {
    return { id, name, ...traits, efforts: [] }
  }
  return { id, name, ...traits, efforts, defaultEffort }
}

export const catalogueFromModels = (infos: readonly ModelInfo[]): readonly Model[] => {
  const seen = new Set<string>()
  const models: Model[] = []
  for (const info of infos) {
    const model = modelFromInfo(info)
    if (model === undefined || seen.has(model.id)) continue
    seen.add(model.id)
    models.push(model)
  }
  return models
}

export function cliModelId(model: string, longContext: boolean): string {
  const mode = traitsFor(model).longContext
  const long = mode === 'default' || (mode === 'opt-in' && longContext)
  return long ? `${model}[1m]` : model
}

export function contextWindowFor(model: string, longContext: boolean): number {
  const traits = traitsFor(model)
  const long = traits.longContext === 'default' || (traits.longContext === 'opt-in' && longContext)
  return long ? LONG_CONTEXT_WINDOW : traits.contextWindow
}

export function reasoningFor(model: Model | undefined): LlmModelReasoningInfo | undefined {
  if (model === undefined || model.defaultEffort === undefined) return undefined
  return {
    efforts: model.efforts.map(effort => ({ id: ReasoningEffortId(effort), name: effort })),
    defaultEffort: ReasoningEffortId(model.defaultEffort),
  }
}

export function offeredEffort(model: Model | undefined, requested: string): string | undefined {
  const efforts: readonly Effort[] = model?.efforts ?? []
  return efforts.includes(requested as Effort) ? requested : undefined
}

const IMAGE_TIERS = {
  high: { longEdge: 2000, visualTokens: 4784 },
  standard: { longEdge: 1568, visualTokens: 1568 },
} as const satisfies Record<Resolution, { longEdge: number; visualTokens: number }>

export function imageTierFor(model: string): { readonly longEdge: number; readonly visualTokens: number } {
  return IMAGE_TIERS[traitsFor(model).resolution]
}

export function inputModalitiesFor(model: Model | undefined): readonly ModelModality[] | undefined {
  return model === undefined ? undefined : ['text', 'image']
}
