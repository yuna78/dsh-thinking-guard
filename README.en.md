# dsh-plugin-thinking-guard

Turn leaked chain-of-thought back into a reasoning block, leaked tool-call markup back into real tool calls,
and cut a reply off where the model starts writing the user's next turn itself.

[![npm](https://img.shields.io/npm/v/dsh-plugin-thinking-guard.svg)](https://www.npmjs.com/package/dsh-plugin-thinking-guard) [![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[中文](README.md)

## The problem it solves

Some OpenAI-compatible relays (for example one that forwards `deepseek-v4.1-flash` to another upstream)
do not put the model's reasoning in `reasoning_content` on every request. They write it into `content`:

```
<thinking>The user wants an outline. Let me plan the structure…</thinking>

Three threads first: …
```

DSH's LLM layer only reads thinking from `reasoning_content` / `reasoning` / `reasoning_text`; everything
else is assistant text. So the model's inner monologue shows up in the answer, gets stored as assistant
text, and is replayed on the next request — blowing up the context and teaching the model the same habit.

This plugin hooks the `llm/stream` waterfall and rewrites chunks **before** the agent loop assembles the
message: a leading `<thinking>…</thinking>` (also `<analysis>`, `<thought>`) becomes its own reasoning
block, and what follows stays text. One rewrite therefore fixes three things at once: the live view, the
stored message, and later replays.

## Second leak: tool calls that arrive as text (0.2.0+)

The same relays also drop DeepSeek's **native tool calls**. The model emits DSML:

```
<｜DSML｜invoke name="bash">
<｜DSML｜parameter name="command" string="true">ls</｜DSML｜parameter>
</｜DSML｜invoke>
```

The relay is supposed to parse that into OpenAI `tool_calls`, but some responses skip it and push the raw
markup into `content` — often with the special tokens mangled into `<｜｜DSML｜｜>` fragments, or reduced to a
bare `<invoke name="bash">`. Models also borrow other formats: `<usage tool="bash">`,
`<edit><parameter …>`, `<tool_call>{json}</tool_call>`, `<function_call>bash</function_call><function_parameter …>` (0.4.0+),
or the chat template's own call tokens written out as text: `<｜｜tool▁call▁begin｜｜>bash<｜｜tool▁sep｜｜>{json}` (0.4.2+).

The consequence: the agent loop only executes real tool-call blocks, so it sees plain text, decides the
answer is finished, and **ends the turn early**. You type "continue"; the markup is replayed back to the
model as assistant text and the habit spreads. In one real session, 14 of 40 turns ended this way.

The second stage (`lib/tool-markup.js`) runs in the same `llm/stream` waterfall and handles text blocks:

- Recognized call markup is removed from the text; a tool name must exist in the current request's `tools`.
- If the response carries **no** real tool call, well-formed calls are appended as real tool-call blocks
  before `finish` (`toolMarkup: salvage`), so the loop keeps going — approvals, sandbox and argument
  validation all still apply. The same call written several times runs once (comparisons ignore
  `description`). Argument types follow DSML's `string="false"` or the tool schema (e.g. `timeoutMs` → number).
- When the response already has a real tool call, pseudo-calls in the text are deleted, not executed.
- `<｜｜DSML｜｜>…</｜｜DSML｜｜>` residue tokens are removed, and the self-talk they wrapped ("emit", "go")
  becomes a collapsed reasoning block (dropped entirely in `strip` mode).
- A call with a misspelled tag and no tool name (`<issue><parameter name="command">…</parameter>…</invoke>`,
  or an `<invoke>` without `name`) is salvaged only when its parameter names fit **exactly one** tool (every
  parameter is in that tool's schema and every required one is present); otherwise it is left alone (0.4.1+).
- An `<invoke>` with no `name` and no parameters after it only loses the tag.
- Template call tokens (`<｜tool▁call▁begin｜>NAME<｜tool▁sep｜>{json}`, often with doubled bars, `_` for `▁`
  and no closing token) are salvaged: the arguments end where the JSON braces balance. The older
  `function<｜tool▁sep｜>NAME` + fenced ```` ```json ```` form works too. An unknown tool or broken / unfinished JSON
  is removed, not run; a stray begin token before prose, `tool▁sep`, `tool▁call▁end` and similar residue is
  removed (0.4.2+).
- Markup inside code fences and inline code is never touched; unknown tool names, shorthands like
  `<bash>ls</bash>` and ordinary angle brackets are left alone.
- Responses that ended with `max-tokens` / an error / an abort get no salvaged calls.

After rewriting, the plugin also rewrites the adapter's replay metadata so block counts and types line up:
messages still replay in native form (thinking still goes back as `reasoning_content`) instead of degrading
into a "foreign" message that loses its thinking.

## Third leak: the model wraps a whole preamble in a tag it invented (0.3.0+)

The model also likes to wrap its pre-work monologue in a hand-made tag — any language, any name:

```
<概述>
The user wants a new issue in the project… I already checked for duplicates. Creating it now.
</概述>
[tool call]
```

The tag name can never be trusted (next time it is `<小结>`, `<plan>`), so the third stage
(`lib/lead-wrapper.js`) judges shape and context instead:

- The text block **opens** with a tag and that tag wraps the **whole** block. HTML element names,
  capitalized JSX components and tags with attributes do not qualify.
- A tool call (including ones the second stage just salvaged) or any other block follows → it was a
  preamble: it becomes a reasoning block (dropped in `strip` mode).
- The response ends there → it is the answer: only the tags are removed, the content stays visible.
- Text follows the closing tag → only the tags are removed.
- Never closed (e.g. `<filename> is a placeholder`) or wrapping more than 8000 characters → passed through.

`tags` now also accepts CJK names (e.g. `思考`); a configured tag is handled by the first rule, i.e. a leading
tag counts as thinking.

## Fourth leak: the model writes the rest of the conversation itself (0.4.0+)

When a relay flattens the whole chat into a tagged transcript, the model may simply continue that transcript:
it writes a call as text, then writes "please continue" on the user's behalf, then invents "the tool still
returned nothing", and keeps going until it hits the output limit:

```
<function_call>bash</function_call> <function_parameter name="command">grep -rn …</function_parameter> </function_call>
</assistant_message> <user_message> please continue </user_message> <assistant_message> <thinking>Still no tool output…</thinking> …
```

On screen that is a wall of tags ending in "output token limit reached". The call never ran, yet the model
believes it did.

The fourth stage (`fakeTurns`, inside `lib/tool-markup.js`):

- Cuts the reply **where the model starts writing the next turn**: a `</assistant_message>` followed by
  another turn tag, a complete `<user_message>…</user_message>` (or `<function_results>`, `<tool_response>`,
  …), or DeepSeek's role tokens `<｜User｜>` / `<｜Assistant｜>` rendered as text. Everything after the cut,
  including later blocks, is dropped.
- `<function_call>` calls before the cut are salvaged as real calls, like any other leaked call.
- Since the output limit was only reached because of the invented turns, the finish reason becomes
  "tool calls" (when there is a call) or a normal stop, so the turn continues instead of showing "output token
  limit reached". The replay metadata's `stopReason` is updated to match.
- A leading `<assistant_message>` and a single trailing `</assistant_message>` only lose the tag.
- Tags inside code are never touched, nor is a lone `<user_message>` mentioned in prose without a matching close.

## Install

In DSH open **Settings → Plugins → Add plugin** and search for the npm package name
**`dsh-plugin-thinking-guard`**, then refresh the page. Marketplace indexing runs on a nightly build, so a
fresh release may not be searchable until the next day.

From a terminal:

```sh
dsh plugin --profile <profile> add dsh-plugin-thinking-guard
```

Or install from a tarball when the package is not on the registry yet:

```sh
dsh plugin --profile <profile> add ./dsh-plugin-thinking-guard-0.4.2.tgz
```


## Configuration (`config` in `cordis.patch.yml`)

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | `false` disables the plugin entirely. |
| `mode` | `split` | `split`: leaked thinking becomes a reasoning block (collapsible, nothing lost). `strip`: dropped. |
| `tags` | `["thinking","analysis","thought"]` | Tag names treated as thinking wrappers, case-insensitive. |
| `midStream` | `false` | Only a tag that opens the whole block counts as a leak. With `true`, a tag in the middle of the text is split too — at the cost of misreading answers that quote the tag. |
| `leadWrappers` | `true` | Third stage: unwrap a preamble that the model wrapped in a made-up tag. `false` disables it. |
| `toolMarkup` | `salvage` | `salvage`: delete pseudo-calls, and re-emit them as real calls when nothing else was called. `strip`: delete only. `off`: disable the stage. |
| `fakeTurns` | `true` | Fourth stage: cut the reply where the model starts writing the conversation's next turns itself. `false` disables it. |
| `debug` | `false` | Log one `console.warn` per rewrite. |

Configuration is overridden by the profile's patch layer, so upgrades never lose it.

## Boundaries

- Only tag-shaped leaks. If a relay dumps reasoning into the text **bare**, the plugin neither guesses nor deletes.
- A stray `</thinking>` at the start of a block is removed; if another `</thinking>` appears within 4000
  characters, the text between them is treated as thinking.
- A leading `<thinking` that lost its `>` and runs straight into CJK text (`<thinking两件事都做完了。`) loses
  just the broken tag; the rest stays visible as the answer (0.4.1+).
- 0.1.0 split thinking into a new block without fixing replay metadata, so pi-ai downgraded the message and
  lost the thinking. From 0.2.0 the plugin realigns metadata at `finish`: existing blocks keep their entries,
  new blocks get ordinary ones, and split thinking reuses the message's `thinkingSignature`. Envelopes it
  cannot map are passed through untouched.
- Salvaged calls come from markup the model wrote in its own text and may be a draft (a path written as
  `.../a.tsx`, say). Such a call is rejected by the tool itself and the error goes back to the model, which
  beats a stalled turn; set `toolMarkup: strip` if you would rather not take that risk.
- An unclosed `<invoke name="<a real tool>">` written in prose without backticks loses its opening tag.
  Discuss such syntax inside inline code or a fenced block.
- Tags the model invented for other purposes are only handled when they open the block and wrap all of it;
  one that appears in the middle of the text (`<original_code>…</original_code>`) is left alone — no reliable
  rule separates it from ordinary XML. A text block that is a single bare tag (`<continue>`, `</continue>`) is
  dropped when more blocks follow, and kept when it is the whole response (0.4.1+).
- In a response that already has real calls, shorthand drafts such as `<bash>ls</bash>` still show in the
  text; the turn is unaffected, it just looks untidy.
- An answer that starts with a custom element (`<my-widget>…</my-widget>`) wrapping the entire response
  loses its tags. Put such code in a fenced block.
- `finish` changes in one case only: the fourth stage cut the reply and it had ended at the output limit.
  Otherwise `finish`, `usage`, tool calls and block order are unchanged; a plain answer takes a fast path and
  stays byte-identical.
- The invented turns are discarded, not kept. A matched `<user_message>…</user_message>` pair written in prose
  without backticks (to explain a template, say) also cuts the reply there; put such syntax in inline code or
  a fenced block.
- It does not switch your upstream or change model parameters. The real fix still belongs on the relay side.

## Does it actually work?

1. **Plugins** shows a `Thinking guard` row that is enabled.
2. Start a new session and have the model print this leak-shaped text, then look at the history:

   ```
   <thinking>test marker</thinking>
   VISIBLE-ANSWER
   ```

   Expected: two blocks — a collapsible thinking row containing `test marker`, and the text
   `VISIBLE-ANSWER`, with no angle-bracket tags left in the body.

3. Reverse check: have the model say a sentence mentioning the tag, e.g.
   "People still see the literal `</thinking>` tag." That sentence must stay exactly as written — this is
   `midStream: false` doing its job.

4. Tool calls: ask the model to "not call a tool, but print this text verbatim":

   ```
   <invoke name="bash">
   <parameter name="command">echo GUARD-OK</parameter>
   <parameter name="description">guard check</parameter>
   </invoke>
   ```

   Expected: the markup is gone from the text, one real bash call runs, it prints `GUARD-OK`, and the turn
   continues.

The plugin is meant to be link-installed during development: after editing a file under `lib/`, toggle the
row in **Plugins** off and on again so the host loads the new module version.

## Development

```sh
npm test        # node --test test/*.test.mjs
```

`lib/guard.js` is a pure rewriter (`ThinkingGuard.push(chunk) -> chunk[]`), `lib/tool-markup.js` is the
second and fourth stage (`ToolMarkupGuard`), `lib/lead-wrapper.js` the third (`LeadWrapperGuard`), and `guardStream` chains them with a `ReplayAligner` that realigns replay
metadata. None of it touches the network; the tests assert final blocks with a miniature assembler
equivalent to `@deepseek-ai/dsh-llm`'s `BlockAssembler`.

0.2.0 was replayed against 669 real assistant messages from one stalled session, each stream cut at 1
character, 7 characters and random lengths: all 14 stuck turns got their tool calls back, 638 normal
messages stayed byte-identical, every slicing strategy agreed, and no markup was left behind. 0.4.0 turned the
"continues the conversation itself" shape into unit tests (streams cut at 1, 3 and 7 characters); replaying
both earlier sessions gives message-for-message the same output as 0.3.0.

## License

MIT
