/**
 * Thinking-guard: rewrite stream chunks when a provider leaks the model's
 * chain-of-thought into the `content` channel.
 *
 * Some OpenAI-compatible relays put the reasoning of a thinking model inside
 * `choices[].delta.content`, wrapped in literal tags such as
 * `<thinking>…</thinking>` (or `<analysis>…</analysis>`) instead of the
 * dedicated `reasoning_content` field. pi-ai can only route the documented
 * reasoning fields, so that text otherwise reaches the assistant message as
 * ordinary visible text.
 *
 * This module turns such spans into real reasoning blocks before the agent loop
 * assembles the message, so the conversation view stays clean, the durable
 * message keeps the reasoning in the reasoning block, and the leaked text is no
 * longer replayed as assistant answer text on later requests.
 *
 * The class is transport-agnostic and synchronous: `push(chunk)` returns the
 * chunks to emit, which keeps it unit-testable without an LLM.
 */

import { LeadWrapperGuard } from './lead-wrapper.js'
import { ToolMarkupGuard } from './tool-markup.js'

export { LeadWrapperGuard, ToolMarkupGuard }

/** Synthetic block indexes start far above any index an adapter produces. */
const SYNTHETIC_INDEX_BASE = 1 << 20

const DEFAULT_TAGS = ['thinking', 'analysis', 'thought']

/**
 * After a stray closing tag opens a block, text up to a second closing tag
 * within this many characters is treated as the rest of the leaked thinking.
 */
const PROBATION_LIMIT = 4000

const DEFAULT_OPTIONS = {
  mode: 'split',
  tags: DEFAULT_TAGS,
  maxLeadingWhitespace: 64,
  midStream: false,
}

/** @typedef {'lead'|'probation'|'thinking'|'answer'|'done'} BlockMode */

/**
 * Validate and normalize the configured tag names.
 * @param {unknown} value - candidate tag list.
 * @returns {{ name: string, open: string, close: string }[]} usable tags.
 */
export function normalizeTags(value) {
  const list = Array.isArray(value) && value.length > 0 ? value : DEFAULT_TAGS
  const seen = new Set()
  const tags = []
  for (const raw of list) {
    const name = String(raw).trim().toLowerCase()
    if (!/^[\p{L}_][\p{L}\p{N}_-]*$/u.test(name) || seen.has(name)) continue
    seen.add(name)
    tags.push({ name, open: `<${name}>`, close: `</${name}>` })
  }
  return tags.length > 0 ? tags : normalizeTags(DEFAULT_TAGS)
}

/**
 * Find the earliest occurrence of any tag in `text` (case-insensitive).
 * @param {string} text - haystack.
 * @param {{ open: string, close: string }[]} tags - candidates.
 * @param {'open'|'close'} side - which tag of each pair to look for.
 * @returns {{ index: number, tag: string } | undefined} first hit.
 */
function findFirstTag(text, tags, side) {
  const lower = text.toLowerCase()
  let best
  for (const pair of tags) {
    const tag = side === 'open' ? pair.open : pair.close
    const index = lower.indexOf(tag)
    if (index === -1) continue
    if (best === undefined || index < best.index || (index === best.index && tag.length > best.tag.length)) {
      best = { index, tag }
    }
  }
  return best
}

/**
 * Longest suffix of `text` that could still grow into one of `tagStrings`.
 *
 * Streaming tags may be split across deltas, so the tail that is a proper
 * prefix of a tag is held back instead of being emitted as answer text.
 * @param {string} text - pending text.
 * @param {string[]} tagStrings - lowercase tag strings.
 * @returns {number} number of trailing characters to hold back.
 */
function heldTailLength(text, tagStrings) {
  const lower = text.toLowerCase()
  let held = 0
  for (const tag of tagStrings) {
    const limit = Math.min(tag.length - 1, lower.length)
    for (let length = limit; length > held; length -= 1) {
      if (lower.endsWith(tag.slice(0, length))) {
        held = length
        break
      }
    }
  }
  return held
}

