import assert from 'node:assert/strict'
import test from 'node:test'
import { ThinkingGuard, guardStream, normalizeTags } from '../lib/guard.js'

/** Minimal replica of @deepseek-ai/dsh-llm BlockAssembler ordering rules. */
function assemble(chunks) {
  const order = []
  const partials = new Map()
  const ensure = (index, type) => {
    let partial = partials.get(index)
    if (partial === undefined) {
      partial = { type, text: '', block: undefined }
      partials.set(index, partial)
      order.push(index)
    }
    return partial
  }
  for (const chunk of chunks) {
    if (chunk.type === 'block-start') {
      if (!partials.has(chunk.index)) ensure(chunk.index, chunk.blockType)
    } else if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      const partial = ensure(chunk.index, chunk.type === 'text-delta' ? 'text' : 'reasoning')
      if (partial.block !== undefined) continue
      partial.text += chunk.text
    } else if (chunk.type === 'block-end') {
      const partial = ensure(chunk.index, chunk.block.type)
      if (partial.block !== undefined) continue
      partial.block = chunk.block
    }
  }
  return order.map(index => {
    const partial = partials.get(index)
    return partial.block ?? { type: partial.type, text: partial.text }
  })
}

/** Build the chunk stream a leaking adapter emits for one text block. */
function textBlock(index, text, parts = 1) {
  const chunks = [{ type: 'block-start', index, blockType: 'text' }]
  const size = Math.ceil(text.length / parts)
  for (let offset = 0; offset < text.length; offset += size) {
    chunks.push({ type: 'text-delta', index, text: text.slice(offset, offset + size) })
  }
  chunks.push({ type: 'block-end', index, block: { type: 'text', text } })
  return chunks
}

function run(chunks, options) {
  const guard = new ThinkingGuard(options)
  const out = []
  for (const chunk of chunks) out.push(...guard.push(chunk))
  out.push(...guard.flush())
  return { chunks: out, blocks: assemble(out) }
}

test('plain answer passes through unchanged', () => {
  const input = textBlock(0, '这是一个正常回答，没有任何标签。', 3)
  const { blocks } = run(input)
  assert.deepEqual(blocks, [{ type: 'text', text: '这是一个正常回答，没有任何标签。' }])
})

test('leaked thinking becomes a reasoning block, answer stays text', () => {
  const text = '<thinking>用户要一份大纲。先想结构。</thinking>\n\n先看三条主线：\n1. 现状\n2. 差距'
  const { blocks } = run(textBlock(0, text, 4))
  assert.equal(blocks.length, 2)
  assert.deepEqual(blocks[0], { type: 'reasoning', text: '用户要一份大纲。先想结构。' })
  assert.deepEqual(blocks[1], { type: 'text', text: '\n\n先看三条主线：\n1. 现状\n2. 差距' })
})

test('tag split across deltas is still recognized', () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '<th' },
    { type: 'text-delta', index: 0, text: 'inking>secret plan' },
    { type: 'text-delta', index: 0, text: '</think' },
    { type: 'text-delta', index: 0, text: 'ing>visible' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '<thinking>secret plan</thinking>visible' } },
  ]
  const { blocks } = run(chunks)
  assert.deepEqual(blocks, [
    { type: 'reasoning', text: 'secret plan' },
    { type: 'text', text: 'visible' },
  ])
})

test('unterminated thinking keeps everything as reasoning', () => {
  const { blocks } = run(textBlock(0, '<thinking>truncated internal plan', 2))
  assert.deepEqual(blocks, [{ type: 'reasoning', text: 'truncated internal plan' }])
})

test('empty and whitespace-only text blocks are dropped', () => {
  const empty = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '' } },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: '\n\n' },
    { type: 'block-end', index: 1, block: { type: 'text', text: '\n\n' } },
  ]
  assert.deepEqual(run(empty).blocks, [])
})

test('strip mode drops leaked thinking entirely', () => {
  const { blocks } = run(textBlock(0, '<thinking>internal</thinking>answer only', 3), { mode: 'strip' })
  assert.deepEqual(blocks, [{ type: 'text', text: 'answer only' }])
})

test('strip mode drops a fully leaked block', () => {
  const { blocks } = run(textBlock(0, '<thinking>only internal monologue</thinking>', 2), { mode: 'strip' })
  assert.deepEqual(blocks, [])
})

