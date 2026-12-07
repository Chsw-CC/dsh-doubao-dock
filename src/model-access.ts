import type { ModelConfig } from './types.js'

/** Product requirement only; neither the catalog nor a credit balance proves account eligibility. */
export function requiresSubscription(model: Pick<ModelConfig, 'name' | 'subscriptionRequired'>): boolean {
  return model.subscriptionRequired === true || /^(?:豆包|doubao)\s*2[.．]1\s*pro$/iu.test(model.name.trim())
}
