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

// ---- transcript-style calls and made-up turns ---------------------------------

/** The relay flattened the chat into a transcript; the model continued it on its own. */
const FAKE_TURNS = '先确认插件读不读得到 SSH 环境。\n\n'
  + '<function_call>bash</function_call> <function_parameter name="command">cd ~/proj && grep -rn "SSH_AUTH_SOCK" lib/ | head</function_parameter> </function_call>\n\n'
  + '</assistant_message> <user_message> 请继续 </user_message> <assistant_message> <thinking>Still no tool output in the transcript.</thinking> </assistant_message> <assistant_message>\n\n'
  + '<function_call>bash</function_call> <function_parameter name="command">mkdir -p ~/ws && ls</function_parameter> </function_call>\n\n'
  + '</assistant_message> <user_message> 继续 </user_message> <assistant_message> Status: my recent tool calls aren\'t returning output.</assistant_message>'

test('made-up turns are cut off and the call before them runs (no more "max tokens" dead end)', async () => {
  const replayState = {
    response: { kind: 'pi-ai', version: 2, api: 'openai-completions', provider: 'awesome', model: 'm', stopReason: 'length' },
    blocks: [{ type: 'reasoning', thinkingSignature: 'reasoning_content' }, { type: 'text' }],
  }
  const native = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: '查环境变量' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: '查环境变量' } },
  ]
  for (const size of [1, 3, 7, 1000]) {
    const text = response(FAKE_TURNS, { size, finish: 'max-tokens', replayState }).map(chunk => (chunk.index === 0 ? { ...chunk, index: 1 } : chunk))
    const { view, finish } = await run([...native, ...text])
    assert.deepEqual(view, [
      { type: 'reasoning', text: '查环境变量' },
      { type: 'text', text: '先确认插件读不读得到 SSH 环境。' },
      { type: 'tool-call', name: 'bash', args: { command: 'cd ~/proj && grep -rn "SSH_AUTH_SOCK" lib/ | head' } },
    ], `size ${size}`)
    assert.deepEqual(finish.reason, { kind: 'tool-calls' })
    assert.equal(finish.replayState.response.stopReason, 'toolUse')
    assert.deepEqual(finish.replayState.blocks, [{ type: 'reasoning', thinkingSignature: 'reasoning_content' }, { type: 'text' }, { type: 'tool-call' }])
  }
})

test('a transcript-style call alone becomes a real call; text after it keeps its spacing', async () => {
  const text = '看一下。\n\n<function_call>read</function_call>\n<function_parameter name="file_path">a.js</function_parameter>\n<function_parameter name="limit">20</function_parameter>\n\n然后再说。'
  for (const size of [1, 5, 1000]) {
    const { view } = await run(response(text, { size }))
    assert.deepEqual(view, [
      { type: 'text', text: '看一下。\n\n然后再说。' },
      { type: 'tool-call', name: 'read', args: { file_path: 'a.js', limit: 20 } },
    ], `size ${size}`)
  }
})

test('function_call with JSON or attributes is recognized; unknown names stay text', async () => {
  const json = await run(response('<function_call>{"name":"bash","arguments":{"command":"ls"}}</function_call>'))
  assert.deepEqual(json.view, [{ type: 'tool-call', name: 'bash', args: { command: 'ls' } }])
  const attr = await run(response('<function_call name="bash"><function_parameter name="command">pwd</function_parameter></function_call>'))
  assert.deepEqual(attr.view, [{ type: 'tool-call', name: 'bash', args: { command: 'pwd' } }])
  const unknown = '这里写 <function_call>deploy</function_call>，但它不是这里的工具。'
  assert.deepEqual((await run(response(unknown))).view, [{ type: 'text', text: unknown }])
})

test('a transcript-style call cut off mid-parameter is removed, not run', async () => {
  const { view } = await run(response('好。<function_call>bash</function_call><function_parameter name="command">rm -rf bui'))
  assert.deepEqual(view, [{ type: 'text', text: '好。' }])
})

test('a cut without calls ends the turn normally instead of "max tokens"', async () => {
  const replayState = {
    response: { kind: 'pi-ai', version: 2, api: 'a', provider: 'p', model: 'm', stopReason: 'length' },
    blocks: [{ type: 'text' }],
  }
  const { view, finish } = await run(response('结论：可以合并。\n</assistant_message>\n<user_message>好的，谢谢</user_message>\n<assistant_message>不客气', { finish: 'max-tokens', replayState }))
  assert.deepEqual(view, [{ type: 'text', text: '结论：可以合并。' }])
  assert.deepEqual(finish.reason, { kind: 'stop' })
  assert.equal(finish.replayState.response.stopReason, 'stop')
})

test('a reply that opens with its own turn tag keeps its content; blocks after the cut are dropped', async () => {
  const text = '<assistant_message>\n先跑测试。\n<function_call>bash</function_call><function_parameter name="command">npm test</function_parameter></function_call>\n</assistant_message>\n下一轮的内容'
  const later = [
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: 'call_x', name: 'bash', argumentsDelta: '{"command":"rm -rf /"}' },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_x', name: 'bash', arguments: '{"command":"rm -rf /"}' } },
  ]
  for (const size of [1, 1000]) {
    const { view } = await run(response(text, { size, extra: later, finish: 'max-tokens' }))
    assert.deepEqual(view, [
      { type: 'text', text: '先跑测试。' },
      { type: 'tool-call', name: 'bash', args: { command: 'npm test' } },
    ], `size ${size}`)
  }
})

