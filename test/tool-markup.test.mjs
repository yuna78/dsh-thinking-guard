import assert from 'node:assert/strict'
import test from 'node:test'
import { ReplayAligner, ThinkingGuard, guardStream } from '../lib/guard.js'

/** Tool schemas shaped like the DSH request header. */
const TOOLS = [
  {
    name: 'bash',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string' }, description: { type: 'string' }, timeoutMs: { type: 'number' } },
      required: ['command', 'description'],
    },
  },
  {
    name: 'edit',
    parameters: {
      type: 'object',
      properties: { file_path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } },
      required: ['file_path', 'old_string', 'new_string'],
    },
  },
  {
    name: 'read',
    parameters: { type: 'object', properties: { file_path: { type: 'string' }, limit: { type: 'number' } }, required: ['file_path'] },
  },
  { name: 'list_agents', parameters: { type: 'object', properties: {} } },
]

function assemble(chunks) {
  const order = []
  const parts = new Map()
  const ensure = (index, type) => {
    let part = parts.get(index)
    if (part === undefined) {
      part = { type, text: '', args: '', id: undefined, name: undefined, block: undefined }
      parts.set(index, part)
      order.push(index)
    }
    return part
  }
  for (const chunk of chunks) {
    if (chunk.type === 'block-start') ensure(chunk.index, chunk.blockType)
    else if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      const part = ensure(chunk.index, chunk.type === 'text-delta' ? 'text' : 'reasoning')
      if (part.block === undefined) part.text += chunk.text
    } else if (chunk.type === 'tool-call-delta') {
      const part = ensure(chunk.index, 'tool-call')
      if (part.block === undefined) {
        part.id = chunk.id
        part.name = chunk.name ?? part.name
        part.args += chunk.argumentsDelta
      }
    } else if (chunk.type === 'block-end') {
      const part = ensure(chunk.index, chunk.block.type)
      if (part.block === undefined) part.block = chunk.block
    }
  }
  return order.map(index => {
    const part = parts.get(index)
    if (part.block !== undefined) return part.block
    if (part.type === 'tool-call') return { type: 'tool-call', id: part.id, name: part.name, arguments: part.args }
    return { type: part.type, text: part.text }
  })
}

/** One text block, split into `size`-character deltas, then finish. */
function response(text, { size = 3, finish = 'stop', replayState, extra = [] } = {}) {
  const chunks = [{ type: 'block-start', index: 0, blockType: 'text' }]
  for (let offset = 0; offset < text.length; offset += size) {
    chunks.push({ type: 'text-delta', index: 0, text: text.slice(offset, offset + size) })
  }
  chunks.push({ type: 'block-end', index: 0, block: { type: 'text', text } })
  chunks.push(...extra)
  chunks.push({ type: 'finish', reason: { kind: finish }, ...(replayState ? { replayState } : {}) })
  return chunks
}

async function run(chunks, options = {}) {
  async function* source() {
    yield* chunks
  }
  const out = []
  for await (const chunk of guardStream(source(), { tools: TOOLS, ...options })) out.push(chunk)
  const blocks = assemble(out)
  const view = blocks.map(block => (block.type === 'tool-call'
    ? { type: 'tool-call', name: block.name, args: JSON.parse(block.arguments) }
    : block))
  return { out, blocks, view, finish: out.find(chunk => chunk.type === 'finish') }
}

const USAGE_LEAK = '<usage tool="bash"><parameter name="command">cd ui && grep -n "767.98" src/styles/globals.css | head -8</parameter>\n'
  + '<parameter name="description">Find the narrow-screen CSS block</parameter>\n</usage>'

test('a text-only usage-tag call becomes a real tool call (the turn no longer stalls)', async () => {
  const replayState = {
    response: { kind: 'pi-ai', version: 2, api: 'openai-completions', provider: 'awesome', model: 'm', stopReason: 'stop' },
    blocks: [{ type: 'text' }],
  }
  const { view, out, finish } = await run(response(USAGE_LEAK, { replayState }))
  assert.deepEqual(view, [{
    type: 'tool-call',
    name: 'bash',
    args: { command: 'cd ui && grep -n "767.98" src/styles/globals.css | head -8', description: 'Find the narrow-screen CSS block' },
  }])
  assert.equal(out.at(-1).type, 'finish')
  assert.deepEqual(finish.replayState.blocks, [{ type: 'tool-call' }])
  assert.equal(finish.replayState.response.stopReason, 'toolUse')
})

