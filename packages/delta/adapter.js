import { DeltaChatAdapter } from './lib/adapter.js'

/** Entry point an Ouk core finds by scanning installed plugins. */
export function createAdapter({ core, config = {}, logger } = {}) {
  return new DeltaChatAdapter({ core, config, logger })
}
