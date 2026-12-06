# dsh-plugin-thinking-guard

把「泄漏进正文的思考」改回 reasoning 块；把「漏成正文的工具调用」改回真正的工具调用；
模型替用户往下编的对话，在编的地方截掉。

[![npm](https://img.shields.io/npm/v/dsh-plugin-thinking-guard.svg)](https://www.npmjs.com/package/dsh-plugin-thinking-guard)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-%E2%89%A50.2.1--rc.2-5b6cff.svg)](#安装)

[English](README.en.md)

## 它解决什么问题

有些 OpenAI 兼容中转（例如把 `deepseek-v4.1-flash` 转发到另一条上游的 relay）在部分请求里
不把思考放进 `reasoning_content`，而是直接写进 `content`：

```
<thinking>用户要一份大纲。先想结构……</thinking>

先看三条主线：……
```

DSH 的 LLM 适配层只会从 `reasoning_content` / `reasoning` / `reasoning_text` 三个字段取思考，
其余一律当正文。于是模型的内心独白就出现在回答里，还会被当成 assistant 正文存进历史、
在下一次请求里回放一遍（上下文膨胀 + 模型模仿这种格式，越滚越多）。

本插件挂在 `llm/stream` 这个 waterfall 上，在 agent loop 组装消息**之前**改写 chunk：
开头的 `<thinking>…</thinking>`（以及 `<analysis>…</analysis>`）被拆成独立的 reasoning 块，
后面的内容才是 text 块。因此一次改写同时修好三处：实时显示、落盘消息、后续回放。

## 第二类泄漏：工具调用漏成了正文（0.2.0 起）

同一类中转还会漏掉 DeepSeek 的**原生工具调用**。模型本来输出的是 DSML：

```
<｜DSML｜invoke name="bash">
<｜DSML｜parameter name="command" string="true">ls</｜DSML｜parameter>
</｜DSML｜invoke>
```

中转应该把它解析成 OpenAI 的 `tool_calls`，但有一部分响应没解析，原样塞进了 `content`，
特殊 token 还常被弄坏成 `<｜｜DSML｜｜>` 残渣，或者干脆只剩 `<invoke name="bash">`。
模型有时也会写成别家的格式：`<usage tool="bash">`、`<edit><parameter …>`、
`<tool_call>{json}</tool_call>`、`<function_call>bash</function_call><function_parameter …>`（0.4.0 起），
或者把聊天模板自己的调用 token 当文字吐出来：`<｜｜tool▁call▁begin｜｜>bash<｜｜tool▁sep｜｜>{json}`（0.4.2 起）。

后果：agent loop 只执行真正的 tool-call 块，看到的只有文字，就判定回答结束，
**turn 提前收工**，用户只好打「请继续」；这段标记还会作为正文回放给模型，越学越多。
某个真实会话的 40 个 turn 里有 14 个就是这样停下的。

本插件的第二道过滤（`lib/tool-markup.js`）在同一个 `llm/stream` waterfall 里处理 text 块：

- 认出的调用标记从正文里删掉；工具名必须是本次请求 `tools` 里真实存在的工具。
- 如果这次响应**没有**任何真正的工具调用，就把格式完整的调用在 `finish` 之前补发成真正的
  tool-call 块（`toolMarkup: salvage`），loop 照常执行，审批、沙箱、参数校验一样生效。
  同一调用重复写了几遍只执行一次（比较时忽略 `description`）。参数类型按 DSML 的
  `string="false"` 或工具 schema 转换（例如 `timeoutMs` 变成数字）。
- 响应里已经有真正的工具调用时，正文里的伪调用只删除、不再执行（避免重复执行）。
- `<｜｜DSML｜｜>…</｜｜DSML｜｜>` 这类残渣 token 被删掉，它们包着的自言自语（「emit」「go」）
  变成可折叠的思考块（`strip` 模式下直接丢弃）。
- 标签名写错、连工具名都没写的调用（例如 `<issue><parameter name="command">…</parameter>…</invoke>`，
  或不带 `name` 的 `<invoke>`）：只有当这组参数名**恰好只对得上一个**工具（参数都在它的 schema 里、
  必填参数都写了）时才补发，对不上或对得上好几个就原样不动（0.4.1 起）。
- 不带 `name`、后面也不是参数的 `<invoke>` 只删掉这个标签。
- 模板调用 token（`<｜tool▁call▁begin｜>NAME<｜tool▁sep｜>{json}`，竖线常被写成两条、`▁` 常变成 `_`，
  结束 token 常常没有）：按 JSON 括号配对找到参数结尾，补发成真调用；旧模板的
  `function<｜tool▁sep｜>NAME` + ```` ```json ```` 代码块也认。工具不存在、JSON 坏掉或没写完的只删不执行；
  后面跟着正文的孤立 begin token、`tool▁sep`、`tool▁call▁end` 等残渣直接删掉（0.4.2 起）。
- 代码块和行内代码里的标记一律不动；未知工具名、`<bash>ls</bash>` 这种简写、普通的尖括号也不动。
- `max-tokens` / 出错 / 中断的响应不补发调用。

改写之后，插件会同步改写 adapter 的 replay 元数据，让块数和块类型对得上。这样消息仍按原生格式
回放（思考继续作为 `reasoning_content` 发回），不会退化成丢思考的「外来消息」。

## 第三类泄漏：模型自己编的标签包着整块独白（0.3.0 起）

模型还会用一个随手起名的标签把开工前的独白整块包起来，语言、名字都不固定：

```
<概述>
用户想在某个项目里新建一个代码托管任务……我已经检查了重复项。现在开始创建。
</概述>
[工具调用]
```

标签名靠不住（下次可能是 `<小结>`、`<plan>`），所以第三道过滤（`lib/lead-wrapper.js`）看形状和上下文：

- 正文块**一开头**就是一个标签，且这个标签把**整块**包住；HTML 元素名、大写开头的 JSX 组件、
  带属性的标签不算。
- 后面紧跟工具调用（包括第二道过滤补发的）或别的块 → 这是开工前的独白，变成思考块
  （`strip` 模式下丢弃）。
- 整个回答就这一块 → 这就是答案，只去掉标签，内容照常显示，不藏起来。
- 闭合标签后面还有正文 → 只去掉标签。
- 一直不闭合（例如 `<文件名> 是占位符`）或包裹超过 8000 字 → 原样放行。

`tags` 配置现在也接受中文标签名（例如 `思考`），写进去的标签按第一类规则处理（开头即视为思考）。

## 第四类泄漏：模型自己往下编对话（0.4.0 起）

中转把整段对话压成一份带标签的文字记录喂给模型时，模型会顺着这份记录往下写：先用文字写一个
调用，然后替用户写一句「请继续」，再替自己编「工具一直没返回结果」，一路写到输出上限：

```
<function_call>bash</function_call> <function_parameter name="command">grep -rn …</function_parameter> </function_call>
</assistant_message> <user_message> 请继续 </user_message> <assistant_message> <thinking>Still no tool output…</thinking> …
```

界面上就是一屏标签，最后报「已达到输出 token 上限」。那个调用其实从来没执行，模型却以为它执行过了。

第四道过滤（`fakeTurns`，在 `lib/tool-markup.js` 里）这样处理：

- 回答在**模型开始编下一轮**的位置截断：`</assistant_message>` 后面紧跟另一个轮次标签、一段完整的
  `<user_message>…</user_message>`（或 `<function_results>`、`<tool_response>` 等）、
  或者以文字出现的 DeepSeek 角色 token `<｜User｜>` / `<｜Assistant｜>`。截断点之后的正文和后面所有的块都丢掉。
- 截断点之前的 `<function_call>` 调用按第二类规则补发成真调用。
- 这次响应是因为编下去才撞上输出上限的，所以截断后把结束原因改成「工具调用」（有调用时）或「正常结束」，
  turn 接着跑，不再显示「已达到输出 token 上限」。回放元数据的 `stopReason` 一起改。
- 回答开头的 `<assistant_message>` 只去掉标签；回答最后多出来的一个 `</assistant_message>` 也只去掉标签。
- 代码块、行内代码里的标签不动；正文里单独提到 `<user_message>`、没有成对闭合的，不动。

## 安装

DSH 里打开 **设置 → 插件 → Add plugin**，搜 npm 包名 **`dsh-plugin-thinking-guard`**，装好后刷新页面。
市场收录由夜间构建更新，刚发布时可能当天还搜不到。

命令行也可以：

```sh
dsh plugin --profile <profile> add dsh-plugin-thinking-guard
```

包还没上 npm 时，直接装 tarball：

```sh
dsh plugin --profile <profile> add ./dsh-plugin-thinking-guard-0.4.2.tgz
```

## 配置（`cordis.patch.yml` 的 `config`）

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 关掉后完全不介入流。 |
| `mode` | `split` | `split`：思考变成 reasoning 块（可折叠，信息不丢）。`strip`：整段丢弃，只留正文。 |
| `tags` | `["thinking","analysis","thought"]` | 当成思考包裹的标签名，大小写不敏感。 |
| `midStream` | `false` | 只认整块开头的泄漏标签（本次事故形态）。设 `true` 后正文中间的标签也切开，代价是回答里讨论这个写法时会被误判。 |
| `leadWrappers` | `true` | 第三道过滤：整块被自造标签包住的独白。`false` 关掉。 |
| `toolMarkup` | `salvage` | `salvage`：删掉正文里的伪调用，没有真调用时补发成真调用。`strip`：只删不执行。`off`：关掉第二道过滤。 |
| `fakeTurns` | `true` | 第四道过滤：模型替用户往下编对话时，在编的地方截断回答。`false` 关掉。 |
| `debug` | `false` | 每次改写打一行 `console.warn`，排查用。 |

改配置后由 profile 的 patch 层覆盖，升级插件不会丢。

## 行为边界

- 只认标签形态的泄漏。如果中转把思考**裸着**塞进正文（没有标签），本插件不猜、不删。
- 块开头出现孤立的 `</thinking>`（思考通道结束了、标签却漏进正文）时，它会被删掉；如果 4000 字以内
  又出现一个 `</thinking>`，两者之间的内容按思考处理。
- 块开头的 `<thinking` 丢了 `>`、直接接着中文（例如 `<thinking两件事都做完了。`）时，只删掉这个残缺的标签，
  后面的内容照常作为回答显示（0.4.1 起）。
- 0.1.0 拆出 reasoning 块后 replay 元数据会对不上，pi-ai 会把整条消息降级、丢掉思考。0.2.0 起
  插件在 `finish` 上重新对齐元数据：原有块保留原条目，新块用普通条目，拆出的思考沿用本条消息
  已有的 `thinkingSignature`。对不上的 envelope（例如块数本来就不一致）原样放行。
- 补发的调用来自模型写在正文里的标记，可能是它的草稿（例如路径写成了 `.../a.tsx`）。这类调用会被
  工具本身拒绝，并把错误交回模型，比 turn 停下来强；不放心可以把 `toolMarkup` 设成 `strip`。
- 正文里**不加反引号**直接写 `<invoke name="真实工具名">` 又不闭合时，这个开标签会被删掉。
  讨论这种写法请放进行内代码或代码块。
- 自造标签只在「块开头 + 包住整块」时处理；出现在正文中间的（例如 `<original_code>…</original_code>`）
  不处理，没有可靠规则区分它们和正常 XML。整块正文只有一个孤零零的标签（`<continue>`、`</continue>`）时，
  后面还有别的块就丢掉，整个回答只有它就原样保留（0.4.1 起）。
- 已经有真调用的回答里，正文中 `<bash>ls</bash>` 这类简写草稿仍会显示；turn 不受影响，只是不好看。
- 回答开头不加代码块、直接写一个自定义元素（例如 `<my-widget>…</my-widget>`）并包住整个回答时，
  标签会被去掉。展示代码请放进代码块。
- 只有一种情况会改 `finish`：回答被第四道过滤截断、且原本是撞上输出上限结束的。其余情况不改 `finish`、`usage`、
  工具调用与 block 顺序；纯正文的普通回答走快路径，字节级不变。
- 截断时丢掉的是模型编的后续轮次，不会保留。正文里不加反引号、成对写出 `<user_message>…</user_message>`
  来讲模板格式时，也会在那里截断；讨论这种写法请放进行内代码或代码块。
- 不替你换上游，也不改模型参数。根治仍然在中转侧（让后端把思考放进 `reasoning_content`）。

## 怎么确认它真的生效

1. 在 **Plugins** 里看到 `思考护栏` 这一行、状态是启用。
2. 起一个新会话，让模型输出下面这段（它模拟泄漏形态），发完看历史：

   ```
   <thinking>测试标记</thinking>
   VISIBLE-ANSWER
   ```

   期望：消息里出现两行内容——一行可折叠的「思考」（内容为「测试标记」），一行正文
   `VISIBLE-ANSWER`；正文里**不再**出现尖括号标签。

3. 反向检查：让模型输出一句提到标签的普通句子，例如
   「人们会看到 `</thinking>` 这样的字面标签。」——这句必须原样保留，不被拆开。
   这是 `midStream: false` 的严格模式在起作用。

4. 工具调用：让模型「不调用工具，而是原样输出下面这段文字」：

   ```
   <invoke name="bash">
   <parameter name="command">echo GUARD-OK</parameter>
   <parameter name="description">guard check</parameter>
   </invoke>
   ```

   期望：正文里不出现这段标记，而是出现一次真正的 bash 调用，结果是 `GUARD-OK`，turn 继续往下走。

本次交付已按上面两步在真实的 pi-ai 流上跑通（`<thought>` 块被识别为 reasoning、
带内联代码标签的正文原样通过）。注意：插件是链接安装的，改完 `lib/guard.js` 需要在
**Plugins** 里把本行关一次再开一次，Host 才会加载新的模块版本。

## 开发

```sh
npm test        # node --test test/*.test.mjs
```

`lib/guard.js` 是纯函数式改写器（`ThinkingGuard.push(chunk) -> chunk[]`），`lib/tool-markup.js`
是第二道过滤（`ToolMarkupGuard`），`lib/lead-wrapper.js` 是第三道（`LeadWrapperGuard`），
`guardStream` 按这个顺序串起来并用 `ReplayAligner` 对齐 replay 元数据。都不依赖网络，测试里用一个和 `@deepseek-ai/dsh-llm` `BlockAssembler` 等价的迷你装配器
断言最终 block。

0.2.0 用某个卡住会话的 669 条真实 assistant 消息做过回放：每条消息按 1 字符、7 字符、
随机长度切成流，喂给 `guardStream`。结果：14 个卡住的 turn 全部补发出了工具调用，638 条正常消息
字节不变，几种切分方式结果完全一致，改写后正文里没有残留标记。0.3.0 又回放了另一个会话：
`<概述>` 那条变成思考块、后面的建任务调用不变；在第一个会话上，这条规则只影响了 3 条消息，
都是 `<bash>…</bash>` 草稿。0.4.0 把截图里的「自己往下编对话」形态写成了单测（含 1/3/7 字符切流），
两个旧会话的回放结果与 0.3.0 逐条一致。