test('intact DSML markup is parsed, string="false" values are JSON', async () => {
  const text = '先读文件。\n\n<｜DSML｜function_calls>\n<｜DSML｜invoke name="read">\n'
    + '<｜DSML｜parameter name="file_path" string="true">a.txt</｜DSML｜parameter>\n'
    + '<｜DSML｜parameter name="limit" string="false">20</｜DSML｜parameter>\n'
    + '</｜DSML｜invoke>\n</｜DSML｜function_calls>'
  const { view } = await run(response(text, { size: 4 }))
  assert.deepEqual(view, [
    { type: 'text', text: '先读文件。' },
    { type: 'tool-call', name: 'read', args: { file_path: 'a.txt', limit: 20 } },
  ])
})

test('mangled DSML residue: monologue becomes reasoning, repeated calls run once', async () => {
  const call = '<invoke name="bash">\n<parameter name="command">ls tests | head -30</parameter>\n'
    + '<parameter name="description">List tests</parameter>\n<parameter name="timeoutMs">300000</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>'
  const again = '<invoke name="bash">\n<parameter name="command">ls tests | head -30</parameter>\n'
    + '<parameter name="description">List server test files</parameter>\n<parameter name="timeoutMs" string="false">300000</parameter>\n</invoke>'
  const text = `看一下测试目录。\n\n${call}\n\n<｜｜DSML｜｜>emit</｜｜DSML｜｜>\n\n${again}\n\n<｜｜DSML｜｜>Emit once, correctly.</｜｜DSML｜｜>`
  const { view } = await run(response(text, { size: 5 }))
  assert.deepEqual(view, [
    { type: 'text', text: '看一下测试目录。' },
    { type: 'reasoning', text: 'emit\n\nEmit once, correctly.' },
    { type: 'tool-call', name: 'bash', args: { command: 'ls tests | head -30', description: 'List tests', timeoutMs: 300000 } },
  ])
})

test('with a real tool call, leaked markup is removed but not run again', async () => {
  const text = '跑测试。\n\n<invoke name="bash">\n<parameter name="command">pnpm test</parameter>\n<parameter name="description">t</parameter>\n</invoke>'
  const real = [
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: 'call_real', name: 'bash', argumentsDelta: '{"command":"pnpm test","description":"t"}' },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_real', name: 'bash', arguments: '{"command":"pnpm test","description":"t"}' } },
  ]
  const { blocks } = await run(response(text, { extra: real, finish: 'tool-calls' }))
  assert.deepEqual(blocks.map(block => block.type), ['text', 'tool-call'])
  assert.equal(blocks[0].text, '跑测试。')
  assert.equal(blocks[1].id, 'call_real')
})

test('markup inside fenced or inline code is left alone', async () => {
  const text = '泄漏长这样：\n\n```xml\n<invoke name="bash">\n<parameter name="command">ls</parameter>\n</invoke>\n```\n\n'
    + '行内也是：`<invoke name="bash"><parameter name="command">ls</parameter></invoke>`。'
  const { view } = await run(response(text, { size: 2 }))
  assert.deepEqual(view, [{ type: 'text', text }])
})

test('unknown tools, shorthand tags and ordinary angle brackets pass through byte for byte', async () => {
  const text = '<invoke name="rm_everything"><parameter name="x">1</parameter></invoke>\n'
    + '<bash>rerun tests</bash>\n用 <div className="row"> 包一层，且 a < b、x<y 都成立。\n'
  const { view } = await run(response(text, { size: 1 }))
  assert.deepEqual(view, [{ type: 'text', text }])
})

test('bare tool-name tags with parameter bodies are salvaged', async () => {
  const text = '<edit>\n<parameter name="file_path">/a.ts</parameter>\n<parameter name="old_string">  foo,\n</parameter>\n'
    + '<parameter name="new_string">  bar,\n</parameter>\n</edit>'
  const { view } = await run(response(text, { size: 7 }))
  assert.deepEqual(view, [{ type: 'tool-call', name: 'edit', args: { file_path: '/a.ts', old_string: '  foo,\n', new_string: '  bar,\n' } }])
})