/**
 * Decide whether a text block starts with a leaked thinking tag.
 *
 * Waits while the buffered prefix is still compatible with an opening tag, so
 * a tag split across the first deltas is still recognized.
 * @param {string} text - buffered block text so far.
 * @param {{ open: string, close: string }[]} tags - known tags.
 * @param {boolean} final - whether the block has ended.
 * @param {number} maxLeadingWhitespace - give up waiting on long whitespace runs.
 * @returns {{ kind: 'thinking'|'stray-close'|'answer'|'wait', consumed?: number }} decision.
 */
function decideLead(text, tags, final, maxLeadingWhitespace) {
  const stripped = text.replace(/^\s+/, '')
  // A block that opens with an inline-code span quotes the tag, it does not wrap thinking.
  if (stripped.startsWith('`')) return { kind: 'answer' }
  const whitespace = text.length - stripped.length
  const lower = stripped.toLowerCase()
  for (const pair of tags) {
    if (lower.startsWith(pair.open)) {
      return { kind: 'thinking', consumed: whitespace + pair.open.length }
    }
  }
  for (const pair of tags) {
    // A closing tag with no opener: the reasoning channel ended and the tag leaked.
    if (lower.startsWith(pair.close)) {
      return { kind: 'stray-close', consumed: whitespace + pair.close.length }
    }
  }
  for (const pair of tags) {
    // An opener that lost its `>` and runs straight into CJK text, e.g.
    // `<thinking两件事都做完了。`: drop the broken token, the rest is the answer.
    const stem = pair.open.slice(0, -1)
    const next = lower.charAt(stem.length)
    if (/^<[a-z_][\w-]*$/.test(stem) && lower.startsWith(stem) && next !== '' && next.charCodeAt(0) > 0x7f && !/\s/.test(next)) {
      return { kind: 'broken-open', consumed: whitespace + stem.length }
    }
  }
  for (const pair of tags) {
    // A proper prefix may still become an opening or closing tag: keep waiting.
    const growsOpen = pair.open.startsWith(lower) && lower.length < pair.open.length
    const growsClose = pair.close.startsWith(lower) && lower.length < pair.close.length
    if (growsOpen || growsClose) {
      return { kind: whitespace > maxLeadingWhitespace ? 'answer' : 'wait' }
    }
  }
  if (lower.length === 0) {
    return final || whitespace > maxLeadingWhitespace ? { kind: 'answer' } : { kind: 'wait' }
  }
  return { kind: 'answer' }
}

/**
 * Rewrites a chunk stream so leaked inline thinking becomes reasoning blocks.
 *
 * Chunks that carry no text are forwarded unchanged. `block-start`/`block-end`
 * for text blocks are re-emitted only when the block keeps content, which also
 * drops empty text blocks left by aborted or whitespace-only responses.
 */
export class ThinkingGuard {
  /**
   * @param {object} [options] - guard configuration.
   * @param {'split'|'strip'} [options.mode] - keep leaked thinking as a reasoning block, or drop it.
   * @param {string[]} [options.tags] - tag names treated as thinking wrappers.
   * @param {boolean} [options.midStream] - also treat a tag that appears after answer text as thinking (off by default: answers often quote the tag in prose).
   * @param {boolean} [options.debug] - log a warning the first time a leak is rewritten.
   */
  constructor(options = {}) {
    const settings = { ...DEFAULT_OPTIONS, ...options }
    /** @type {'split'|'strip'} */
    this.mode = settings.mode === 'strip' ? 'strip' : 'split'
    this.tags = normalizeTags(settings.tags)
    this.maxLeadingWhitespace = Number.isFinite(settings.maxLeadingWhitespace)
      ? Math.max(0, settings.maxLeadingWhitespace)
      : DEFAULT_OPTIONS.maxLeadingWhitespace
    this.debug = settings.debug === true
    this.midStream = settings.midStream === true
    this.out = []
    /** @type {Map<number, BlockState>} */
    this.blocks = new Map()
    this.synthetic = SYNTHETIC_INDEX_BASE
    this.detections = 0
  }

