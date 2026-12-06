/**
 * Tool-markup guard: handle tool calls that a relay leaked into assistant text.
 *
 * DeepSeek models emit tool calls in a native markup (DSML):
 *
 *   <｜DSML｜invoke name="bash">
 *   <｜DSML｜parameter name="command" string="true">ls</｜DSML｜parameter>
 *   </｜DSML｜invoke>
 *
 * A relay is supposed to parse that into OpenAI `tool_calls`. Some relays miss
 * it on part of the responses and stream the markup as `content` instead,
 * often with the special token mangled into `<｜｜DSML｜｜>` residue or dropped
 * (`<invoke name="bash">`). The model may also imitate other tool syntaxes it
 * saw in training (`<usage tool="bash">`, `<edit><parameter …>`,
 * `<tool_call>{json}</tool_call>`). Others leak the chat template's own call
 * tokens, the bars often doubled and `▁` turned into `_`:
 *
 *   <｜｜tool▁call▁begin｜｜>bash<｜｜tool▁sep｜｜>{"command": "ls", …}
 *
 * The agent loop only executes real tool-call blocks, so such a response ends
 * the turn with markup on screen (the user has to type "continue"), and the
 * markup is replayed as assistant text, which makes the model imitate it more.
 *
 * This stage rewrites text blocks:
 * - recognized call markup is removed from the visible text;
 * - when the response carries no real tool call, the well-formed calls are
 *   emitted as real tool-call blocks before `finish` (mode `salvage`), so the
 *   loop runs them; tool validation and approvals apply as for any call;
 * - bare DSML residue tokens are removed, and the monologue they wrap becomes
 *   a reasoning segment (or is dropped in `strip` mode);
 * - anything inside fenced or inline code is left alone.
 *
 * When the relay flattens the chat into a tagged transcript, the model may also
 * continue that transcript on its own: a call written as
 * `<function_call>bash</function_call><function_parameter …>`, then
 * `</assistant_message> <user_message>继续</user_message> …` until the output
 * limit. With `fakeTurns`, the response is cut where the made-up turns begin;
 * the calls before the cut are salvaged, and a `max-tokens` finish that only
 * the made-up turns caused becomes `tool-calls` / `stop`.
 */

/** Synthetic block indexes for this stage, distinct from ThinkingGuard's range. */
const SYNTHETIC_INDEX_BASE = 1 << 21

/** Optional DSML prefix inside a tag, intact (`｜DSML｜`) or mangled (`｜｜DSML｜｜ `). */
const DSML = '(?:｜{1,2}DSML｜{1,2}\\s?)?'

/** Bare DSML residue token, e.g. `<｜｜DSML｜｜>` / `</｜｜DSML｜｜>`. */
const DSML_TOKEN = /^<(\/?)｜{1,2}DSML｜{1,2}\s*>/
/** Any other special token rendered as text, e.g. `<｜end▁of▁sentence｜>` / `<｜｜tool▁call▁end｜｜>`. */
const SPECIAL_TOKEN = /^<\/?｜{1,2}[^｜<>\n]{1,48}｜{1,2}>/
/**
 * A chat-template tool token, e.g. `<｜tool▁call▁begin｜>`, `<｜｜tool_calls▁begin｜｜>`,
 * `<｜｜tool▁sep｜｜>`; group 1 is what follows `tool▁`.
 */