test('misspelled invoke tags with a real tool name are salvaged', async () => {
  const text = '<original name="bash">\n<parameter name="command">ls</parameter>\n<parameter name="description">d</parameter>\n</invoke>'
  const { view } = await run(response(text))
  assert.deepEqual(view, [{ type: 'tool-call', name: 'bash', args: { command: 'ls', description: 'd' } }])
})

test('tool_call JSON blocks are salvaged', async () => {
  const text = '<tool_call>\n{"name": "read", "arguments": {"file_path": "README.md"}}\n</tool_call>'
  const { view } = await run(response(text))
  assert.deepEqual(view, [{ type: 'tool-call', name: 'read', args: { file_path: 'README.md' } }])
})

test('toolMarkup strip removes markup without running it; off disables the stage', async () => {
  const stripped = await run(response(`先查一下。\n\n${USAGE_LEAK}`), { toolMarkup: 'strip' })
  assert.deepEqual(stripped.view, [{ type: 'text', text: '先查一下。' }])
  const off = await run(response(USAGE_LEAK), { toolMarkup: 'off' })
  assert.deepEqual(off.view, [{ type: 'text', text: USAGE_LEAK }])
})

test('max-tokens responses are not salvaged', async () => {
  const { view } = await run(response(USAGE_LEAK, { finish: 'max-tokens' }))
  assert.deepEqual(view, [])
})

test('results do not depend on how deltas are split', async () => {
  const text = `说明。\n\n<｜｜DSML｜｜>plan</｜｜DSML｜｜>\n\n${USAGE_LEAK}\n</parameter>\n</invoke>`
  const reference = JSON.stringify((await run(response(text, { size: 1000 }))).view)
  for (const size of [1, 2, 3, 7, 13]) {
    assert.equal(JSON.stringify((await run(response(text, { size }))).view), reference, `size ${size}`)
  }
  assert.deepEqual(JSON.parse(reference).map(block => block.type), ['text', 'reasoning', 'tool-call'])
})

test('an invoke that never closes loses its tag, the rest stays readable', async () => {
  const text = '先看状态。\n\n<invoke name="list_agents">\n\n<｜｜DSML｜｜>emit<｜｜DSML｜｜>自查条目已落完。'
  const { view } = await run(response(text))
  assert.deepEqual(view, [
    { type: 'text', text: '先看状态。' },
    { type: 'reasoning', text: 'emit' },
    { type: 'text', text: '自查条目已落完。' },
  ])
})

test('strip mode drops DSML monologue', async () => {
  const { view } = await run(response('答案。<｜｜DSML｜｜>inner</｜｜DSML｜｜>继续。'), { mode: 'strip' })
  assert.deepEqual(view, [{ type: 'text', text: '答案。继续。' }])
})

test('a stray closing tag at block start ends leaked thinking at the next close', () => {
  const text = '  </thinking>\n  Done. Let me summarize concisely.\n\nKeep it tight.</thinking>\n\n读了源码，结论如下。'
  const guard = new ThinkingGuard()
  const out = []
  out.push(...guard.push({ type: 'block-start', index: 0, blockType: 'text' }))
  for (let i = 0; i < text.length; i += 4) out.push(...guard.push({ type: 'text-delta', index: 0, text: text.slice(i, i + 4) }))
  out.push(...guard.push({ type: 'block-end', index: 0, block: { type: 'text', text } }))
  out.push(...guard.flush())
  assert.deepEqual(assemble(out), [
    { type: 'reasoning', text: '\n  Done. Let me summarize concisely.\n\nKeep it tight.' },
    { type: 'text', text: '\n\n读了源码，结论如下。' },
  ])
})

test('replay envelope: untouched when nothing changed, aligned when thinking was split', async () => {
  const envelope = {
    response: { kind: 'pi-ai', version: 2, api: 'openai-completions', provider: 'p', model: 'm', stopReason: 'stop' },
    blocks: [{ type: 'reasoning', thinkingSignature: 'reasoning_content' }, { type: 'text' }],
  }
  const native = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'native' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'native' } },
  ]
  const plain = await run([...native, ...response('普通回答。', { replayState: envelope }).map(chunk => (chunk.index === 0 ? { ...chunk, index: 1 } : chunk))])
  assert.equal(plain.finish.replayState, envelope)

  const leaked = await run([...native, ...response('<thinking>plan</thinking>answer', { replayState: envelope }).map(chunk => (chunk.index === 0 ? { ...chunk, index: 1 } : chunk))])
  assert.deepEqual(leaked.blocks.map(block => block.type), ['reasoning', 'reasoning', 'text'])
  assert.deepEqual(leaked.finish.replayState.blocks, [
    { type: 'reasoning', thinkingSignature: 'reasoning_content' },
    { type: 'reasoning', thinkingSignature: 'reasoning_content' },
    { type: 'text' },
  ])
})

