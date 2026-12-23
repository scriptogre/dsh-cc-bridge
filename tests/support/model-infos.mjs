const ALL = ['low', 'medium', 'high', 'xhigh', 'max']
const WITHOUT_XHIGH = ['low', 'medium', 'high', 'max']
const row = (value, resolvedModel, displayName, extra = {}) => ({
  value, resolvedModel, displayName, description: displayName, supportsEffort: true, supportedEffortLevels: ALL, ...extra,
})

export const MODEL_INFOS = [
  row('default', 'claude-opus-5-5', 'Default (recommended)'),
  row('opus', 'claude-opus-5-6', 'Opus 5.6'),
  row('claude-opus-5-5', 'claude-opus-5-5', 'Opus 5.5'),
  row('sonnet', 'claude-sonnet-5-6', 'Sonnet 5.6'),
  row('claude-sonnet-5-5', 'claude-sonnet-5-5', 'Sonnet 5.5'),
  row('fable', 'claude-fable-5-2', 'Fable 5.2'),
  row('haiku', 'claude-haiku-5-5', 'Haiku 5.5'),
  row('claude-fable-5-1', 'claude-fable-5-1', 'Fable 5.1'),
  { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', description: 'Fastest for quick answers' },
  row('claude-sonnet-5', 'claude-sonnet-5', 'Sonnet 5'),
  row('claude-opus-5', 'claude-opus-5', 'Opus 5'),
  row('claude-fable-5', 'claude-fable-5', 'Fable 5'),
  row('claude-opus-4-8', 'claude-opus-4-8', 'Opus 4.8'),
  row('claude-opus-4-7', 'claude-opus-4-7', 'Opus 4.7'),
  row('claude-opus-4-6', 'claude-opus-4-6', 'Opus 4.6', { supportedEffortLevels: WITHOUT_XHIGH }),
]
