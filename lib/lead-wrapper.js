/**
 * Lead-wrapper guard: a text block wrapped whole in a tag the model made up.
 *
 * Besides `<thinking>`, the same relays let the model wrap a progress note in
 * an invented tag, in any language:
 *
 *   <概述>
 *   用户想新建一个任务……我已经检查了重复项。现在开始创建。
 *   </概述>
 *   [tool call]
 *
 * The tag name carries no reliable meaning, so the decision rests on shape and
 * on what follows the block:
 * - the block opens with an unknown tag and that tag closes the whole block;
 * - a tool call or another block follows -> it was a preamble: reasoning
 *   (dropped in `strip` mode);
 * - the response ends there -> it is the answer: the tags are removed and the
 *   content stays visible text;
 * - text follows the closing tag in the same block -> the tags are removed.
 *
 * HTML element names, capitalized JSX components, tags with attributes and
 * anything not at the start of a block are left alone.
 */

/** Element names that legitimately open an answer written as HTML. */
const HTML = new Set([
  'a', 'abbr', 'address', 'article', 'aside', 'audio', 'b', 'blockquote', 'body', 'br', 'button', 'canvas',
  'caption', 'center', 'cite', 'code', 'col', 'dd', 'del', 'details', 'dfn', 'dialog', 'div', 'dl', 'dt', 'em',
  'figcaption', 'figure', 'font', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'header', 'hr',
  'html', 'i', 'iframe', 'img', 'input', 'ins', 'kbd', 'label', 'li', 'main', 'mark', 'nav', 'ol', 'p',
  'picture', 'pre', 'q', 's', 'samp', 'script', 'section', 'select', 'small', 'span', 'strong', 'style', 'sub',
  'summary', 'sup', 'svg', 'table', 'tbody', 'td', 'template', 'textarea', 'tfoot', 'th', 'thead', 'time',
  'title', 'tr', 'u', 'ul', 'var', 'video',
])

const OPEN = /^\s{0,64}<([\p{L}_][\p{L}\p{N}_-]{0,23})>/u
/** A closing tag at the start of a block; alone it is a stray, e.g. a whole block `</continue>`. */
const LONE_CLOSE = /^\s{0,64}<\/([\p{L}_][\p{L}\p{N}_-]{0,23})\s*>/u
const MAY_BECOME_TAG = /^\s{0,64}(?:<\/?(?:[\p{L}_][\p{L}\p{N}_-]{0,23})?)?$/u
/** A wrapper longer than this is released untouched. */
const MAX_WRAPPED = 8000

/**
 * @param {string} name - candidate tag name.
 * @returns {boolean} whether the name can be an invented wrapper.
 */
function isWrapperName(name) {
  if (/^[A-Z]/.test(name)) return false
  return !HTML.has(name.toLowerCase())
}

/**
 * Rewrites text blocks that are wrapped whole in an invented tag.
 */
export class LeadWrapperGuard {
  /**
   * @param {object} [options] - configuration.
   * @param {'split'|'strip'} [options.mode] - keep a preamble as reasoning, or drop it.
   * @param {boolean} [options.debug] - log each rewrite.
   */
  constructor(options = {}) {
    this.mode = options.mode === 'strip' ? 'strip' : 'split'
    this.debug = options.debug === true
    /** @type {Map<number, any>} */
    this.blocks = new Map()
    /** A wrapped block waiting to learn what follows it. */
    this.pending = null
    /** Chunks held behind the pending block (usage). */
    this.held = []
    this.out = []
    this.rewritten = 0
  }

  /**
   * Feed one chunk.
   * @param {object} chunk - a StreamChunk.
   * @returns {object[]} chunks to emit.
   */
  push(chunk) {
    this.out = []
    if (this.pending !== null) {
      if (chunk.type === 'usage') {
        this.held.push(chunk)
        return this.out
      }
      // Anything but the end of the response means the wrapper was a preamble.
      this.resolvePending(chunk.type === 'finish' ? 'text' : 'reasoning')
    }
    this.route(chunk)
    return this.out
  }

  /**
   * End of stream.
   * @returns {object[]} remaining chunks.
   */
  flush() {
    this.out = []
    for (const state of this.blocks.values()) {
      if (!state.done) this.endBlock(state, { type: 'block-end', index: state.index, block: { type: 'text', text: state.buffer } })
    }
    if (this.pending !== null) this.resolvePending('text')
    return this.out
  }