  /**
   * Feed one upstream chunk.
   * @param {object} chunk - a StreamChunk from the adapter.
   * @returns {object[]} chunks to emit, in order.
   */
  push(chunk) {
    this.out = []
    switch (chunk.type) {
      case 'block-start': {
        if (chunk.blockType !== 'text') {
          this.flushPending()
          this.out.push(chunk)
          return this.out
        }
        // Hold the start until the first text decides whether it is thinking.
        this.blocks.set(chunk.index, this.createState(chunk.index, true))
        return this.out
      }
      case 'text-delta': {
        const state = this.blocks.get(chunk.index)
        if (state === undefined) {
          // Delta-only protocol: create the block implicitly.
          const implicit = this.createState(chunk.index, false)
          this.blocks.set(chunk.index, implicit)
          this.feed(implicit, chunk.text, false)
          return this.out
        }
        if (state.mode !== 'done') this.feed(state, chunk.text, false)
        return this.out
      }
      case 'block-end': {
        const state = this.blocks.get(chunk.index)
        if (state === undefined || state.mode === 'done') {
          if (state === undefined) {
            this.flushPending()
            this.out.push(chunk)
          }
          return this.out
        }
        // The guard emits its own block-end(s) for this index.
        this.feed(state, '', true)
        state.mode = 'done'
        return this.out
      }
      default: {
        // No text follows `finish`: close every open block before it.
        if (chunk.type === 'finish') this.finalizeAll()
        else this.flushPending()
        this.out.push(chunk)
        return this.out
      }
    }
  }

  /**
   * Close every still-open text block into the current output.
   * @returns {void}
   */
  finalizeAll() {
    for (const state of this.blocks.values()) {
      if (state.mode !== 'done') {
        this.feed(state, '', true)
        state.mode = 'done'
      }
    }
  }

  /**
   * Flush every still-open text block at the end of the stream.
   * @returns {object[]} remaining chunks to emit.
   */
  flush() {
    this.out = []
    this.finalizeAll()
    return this.out
  }

  /**
   * Number of text blocks rewritten since construction.
   * @returns {number} detection count.
   */
  get detected() {
    return this.detections
  }

  /**
   * Resolve a pending block start before an unrelated chunk takes its place in
   * stream order.
   * @returns {void}
   */
  flushPending() {
    for (const state of this.blocks.values()) {
      if (state.mode === 'lead') this.feed(state, '', true, true)
    }
  }

  /**
   * @param {number} index - adapter block index.
   * @param {boolean} heldStart - whether the upstream block-start is withheld.
   * @returns {BlockState} fresh block state.
   */
  createState(index, heldStart) {
    return {
      index,
      heldStart,
      mode: /** @type {BlockMode} */ ('lead'),
      buffer: '',
      segment: null,
      segmentCount: 0,
      confirmedLeak: false,
    }
  }

  /**
   * @param {BlockState} state - block state.
   * @param {'text'|'reasoning'} kind - segment kind.
   * @returns {void}
   */
  startSegment(state, kind) {
    const dropped = this.mode === 'strip' && kind === 'reasoning'
    const index = state.segmentCount === 0 ? state.index : this.synthetic
    if (state.segmentCount > 0) this.synthetic += 1
    state.segmentCount += 1
    state.segment = { kind, index, text: '', started: false, dropped, whitespace: '' }
  }

  /**
   * Emit the start of the current segment on its first visible content.
   * @param {BlockState} state - block state.
   * @returns {void}
   */
  ensureSegmentStarted(state) {
    const segment = state.segment
    if (segment === null || segment.dropped || segment.started) return
    segment.started = true
    this.out.push({
      type: 'block-start',
      index: segment.index,
      blockType: segment.kind === 'reasoning' ? 'reasoning' : 'text',
    })
  }

  /**
   * Append visible text to the current segment.
   * @param {BlockState} state - block state.
   * @param {string} text - text to append.
   * @returns {void}
   */
  appendSegment(state, text) {
    if (text.length === 0) return
    const segment = state.segment
    if (segment === null || segment.dropped) return
    if (!segment.started) {
      // Keep leading whitespace until real content arrives so whitespace-only
      // blocks disappear instead of becoming empty assistant messages.
      segment.whitespace += text
      if (segment.whitespace.trim().length === 0) return
      text = segment.whitespace
      segment.whitespace = ''
    }
    this.ensureSegmentStarted(state)
    segment.text += text
    this.out.push({
      type: segment.kind === 'reasoning' ? 'reasoning-delta' : 'text-delta',
      index: segment.index,
      text,
    })
  }

