# Changelog

本文件记录 `dsh-plugin-thinking-guard` 的版本变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [0.4.2] — 2026-12-06

另一台机器上看到的写法：聊天模板自己的调用 token 被当成文字吐进正文，turn 停下。

### Fixed

- `<｜｜tool▁call▁begin｜｜>bash<｜｜tool▁sep｜｜>{"command": …}` 这类模板调用（竖线一条或两条，`▁` 或 `_`，
  结束 token 可有可无）补发成真调用；参数按 JSON 括号配对找结尾。旧模板 `function<｜tool▁sep｜>NAME` +
  ```` ```json ```` 代码块也认。工具不存在、JSON 坏掉、参数没写完就被下一个 token 打断的，只删不执行。
- 孤立的模板 token（begin 后面直接是正文、`<｜｜tool_calls▁begin｜｜>`、`<｜｜tool▁call｜｜>`、`tool▁call▁end`）删掉；
  两条竖线的 `<｜｜…｜｜>` 特殊 token 和 `<｜｜User｜｜>` 角色 token 与一条竖线的同样处理。

### Verified

- 回放 3 个会话：0.4.1 的两个回放会话输出完全不变；另一个 3493 条消息的会话只有 1 条变化
  （真调用前的 token 残渣被删掉，真调用不重复）。新增 5 个测试，共 61 个。

## [0.4.1] — 2026-12-06

回放同一个长会话时还剩下的几种残留。

### Fixed

- 标签名写错、连工具名都没写的调用：`<issue><parameter name="command">…</parameter>…</invoke>`，或不带 `name` 的
  `<invoke>`。按参数名找工具，**恰好只有一个**工具对得上（参数都在它的 schema 里、必填参数都写了）才补发，
  否则原样不动。这类响应以前会让 turn 停下。
- 不带 `name`、后面也不是参数的 `<invoke>` 只删掉标签。
- 块开头的 `<thinking` 丢了 `>`、直接接着中文时，只删掉这个残缺标签，后面照常作为回答显示。
- 整块正文只有一个孤零零的标签（`<continue>`、`</continue>`）：后面还有别的块就丢掉，整个回答只有它就保留。

### Verified

- 回放那个长会话（766 条 assistant 消息）：只有这 4 条消息的输出变了，卡住的 turn 从 15 个救回 14 个变成 15 个全救回；
  1/7/随机字符切流结果一致。另一个会话输出不变。

## [0.4.0] — 2026-12-06

第四类泄漏：中转把对话压成带标签的文字记录后，模型顺着记录替用户往下编，一直写到输出上限。

### Added

- 新的伪调用写法 `<function_call>bash</function_call><function_parameter name="…">…</function_parameter></function_call>`
  （也认 `<function_call>{json}</function_call>` 和 `<function_call name="…">`），按第二类规则删掉并补发。
  参数还没写完就断掉的调用只删不执行。
- 配置 `fakeTurns`（默认 `true`）：回答在模型开始编下一轮的位置截断——`</assistant_message>` 后紧跟另一个轮次标签、
  成对闭合的 `<user_message>…</user_message>` / `<function_results>` / `<tool_response>` 等，或以文字出现的
  `<｜User｜>` / `<｜Assistant｜>`。截断点之后的正文和后续所有块都丢掉。回答开头的 `<assistant_message>`、
  结尾多出的一个 `</assistant_message>` 只去标签。`toolMarkup: off` 时这道过滤照样生效。

### Changed

- 被截断的响应如果原本以 `max-tokens` 结束，`finish` 改成 `tool-calls`（有调用时）或 `stop`，
  这样截断点之前的调用会执行、turn 接着跑；回放元数据里的 `stopReason` 同步改成 `toolUse` / `stop`。
  这是插件唯一会改 `finish` 的情况。

### Verified

- 截图里的形态写成单测，按 1 / 3 / 7 字符切流结果一致；两个旧会话回放结果与 0.3.0 逐条相同。

## [0.3.0] — 2026-12-05

第三类泄漏：模型用一个随手起名的标签，把开工前的独白整块包起来。

### Added

- `lib/lead-wrapper.js`（`LeadWrapperGuard`）：正文块**一开头**就是一个标签、且这个标签把**整块**包住时，
  按「后面跟什么」决定归属——后面还有工具调用或别的块，它是前言（reasoning）；响应到此为止，它就是答案，
  只去掉标签、内容照常显示；闭合标签后还有正文，只去标签。HTML 元素名、大写开头的 JSX 组件、带属性的标签
  不算自造包装；一直不闭合或包裹超过 8000 字时原样放行。
- 配置 `leadWrappers`（默认 `true`），可单独关掉这道过滤。
- `tags` 现在也接受中文标签名（例如 `思考`）。

### Verified

- 回放了另一个真实会话：`<概述>` 那条变成思考块、后面的建任务调用不受影响；在早先那个会话上，
  这条规则只影响 3 条消息，且都是 `<bash>…</bash>` 草稿。

## [0.2.0] — 2026-12-05

第二类泄漏：中转没解析出来、以文本形式漏进正文的工具调用。

### Added

- `lib/tool-markup.js`（`ToolMarkupGuard`）：从正文里删除漏出的调用标记（DSML、`<invoke name="…">`、
  `<usage tool="…">`、`<tool_call>{json}</tool_call>` 等），并把 DSML 被弄坏的 `<｜｜DSML｜｜>` 残渣一并清掉。
- `toolMarkup: salvage`（默认）：本次响应没有任何真正的工具调用时，把格式完整的标记在 `finish` 之前补发成
  真正的 tool-call 块，参数按 `string="false"` / 工具 schema 转类型；同一调用重复写多遍只执行一次。
  已经有真调用时只删除、不执行。`strip` 只删不执行，`off` 关闭这道过滤。
- 工具名必须命中本次请求 `tools` 里的真实工具，编造的名字与 `<bash>ls</bash>` 这类简写不动。
- `lib/lead-wrapper.js`（`LeadWrapperGuard`）：整块被自己编的标签包住时按「形状 + 后面跟什么」判断——
  后面还有别的块就当前言（reasoning），响应到此为止就去掉标签保留正文。
- `ReplayAligner`：改写后同步对齐 adapter 的 replay 元数据（块数 / 块类型），消息仍按原生格式回放，
  不再退化成丢掉思考的「外来消息」。

### Fixed

- 块开头出现孤立 `</thinking>`（思考通道已结束、标签却漏进正文）时，0.1.0 会把它当正文留着；
  0.2.0 删掉它，并且 4000 字以内再出现一个 `</thinking>` 时把中间内容按思考处理。

### Verified

- 用某个真实的卡住会话的 669 条 assistant 消息回放：每条按 1 字符、7 字符、随机长度切成流喂给
  `guardStream`。14 个提前收工的 turn 全部补发出工具调用，638 条正常消息字节不变，
  几种切分方式结果完全一致，改写后正文里没有残留标记。

## [0.1.0] — 2026-11-22

首个版本：把漏进正文的 chain-of-thought 拆回 reasoning 块。

### Added

- `lib/guard.js`（`ThinkingGuard`）：挂在 `llm/stream` waterfall 上，在 agent loop 组装消息之前把
  `<thinking>…</thinking>` / `<analysis>…</analysis>` / `<thought>…</thought>` 拆成独立的 reasoning 块，
  一次改写同时修好实时显示、落盘消息与后续回放。
- `mode: split`（默认，思考保留为可折叠的 reasoning）与 `mode: strip`（整段丢弃）。
- 流式安全的标签识别：跨 delta 切断的标签也能认出，标签尾部前缀先扣住不当作正文发出。
- `midStream: false`（默认）：只认整块开头的泄漏标签；正文里引用的字面 `<thinking>` 原样保留。
- 纯正文回答走快路径、字节级不变；`finish` / `usage` / 工具调用顺序不变。