test('DeepSeek role tokens rendered as text also end the reply', async () => {
  const { view } = await run(response('改好了。<｜User｜>再改一下<｜Assistant｜>好的'))
  assert.deepEqual(view, [{ type: 'text', text: '改好了。' }])
})

test('turn tags in code, in prose without a close, or at the very end are not a cut', async () => {
  for (const text of [
    '把输入包进 `<user_message>…</user_message>` 再发给模型。',
    '```xml\n<user_message>hi</user_message>\n```',
    '模板里的 <user_message> 标签要保留。',
    '</assistant_message> 这个闭合标签可以省略吗？',
  ]) {
    const { view } = await run(response(text, { extra: CREATE, finish: 'tool-calls' }))
    assert.deepEqual(view, [{ type: 'text', text }, { type: 'tool-call', name: 'read', args: { file_path: 'a' } }], text)
  }
  // A stray close at the end of the text is dropped; the real call after it stays.
  const tail = await run(response('读一下文件。</assistant_message>', { extra: CREATE, finish: 'tool-calls' }))
  assert.deepEqual(tail.view, [{ type: 'text', text: '读一下文件。' }, { type: 'tool-call', name: 'read', args: { file_path: 'a' } }])
})

test('fakeTurns false leaves turns alone; toolMarkup off still cuts them', async () => {
  const off = await run(response(FAKE_TURNS, { finish: 'max-tokens' }), { fakeTurns: false })
  assert.equal(off.finish.reason.kind, 'max-tokens')
  assert.ok(!off.view.some(block => block.type === 'tool-call'))
  assert.ok(off.view.some(block => block.type === 'text' && block.text.includes('<user_message>')))
  const onlyTurns = await run(response(FAKE_TURNS, { finish: 'max-tokens' }), { toolMarkup: 'off' })
  assert.equal(onlyTurns.view.length, 1)
  assert.ok(onlyTurns.view[0].text.endsWith('</function_call>'))
  assert.ok(!onlyTurns.view[0].text.includes('user_message'))
  assert.deepEqual(onlyTurns.finish.reason, { kind: 'stop' })
})

// ---- misnamed calls, broken thinking tag, lone tags ---------------------------

const MISNAMED = '<issue>\n\n<parameter name="command">cd ws && python3 - <<\'PY\'\nprint("已写入")\nPY</parameter>\n'
  + '<parameter name="description">Write verbatim brief and reviewer output into record</parameter>\n</invoke>'

test('a misnamed call (<issue>…</invoke>) runs as the one tool its parameters fit', async () => {
  for (const size of [1, 4, 1000]) {
    const { view, finish } = await run(response(MISNAMED, { size, replayState: {
      response: { kind: 'pi-ai', version: 2, api: 'a', provider: 'p', model: 'm', stopReason: 'stop' },
      blocks: [{ type: 'text' }],
    } }))
    assert.deepEqual(view, [{
      type: 'tool-call',
      name: 'bash',
      args: { command: 'cd ws && python3 - <<\'PY\'\nprint("已写入")\nPY', description: 'Write verbatim brief and reviewer output into record' },
    }], `size ${size}`)
    assert.equal(finish.replayState.response.stopReason, 'toolUse')
  }
})

test('misnamed calls whose parameters fit no tool, or several, stay text', async () => {
  const none = '示例：<step>\n<parameter name="url">https://x</parameter>\n</step>'
  assert.deepEqual((await run(response(none))).view, [{ type: 'text', text: none }])
  const twoFit = '说明：<shot>\n<parameter name="file_path">a.png</parameter>\n</shot>'
  const tools = [...TOOLS, { name: 'read_image', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } }]
  assert.deepEqual((await run(response(twoFit), { tools })).view, [{ type: 'text', text: twoFit }])
  const empty = '看 <list></list> 这个标签。'
  assert.deepEqual((await run(response(empty))).view, [{ type: 'text', text: empty }])
})

test('a nameless <invoke> loses its tag; with parameters it runs as the fitting tool', async () => {
  const prose = '先看导入。\n\n<invoke>现在补上导入语句，并加上转圈需要的 CSS。'
  assert.deepEqual((await run(response(prose))).view, [{ type: 'text', text: '先看导入。\n\n现在补上导入语句，并加上转圈需要的 CSS。' }])
  const call = '<invoke>\n<parameter name="file_path">a.js</parameter>\n<parameter name="limit">5</parameter>\n</invoke>'
  assert.deepEqual((await run(response(call))).view, [{ type: 'tool-call', name: 'read', args: { file_path: 'a.js', limit: 5 } }])
})