const NATIVE_TOKEN = /^<\/?｜{1,2}tool[▁_]([A-Za-z▁_]{1,24}?)｜{1,2}>/
/** Kinds of NATIVE_TOKEN that open a call (`call` alone is a mangled `call▁begin`). */
const NATIVE_BEGIN = /^calls?(?:[▁_]begin)?$/
/** `NAME<｜tool▁sep｜>` right after a begin token. */
const NATIVE_HEAD = /\s*([A-Za-z_][\w.-]*)\s*<｜{1,2}tool[▁_]sep｜{1,2}>/y
/** Text after a begin token that may still grow into NATIVE_HEAD. */
const NATIVE_HEAD_PREFIX = /^\s*(?:[A-Za-z_][\w.-]*\s*(?:<[^<>]{0,40})?)?$/
/** The arguments after the separator: `{`, optionally behind a code fence (```json). */
const NATIVE_ARGS = /\s*(```[\w-]*[ \t]*\n?\s*)?\{/y
/** Older template: `function<｜tool▁sep｜>NAME` and a fenced JSON block. */
const NATIVE_V3_NAME = /\s*([A-Za-z_][\w.-]*)[ \t]*\n?/y
const NATIVE_FENCE_CLOSE = /\s*```/y
/** Characters that matter while bracket-matching JSON, inside and outside strings. */
const JSON_IN_STRING = /["\\]/g
const JSON_OUTSIDE = /["{}[\]<]/g
/** Any other tag carrying a DSML prefix, e.g. an orphan `</｜｜DSML｜｜ parameter>`. */
const DSML_TAG = /^<\/?｜{1,2}DSML｜{1,2}\s?[^<>]*>/
/** Closing tags of call markup; dropped as orphans once a block is known to leak markup. */
const CALL_CLOSE = new RegExp(`^</${DSML}(?:parameter|function_parameter|function_call|invoke|usage|tool_use)\\s*>`, 'i')
/** A second call opener inside a body means the first element was never closed. */
const NESTED_OPEN = new RegExp(`<${DSML}(?:invoke|usage|tool_use|function_call)\\b`, 'i')
/** Wrapper tags that only group calls. */
const WRAPPER_TAG = new RegExp(`^</?${DSML}(?:function_calls|tool_calls)\\s*>`, 'i')
/** Opening tag of one call element. */
const CALL_OPEN = new RegExp(`^<${DSML}([A-Za-z_][\\w.-]*)((?:\\s[^<>]*)?)>`)
/** One `<parameter name="…">value</parameter>` (or `<function_parameter …>`) element at the cursor. */
const PARAMETER = new RegExp(
  `<${DSML}((?:function_)?parameter)\\s+name\\s*=\\s*"([^"]+)"([^<>]*)>([\\s\\S]*?)</${DSML}\\1\\s*>`,
  'y',
)
/** Opening tag of one parameter, for parameters that are still streaming. */
const PARAMETER_OPEN = new RegExp(`\\s*<${DSML}((?:function_)?parameter)\\s+name\\s*=\\s*"([^"]+)"([^<>]*)>`, 'y')
/** `NAME</function_call>`: the head of a transcript-style call, `<function_call>bash</function_call>`. */
const FUNCTION_CALL_HEAD = new RegExp(`\\s*([A-Za-z_][\\w.-]*)\\s*</${DSML}function_call\\s*>`, 'y')
/** Text that may still grow into a FUNCTION_CALL_HEAD. */
const FUNCTION_CALL_HEAD_PREFIX = /^\s*[A-Za-z_][\w.-]*\s*(?:<[^<>]{0,40})?$/
/** The stray `</function_call>` that ends a transcript-style call after its parameters. */
const FUNCTION_CALL_CLOSE = new RegExp(`\\s*</${DSML}function_call\\s*>`, 'y')
const DSML_TOKEN_ANYWHERE = /<\/?｜{1,2}DSML｜{1,2}\s*>/y
const WHITESPACE = /\s*/y

/**
 * Conversation-turn tags. A model that writes them is producing the next turns
 * of the transcript itself (a made-up "continue" from the user, made-up tool
 * output), not its reply.
 */
const TURN_NAMES = 'user_message|assistant_message|system_message|function_results?|tool_results?|tool_response'
const TURN_OPEN = new RegExp(`^<(${TURN_NAMES})\\s*>`, 'i')
const TURN_CLOSE = new RegExp(`^</(${TURN_NAMES})\\s*>`, 'i')
/** DeepSeek chat-template role tokens rendered as text: a new turn starts. */
const ROLE_TOKEN = /^<｜{1,2}(?:User|Assistant)｜{1,2}>/

/** How long an unresolved `<…` may be held before it is released as text. */
const MAX_TAG_WAIT = 256
/** Upper bound for one held call element (large `write` payloads included). */
const MAX_ELEMENT = 512 * 1024
/** How far to look for the close of a made-up turn before treating its tag as text. */
const MAX_TURN_WAIT = 4000

const DEFAULT_OPTIONS = {
  mode: 'split',
  toolMarkup: 'salvage',
  fakeTurns: true,
  tools: [],
  debug: false,
}

/**
 * Index tool schemas by name.
 * @param {unknown} tools - `GenerateOptions.tools` of the request.
 * @returns {Map<string, { name: string, parameters?: any }>} known tools.
 */
function indexTools(tools) {
  const map = new Map()
  if (!Array.isArray(tools)) return map
  for (const tool of tools) {
    if (tool !== null && typeof tool === 'object' && typeof tool.name === 'string' && tool.name.length > 0) {
      map.set(tool.name, tool)
    }
  }
  return map
}

/**
 * Read an attribute from a tag's attribute text.
 * @param {string} attrs - raw attribute text.
 * @param {string} name - attribute name.
 * @returns {string | undefined} attribute value.
 */
function attribute(attrs, name) {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*"([^"]*)"`).exec(attrs)
  return match?.[1]
}

/**
 * Convert one parameter value using the DSML `string` flag or the tool schema.
 * @param {string} raw - text between the parameter tags.
 * @param {string} attrs - attribute text of the parameter tag.
 * @param {any} schema - JSON schema of the property, if known.
 * @returns {unknown} the argument value.
 */
function coerce(raw, attrs, schema) {
  const flag = attribute(attrs, 'string')
  if (flag === 'true') return raw
  const declared = schema?.type
  const types = Array.isArray(declared) ? declared : declared === undefined ? [] : [declared]
  const wantsJson = flag === 'false' || (types.length > 0 && !types.includes('string'))
  if (!wantsJson) return raw
  try {
    return JSON.parse(raw.trim())
  } catch {
    return raw
  }
}

/**
 * Parse a call body made only of parameter elements.
 * @param {string} body - text between the call's open and close tags.
 * @param {any} tool - tool schema.
 * @returns {Record<string, unknown> | undefined} arguments, or undefined when the body is not pure parameters.
 */
function parseParameters(body, tool) {
  const properties = tool?.parameters?.properties ?? {}
  const args = {}
  let cursor = 0
  for (;;) {
    WHITESPACE.lastIndex = cursor
    WHITESPACE.exec(body)
    cursor = WHITESPACE.lastIndex
    if (cursor >= body.length) return args
    DSML_TOKEN_ANYWHERE.lastIndex = cursor
    if (DSML_TOKEN_ANYWHERE.exec(body) !== null) {
      cursor = DSML_TOKEN_ANYWHERE.lastIndex
      continue
    }
    PARAMETER.lastIndex = cursor
    const match = PARAMETER.exec(body)
    if (match === null) return undefined
    const [, , name, attrs, raw] = match
    args[name] = coerce(raw, attrs, properties[name])
    cursor = PARAMETER.lastIndex
  }
}

/**
 * Track whether a position in the text is inside Markdown code.
 * @param {{ fence: boolean, line: string }} code - state before `text`.
 * @param {string} text - text to advance over.
 * @returns {{ fence: boolean, line: string }} state after `text`.
 */
function advanceCode(code, text) {
  let { fence, line } = code
  let start = 0
  for (;;) {
    const newline = text.indexOf('\n', start)
    if (newline === -1) {
      line += text.slice(start)
      return { fence, line }
    }
    line += text.slice(start, newline)
    if (/^\s*(```|~~~)/.test(line)) fence = !fence
    line = ''
    start = newline + 1
  }
}

/**
 * @param {{ fence: boolean, line: string }} code - code state at a position.
 * @returns {boolean} whether that position is inside fenced or inline code.
 */
function insideCode(code) {
  if (code.fence) return true
  if (/^\s*(```|~~~)/.test(code.line)) return true
  let ticks = 0
  for (const char of code.line) if (char === '`') ticks += 1
  return ticks % 2 === 1
}

/**
 * Stable identity of a call for de-duplication; `description` is a label, not behavior.
 * @param {{ name: string, args: Record<string, unknown> }} call - parsed call.
 * @returns {string} key.
 */
function callKey(call) {
  const { description: _label, ...rest } = call.args
  return `${call.name}\u0000${stableStringify(rest)}`
}

/**
 * JSON with object keys sorted at every depth.
 * @param {unknown} value - JSON value.
 * @returns {string} canonical text.
 */
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/**
 * Whether `text` (a call body seen so far) can still begin with `prefix`.
 * @param {string} text - body so far.
 * @param {string[]} prefixes - acceptable starts.
 * @returns {boolean} compatible.
 */
function bodyMayStartWith(text, prefixes) {
  const body = text.replace(/^\s+/, '')
  if (body.length === 0) return true
  return prefixes.some(prefix => body.startsWith(prefix) || prefix.startsWith(body))
}

/**
 * Rewrites text blocks that carry leaked tool-call markup.
 */
export class ToolMarkupGuard {
  /**
   * @param {object} [options] - configuration.
   * @param {'split'|'strip'} [options.mode] - keep DSML monologue as reasoning, or drop it.
   * @param {'salvage'|'strip'|'off'} [options.toolMarkup] - turn leaked calls into real calls when none were sent, only remove them, or leave them.
   * @param {boolean} [options.fakeTurns] - cut the response where the model starts writing made-up conversation turns.
   * @param {Array<{ name: string, parameters?: any }>} [options.tools] - tool schemas of the request.
   * @param {boolean} [options.debug] - log each rewrite.
   */
  constructor(options = {}) {
    const settings = { ...DEFAULT_OPTIONS, ...options }
    this.mode = settings.mode === 'strip' ? 'strip' : 'split'
    this.handleCalls = settings.toolMarkup !== 'off'
    this.salvage = settings.toolMarkup !== 'strip'
    this.turns = settings.fakeTurns !== false
    this.tools = indexTools(settings.tools)
    this.debug = settings.debug === true
    this.out = []
    /** @type {Map<number, any>} */
    this.blocks = new Map()
    /** Non-text blocks that started downstream and have not ended. */
    this.open = new Set()
    this.synthetic = SYNTHETIC_INDEX_BASE
    this.sawToolCall = false
    this.finished = false
    /** Whether any block reached downstream. */
    this.emittedBlock = false
    /** Whether visible answer text reached downstream. */
    this.visibleSeen = false
    /** The reply opened with its own `<assistant_message>` tag. */
    this.openedTurn = false
    /** The response was cut where made-up turns began; nothing after it is forwarded. */
    this.cut = false
    /** @type {{ name: string, args: Record<string, unknown> }[]} */
    this.calls = []
    this.removed = 0
    this.salvaged = 0
    this.callSeq = 0
  }

  /**
   * Feed one upstream chunk.
   * @param {object} chunk - a StreamChunk.
   * @returns {object[]} chunks to emit, in order.
   */
  push(chunk) {
    this.out = []
    if (this.cut && this.droppedAfterCut(chunk)) return this.out
    switch (chunk.type) {
      case 'block-start': {
        if (chunk.blockType === 'text') {
          if (!this.blocks.has(chunk.index)) this.blocks.set(chunk.index, this.createState(chunk.index))
          return this.out
        }
        if (chunk.blockType === 'tool-call') this.sawToolCall = true
        this.open.add(chunk.index)
        this.emittedBlock = true
        this.out.push(chunk)
        return this.out
      }
      case 'text-delta': {
        let state = this.blocks.get(chunk.index)
        if (state === undefined) {
          state = this.createState(chunk.index)
          this.blocks.set(chunk.index, state)
        }
        if (!state.done) this.feed(state, chunk.text, false)
        return this.out
      }
      case 'block-end': {
        const state = this.blocks.get(chunk.index)
        if (state === undefined) {
          if (chunk.block?.type === 'tool-call') this.sawToolCall = true
          this.open.delete(chunk.index)
          this.out.push(chunk)
          return this.out
        }
        this.finishBlock(state)
        return this.out
      }
      case 'tool-call-delta': {
        this.sawToolCall = true
        this.out.push(chunk)
        return this.out
      }
      case 'finish': {
        this.finishAll()
        const kind = chunk.reason?.kind
        // A cut response spent its token limit on the made-up turns: the reply
        // itself ended at the cut, so its calls can run.
        const truncatedByFakeTurns = this.cut && kind === 'max-tokens'
        // Otherwise max-tokens / error / aborted: the loop would not run calls anyway.
        const salvagedBefore = this.salvaged
        if (kind === 'stop' || kind === 'tool-calls' || kind === undefined || truncatedByFakeTurns) this.emitSalvaged()
        this.calls = []
        this.finished = true
        if (truncatedByFakeTurns && this.emittedBlock) {
          const hasCalls = this.sawToolCall || this.salvaged > salvagedBefore
          this.out.push({ ...chunk, reason: { kind: hasCalls ? 'tool-calls' : 'stop' } })
        } else {
          this.out.push(chunk)
        }
        return this.out
      }
      default: {
        this.out.push(chunk)
        return this.out
      }
    }
  }

  /**
   * End of stream without a finish chunk.
   * @returns {object[]} remaining chunks.
   */
  flush() {
    this.out = []
    this.finishAll()
    if (!this.finished) this.emitSalvaged()
    return this.out
  }

  /** @returns {number} calls turned into real tool calls. */
  get salvagedCount() {
    return this.salvaged
  }

  /** @returns {number} markup spans removed from text. */
  get removedCount() {
    return this.removed
  }

  createState(index) {
    return {
      index,
      buffer: '',
      held: null,
      code: { fence: false, line: '' },
      monologue: false,
      altered: false,
      done: false,
      segment: null,
      segmentCount: 0,
    }
  }

  finishAll() {
    for (const state of this.blocks.values()) if (!state.done) this.finishBlock(state)
  }

  finishBlock(state) {
    if (state.done) return
    this.feed(state, '', true)
    this.endSegment(state)
    state.done = true
  }

  /**
   * End the reply where made-up conversation turns begin: the rest of this
   * block and every block that starts later are dropped.
   */
  cutTurn(state) {
    this.noteRemoval(state)
    state.buffer = ''
    state.held = null
    this.endSegment(state)
    state.done = true
    this.cut = true
    if (this.debug) console.warn('[dsh-thinking-guard] cut the response where made-up conversation turns begin')
  }

  /**
   * After a cut, only non-text blocks that were already streaming may finish.
   * @param {object} chunk - a StreamChunk.
   * @returns {boolean} whether to drop the chunk.
   */
  droppedAfterCut(chunk) {
    switch (chunk.type) {
      case 'block-start':
      case 'text-delta':
        return true
      case 'reasoning-delta':
      case 'tool-call-delta':
        return !this.open.has(chunk.index)
      case 'block-end':
        return !this.blocks.has(chunk.index) && !this.open.has(chunk.index)
      default:
        return false
    }
  }

  // ---- segments --------------------------------------------------------

  ensureSegment(state) {
    const kind = state.monologue ? 'reasoning' : 'text'
    if (state.segment !== null && state.segment.kind === kind) return state.segment
    this.endSegment(state)
    const index = state.segmentCount === 0 ? state.index : this.synthetic++
    state.segmentCount += 1
    state.segment = {
      kind,
      index,
      text: '',
      started: false,
      dropped: this.mode === 'strip' && kind === 'reasoning',
      pendingWs: '',
      afterRemoval: false,
    }
    return state.segment
  }

  /**
   * Append visible text. Trailing whitespace is held so a removed span does
   * not leave blank runs, and whitespace-only segments never open a block.
   */
  appendVisible(state, text) {
    if (text.length === 0) return
    // strip mode: monologue is discarded without interrupting the text segment.
    if (state.monologue && this.mode === 'strip') return
    const current = state.segment
    const kind = state.monologue ? 'reasoning' : 'text'
    if (current !== null && current.started && current.kind !== kind && text.trim().length === 0) {
      // Do not switch kinds on blank lines alone: that would split one
      // monologue into several reasoning blocks around empty text.
      current.pendingWs += text
      return
    }
    const segment = this.ensureSegment(state)
    if (segment.dropped) return
    const combined = segment.pendingWs + text
    const trailing = combined.length - combined.replace(/\s+$/, '').length
    let visible = combined.slice(0, combined.length - trailing)
    segment.pendingWs = combined.slice(combined.length - trailing)
    if (visible.length === 0) return
    if (!segment.started) {
      if (segment.afterRemoval || state.altered) visible = visible.replace(/^\s+/, '')
      segment.started = true
      this.emittedBlock = true
      this.out.push({
        type: 'block-start',
        index: segment.index,
        blockType: segment.kind === 'reasoning' ? 'reasoning' : 'text',
      })
    } else if (segment.afterRemoval) {
      const lead = visible.length - visible.replace(/^\s+/, '').length
      const run = visible.slice(0, lead)
      visible = (run.includes('\n') ? '\n\n' : run.length > 0 ? ' ' : '') + visible.slice(lead)
    }
    segment.afterRemoval = false
    if (visible.length === 0) return
    if (segment.kind === 'text') this.visibleSeen = true
    segment.text += visible
    this.out.push({
      type: segment.kind === 'reasoning' ? 'reasoning-delta' : 'text-delta',
      index: segment.index,
      text: visible,
    })
  }

  endSegment(state) {
    const segment = state.segment
    state.segment = null
    if (segment === null || segment.dropped || !segment.started) return
    if (!state.altered && segment.pendingWs.length > 0) {
      segment.text += segment.pendingWs
      this.out.push({
        type: segment.kind === 'reasoning' ? 'reasoning-delta' : 'text-delta',
        index: segment.index,
        text: segment.pendingWs,
      })
    }
    this.out.push({
      type: 'block-end',
      index: segment.index,
      block: { type: segment.kind === 'reasoning' ? 'reasoning' : 'text', text: segment.text },
    })
  }

  noteRemoval(state) {
    state.altered = true
    this.removed += 1
    if (state.segment !== null) state.segment.afterRemoval = true
  }

  // ---- scanning --------------------------------------------------------

  /** Emit literal text and advance the code tracker over it. */
  literal(state, text) {
    if (text.length === 0) return
    state.code = advanceCode(state.code, text)
    this.appendVisible(state, text)
  }

  /**
   * Advance the block's scanner.
   * @param {object} state - block state.
   * @param {string} text - newly arrived text.
   * @param {boolean} final - no more text will arrive for this block.
   */
  feed(state, text, final) {
    state.buffer += text
    for (;;) {
      const lt = state.buffer.indexOf('<')
      if (lt === -1) {
        this.literal(state, state.buffer)
        state.buffer = ''
        return
      }
      if (lt > 0) {
        this.literal(state, state.buffer.slice(0, lt))
        state.buffer = state.buffer.slice(lt)
      }
      if (state.held === null && insideCode(state.code)) {
        this.literal(state, '<')
        state.buffer = state.buffer.slice(1)
        continue
      }
      const match = state.held !== null
        ? this.resumeElement(state, final)
        : this.matchMarkup(state, final)
      if (match.kind === 'wait') return
      state.held = null
      if (match.kind === 'cut') {
        this.cutTurn(state)
        return
      }
      if (match.kind === 'literal') {
        this.literal(state, '<')
        state.buffer = state.buffer.slice(1)
        continue
      }
      state.buffer = state.buffer.slice(match.length)
      if (match.kind === 'dsml') {
        // Bare residue toggles monologue; segments switch lazily on content.
        this.noteRemoval(state)
        state.monologue = match.closing ? false : !state.monologue
        continue
      }
      if (match.kind === 'drop') {
        this.noteRemoval(state)
        continue
      }
      if (match.kind === 'call') {
        this.noteRemoval(state)
        if (match.call !== undefined) this.calls.push(match.call)
        if (this.debug) console.warn(`[dsh-thinking-guard] removed leaked tool markup${match.call ? ` (${match.call.name})` : ''}`)
        continue
      }
    }
  }

  /**
   * Classify the markup at the start of the pending buffer (which starts with `<`).
   * @param {object} state - block state.
   * @param {boolean} final - whether the block has ended.
   * @returns {{ kind: 'wait'|'literal'|'cut' } | { kind: 'dsml', length: number, closing: boolean } | { kind: 'drop', length: number } | { kind: 'call', length: number, call?: { name: string, args: Record<string, unknown> } }} decision.
   */
  matchMarkup(state, final) {
    const buffer = state.buffer
    const tagEnd = buffer.indexOf('>')
    if (tagEnd === -1) {
      if (final || buffer.length > MAX_TAG_WAIT) return { kind: 'literal' }
      // `<` followed by a tag-like character may still become markup.
      return buffer.length === 1 || /^<\/?[｜A-Za-z_]/.test(buffer) || buffer === '</' ? { kind: 'wait' } : { kind: 'literal' }
    }
    if (this.turns) {
      const turn = this.matchTurn(buffer, final)
      if (turn !== undefined) return turn
    }
    if (!this.handleCalls) return { kind: 'literal' }
    const native = NATIVE_TOKEN.exec(buffer)
    if (native !== null) return this.matchNative(state, native, final)
    const dsml = DSML_TOKEN.exec(buffer)
    if (dsml !== null) return { kind: 'dsml', length: dsml[0].length, closing: dsml[1] === '/' }
    const special = SPECIAL_TOKEN.exec(buffer)
    if (special !== null) return { kind: 'drop', length: special[0].length }
    const wrapper = WRAPPER_TAG.exec(buffer)
    if (wrapper !== null) return { kind: 'drop', length: wrapper[0].length }
    const open = CALL_OPEN.exec(buffer)
    const shape = open === null ? undefined : this.callShape(open[1], open[2] ?? '')
    if (shape === undefined) {
      const orphan = DSML_TAG.exec(buffer) ?? (state.altered ? CALL_CLOSE.exec(buffer) : null)
      return orphan === null ? { kind: 'literal' } : { kind: 'drop', length: orphan[0].length }
    }
    const tag = open[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const closableByInvoke = shape.form === 'loose' || shape.form === 'anonymous'
    state.held = {
      shape,
      openLength: open[0].length,
      closeRe: new RegExp(`</${DSML}(?:${tag}${closableByInvoke ? '|invoke' : ''})\\s*>`, 'ig'),
      scanned: open[0].length,
    }
    return this.resumeElement(state, final)
  }

  /**
   * Recognize made-up conversation turns at the start of the buffer.
   * @param {string} buffer - pending text, starting with a complete `<…>` tag.
   * @param {boolean} final - whether the block has ended.
   * @returns {object | undefined} a decision as for matchMarkup, or undefined when the tag is not a turn marker.
   */
  matchTurn(buffer, final) {
    if (ROLE_TOKEN.test(buffer)) return { kind: 'cut' }
    const close = TURN_CLOSE.exec(buffer)
    if (close !== null) {
      // Only the assistant closing its own turn ends the reply.
      if (close[1].toLowerCase() !== 'assistant_message') return undefined
      const after = buffer.slice(close[0].length).replace(/^\s+/, '')
      if (after.length === 0) {
        // At the very end it is just a stray tag; later blocks (a real call) stay.
        if (final || buffer.length > MAX_TAG_WAIT) return { kind: 'drop', length: close[0].length }
        return { kind: 'wait' }
      }
      if (this.openedTurn || TURN_OPEN.test(after) || ROLE_TOKEN.test(after)) return { kind: 'cut' }
      if (!final && after.length < 64 && /^<[^<>]*$/.test(after)) return { kind: 'wait' }
      return undefined
    }
    const open = TURN_OPEN.exec(buffer)
    if (open === null) return undefined
    if (open[1].toLowerCase() === 'assistant_message' && !this.visibleSeen && !this.openedTurn) {
      // The reply opens with its own turn tag: drop the tag, keep the reply.
      this.openedTurn = true
      return { kind: 'drop', length: open[0].length }
    }
    // A complete made-up turn, e.g. `<user_message>继续</user_message>`.
    if (new RegExp(`</${open[1]}\\s*>`, 'i').test(buffer.slice(open[0].length))) return { kind: 'cut' }
    return !final && buffer.length <= MAX_TURN_WAIT ? { kind: 'wait' } : undefined
  }

  /**
   * Keep looking for the close tag of a held call element; only the newly
   * arrived tail is scanned, so large payloads stay linear.
   * @param {object} state - block state with `held` set.
   * @param {boolean} final - whether the block has ended.
   * @returns {object} decision, as for matchMarkup.
   */
  resumeElement(state, final) {
    const held = state.held
    if (held.shape.form === 'named') return this.resumeNamed(state, final)
    if (held.shape.form === 'native') return this.resumeNative(state, final)
    const buffer = state.buffer
    const head = buffer.slice(held.openLength, held.openLength + 64)
    const form = held.shape.form
    // Ambiguous shapes must look like call bodies from the first character on.
    if ((form === 'bare' || form === 'loose' || form === 'anonymous') && !bodyMayStartWith(head, ['<parameter', '<function_parameter', '<｜'])) {
      // A nameless `<invoke>` is call markup even when no call follows: drop the tag.
      return held.shape.nameless ? { kind: 'drop', length: held.openLength } : { kind: 'literal' }
    }
    if (form === 'json' && !bodyMayStartWith(head, ['{'])) return { kind: 'literal' }
    held.closeRe.lastIndex = Math.max(held.openLength, held.scanned - 48)
    const close = held.closeRe.exec(buffer)
    held.scanned = buffer.length
    if (close === null) {
      if (!final && buffer.length <= MAX_ELEMENT) return { kind: 'wait' }
      if (held.shape.nameless) return { kind: 'drop', length: held.openLength }
      if (form !== 'invoke') return { kind: 'literal' }
      // An invoke that never closes: run it if the rest is pure parameters,
      // otherwise drop just the opening tag and keep scanning.
      const call = this.parseCall(held.shape, buffer.slice(held.openLength))
      return call ? { kind: 'call', length: buffer.length, call } : { kind: 'drop', length: held.openLength }
    }
    const body = buffer.slice(held.openLength, close.index)
    if ((form === 'invoke' || form === 'loose' || form === 'anonymous') && NESTED_OPEN.test(body)) {
      return form === 'invoke' || held.shape.nameless ? { kind: 'drop', length: held.openLength } : { kind: 'literal' }
    }
    const call = this.parseCall(held.shape, body)
    if (call === null) return held.shape.nameless ? { kind: 'drop', length: held.openLength } : { kind: 'literal' }
    return { kind: 'call', length: close.index + close[0].length, call }
  }

  /**
   * Transcript-style call: `<function_call>NAME</function_call>`, then parameter
   * elements, then an optional stray `</function_call>`. Parsing resumes where
   * it stopped, so a long parameter value is scanned once.
   * @param {object} state - block state with `held` set (form `named`).
   * @param {boolean} final - whether the block has ended.
   * @returns {object} decision, as for matchMarkup.
   */
  resumeNamed(state, final) {
    const held = state.held
    const buffer = state.buffer
    if (held.tool === undefined) {
      const lead = buffer.slice(held.openLength).replace(/^\s+/, '')
      if (lead.length === 0) return final ? { kind: 'literal' } : { kind: 'wait' }
      if (lead.startsWith('{')) {
        held.shape = { form: 'json' }
        return this.resumeElement(state, final)
      }
      FUNCTION_CALL_HEAD.lastIndex = held.openLength
      const head = FUNCTION_CALL_HEAD.exec(buffer)
      if (head === null) {
        const waiting = !final && lead.length <= MAX_TAG_WAIT && FUNCTION_CALL_HEAD_PREFIX.test(lead)
        return waiting ? { kind: 'wait' } : { kind: 'literal' }
      }
      const tool = this.tools.get(head[1])
      if (tool === undefined) return { kind: 'literal' }
      held.tool = tool
      held.args = {}
      held.count = 0
      held.cursor = FUNCTION_CALL_HEAD.lastIndex
      held.end = held.cursor
      held.param = null
    }
    const properties = held.tool.parameters?.properties ?? {}
    for (;;) {
      const param = held.param
      if (param !== null) {
        param.closeRe.lastIndex = Math.max(param.valueStart, param.scanned - 48)
        const close = param.closeRe.exec(buffer)
        if (close === null) {
          param.scanned = buffer.length
          if (!final && buffer.length <= MAX_ELEMENT) return { kind: 'wait' }
          // A parameter cut off mid-value: remove the call, do not run it.
          return { kind: 'call', length: buffer.length, call: undefined }
        }
        held.args[param.name] = coerce(buffer.slice(param.valueStart, close.index), param.attrs, properties[param.name])
        held.count += 1
        held.cursor = held.end = close.index + close[0].length
        held.param = null
        continue
      }
      WHITESPACE.lastIndex = held.cursor
      WHITESPACE.exec(buffer)
      if (WHITESPACE.lastIndex >= buffer.length) {
        if (!final && buffer.length <= MAX_ELEMENT) return { kind: 'wait' }
        break
      }
      PARAMETER_OPEN.lastIndex = held.cursor
      const open = PARAMETER_OPEN.exec(buffer)
      if (open !== null) {
        held.param = {
          name: open[2],
          attrs: open[3],
          valueStart: PARAMETER_OPEN.lastIndex,
          scanned: PARAMETER_OPEN.lastIndex,
          closeRe: new RegExp(`</${DSML}${open[1]}\\s*>`, 'ig'),
        }
        continue
      }
      FUNCTION_CALL_CLOSE.lastIndex = held.cursor
      if (FUNCTION_CALL_CLOSE.exec(buffer) !== null) {
        held.end = FUNCTION_CALL_CLOSE.lastIndex
        break
      }
      // A partial tag may still become a parameter or the closing tag.
      const rest = buffer.slice(WHITESPACE.lastIndex)
      if (!final && rest.length < 64 && /^<[^<>]*$/.test(rest)) return { kind: 'wait' }
      break
    }
    // Ends after the last consumed element; the text after it stays (spacing included).
    const call = held.count > 0 ? { name: held.tool.name, args: held.args } : undefined
    return { kind: 'call', length: held.end, call }
  }

  /**
   * A chat-template tool token at the start of the buffer. A begin token
   * followed by `NAME<｜tool▁sep｜>` opens a call; any other tool token
   * (a stray begin before prose, `tool▁sep`, `tool▁call▁end`) is removed.
   * @param {object} state - block state.
   * @param {RegExpExecArray} token - NATIVE_TOKEN match.
   * @param {boolean} final - whether the block has ended.
   * @returns {object} decision, as for matchMarkup.
   */
  matchNative(state, token, final) {
    const buffer = state.buffer
    const length = token[0].length
    if (buffer[1] === '/' || !NATIVE_BEGIN.test(token[1])) return { kind: 'drop', length }
    NATIVE_HEAD.lastIndex = length
    const head = NATIVE_HEAD.exec(buffer)
    if (head === null) {
      const rest = buffer.slice(length)
      const waiting = !final && rest.length <= MAX_TAG_WAIT && NATIVE_HEAD_PREFIX.test(rest)
      return waiting ? { kind: 'wait' } : { kind: 'drop', length }
    }
    state.held = { shape: { form: 'native' }, name: head[1], openLength: length, cursor: NATIVE_HEAD.lastIndex, json: null }
    return this.resumeNative(state, final)
  }

  /**
   * Arguments of a template-token call: one JSON object, found by bracket
   * matching because the closing token is often missing. Scanning resumes
   * where it stopped.
   * @param {object} state - block state with `held` set (form `native`).
   * @param {boolean} final - whether the block has ended.
   * @returns {object} decision, as for matchMarkup.
   */
  resumeNative(state, final) {
    const held = state.held
    const buffer = state.buffer
    const waitable = !final && buffer.length <= MAX_ELEMENT
    if (held.json === null) {
      let cursor = held.cursor
      if (held.name === 'function' && !this.tools.has('function')) {
        NATIVE_V3_NAME.lastIndex = cursor
        const name = NATIVE_V3_NAME.exec(buffer)
        if (name === null || NATIVE_V3_NAME.lastIndex >= buffer.length) return waitable ? { kind: 'wait' } : { kind: 'call', length: held.cursor, call: undefined }
        held.name = name[1]
        cursor = held.cursor = NATIVE_V3_NAME.lastIndex
      }
      NATIVE_ARGS.lastIndex = cursor
      const args = NATIVE_ARGS.exec(buffer)
      if (args === null) {
        const rest = buffer.slice(cursor)
        if (waitable && rest.length < 64 && /^\s*(?:`{1,3}[\w-]*\s*)?$/.test(rest)) return { kind: 'wait' }
        // No arguments: remove the tokens and the name, keep what follows.
        return { kind: 'call', length: cursor, call: undefined }
      }
      const start = NATIVE_ARGS.lastIndex - 1
      held.json = { start, pos: start, depth: 0, quoted: false, escaped: false, end: -1, cut: false, fenced: args[1] !== undefined }
    }
    const scan = held.json
    if (scan.end === -1) {
      let i = scan.pos
      while (i < buffer.length) {
        if (scan.escaped) {
          scan.escaped = false
          i += 1
          continue
        }
        // Jump to the next character that matters (native regex scan, not a JS loop per character).
        const next = scan.quoted ? JSON_IN_STRING : JSON_OUTSIDE
        next.lastIndex = i
        if (next.exec(buffer) === null) {
          i = buffer.length
          break
        }
        i = next.lastIndex - 1
        const ch = buffer.charCodeAt(i)
        if (scan.quoted) {
          if (ch === 0x5c) scan.escaped = true
          else scan.quoted = false
        } else if (ch === 0x22) scan.quoted = true
        else if (ch === 0x7b || ch === 0x5b) scan.depth += 1
        else if (ch === 0x7d || ch === 0x5d) {
          scan.depth -= 1
          if (scan.depth === 0) {
            scan.end = i + 1
            break
          }
        } else if (i + 1 === buffer.length && !final) {
          // A `<` at the very end: wait to see whether a template token starts here.
          break
        } else if (buffer.charCodeAt(i + 1) === 0xff5c) {
          // A template token outside any string: the arguments were cut off.
          scan.end = i
          scan.cut = true
          break
        }
        i += 1
      }
      scan.pos = i
      if (scan.end === -1) {
        // Cut off mid-arguments: remove the call, do not run it.
        return waitable ? { kind: 'wait' } : { kind: 'call', length: buffer.length, call: undefined }
      }
    }
    if (scan.cut) return { kind: 'call', length: scan.end, call: undefined }
    let end = scan.end
    if (scan.fenced) {
      NATIVE_FENCE_CLOSE.lastIndex = end
      if (NATIVE_FENCE_CLOSE.exec(buffer) !== null) end = NATIVE_FENCE_CLOSE.lastIndex
      else if (waitable && /^\s*`{0,2}$/.test(buffer.slice(end))) return { kind: 'wait' }
    }
    let args
    try {
      args = JSON.parse(buffer.slice(scan.start, scan.end))
    } catch {
      args = undefined
    }
    const tool = this.tools.get(held.name)
    const usable = tool !== undefined && args !== null && typeof args === 'object' && !Array.isArray(args)
    // The tokens make it call markup either way; an unknown tool or broken JSON is removed, not run.
    return { kind: 'call', length: end, call: usable ? { name: tool.name, args } : undefined }
  }

  /**
   * Decide whether an opening tag introduces a call element.
   * @param {string} tag - tag name.
   * @param {string} attrs - attribute text.
   * @returns {{ form: 'invoke'|'loose'|'json'|'bare'|'named', tool?: any } | undefined} call shape.
   */
  callShape(tag, attrs) {
    const lower = tag.toLowerCase()
    if (lower === 'invoke' || lower === 'usage' || lower === 'tool_use') {
      const name = attribute(attrs, 'name') ?? attribute(attrs, 'tool')
      // No tool name at all: the parameters have to say which tool it is.
      if (name === undefined) return attrs.trim() === '' ? { form: 'anonymous', nameless: lower === 'invoke' } : undefined
      const tool = this.tools.get(name)
      return tool === undefined ? undefined : { form: 'invoke', tool }
    }
    if (lower === 'tool_call') return attrs.trim() === '' ? { form: 'json' } : undefined
    // `<function_call>bash</function_call><function_parameter …>` or `<function_call>{json}</function_call>`.
    if (lower === 'function_call' && attrs.trim() === '') return { form: 'named' }
    if (attrs.trim() !== '') {
      // A misspelled invoke, e.g. `<original name="bash">…</invoke>`: only with a
      // real tool name and a pure-parameter body.
      const name = attribute(attrs, 'name') ?? attribute(attrs, 'tool')
      const tool = name === undefined ? undefined : this.tools.get(name)
      return tool === undefined ? undefined : { form: 'loose', tool }
    }
    const tool = this.tools.get(tag)
    // A misnamed tag with a pure-parameter body, e.g. `<issue><parameter …>…</invoke>`.
    return tool === undefined ? { form: 'anonymous' } : { form: 'bare', tool }
  }

  /**
   * The one request tool that accepts exactly these parameters.
   * @param {string[]} names - parameter names written in the markup.
   * @returns {any | undefined} the tool, or undefined when none or several fit.
   */
  inferTool(names) {
    if (names.length === 0) return undefined
    let found
    for (const tool of this.tools.values()) {
      const properties = tool.parameters?.properties ?? {}
      const required = Array.isArray(tool.parameters?.required) ? tool.parameters.required : []
      if (!names.every(name => Object.hasOwn(properties, name))) continue
      if (!required.every(name => names.includes(name))) continue
      if (found !== undefined) return undefined
      found = tool
    }
    return found
  }

  /**
   * Parse a call element body.
   * @param {{ form: 'invoke'|'json'|'bare', tool?: any }} shape - from callShape.
   * @param {string} body - element body.
   * @returns {{ name: string, args: Record<string, unknown> } | undefined | null}
   *   a call; `undefined` for recognized-but-unusable markup (removed, not run);
   *   `null` when the element is not call markup after all (kept as text).
   */
  parseCall(shape, body) {
    if (shape.form === 'json') {
      let value
      try {
        value = JSON.parse(body.trim())
      } catch {
        return null
      }
      const name = value?.name
      const tool = typeof name === 'string' ? this.tools.get(name) : undefined
      if (tool === undefined) return null
      const args = value.arguments ?? value.parameters ?? {}
      if (typeof args === 'string') {
        try {
          return { name, args: JSON.parse(args) }
        } catch {
          return undefined
        }
      }
      return args !== null && typeof args === 'object' && !Array.isArray(args) ? { name, args } : undefined
    }
    if (shape.form === 'anonymous') {
      const raw = parseParameters(body, undefined)
      const tool = raw === undefined ? undefined : this.inferTool(Object.keys(raw))
      if (tool === undefined) return shape.nameless && raw !== undefined && Object.keys(raw).length > 0 ? undefined : null
      return { name: tool.name, args: parseParameters(body, tool) }
    }
    const args = parseParameters(body, shape.tool)
    if (shape.form === 'bare' || shape.form === 'loose') {
      // `<bash>ls</bash>` style shorthand is prose-like and ambiguous: keep it.
      if (args === undefined || Object.keys(args).length === 0) return null
      return { name: shape.tool.name, args }
    }
    // An invoke naming a known tool is always markup; a broken body is removed but not run.
    return args === undefined ? undefined : { name: shape.tool.name, args }
  }

  /** Emit collected calls as real tool-call blocks when the response sent none. */
  emitSalvaged() {
    const calls = this.calls
    this.calls = []
    if (!this.salvage || this.sawToolCall || calls.length === 0) return
    const seen = new Set()
    for (const call of calls) {
      const key = callKey(call)
      if (seen.has(key)) continue
      seen.add(key)
      const index = this.synthetic++
      const id = `call_guard_${Date.now().toString(36)}_${(this.callSeq++).toString(36)}`
      const args = JSON.stringify(call.args)
      this.emittedBlock = true
      this.out.push({ type: 'block-start', index, blockType: 'tool-call' })
      this.out.push({ type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: args })
      this.out.push({ type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: args } })
      this.salvaged += 1
    }
    if (this.debug && this.salvaged > 0) {
      console.warn(`[dsh-thinking-guard] salvaged ${this.salvaged} leaked tool call(s)`)
    }
  }
}