test('analysis tags are handled too', () => {
  const { blocks } = run(textBlock(0, '<analysis>let me think</analysis>final answer', 2))
  assert.deepEqual(blocks, [
    { type: 'reasoning', text: 'let me think' },
    { type: 'text', text: 'final answer' },
  ])
})

test('tool calls keep their position after a rewritten block', () => {
  const input = [
    ...textBlock(0, '<thinking>plan</thinking>call it', 2),
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: 'call_1', name: 'bash', argumentsDelta: '{"command":"ls"}' },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{"command":"ls"}' } },
    { type: 'finish', reason: { kind: 'tool-use' } },
  ]
  const { chunks, blocks } = run(input)
  assert.deepEqual(blocks.map(block => block.type), ['reasoning', 'text', 'tool-call'])
  assert.equal(blocks[2].id, 'call_1')
  assert.equal(chunks.at(-1).type, 'finish')
})

test('text block start is resolved before an interleaved reasoning block', () => {
  const input = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'answer in progress' },
    { type: 'block-start', index: 1, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 1, text: 'native thinking' },
    { type: 'block-end', index: 1, block: { type: 'reasoning', text: 'native thinking' } },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'answer in progress' } },
  ]
  const { blocks } = run(input)
  assert.deepEqual(blocks, [
    { type: 'text', text: 'answer in progress' },
    { type: 'reasoning', text: 'native thinking' },
  ])
})

test('guardStream pipes an async source', async () => {
  async function* source() {
    yield* textBlock(0, '<thinking>hidden</thinking>shown', 3)
  }
  const out = []
  for await (const chunk of guardStream(source())) out.push(chunk)
  assert.deepEqual(assemble(out), [
    { type: 'reasoning', text: 'hidden' },
    { type: 'text', text: 'shown' },
  ])
})

test('tags quoted inside prose are left alone', () => {
  const text = '那段模型输出里出现了 `</thinking>` 和 `<thinking>` 这样的字面标签，所以界面很难读。'
  assert.deepEqual(run(textBlock(0, text, 5)).blocks, [{ type: 'text', text }])
})

test('a block opening with an inline-code tag is not thinking', () => {
  const text = '`<thinking>` 是这次泄漏的形态。'
  assert.deepEqual(run(textBlock(0, text, 3)).blocks, [{ type: 'text', text }])
})

test('mid-stream tags only split when midStream is enabled', () => {
  const text = 'answer first<thinking>later reasoning</thinking>and more'
  assert.deepEqual(run(textBlock(0, text, 4)).blocks, [{ type: 'text', text }])
  assert.deepEqual(run(textBlock(0, text, 4), { midStream: true }).blocks, [
    { type: 'text', text: 'answer first' },
    { type: 'reasoning', text: 'later reasoning' },
    { type: 'text', text: 'and more' },
  ])
})

test('thought tags are recognized by default', () => {
  const { blocks } = run(textBlock(0, '<thought>inner</thought>outer', 2))
  assert.deepEqual(blocks, [
    { type: 'reasoning', text: 'inner' },
    { type: 'text', text: 'outer' },
  ])
})

test('later tags inside a confirmed leak block still split', () => {
  const text = '<thinking>first</thinking>mid<thinking>second</thinking>tail'
  assert.deepEqual(run(textBlock(0, text, 4)).blocks, [
    { type: 'reasoning', text: 'first' },
    { type: 'text', text: 'mid' },
    { type: 'reasoning', text: 'second' },
    { type: 'text', text: 'tail' },
  ])
})

test('an answer that merely mentions the closing tag is untouched', () => {
  const text = '修复方式：把 `</thinking>` 之前的内容搬进 reasoning 块。'
  assert.deepEqual(run(textBlock(0, text, 3)).blocks, [{ type: 'text', text }])
})

test('normalizeTags rejects junk and falls back to defaults', () => {
  assert.deepEqual(normalizeTags([' Thinking ', '../etc', 'analysis', 'thinking']).map(tag => tag.name), ['thinking', 'analysis'])
  assert.deepEqual(normalizeTags([]).map(tag => tag.name), ['thinking', 'analysis', 'thought'])
  assert.deepEqual(normalizeTags(['思考', 'think']).map(tag => tag.name), ['思考', 'think'])
})

test('configured CJK tag names work like any other', () => {
  const { blocks } = run(textBlock(0, '<思考>先想一下</思考>答案', 3), { tags: ['思考'] })
  assert.deepEqual(blocks, [
    { type: 'reasoning', text: '先想一下' },
    { type: 'text', text: '答案' },
  ])
})