  route(chunk) {
    if (chunk.type === 'block-start' && chunk.blockType === 'text') {
      this.blocks.set(chunk.index, { index: chunk.index, phase: 'lead', buffer: '', start: chunk, done: false, altered: false, emitted: '' })
      return
    }
    if (chunk.type === 'text-delta') {
      const state = this.blocks.get(chunk.index)
      if (state === undefined || state.phase === 'pass') {
        if (state !== undefined) state.emitted += chunk.text
        this.out.push(chunk)
        return
      }
      state.buffer += chunk.text
      this.advance(state)
      return
    }
    if (chunk.type === 'block-end') {
      const state = this.blocks.get(chunk.index)
      if (state !== undefined && !state.done) {
        this.endBlock(state, chunk)
        return
      }
    }
    this.out.push(chunk)
  }

  /** Release a block as ordinary text from here on. */
  release(state) {
    state.phase = 'pass'
    state.emitted = state.buffer
    this.out.push(state.start)
    if (state.buffer.length > 0) this.out.push({ type: 'text-delta', index: state.index, text: state.buffer })
  }

  advance(state) {
    if (state.phase === 'lead') {
      const open = OPEN.exec(state.buffer)
      const close = open === null ? LONE_CLOSE.exec(state.buffer) : null
      if (open !== null && isWrapperName(open[1])) {
        state.phase = 'inside'
        state.name = open[1]
        state.openEnd = open[0].length
        state.close = new RegExp(`</${open[1].replace(/[-]/g, '\\-')}\\s*>`, 'iu')
      } else if (close !== null && isWrapperName(close[1])) {
        // Wait: a block made of this closing tag alone is a stray.
        if (state.buffer.slice(close[0].length).trim().length > 0) this.release(state)
        return
      } else if (open !== null || close !== null || !MAY_BECOME_TAG.test(state.buffer)) {
        this.release(state)
        return
      } else {
        return
      }
    }
    if (state.phase === 'inside') {
      const close = state.close.exec(state.buffer.slice(state.openEnd))
      if (close !== null) {
        state.phase = 'after'
        state.closeStart = state.openEnd + close.index
        state.closeEnd = state.closeStart + close[0].length
      } else if (state.buffer.length > MAX_WRAPPED) {
        this.release(state)
        return
      }
    }
    if (state.phase === 'after' && state.buffer.slice(state.closeEnd).trim().length > 0) {
      // Text after the wrapper: only remove the tags, from here on stream through.
      const content = state.buffer.slice(state.openEnd, state.closeStart).replace(/^\s+/, '')
      state.buffer = content + state.buffer.slice(state.closeEnd)
      state.altered = true
      this.note('unwrapped')
      this.release(state)
    }
  }

  endBlock(state, chunk) {
    state.done = true
    if (state.phase === 'pass') {
      // The assembler trusts block-end text over deltas: restate it after a rewrite.
      this.out.push(state.altered ? { ...chunk, block: { type: 'text', text: state.emitted } } : chunk)
      return
    }
    const strayClose = state.phase === 'lead' ? LONE_CLOSE.exec(state.buffer) : null
    const lone = (state.phase === 'inside' && state.buffer.slice(state.openEnd).trim().length === 0)
      || (strayClose !== null && isWrapperName(strayClose[1]) && state.buffer.slice(strayClose[0].length).trim().length === 0)
    if (lone) {
      // The block is one bare tag (`<continue>`, `</continue>`): drop it when
      // more follows; keep it when it is all the response has.
      this.pending = { index: state.index, content: '', original: state.buffer }
      return
    }
    if (state.phase !== 'after') {
      // Never closed, or never a wrapper: unchanged.
      this.release(state)
      this.out.push(chunk)
      return
    }
    // Wrapped whole: what follows decides between preamble and answer.
    this.pending = { index: state.index, content: state.buffer.slice(state.openEnd, state.closeStart).trim(), original: state.buffer }
  }

  resolvePending(kind) {
    const { index, content, original } = this.pending
    this.pending = null
    const held = this.held
    this.held = []
    // Nothing inside the tags and nothing after them: keep the text rather than
    // leave an empty response.
    const text = content.length === 0 && kind === 'text' ? original : content
    if (text.length > 0 && !(kind === 'reasoning' && this.mode === 'strip')) {
      this.out.push({ type: 'block-start', index, blockType: kind })
      this.out.push({ type: kind === 'reasoning' ? 'reasoning-delta' : 'text-delta', index, text })
      this.out.push({ type: 'block-end', index, block: { type: kind, text } })
    }
    this.note(kind === 'reasoning' ? 'preamble' : 'answer')
    this.out.push(...held)
  }

  note(what) {
    this.rewritten += 1
    if (this.debug) console.warn(`[dsh-thinking-guard] rewrote a lead wrapper tag (${what})`)
  }
}