  /**
   * Close the current segment, emitting its block-end.
   * @param {BlockState} state - block state.
   * @returns {void}
   */
  endSegment(state) {
    const segment = state.segment
    state.segment = null
    if (segment === null || !segment.started) return
    this.out.push({
      type: 'block-end',
      index: segment.index,
      block: { type: segment.kind === 'reasoning' ? 'reasoning' : 'text', text: segment.text },
    })
  }

  /**
   * Record one rewritten leak.
   * @returns {void}
   */
  noteDetection() {
    this.detections += 1
    if (this.debug) {
      console.warn('[dsh-thinking-guard] rewritten inline thinking in assistant text')
    }
  }

  /**
   * Advance the per-block state machine.
   * @param {BlockState} state - block state.
   * @param {string} text - newly arrived text.
   * @param {boolean} final - whether no more text will arrive for this block.
   * @param {boolean} forceAnswer - stop waiting for a possible opening tag.
   * @returns {void}
   */
  feed(state, text, final, forceAnswer = false) {
    state.buffer += text
    for (;;) {
      if (state.mode === 'lead') {
        const decision = forceAnswer
          ? { kind: 'answer' }
          : decideLead(state.buffer, this.tags, final, this.maxLeadingWhitespace)
        if (decision.kind === 'wait') return
        if (decision.kind === 'stray-close') {
          state.buffer = state.buffer.slice(decision.consumed ?? 0)
          state.confirmedLeak = true
          state.mode = 'probation'
          this.noteDetection()
          continue
        }
        if (decision.kind === 'thinking') {
          state.buffer = state.buffer.slice(decision.consumed ?? 0)
          state.confirmedLeak = true
          state.mode = 'thinking'
          this.noteDetection()
          this.startSegment(state, 'reasoning')
          continue
        }
        if (decision.kind === 'broken-open') {
          state.buffer = state.buffer.slice(decision.consumed ?? 0).replace(/^\s+/, '')
          this.noteDetection()
          state.mode = 'answer'
          this.startSegment(state, 'text')
          continue
        }
        state.mode = 'answer'
        this.startSegment(state, 'text')
        continue
      }
      if (state.mode === 'probation') {
        // Seen: `</thinking>` + more monologue + `</thinking>` + the answer.
        const close = findFirstTag(state.buffer, this.tags, 'close')
        const open = findFirstTag(state.buffer, this.tags, 'open')
        if (close !== undefined && close.index <= PROBATION_LIMIT && (open === undefined || close.index < open.index)) {
          this.startSegment(state, 'reasoning')
          this.appendSegment(state, state.buffer.slice(0, close.index))
          state.buffer = state.buffer.slice(close.index + close.tag.length)
          this.endSegment(state)
          state.mode = 'answer'
          this.startSegment(state, 'text')
          continue
        }
        if (final || open !== undefined || state.buffer.length > PROBATION_LIMIT) {
          state.mode = 'answer'
          this.startSegment(state, 'text')
          continue
        }
        return
      }
      if (state.mode === 'thinking') {
        const hit = findFirstTag(state.buffer, this.tags, 'close')
        if (hit !== undefined) {
          this.appendSegment(state, state.buffer.slice(0, hit.index))
          state.buffer = state.buffer.slice(hit.index + hit.tag.length)
          this.endSegment(state)
          state.mode = 'answer'
          this.startSegment(state, 'text')
          continue
        }
        const hold = heldTailLength(state.buffer, this.tags.map(tag => tag.close))
        this.appendSegment(state, state.buffer.slice(0, state.buffer.length - hold))
        state.buffer = state.buffer.slice(state.buffer.length - hold)
        if (final) {
          this.appendSegment(state, state.buffer)
          state.buffer = ''
          this.endSegment(state)
          state.mode = 'done'
        }
        return
      }
      if (state.mode === 'answer') {
        if (!this.midStream && !state.confirmedLeak) {
          this.appendSegment(state, state.buffer)
          state.buffer = ''
          if (final) {
            this.endSegment(state)
            state.mode = 'done'
          }
          return
        }
        const open = findFirstTag(state.buffer, this.tags, 'open')
        const close = findFirstTag(state.buffer, this.tags, 'close')
        if (open !== undefined && (close === undefined || open.index <= close.index)) {
          this.appendSegment(state, state.buffer.slice(0, open.index))
          state.buffer = state.buffer.slice(open.index + open.tag.length)
          this.endSegment(state)
          state.mode = 'thinking'
          this.noteDetection()
          this.startSegment(state, 'reasoning')
          continue
        }
        if (close !== undefined && (open === undefined || close.index < open.index)) {
          // A closing tag with no opener: treat the prefix as a thinking tail.
          const segment = state.segment
          if (segment !== null && !segment.started) {
            segment.whitespace = ''
            this.endSegment(state)
            this.startSegment(state, 'text')
          } else {
            this.appendSegment(state, state.buffer.slice(0, close.index))
          }
          state.buffer = state.buffer.slice(close.index + close.tag.length)
          continue
        }
        const hold = heldTailLength(state.buffer, this.tags.flatMap(tag => [tag.open, tag.close]))
        this.appendSegment(state, state.buffer.slice(0, state.buffer.length - hold))
        state.buffer = state.buffer.slice(state.buffer.length - hold)
        if (final) {
          this.appendSegment(state, state.buffer)
          state.buffer = ''
          this.endSegment(state)
          state.mode = 'done'
        }
        return
      }
      return
    }
  }
}

