export const DEFAULT_AIT_ASSISTANT_MODEL = 'gpt-6.1-terra'

export const AIT_THINKING_LABELS = {
  default: 'Model default',
  none: 'Off',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Maximum',
} as const

type AitThinking = keyof typeof AIT_THINKING_LABELS
export type AitReasoningEffort = Exclude<AitThinking, 'default'>

export type AitAssistantModel = {
  id: string
  label: string
  efforts: readonly AitReasoningEffort[]
}

export type AitAssistantOptions = {
  model: string | null
  thinking: AitThinking
}

const reasoningEfforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const catalog: ReadonlyMap<string, Omit<AitAssistantModel, 'id'>> = new Map([
  ['gpt-6.1-terra', { label: 'GPT-6.1 Terra', efforts: ['none', ...reasoningEfforts] }],
  ['gpt-6.2-sol', { label: 'GPT-6.2 Sol', efforts: reasoningEfforts }],
])

export const describeAitAssistantModel = (id: string): AitAssistantModel => ({
  id,
  ...(catalog.get(id) ?? { label: id, efforts: [] }),
})

export const supportsAitReasoningEffort = (
  model: AitAssistantModel, value: unknown,
): value is AitReasoningEffort => model.efforts.some((effort) => effort === value)

export const readAitAssistantOptions = (value: unknown): AitAssistantOptions => {
  const saved = value as { model?: unknown; thinking?: unknown } | null
  const thinking = saved?.thinking
  return {
    model: typeof saved?.model === 'string' ? saved.model : null,
    thinking: typeof thinking === 'string' && Object.hasOwn(AIT_THINKING_LABELS, thinking)
      ? thinking as AitThinking
      : 'default',
  }
}

export const resolveAitAssistantOptions = (
  defaultModel: string, models: readonly AitAssistantModel[], saved: AitAssistantOptions,
) => {
  const selected = models.find(({ id }) => id === saved.model)
  const model = selected ?? models.find(({ id }) => id === defaultModel) ?? describeAitAssistantModel(defaultModel)
  return {
    model,
    thinking: supportsAitReasoningEffort(model, saved.thinking) ? saved.thinking : 'default' as const,
    modelUnavailable: Boolean(saved.model && saved.model !== defaultModel && !selected),
  }
}