test('ReplayAligner leaves envelopes it cannot map alone', () => {
  const aligner = new ReplayAligner()
  aligner.observeInput({ type: 'block-start', index: 0, blockType: 'text' })
  aligner.observeOutput({ type: 'block-start', index: 7, blockType: 'reasoning' })
  const mismatched = { response: {}, blocks: [{ type: 'text' }, { type: 'text' }] }
  assert.equal(aligner.align(mismatched), mismatched)
})

// ---- invented lead wrappers -------------------------------------------------

const PREAMBLE = '<概述>\n用户想新建一个 Gitee 任务，优先级为“中”。\n\n我已经检查了重复项。现在开始创建。\n</概述>'
const CREATE = [
  { type: 'block-start', index: 1, blockType: 'tool-call' },
  { type: 'tool-call-delta', index: 1, id: 'call_c', name: 'read', argumentsDelta: '{"file_path":"a"}' },
  { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_c', name: 'read', arguments: '{"file_path":"a"}' } },
]

test('a block wrapped whole in an invented tag before a tool call becomes reasoning', async () => {
  const replayState = {
    response: { kind: 'pi-ai', version: 2, api: 'openai-completions', provider: 'p', model: 'm', stopReason: 'toolUse' },
    blocks: [{ type: 'text' }, { type: 'tool-call' }],
  }
  for (const size of [1, 4, 1000]) {
    const { view, finish } = await run(response(PREAMBLE, { size, extra: CREATE, finish: 'tool-calls', replayState }))
    assert.deepEqual(view, [
      { type: 'reasoning', text: '用户想新建一个 Gitee 任务，优先级为“中”。\n\n我已经检查了重复项。现在开始创建。' },
      { type: 'tool-call', name: 'read', args: { file_path: 'a' } },
    ], `size ${size}`)
    assert.deepEqual(finish.replayState.blocks, [{ type: 'reasoning' }, { type: 'tool-call' }])
  }
})

test('a wrapped block that is the whole answer stays visible without its tags', async () => {
  const { view } = await run(response('<回答>\n你好，任务已经建好了。\n</回答>\n'))
  assert.deepEqual(view, [{ type: 'text', text: '你好，任务已经建好了。' }])
})

test('a wrapper followed by more text only loses its tags', async () => {
  const { view } = await run(response('<plan>先查重，再创建。</plan>\n\n已创建任务 #12。', { size: 2 }))
  assert.deepEqual(view, [{ type: 'text', text: '先查重，再创建。\n\n已创建任务 #12。' }])
})

test('HTML, JSX components and unclosed placeholders are not wrappers', async () => {
  for (const text of [
    '<details>\n<summary>展开</summary>\n内容\n</details>',
    '<Button variant="ghost">x</Button>',
    '<Card>\n内容\n</Card>',
    '<文件名> 是占位符，换成你自己的文件名。',
  ]) {
    const { view } = await run(response(text, { extra: CREATE, finish: 'tool-calls' }))
    assert.deepEqual(view[0], { type: 'text', text }, text)
  }
})

test('strip mode drops a wrapped preamble; leadWrappers false keeps it as text', async () => {
  const stripped = await run(response(PREAMBLE, { extra: CREATE, finish: 'tool-calls' }), { mode: 'strip' })
  assert.deepEqual(stripped.view.map(block => block.type), ['tool-call'])
  const off = await run(response(PREAMBLE, { extra: CREATE, finish: 'tool-calls' }), { leadWrappers: false })
  assert.deepEqual(off.view[0], { type: 'text', text: PREAMBLE })
})

test('usage arriving between the wrapped block and finish is kept in order', async () => {
  const chunks = response('<结论>可以。</结论>', { extra: [{ type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }] })
  const { out, view } = await run(chunks)
  assert.deepEqual(view, [{ type: 'text', text: '可以。' }])
  assert.deepEqual(out.map(chunk => chunk.type).slice(-2), ['usage', 'finish'])
})