/**
 * Block index a chunk refers to, and the block type it implies.
 * @param {object} chunk - a StreamChunk.
 * @returns {{ index: number, type: string } | undefined} block reference.
 */
function blockRef(chunk) {
  switch (chunk.type) {
    case 'block-start': return { index: chunk.index, type: chunk.blockType }
    case 'text-delta': return { index: chunk.index, type: 'text' }
    case 'reasoning-delta': return { index: chunk.index, type: 'reasoning' }
    case 'tool-call-delta': return { index: chunk.index, type: 'tool-call' }
    case 'block-end': return { index: chunk.index, type: chunk.block?.type }
    default: return undefined
  }
}

/**
 * Keeps the adapter's replay envelope aligned with rewritten blocks.
 *
 * The assembler drops `replayState` when its per-block entries no longer match
 * the emitted blocks, and the message then replays as foreign history without
 * its reasoning. Re-deriving the entries from the rewritten block order keeps
 * the message replayable: original entries stay with their blocks, rewritten
 * blocks get plain entries.
 */
export class ReplayAligner {
  constructor() {
    this.inputOrder = []
    this.inputSeen = new Set()
    this.outputOrder = []
    /** @type {Map<number, string>} */
    this.outputTypes = new Map()
  }

  /**
   * @param {object} chunk - chunk from the adapter.
   * @returns {void}
   */
  observeInput(chunk) {
    const ref = blockRef(chunk)
    if (ref === undefined || this.inputSeen.has(ref.index)) return
    this.inputSeen.add(ref.index)
    this.inputOrder.push(ref.index)
  }

  /**
   * @param {object} chunk - chunk about to be emitted downstream.
   * @returns {object} the chunk, with an aligned replay envelope on `finish`.
   */
  observeOutput(chunk) {
    const ref = blockRef(chunk)
    if (ref !== undefined && !this.outputTypes.has(ref.index)) {
      this.outputTypes.set(ref.index, ref.type)
      this.outputOrder.push(ref.index)
    }
    if (chunk.type !== 'finish' || chunk.replayState === undefined) return chunk
    const aligned = this.align(chunk.replayState, chunk.reason?.kind)
    return aligned === chunk.replayState ? chunk : { ...chunk, replayState: aligned }
  }

