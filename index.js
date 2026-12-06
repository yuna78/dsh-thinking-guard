import { guardStream } from './lib/guard.js'

/**
 * dsh-thinking-guard — keep leaked chain-of-thought out of assistant text.
 *
 * Some OpenAI-compatible relays answer a thinking model by putting its
 * reasoning inside the streamed `content`, wrapped in literal tags such as
 * `<thinking>…</thinking>`. The LLM runtime can only route the documented
 * reasoning fields (`reasoning_content` / `reasoning` / `reasoning_text`), so
 * without this guard that text reaches the chat as ordinary visible output.
 *
 * The same relays sometimes miss a DeepSeek tool call (DSML markup) and stream
 * it as text too; the turn then ends with markup on screen. The tool-markup
 * stage removes that markup and, when the response carried no real call,
 * turns the well-formed calls into real tool-call blocks.
 *
 * The guard wraps the `llm/stream` waterfall, which runs before the agent loop
 * assembles or persists the assistant message. Rewriting there fixes the live
 * view, the stored message, and the replayed history in one place.
 */

export const name = 'dsh-thinking-guard'

/** Row defaults; every key can be overridden in `cordis.patch.yml`. */
const DEFAULTS = {
  enabled: true,
  mode: 'split',
  tags: ['thinking', 'analysis', 'thought'],
  midStream: false,
  toolMarkup: 'salvage',
  fakeTurns: true,
  leadWrappers: true,
  debug: false,
}

/**
 * Register the stream guard.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {Partial<typeof DEFAULTS>} [config] - row config.
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  const settings = { ...DEFAULTS, ...(config ?? {}) }
  if (settings.enabled === false) return

  // `request.tools` lets the markup guard recognize leaked calls by real tool names.
  ctx.on('llm/stream', (request, next) => guardStream(next(), { ...settings, tools: request?.tools }))
}