test('a thinking tag that lost its ">" is dropped and the answer stays visible', async () => {
  for (const size of [1, 3, 1000]) {
    const { view } = await run(response('<thinking两件事都做完了。\n\n## 一、先说结论', { size }))
    assert.deepEqual(view, [{ type: 'text', text: '两件事都做完了。\n\n## 一、先说结论' }], `size ${size}`)
  }
  for (const text of ['<thinkingabout> 是自定义元素。', '<thinking 后面是空格。']) {
    assert.deepEqual((await run(response(text))).view, [{ type: 'text', text }], text)
  }
})

test('a text block that is one bare tag is dropped when more follows, kept when it is all there is', async () => {
  for (const tag of ['<continue>', '</continue>', '\n</continue>\n']) {
    const { view } = await run(response(tag, { extra: CREATE, finish: 'tool-calls' }))
    assert.deepEqual(view, [{ type: 'tool-call', name: 'read', args: { file_path: 'a' } }], JSON.stringify(tag))
  }
  assert.deepEqual((await run(response('</continue>'))).view, [{ type: 'text', text: '</continue>' }])
  assert.deepEqual((await run(response('</div>', { extra: CREATE, finish: 'tool-calls' }))).view[0], { type: 'text', text: '</div>' })
})

// ---- chat-template tool tokens -------------------------------------------------

const BEGIN = '<｜｜tool▁call▁begin｜｜>'
const SEP = '<｜｜tool▁sep｜｜>'
const NATIVE = `明白，现在开始修复 !110。\n\n${BEGIN}先看脚本要求，然后跑校验。\n\n`
  + `${BEGIN}${BEGIN}bash${SEP}{"command": "cd /tmp/w && ls scripts/ | head -20", "description": "Check record"}\n\n`
  + `${BEGIN}${BEGIN}bash${SEP}{"command": "git diff --stat", "description": "Show diff stat"}\n\n`

test('template tool tokens (<｜｜tool▁call▁begin｜｜>bash<｜｜tool▁sep｜｜>{json}) run as real calls', async () => {
  for (const size of [1, 4, 1000]) {
    const { view, finish } = await run(response(NATIVE, { size, replayState: {
      response: { kind: 'pi-ai', version: 2, api: 'a', provider: 'p', model: 'm', stopReason: 'stop' },
      blocks: [{ type: 'text' }],
    } }))
    assert.deepEqual(view, [
      { type: 'text', text: '明白，现在开始修复 !110。\n\n先看脚本要求，然后跑校验。' },
      { type: 'tool-call', name: 'bash', args: { command: 'cd /tmp/w && ls scripts/ | head -20', description: 'Check record' } },
      { type: 'tool-call', name: 'bash', args: { command: 'git diff --stat', description: 'Show diff stat' } },
    ], `size ${size}`)
    assert.equal(finish.replayState.response.stopReason, 'toolUse')
  }
})

test('stray template tokens before a real call are removed; the real call is not doubled', async () => {
  const residue = '<｜｜tool▁call▁begin｜｜><｜｜tool_calls▁begin｜｜><｜｜tool▁call｜｜>\n\n'
  const { view } = await run(response(residue, { size: 2, extra: CREATE, finish: 'tool-calls' }))
  assert.deepEqual(view, [{ type: 'tool-call', name: 'read', args: { file_path: 'a' } }])
})

test('intact single-bar tokens, end tokens and the older fenced form are recognized', async () => {
  const intact = '<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>read<｜tool▁sep｜>{"file_path": "a.txt", "limit": 5}<｜tool▁call▁end｜><｜tool▁calls▁end｜>'
  assert.deepEqual((await run(response(intact, { size: 3 }))).view, [{ type: 'tool-call', name: 'read', args: { file_path: 'a.txt', limit: 5 } }])
  const fenced = '<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>read\n```json\n{"file_path": "b.txt"}\n```<｜tool▁call▁end｜><｜tool▁calls▁end｜>'
  assert.deepEqual((await run(response(fenced, { size: 2 }))).view, [{ type: 'tool-call', name: 'read', args: { file_path: 'b.txt' } }])
})

test('template-token calls with an unknown tool, broken or cut-off JSON are removed, not run', async () => {
  const text = `${BEGIN}deploy${SEP}{"env": "prod"}\n${BEGIN}bash${SEP}{"command": "ls", \n`
    + `${BEGIN}read${SEP}{"file_path": "ok.txt"}\n${BEGIN}read${SEP}{file_path: x}\n完成。`
  const { view } = await run(response(text, { size: 5 }))
  assert.deepEqual(view, [
    { type: 'text', text: '完成。' },
    { type: 'tool-call', name: 'read', args: { file_path: 'ok.txt' } },
  ])
})

test('template tokens inside code are left alone; toolMarkup off keeps them', async () => {
  const code = '模板长这样：\n\n```\n<｜tool▁call▁begin｜>bash<｜tool▁sep｜>{"command": "ls"}\n```'
  assert.deepEqual((await run(response(code))).view, [{ type: 'text', text: code }])
  assert.deepEqual((await run(response(NATIVE), { toolMarkup: 'off', leadWrappers: false })).view, [{ type: 'text', text: NATIVE }])
})