  /**
   * @param {any} envelope - adapter replay envelope.
   * @param {string} [finishKind] - the finish reason sent downstream.
   * @returns {any} the same envelope when nothing changed, otherwise an aligned copy.
   */
  align(envelope, finishKind) {
    const entries = envelope?.blocks
    if (!Array.isArray(entries) || entries.length !== this.inputOrder.length) return envelope
    if (!entries.every(entry => entry !== null && typeof entry === 'object' && typeof entry.type === 'string')) return envelope
    const unchanged = this.outputOrder.length === this.inputOrder.length
      && this.outputOrder.every((index, position) => index === this.inputOrder[position]
        && entries[position].type === this.outputTypes.get(index))
    const byIndex = new Map(this.inputOrder.map((index, position) => [index, entries[position]]))
    const signature = entries.find(entry => entry.type === 'reasoning' && typeof entry.thinkingSignature === 'string')?.thinkingSignature
    const blocks = unchanged ? entries : this.outputOrder.map(index => {
      const type = this.outputTypes.get(index)
      const entry = byIndex.get(index)
      if (entry !== undefined && entry.type === type) return entry
      if (type === 'reasoning' && signature !== undefined) return { type, thinkingSignature: signature }
      return { type }
    })
    const response = envelope.response
    const stopReason = settleStopReason(response?.stopReason, finishKind, blocks.some(entry => entry.type === 'tool-call'))
    const fixStop = response !== null && typeof response === 'object' && stopReason !== response.stopReason
    if (unchanged && !fixStop) return envelope
    return {
      ...envelope,
      ...(fixStop ? { response: { ...response, stopReason } } : {}),
      blocks,
    }
  }
}

/**
 * The adapter stop reason that matches the rewritten response.
 * @param {unknown} current - stop reason in the envelope.
 * @param {string} [finishKind] - finish reason sent downstream.
 * @param {boolean} hasToolCall - whether the final blocks carry a tool call.
 * @returns {unknown} the stop reason to store.
 */
function settleStopReason(current, finishKind, hasToolCall) {
  if (hasToolCall && (current === 'stop' || (current === 'length' && finishKind === 'tool-calls'))) return 'toolUse'
  // A response cut where made-up turns began is complete, not truncated.
  if (current === 'length' && finishKind === 'stop') return 'stop'
  return current
}

/**
 * Wrap a chunk stream with the thinking guard and the tool-markup guard.
 * @param {AsyncIterable<object>} source - upstream chunks.
 * @param {object} [options] - guard configuration (see index.js DEFAULTS); `tools` are the request's tool schemas.
 * @returns {AsyncGenerator<object, void, void>} guarded chunks.
 */
export async function* guardStream(source, options = {}) {
  const thinking = new ThinkingGuard(options)
  const markup = options.toolMarkup === 'off' && options.fakeTurns === false ? undefined : new ToolMarkupGuard(options)
  const wrapper = options.leadWrappers === false ? undefined : new LeadWrapperGuard(options)
  const replay = new ReplayAligner()
  // Stage order: tag thinking -> leaked tool calls -> invented lead wrappers, so a
  // salvaged call already counts as "a tool call follows" for the wrapper stage.
  const through = (stage, chunks) => (stage === undefined ? chunks : chunks.flatMap(chunk => stage.push(chunk)))
  const rest = chunks => through(wrapper, through(markup, chunks))
  for await (const chunk of source) {
    replay.observeInput(chunk)
    for (const item of rest(thinking.push(chunk))) yield replay.observeOutput(item)
  }
  for (const item of rest(thinking.flush())) yield replay.observeOutput(item)
  if (markup !== undefined) for (const item of through(wrapper, markup.flush())) yield replay.observeOutput(item)
  if (wrapper !== undefined) for (const item of wrapper.flush()) yield replay.observeOutput(item)
}

/**
 * @typedef {object} BlockState
 * @property {number} index
 * @property {boolean} heldStart
 * @property {BlockMode} mode
 * @property {string} buffer
 * @property {null | { kind: 'text'|'reasoning', index: number, text: string, started: boolean, dropped: boolean, whitespace: string }} segment
 * @property {number} segmentCount
 * @property {boolean} confirmedLeak
 */
