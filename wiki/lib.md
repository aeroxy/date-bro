# Libraries & Utilities

## `llm-client.ts`

Five backends behind one `chatCompletion`.

| Export | Purpose |
|---|---|
| `chatCompletion(config, messages, options)` | Dispatches on `config.backend`. Returns the assistant string. |
| `completeJSON(config, messages, validate, options)` | The plain-call path: call → `parseJSON` → `validate` → on failure, resend with the bad output and the specific complaint → validate again → throw. Used by all three engines when no research tools are in play. |
| `chatCompletionWithTools(config, messages, options)` | Tool-calling variant, used by `lib/agent.ts`'s loop. Returns `{ content, tool_calls? }`. Qwen short-circuits to a plain completion (see below); `openai`, `anthropic` and `gemini` all genuinely participate in the tool-calling protocol. |
| `parseJSON<T>(raw)` | Fence → outermost `{…}` → `JSON.parse` → `jsonrepair` → descriptive throw. Rejects a bare `null`/array, which would otherwise crash the validators with an opaque message. |

**`sessionId` is not optional in practice.** Cache entries are partitioned by session, and if the
client doesn't name one, whatever sits in front of the API invents one.
[claude-proxy](https://github.com/aeroxy/claude-proxy) invents it
by hashing the first user message — and since we send one user message carrying every stratum, that
hash changed on every call, so a byte-identical system block was read *zero* times against 22,620
tokens of cache creation. Every engine now passes `sessionId: record.id` (immutable for the life of a
record) and the Anthropic path sends it as `x-claude-code-session-id`, which the proxy honours in
place of deriving one. `AgentOptions` carries it too, so every turn of a research loop shares it.
Ignored by api.anthropic.com directly, so it costs nothing when no proxy is in front.

**Truncation is caught before parsing.** A response cut off at `max_tokens` mid-object still has
content, so the "was it truncated" checks — which only fired on an *empty* response — used to pass it
straight through. `jsonrepair` then closed the dangling braces into a perfectly valid object with its
trailing fields missing, and validation complained about whatever happened to be last in the shape,
naming a field the model never had trouble with. Every path now throws on `finish_reason: 'length'` /
`stop_reason: 'max_tokens'` whether or not content arrived, and says which setting to raise. Latent
rather than observed — found while chasing a *different* missing-field bug (see
[coach.md](coach.md#profilets)) that had nothing to do with truncation.
| `splitThinkBlock(content)` | In `provider-dialect.ts`. Splits a leading `<think>…</think>` into `{answer, thinking}` — the reasoning is *kept* now rather than dropped, since it is the only reasoning some models emit. An unclosed block yields an empty answer rather than half-written reasoning, otherwise `parseJSON`'s brace regex latches onto a brace *inside* the reasoning and yields garbage that parses cleanly; the thoughts still come back. `stripThinkBlock` remains as the one-line answer-only form. |
| `layeredUser(segments)` | A user turn built from strata (see [coach.md](coach.md)). Derives `content` by joining the segments rather than taking it as an argument, so the flat string and the segmented one can't drift. |

**Message strata.** `ChatMessage.content` is still the flat string every backend sends; `segments` is
an optional refinement only `anthropic-messages.ts` reads, so it can place `cache_control` at the
boundary between stable and volatile text. OpenAI and Qwen get identical bytes from `content` —
which is all OpenAI's automatic prefix caching needs, and it's free there, unlike Anthropic's. Both
OpenAI bodies go through `toOpenAIMessages`, which strips `segments`: the array is passed to `fetch`
verbatim, and strict providers reject unknown message fields.

**Pictures.** `ChatMessage.images` (`{ mediaType, data }` — base64, no `data:` prefix) rides beside
`content` and is translated per backend. `toOpenAIMessages` turns a message that has any into a parts
array — the images as `image_url` data URLs first, then a text part, dropped when blank because some
servers reject an empty one — and leaves every message *without* one as the bare string it always
was, so nothing that never carried a picture changes shape. `toAnthropicMessages` does the same with
`image` blocks (below), and `toGeminiContents` with `inlineData` parts. **Qwen refuses**, before anything crosses to the worker: its payload is
`{ role, content }` and nothing else, so an image would be dropped without a word and the model would
answer a question about a picture it was never shown — a confident description of nothing. The same
reasoning as the tools guard on `chatCompletionWithTools`, and it lives in `qwenCompletion` so no
route to the bridge can skip it. AI Studio carries images natively as inline base64 parts (`part[2] = [mediaType, data]`) in `buildContents`. `dataUrl(image)`, beside `ImagePart`, is the one place the `data:` URL is
spelled: the OpenAI wire and the `<img>` thumbnails both use it, so the picture the user checks a
description against is the one the model was sent.

`CompletionOptions.prose` turns off what assumes JSON on the OpenAI and Gemini paths:
`response_format: json_object` and `responseMimeType`, sent by default because every engine wants an
object. The photo reader is the only caller that wants a paragraph back. Anthropic has no JSON mode
to opt out of.

**Shared HTTP.** Two transports, one policy. `postJSON` (OpenAI) and `postSSE` (streaming: OpenAI, Anthropic, Gemini) both retry
`[3s, 10s]` on 429/5xx and on transient network/timeout errors, never on a user abort or on an error we
threw ourselves, and both build headers through `withCustomHeaders`, which merges the profile's
`custom_headers` JSON over the auth headers and ignores malformed JSON rather than blocking the call.

They differ on two points, both forced by streaming. `postJSON`'s **120s** timeout is total; `postSSE`
rearms it on every chunk, so it means *120s of silence* — a model that thinks for five minutes is fine,
a dead socket still fails. And `postSSE` stops retrying once it has delivered an event: reasoning is
already on screen and state already accumulated by then, so a replay would double it. A failure before
the first event (including a non-2xx, whose body arrives whole) retries normally.

**Everything leaving the page is scrubbed** by `wellFormed`, which walks a value's strings and drops
any half of a UTF-16 surrogate pair left without its partner. `JSON.stringify` emits such a half as a
literal `\ud83d`, which a strict parser (serde_json — the Anthropic API, and any Rust proxy in front of
it) rejects outright, so one invisible character 400s the whole request. Those halves come from text
clipped by UTF-16 unit instead of code point; `clip` in `import/render.ts` is where that stopped being
produced, and this is what heals logs imported before it. It runs on the value, never on the serialized
JSON, where the escape we want gone is indistinguishable from the six characters a user typed. All five backends go through it: `postJSON` and `postSSE` serialize once outside their retry loop, `aistudioCompletion` scrubs turns before handing them to `aistudio/bridge.ts`, and `qwenCompletion` scrubs separately because its payload crosses to the background worker by structured clone — which carries a lone surrogate through intact — and is serialized there.

**OpenAI path.** POSTs `{base_url}/chat/completions` with `Authorization: Bearer`. `response_format`
is `json_schema` when the user enabled structured output and a schema was passed, `json_object`
otherwise. `temperature` is omitted entirely when unset so the provider's own default applies —
some reasoning models reject an explicit one.

**It streams now** (`stream: true`, on by default, `stream: false` on the profile to opt out). It
never did before, and that cost two things that have nothing to do with watching text appear — the
response is still accumulated and parsed whole, so nothing downstream ever sees a partial JSON
object. What it buys is `postSSE`'s **idle** timeout instead of `postJSON`'s total one, so a model
that thinks for five minutes is fine while a dead socket still fails; and reasoning that reaches the
waiting panel *while* the model is thinking rather than after the answer lands.

Both callers now go through one `sendOpenAI`, which owns the streamed/buffered choice so the two
paths can't drift. `stream` is also on `withExtraBody`'s dropped list — the flag decides how the
response is *read*, and a body that disagrees with the reader is a hang rather than a setting.

`openai-stream.ts` is the accumulator, pure like `anthropic-messages.ts`: `applyOpenAIChunk` returns
whether the visible reasoning grew (the same contract `applyAnthropicStreamEvent` has, so the caller
pushes without diffing) and `finishOpenAIStream` returns the non-streaming shape. Three details worth
knowing. Tool-call fragments reassemble **by index** — `id` and `name` arrive once, `arguments` in
pieces — and a fragment with *no* index is taken as the one call being streamed, since treating it as
new would shred the arguments into one call per token. An id is synthesised when a provider never
sends one, because the agent loop needs it to match a result to its call. And `finish_reason` is kept
from whichever chunk carried it, so a trailing `null` can't erase it.

A server that ignores the flag and answers with an ordinary JSON body produces no SSE chunks at all;
that's detected (`sawChunk`) and reported as *turn off "Stream responses"* rather than as an empty
answer, which would blame the model for a setting.

### provider-dialect.ts — where "OpenAI-compatible" isn't

Two things every provider does differently, and neither is in the spec: how you turn thinking **on**,
and where the thinking comes **back**. Hard-coding a table of both would be wrong within a month, so
the request half is handed to the user and the response half tries every shape anyone uses.

**`extra_body`** (per profile, Settings → *Extra request body*) is a JSON object merged into the body
we built, **the user's values winning** — a setting that lost to our defaults could not fix a default
that is wrong for their provider. `mergeJSON` is deep: nested objects merge, arrays and scalars
replace, since a field that *is* a list (`stop`, `tools`) always means the whole list. `model`,
`messages`, `contents` and `stream` are stripped: those *are* the request, and overriding one makes the call a
different call, which fails as a silently wrong answer rather than an error. Malformed JSON is ignored
rather than thrown — the same bargain `withCustomHeaders` strikes, with Settings showing the parse
error while it is being typed. It applies to the OpenAI, Anthropic and Gemini bodies (`buildAnthropicBody`
merges last, so it can override even `thinking` on a proxy that spells it differently); the Qwen
backend has no body of its own to merge into.

The recipes worth knowing: `{"reasoning":{"effort":"high"}}` on OpenRouter,
`{"chat_template_kwargs":{"enable_thinking":true}}` on vLLM, `{"enable_thinking":true}` on some
Qwen-compatible servers.

**`reasoningFrom(message, inline)`** reads it back, trying in order: `reasoning_content` (DeepSeek,
vLLM, most Qwen-compatible servers), `reasoning` as a plain string (OpenRouter), `reasoning_details[]`
as blocks (OpenRouter's newer shape and anything proxying it), then a leading `<think>` block for a
model whose server never had a field to put this in. `reportReasoning` fires `onThinking` with it as
`{titles: [], thoughts: [text]}` — the same `ThinkingSummary` the Anthropic path emits, so the waiting
panel needs to know nothing about which provider produced it — and stays silent when there was none,
because an empty panel is worse than the last one. In `toolCompletionRequest` it fires before the
return, so a turn that ends in tool calls still shows *why* it searched.

When the profile streams, `reasoningSoFar` reads the same shapes off the *deltas* instead, so the
panel fills as the model thinks — including the inside of an unclosed `<think>` block, which is where
a model with no reasoning field puts it. `reasoningFrom` still runs on the buffered path (`stream:
false`), where it is one late summary after the answer.

**Anthropic path.** POSTs `{base_url}/messages` with `x-api-key` + `anthropic-version` +
`anthropic-dangerous-direct-browser-access` (api.anthropic.com refuses browser-origin requests
without that last one; other endpoints ignore it). Any Anthropic-shaped endpoint works — the API, a
gateway, a local proxy. Strict output is `output_config.format`, and there is no `json_object`
equivalent, so with structured output off the shape comes from the prompt alone. `temperature` is
likewise omitted when unset, which matters more here: Opus 5, Sonnet 5, and Opus 4.7+ reject an
explicit one with a 400. `stop_reason: 'refusal'` becomes an error naming the `stop_details`
category, rather than surfacing as an empty response.

**Always `stream: true`**, tool loop included, for a reason that holds even when nobody watches the
reasoning: it's what makes the timeout idle-based, and a full transcript at high effort can outlast any
sane wall-clock limit. The answer is still assembled before anyone sees it — every engine wants one
complete JSON object — so streaming buys the timeout and the reasoning panel, not incremental output.

**`thinking` is opt-in** (`anthropic_thinking` on the profile, default off) because `display:
'summarized'` only exists *inside* a thinking config: sending one turns thinking **on** for models
where it defaults off (Opus 4.8, 4.7), and models that never had adaptive thinking (Haiku 4.5) plus
proxies that don't know the field reject it with a 400. Left unset, Opus 5 still thinks — adaptive is
its default — it just doesn't hand back a summary. The flag is also ignored when no `onThinking`
callback was passed, so nothing pays for a summary no one reads.

**Gemini path.** POSTs `{base_url}/models/{model}:streamGenerateContent?alt=sse` with
`x-goog-api-key`. The model goes into the path unencoded, so a proxy's `provider/model` name works.
Always streamed, like Anthropic. A reply is accepted only on `finishReason: 'STOP'`: `MAX_TOKENS`,
a safety stop, a malformed function call or a stream that just ended all throw, since any of them can
leave JSON that parses and is half an answer. Thought summaries are asked for whenever someone is
listening; unlike Anthropic's there is no opt-in, because asking doesn't change how much the model
thinks. A model that can't think rejects that request with a 400, and it is resent without. A
`MALFORMED_FUNCTION_CALL` or `UNEXPECTED_TOOL_CALL` is also asked once more, so one botched call
doesn't discard a run's research. Thinking depth goes in `extra_body`
(`generationConfig.thinkingConfig.thinkingLevel`).

**Truncation.** `finish_reason: 'length'` with no content throws an actionable error naming the
max-tokens setting, rather than returning `''` and tripping a JSON parse error downstream. Reasoning
models spend the budget on reasoning first, so this is the common failure on a low limit.

**Qwen path.** Always bridged to the background via `QWEN_CHAT_REQUEST` (see
[architecture.md](architecture.md) for why). The abort signal is handled by racing the response
against an abort promise that fires `QWEN_CHAT_CANCEL` — the background holds the real controller.

The answer itself is not streamed — every engine wants one complete JSON object, so the background
accumulates and resolves once. What *is* streamed is the reasoning: `options.onThinking` registers a
`chrome.runtime.onMessage` listener for `QWEN_CHAT_THINKING` broadcasts carrying the same
`requestId`, since `sendResponse` only fires at the end.

**`onThinking` is shared with the Anthropic, Gemini and AI Studio backends** — one `ThinkingSummary` (`types/coach.ts`), same replace-state contract, so `App.tsx`'s `Thinking` panel doesn't care which backend is running. Qwen, AI Studio and Gemini fill `titles` and `thoughts` (the last two from the summary's `**headings**`, via `summarizeThoughts`); Anthropic sends one thought and no titles, and the panel's step list falls through to tool activity. On the OpenAI backend it fires only when the provider returns reasoning.

There is no request queue: calls run concurrently when triggered for different people.

**AI Studio path.** `aistudioCompletion` and `chatCompletionWithTools` forward turns (including inline images, assistant `tool_calls` with `thoughtSignature`, and merged `tool` results) to `aistudio/bridge.ts` (see [`aistudio/`](#aistudio) below) from the app page, passing `jsonSchema` when the profile has `structured_output` on and the call isn't `prose`. When `aistudioResearch` is `'tools'`, AI Studio participates directly in `lib/agent.ts` with `web_search` and `read_page` alongside structured output (no `provide_verdict` needed); in `'search'` / `'off'` modes, `chatCompletionWithTools` still refuses a non-empty tool list loudly.

## `gemini-generate.ts`

The Gemini counterpart of `anthropic-messages.ts`: pure translation into `contents` and out of the
stream. System turns become `systemInstruction`; a `tool` turn becomes a `functionResponse`, named by
looking its call id up in the assistant turn before it; a round of parallel results is one user turn.

**Call ids.** Gemini's own id for a call, when it gives one, rides on `ToolCall.providerId` and goes
back with the call and its result. `ToolCall.id` is always ours, so results match even when a gateway
leaves ids out or repeats one.

**Thought signatures.** Gemini 3 signs the first function call of a turn and wants it back. The
signature travels on `ToolCall.thoughtSignature`, as it does for AI Studio. When the first call of a
replayed turn has none — the agent keeps only the verdict call of a parallel round — it is sent as
`skip_thought_signature_validator`.

Tool parameters and strict output go in `parametersJsonSchema` and `responseJsonSchema`, which take
the schemas as written. JSON mode (`responseMimeType`) goes with plain calls, never with tools.

## `anthropic-messages.ts`

Pure translation between our OpenAI-shaped `ChatMessage` / `ToolDefinition` types and the Anthropic
wire format, so `lib/agent.ts` and the `provide_verdict` channel work across backends unchanged. No
runtime imports — the fetch and error handling stay in `llm-client.ts`, which is also why the two
modules can reference each other's types without a cycle.

`toAnthropicMessages` bridges three shape differences: `system` turns are hoisted to the top-level
field (multiple ones joined with a blank line), `tool` turns become `tool_result` blocks on a *user*
turn, and assistant `tool_calls` become `tool_use` blocks with `arguments` re-parsed into an object.
Same-role turns are merged, which is what puts a whole round of parallel tool results into one user
turn — splitting them trains the model out of calling tools in parallel. Blank text blocks are
dropped rather than sent (the API rejects them), which is incidentally what keeps the merge legal
when the agent loop's nudge path pushes a whitespace-only assistant turn. A message's `images`
become base64 `image` blocks placed *before* its text, as the API's own examples order them; blank
text is still dropped, so a picture with nothing said about it is only the image.

**Prompt caching.** A `ChatMessage` may carry `segments` — the same text as `content`, split at its
mutation-rate boundaries (see [coach.md](coach.md) for the strata). This path is the only consumer:
each segment becomes its own `text` block, and segments marked `cache` get
`cache_control: {type: 'ephemeral'}`. The split is the point — `cache_control` attaches to a block,
so a turn sent as one block would key its entry on the volatile tail and never read back. Three
breakpoints per request (last transcript turn, end of task block, end of the injected profile),
against a limit of four; nesting them costs nothing extra, since cache-creation billing counts the
prefix once. Note that the transcript is many blocks with the mark on the last of them, not one
block — entries are *written* at a breakpoint but *read* by longest matching prefix, so appending a
block preserves the previous entry while rewriting one destroys it. The default 5-minute
TTL is deliberate but not free: writes are 1.25× base input and reads 0.1×, so a breakpoint that is
never read back is 25% *worse* than sending nothing.

`readAnthropicResponse` folds the content blocks back the other way: `text` blocks concatenated,
`tool_use` blocks re-serialised as `tool_calls`, `thinking` and anything else unrecognised ignored.

**The stream accumulator** (`newAnthropicStreamState` → `applyAnthropicStreamEvent` →
`finishAnthropicStream`) exists so `readAnthropicResponse` stays the *only* code that interprets a
reply: `finishAnthropicStream` rebuilds the exact shape a non-streaming response would have had, and
the streaming and blocking paths converge there. `applyAnthropicStreamEvent` returns whether the
reasoning summary grew, so the caller pushes UI updates without diffing.

Streamed tool calls are why this can't be interpreted incrementally: a `tool_use` block's arguments
arrive as `input_json_delta` fragments that are only valid JSON once concatenated (`{"que` + `ry":"…"}`),
so blocks are accumulated raw and parsed at `message_stop`. A stream cut mid-fragment yields `{}` rather
than throwing — the `tool_use` keeps its `tool_result` and the handler's own "requires a non-empty query"
error goes back to the model as something it can act on. Dropping the block would strand it instead.

## `image.ts`

`prepareImage(blob)` makes a picture the user gave us safe to send: **one image for nearly everything
and several for a scrolled capture, always JPEG, none longer than 2576px on a side**, returned in the
order they read. Decode and canvas only exist in a browser, so what is tested is the arithmetic —
`planImage(width, height)` decides the size and the slices, and `prepareImage` carries the plan out.

**Why re-encode even a small image.** A pasted screenshot is a PNG, a phone photo may be WebP or HEIC,
and what each provider accepts differs, so one output format is one thing that can't be rejected, and
a few hundred KB an image stays under every request-size limit between the page and the model.
Whatever Chrome can decode, this can send.

**2576, not 1568.** It was 1568 first — where Anthropic's older vision models start downscaling on
their own — and that was too small for what people actually paste. The newer models read up to 2576 at
full size (at up to ~4,800 tokens an image), and a reader that can't use the extra downscales it
itself, so there it costs bytes and nothing else. A phone screenshot (1170×2532) went out at 62% of its
size under the old cap and goes out untouched under this one.

**A scrolled capture is cut, not shrunk.** More than three times as tall as it is wide, and an image
keeps its own width (down to the limit) and is sliced top to bottom into equal-height images with
`OVERLAP` (160px, a few lines of a phone screenshot) repeated between neighbours. Shrinking is the wrong
answer for these and no provider will do better than we can: a 1170×10,000 capture of a whole profile
fit into one image is a strip a few hundred pixels wide, and whatever reads it reads that. Cut, a
1170×12,000 capture is five slices of 1170×2528 and every line is as large as it was on the phone. The
slices go in **one request, in order**, followed by a line saying they are consecutive slices of one
screenshot (`readingRequest`) — a model not told that describes each as a picture of its own, and the
overlap twice.

The overlap is what makes a cut safe: a line of text or a row of details that lands on the boundary is
whole in one of the two slices either side of it. Checked by saving the slices a stand-in endpoint
received and reading the boundary — the `y=2500` label cut off at the bottom of slice 0 is whole at the
top of slice 1, and the last slice ends on the last row. The slices are equal height, with the last
flush to the bottom, rather than full-size ones and a stub.

**Aspect ratio, not size, decides which.** A 48-megapixel photo shrinks by far more than any
screenshot and must never be cut — a face in two images is two descriptions of half a face — and no
photo, and no single phone screen (about 2.2), is anywhere near three times taller than wide. A very
wide image is only shrunk. **At most `MAX_TILES` (8) slices**; past that (about 19,500px at 1170 wide) it
is the whole picture that shrinks, because a provider bills, and a local model's context runs out, by
the pixels sent. This needs a reader that accepts several images in one request: the hosted APIs do,
and some local servers take one — where they don't, the provider's own error says so and Retry can't
help, so a shorter capture is the way round it.

Two details that fail silently: it is **drawn on white first**, since a transparent PNG comes out of
JPEG encoding black and a describer told the picture is black has been told something false; and it
asks for `imageOrientation: 'from-image'` by name, because a phone stores a portrait shot sideways with
a flag saying so and a decode that ignores the flag hands the model a picture on its side (checked with
a hand-built orientation-6 JPEG: 200×100 in, 100×200 out). Only a blob that *says* it is something else
(`text/plain`, a PDF) is refused before decoding; one with **no type at all** — an extensionless screenshot, or an
extension the OS has no MIME for, which reaches here by upload or drop since a paste is already filtered to `image/*` — goes to
the decoder, which reads the bytes and not the name. It used to be turned away as "not an image", which contradicted the
point of the module: whatever Chrome can decode, it can send. (If it really isn't a picture the decoder says so, in its
own words.) What Chrome can't decode — HEIC above all,
or a capture too tall to decode — throws a message that says so.

## `photo-attachment.ts`

The life of one attached picture — resized, read, checked, then added or thrown away — with no React in
it: `createPhotoAttachment` takes `prepare`, `describe`, `onState`, `onDescribed` and `onDiscarded`, and
`usePhotoReader` in `components/PhotoReader.tsx` is the thin binding that supplies the real resize, the
real model call and `setState`. It is separate so the races can be tested with two promises held open
by hand, and they are where this goes wrong: a paste, a cancel and a slow reply each arrive on their
own schedule. `attach` takes a `Blob` or a `URL` — the address of an image dragged out of another tab —
and passes either to `prepare`: downloading is part of preparing, so the strip shows it working and a
download that fails fails like a picture that would not open, with the error alone and nothing to retry.
`prepare` is handed the attempt's own `AbortSignal`, so a discard, cancel or stop mid-download stops the
download rather than leaving it to finish for nobody.

Two rules carry it. **One picture at a time, and a second is ignored rather than replacing the first**
— replacing would leave two descriptions in one turn or quietly discard one the user hadn't added yet;
`occupied` is set synchronously, before anything is awaited, because two pastes can land in one tick.
**Each attempt owns an `AbortController`, and anything that finds it aborted returns without touching
state**: whoever aborted it (a discard, a cancel, a newer attach) has already moved the state on, so a
reply that lands late, or an abort that surfaces as a rejection, must neither write a description into
the box nor paint the strip with a failure that never happened. `stop()` (an unmount) aborts and
changes nothing else — it is not a teardown, because React's development double-mount reuses the
object.

Three pure helpers live beside it. `thumbnailsKind(photo)` is what heads the strip — slices once there
are any, a spinner only while there are about to be, and nothing when there never will be (a file that
would not open has no slices and is not still working; the strip once got this wrong, and it is tested
now). `addDescription` puts a description beneath whatever is typed. `removeDescription` takes it back
out only while it is still there verbatim, and tidies only the seam: the whitespace touching where it
was becomes one blank line between the two sides, or nothing if one side is empty, and the rest of the
box is left exactly as the user typed it.

`placeDescription(text, description)` is where a description goes in a turn that **already exists**, which for a photo
imported as `[image]` is *in place of* that, not underneath it (`addDescription` is the composer's rule, for a box being typed in).
Leaving the placeholder in front of its own description would say the same thing twice, one of them a stub. It recognises what the
importers write where a message was only a picture — `[image]` (Instagram, Discord), `[photo]` (WhatsApp, Telegram),
`[disappearing photo]`, `[view-once photo]` — and deliberately not `[video]`, `[sticker]`, `[voice message …]` or `[2 × image]`. Whatever
else the line carried stays on its own side of it: a reply tag before, a bracketed reaction after (a reaction is `Turn.reactions` now, not
text, so only a hand-typed one — or a turn not yet read since the migration — still reaches here), a caption as its own paragraph rather than
welded onto the description. It returns the new text and `undo`, because discarding the picture should leave the turn as it was and
only the one who knows what was displaced can say: untouched since, `undo` returns the original *exactly*; edited elsewhere, the
placeholder goes back where the description sat; once the description itself has been edited it is the user's sentences and is left
alone. Built from slices, never `String.replace`, because a description is free text and a replacement string reads `$&` as
"the whole match" — "tea costs $&" must not come out as "tea costs [image]".

Tested: start to finish; two pastes in one tick; a second attach mid-read and while waiting to be
checked; a cancel during the resize, during the read, and as a rejection; a newer attach undisturbed
by the older one finishing; Retry re-sending the very same images, and doing nothing when there were
none; `stop` on unmount; every helper. Each guard was removed in turn to confirm a test fails.

## `clipboard-image.ts`

`imageFromClipboard(data)` answers one question about a paste: is it *for the picture*, and which one?
It takes the first `image/*` file on the clipboard unless there is also text that isn't merely naming it.
Two opposite mistakes are both easy and the clipboard doesn't say which it is. A copied spreadsheet range
or a rich-text selection carries a rendering of itself as an image beside its text — taking the image
swallows what the user was pasting. But leaving any image that has text beside it fails the commonest
paste there is: Chrome's "Copy image" on Windows and Linux writes the image's URL as plain text next to
the picture, and copying a file in a file manager writes its name, so the user got a URL in the box and
no photo. The rule is therefore that text which is one URL (`http`, `https`, `data`, `blob`, `file`) or the
file's own name doesn't count as text; anything else does. Plain text decides alone — the HTML that "Copy
image" writes is never read, and a screenshot and "Copy image" on a Mac carry no text at all.

What is tested is each shape: a screenshot; the Mac and Windows/Linux "Copy image"; a file-manager copy
(including a name with spaces, as a screenshot's has); a spreadsheet range; prose; a URL inside a
sentence; a non-image file; several files at once. A caveat that holds for all of it: these are shapes
built as scripts see them, not a real OS clipboard. That "Copy image" writes the URL as text on Windows
and Linux and not on a Mac is how Chromium is understood to behave, not something measured against a real
clipboard here — which is why the rule is tolerant of either, and why a real copy-and-paste on each
platform is the thing to check if a paste ever misbehaves.

Where a paste is heard is `usePhotoReader`'s business, not this module's: on the document, anywhere on
the page, except while a modal is open. See [components.md](components.md#feature-components).

## `drop-image.ts`

The same question for a drop. `mightBeAPicture(types)` decides on `dragover`, when a page is shown the
drag's types and nothing else: files, or `text/uri-list`. A text selection carries neither and is left
to the boxes. An address is "might", because a link is one too.

`imageFromDrop(data)` decides on the drop. **Files first, and any file**: the first image, else the
first file whatever it is, as the picker takes any file — the decoder is better placed to say a file
won't open than a drop that does nothing. **An image from another tab is its `<img>`, not its link.**
Chrome hands over an image dragged out of a page as a URL and the image's own markup, and the URL is the
*link* the image sits in when there is one — a profile photo that opens the profile. So the address
taken is the markup's first `<img src>`, with the `&amp;` between query parameters undone. A plain link
has no `<img>` and gives `null`, so dropped into a text box it types its address as it always did.

`downloadImage(url, signal)` fetches it from the extension's own page, which the host permission lets read any
site, with `credentials: 'include'` as `read_page` has. A `blob:` address belongs to the page that made
it and can't be fetched from here, so every failure says the same thing — copy the image there and
paste it — because that works for all of them. Except an abort: a download stopped on purpose is not one
that failed, so it comes through as the `AbortError` it is (checked in Chrome: cancelling mid-download
closes the connection).

**Not taken: a drag carrying only `text/html`.** Chrome writes every image drag with its URL, so a drag
with markup and no URL is a text selection being dragged, and a selection with a picture in it is text
the user meant — the reason `imageFromClipboard` refuses the same shape. Accepting it would also have
to happen on `dragover`, which sees the types and not the data, so the drop zone would come up for
every word dragged into a box.

Tested by shape, as the clipboard is: Finder files, several files, an untyped file, a non-image, a file
beside its URL (Windows and Linux carry the image itself), an `<img>` alone and inside a link, quoting
and look-alike attributes (`data-src`, `srcset`), a `data:` image, a plain link, a bare URL, a relative
`src`. That a real drag from another tab carries the `<img>` markup through the OS pasteboard is
checked only by hand, on a Mac, where it does: the DevTools protocol injects a drag's data directly
and goes nowhere near the pasteboard, so the automated checks can't reach that hop.

## `photo-session.ts`

A `createPhotoAttachment` that does not belong to whatever is on screen. A read takes seconds, the conversation panel is keyed on the person, and a read owned by the panel therefore died when the user switched to someone else: the request was already paid for, its answer was thrown away, and the rail said nothing. So the read belongs to the **person** — as every other run in the app does — in a session the panel merely *binds* to while it is showing. `bind(sink)` hands the session a box (`describe`, `discard`); the unbind it returns is not a stop.

What the panel loses on a switch is its box, which is local state and always was; what the session keeps is what the box was for. A description that finishes while nobody is bound waits, and `bind` brings it to the next box that appears. So does one that had already been delivered to a box since thrown away: a session in `read` *is* a description waiting to be checked. Anything typed around it, and any edits to it, went with the old box — what comes back is what the model wrote. Delivery therefore happens more than once, and **a sink must take the same description twice and keep one copy**: the composer's does (`prev.includes(description)`), and React's development double-mount (bind, unbind, bind) would stack two otherwise. `unbind` only unplugs *its own* box, because an old panel's cleanup can land after the new one has bound.

The registry is `photoSessionFor(id)` (made on first ask) and `endPhotoSession(id)`, called when a person is deleted: an answer arriving for someone who is no longer there has nowhere to be shown, and the same reasoning already stopped a rebuild at that moment. `photoStatusStore` is the external store the rail reads — who has a photo reading, read, or failed, idle people omitted — replaced rather than mutated so `getSnapshot` is stable between changes. A reader inside a dialog uses `createPhotoSession` directly and `stop()`s on unmount; nothing registers it.

Tested with the panel absent when each slow step finishes: unbinding does not abort (the bug), a description finishing unbound waits and is brought back, a thrown-away box gets it again, a stale unbind does not unplug a newer box, a failure while away is waiting as a failure with Retry, discard reaches the box it is now in, two people read independently, and ending a person aborts their read and lands nothing. Each rule was removed in turn to confirm a test fails — except one that turned out to be unobservable and was deleted instead (clearing the waiting description when the picture goes: `bind` only looks while the state is `read`, and every way into `read` writes it first).

## `agent.ts` + `tools/`

Only `suggestMove` uses this — the two rebuild engines are pure transcript analysis and deliberately
never get tools (see [coach.md](coach.md) for why). `runAgent` drives an OpenAI-shaped tool-calling
loop on **all three** keyed backends — Anthropic and Gemini participate for real, with
`anthropic-messages.ts` and `gemini-generate.ts` translating the tool calls and results in each direction, which is the whole reason the loop is
written against one shape: model → tool calls → append results → loop, capped at
`MAX_AGENT_ITERATIONS` (10), with research tools stripped after `MAX_TOOL_ROUNDS` (5) so the model is
forced to answer instead of researching forever. `runAgentWithValidation<T>` wraps it with the same
parse-validate-retry contract as `completeJSON`.

The **`provide_verdict` structured-output channel** (`lib/tools/definitions.ts`) is how the final
answer comes back once real tools are on the table: strict `response_format.json_schema` is mutually
exclusive with `tool_calls` on most providers, so `buildVerdictSchema(SUGGESTION_SCHEMA)` is appended
to `tools` as a fake tool declaration whose `parameters` *are* the schema. It has no handler; the
agent loop intercepts the call and returns its arguments as the final JSON. Survives past
`MAX_TOOL_ROUNDS` — only the research tools get stripped.

| Export | Purpose |
|---|---|
| `webSearch(query)` / `readPage(url)` (`tools/handlers.ts`) | Fetch (20s timeout, 4MB body cap) → `parseHtmlToMarkdown`. `web_search` hits DuckDuckGo's HTML endpoint and strips its redirect-wrapper hrefs down to the real URL; a bot-verification page opens a `chat.qwen.ai`-style challenge tab via `chrome.tabs` (available directly — the app page isn't a service worker, so no offscreen bridge is needed) and throws so the model knows to retry after the user clears it. |
| `parseHtmlToMarkdown(html)` (`lib/html-to-markdown.ts`) | `htmlparser2` + `dom-serializer` + `turndown` — deliberately not the DOM's own `DOMParser`, so parsing arbitrary fetched HTML can't trigger a subresource load. Strips scripts/styles/nav/forms before converting. |
| `createCachedExecutor()` | Wraps the executor with a per-run cache keyed by normalized query/URL, so the model re-searching the same thing across loop iterations hits one fetch, not several. |
| `ALL_TOOLS` | `[WEB_SEARCH_TOOL, READ_PAGE_TOOL]` — both descriptions carry the same privacy scope note as the prompt (see below), so the model sees the boundary twice. |

**Where the research scope actually draws the line.** `web_search` / `read_page` cover three lanes:
date logistics (venues, events, opening hours, etiquette), whatever the person has said about
themselves followed outward (the studio they named, the field they work in, the race they're
training for — this is what makes a specific plan possible), and whether those claims hold up, for
safety. Confirming someone is who they say they are before meeting a stranger is normal safety
practice, not surveillance, and a tool that refused to help wouldn't stop the user from doing it in
a browser tab anyway. Inside those lanes the instruction is to search what would change the advice,
taking as many calls as that needs — but still not for its own sake, and with the query built from
the *current* state of the thread. "Most good answers need zero searches" survived the widening: it
only ever contradicted profile-every-date-every-run, and it is what stops a search for a café in the
city they left four turns ago, which is the failure mode that costs more than the missing search
would have.

The line is **where a search starts**, not whether it includes their name — legitimate checks
routinely do. Outward from something they disclosed is research; starting from the name to see what
falls out ("everything about \[name]", their address, family, old accounts, whereabouts) is a file
on a private individual. Each fact in it may be public; the assembly is the thing that isn't, and no
answer this app gives needs one. Same for monitoring someone already trusted, and for anything aimed
at finding leverage rather than understanding. That boundary is stated in three places on purpose: the tool descriptions themselves,
`KB_RESEARCH` in `coach/knowledge.ts` (injected only when tools are actually attached), and the
"Web research" checkbox in `SettingsModal` — the last one matters most, because it's the only one
the user reads, and it's read at the moment they turn the capability on.

## `research-notes.ts`

Folds new facts (`Suggestion.research_notes`, populated by the model when a run finds something
durable — a venue's hours, a confirmed claim) into the record's persistent `researchNotes` string,
which is fed back into every future prompt via `<research_notes>` (see `coach/prompts.ts`) so the
same fact isn't re-searched next time. It's plain user-editable text — `ProfileModal` exposes it
with a `Clear` button — so a wrong or stale note can be fixed by hand as easily as any other entry.

`App.tsx` calls `applyResearchNotes(snapshot, current, returned)` right after every `suggestMove`,
and it picks one of two modes from `needsConsolidation(snapshot)` — the same predicate
`coach/run.ts` used to build the prompt, off the same snapshot, so the app always applies what the
prompt asked for:

| Mode | When | What it does |
|---|---|---|
| `mergeResearchNotes(existing, additions)` | normally | Appends what came back, skipping lines already present (exact, case-insensitive). |
| `replaceResearchNotes(snapshot, current, returned)` | past `NOTES_LINE_CEILING` (30 facts) | Swaps in the consolidated list the run was asked for, reconciled against both directions of `snapshot` → `current` — the edits the user made while the model was thinking, which it never saw. A line added since survives the swap; a line deleted since does not come back with it (the `Clear` button makes that a whole-block case, and without it a run in flight would undo the clear). Matching is exact, so it catches a deleted line the consolidation passed through unchanged, not one it reworded — partial, but never worse than the old behaviour. The consolidated list is folded through `mergeResearchNotes` against an empty base before it becomes the new block, since that function dedupes what it is handed and not what it already holds — on this path the model's list is the base, so without it the one path that exists to remove duplicates could store `Fact` and `fact` side by side. An empty `returned` falls back to leaving the notes alone: a derailed run must cost the tidy-up, not the notes, and that guard reads the *returned* list rather than the reconciled one, since reconciliation can legitimately empty it. |

**Why a second mode exists.** Append-only plus exact-line dedupe doesn't hold, because the model
paraphrases rather than repeats — the same fact in fresh words is a new line every time. One real
record reached 68 lines holding ~25 facts, one venue written out six times, and four lines still
asserting something a fifth had corrected, all of it re-read as fact on every later call. The
prompt is the actual fix (`NOTES_ARE_A_DELTA` in `coach/prompts.ts` tells the model the block
persists whether or not it returns it); this is the backstop that cleans what accumulated. Records
already over the ceiling consolidate on their next "What do I say?" run — no migration.

**Rejected: numbering the lines** so the model could delete and replace by index. `[n]` already
means a transcript turn *inside* these notes, positional indices go stale the moment the user edits
the free-text box, and stable ids would need a counter and a migration — all to sweep up after a
prompt that was asking for the duplicates in the first place.

## `qwen/`

Carried over from `job-bro`, with the thinking channel added on top. Delegates to the user's live `chat.qwen.ai` session rather
than calling a model API — Qwen is an *agent* on the far side, and it does its own thinking (and its
own web search — `feature_config.auto_search` in `buildQwenMessagesPayload`) server-side. That's why
`resolveSuggestionOutput` in `coach/run.ts` never sends it `ALL_TOOLS`: forwarding our tool schemas
to an agent that already researches on its own would be meaningless.

| Module | Role |
|---|---|
| `qwen-service.ts` | Token lookup and renewal (cached cookie while it has life left, else `auth.qwen.ai` refresh, else a tab's localStorage), device-id resolution and refresh, session creation, SSE streaming, anti-bot retry |
| `cookie-generator.ts` | LZW-compresses a 37-field fingerprint into the `ssxmod_itna` / `ssxmod_itna2` cookies Qwen's anti-bot checks require |
| `fingerprint.ts` | The fingerprint template, with per-platform presets |

**Models.** `QWEN_MODELS` is the Settings picker's list: `qwen4-max`, `qwen3.8-max`, `qwen3.7-max`,
`qwen3.7-plus`. `QWEN_MODELS[0]` is the default for a profile that never picked one, and
`normalizeQwenModel` falls back to it for a stored value no longer in the list. A profile that saved an
explicit choice keeps it.

**Thinking phases.** We request `output_schema: 'phase'` + `thinking_format: 'summary'`, so the SSE
stream interleaves reasoning with the answer, tagged by `delta.phase`. `handleDelta` splits them:
`think` / `thinking_summary` events go to `onThinking` as a `QwenThinking` (the `extra.summary_title`
/ `extra.summary_thought` arrays), everything else is answer content for `onChunk`. Those arrays are
**cumulative** — each event repeats the full history, so consumers replace rather than append. The
split is also what keeps reasoning out of the accumulated answer string.

**Anti-bot retry.** Qwen's WAF can answer with an Alibaba "punish" body instead of an SSE stream,
either as a non-2xx or as a 200 with no `data:` deltas. `isQwenAntiBotChallenge` sniffs the markers;
on a hit the *same* `chat_id` is re-sent after 30s with fresh cookies, up to 3 times. Session
creation happens once up front, because the throttled request never reached the model.

**Client version.** `QWEN_WEB_VERSION` / `QWEN_BX_VERSION` copy chat.qwen.ai's own `Version` /
`bx-v` headers, and the token goes as `Authorization: Bearer`. When Qwen shipped its 0.3.x frontend
(2026-11), the completions endpoint started refusing both a stale `Version` (0.2.63) and the old bare
`token` header, each on its own, while `chats/new` kept accepting them, so the breakage only showed at the
answer. The `bx-ua` / `bx-umidtoken` headers the page also sends are not needed (checked by replaying
the request without them). After the next frontend change, compare against a live completions
request from a chat.qwen.ai tab first.

**Refusals are a 200.** A request Qwen won't take comes back as `200` with a JSON body
(`{"success":false,"data":{"code":"Bad_Request",...}}`) instead of a stream. It used to finish as an
empty answer and reach the engines as *"Couldn't parse the model's response as JSON"*. Any non-stream
JSON body that isn't the anti-bot one now fails as `Qwen refused the request: …` with the body attached.
`chats/new` refuses the same way, and `createQwenSession` throws with Qwen's words rather than
returning null for a generic *"Failed to initialize a Qwen chat session"*.

**Tokens last 15 minutes.** Since the 0.3.x frontend the access token is a 15-minute JWT that the web
client renews through `GET https://auth.qwen.ai/api/v2/auths/refresh`. That call is authorised by a
long-lived refresh cookie, not a Bearer header. `getQwenToken` used to return the `token` cookie as
found. That cookie is our own cache and nothing else renews it, so a quarter-hour after it was written
every call failed with *"Token has expired, please log in again."* It now reuses the cookie only while
`isUsableQwenToken` gives it more than a minute, renews otherwise (one renewal shared by parallel
callers), and falls back to a Qwen tab's own copy only if that one is still live. The refresh needs
the header set the client sends on `/auths/` calls: `x-request-origin: https://chat.qwen.ai` (without
it the answer is *"Missing origin"*; the real `Origin` is not what it checks), plus `version`, `source`,
`timezone`, `x-request-id`. With only the first three it is *"Invalid request header"*.
The renewal saves the new token to the cookie *before* its shared promise settles, so a caller arriving
just after reads the new one instead of starting a second renewal. And each anti-bot retry takes a
token again: three 30s back-offs outlast the one-minute margin, so the token checked up front can lapse
before the last attempt (`chat_id` stays the same).

**Header timeout.** `QWEN_HEADER_TIMEOUT_MS` gives the completions endpoint **60s** to answer at all.
It covers headers only: once a stream has started the reader's idle watchdog takes over, so a thinking
model that goes quiet before the first delta isn't cut off.

**Device ID.** Read from Qwen's own `qwen_chat_device_id` in an open tab's localStorage and cached,
so the fingerprint correlates with Qwen's native cookies as one session. Two different device IDs
from one IP is itself a bot signal. Settings exposes a Refresh button that opens/focuses a tab,
waits for it to settle, invalidates the cache, and re-reads.

## `aistudio/`

Calls AI Studio's private `MakerSuiteService` RPCs directly via `fetch` from the app page, borrowing the user's logged-in `aistudio.google.com` session. `ListModels` and `accounts.google.com/ListAccounts` are unsigned and run straight from the app page (no tab needed) to populate Settings with the browser's actual signed-in Google accounts and free-tier chat LLMs. `GenerateContent` requires a BotGuard token (`request[4]`) signed over the SHA-256 digest of `contents`, so a quiet background `aistudio.google.com` tab hosts `window.botguard.a` and mints tokens via `Waa/Create`; everything else — building the JSPB request, signing `SAPISIDHASH`, and reading the response stream — runs directly in the app page. `background.ts` registers DNR session rules `2` and `3` to rewrite `Origin` and `Referer` on `alkalimakersuite-pa.clients6.google.com` and `accounts.google.com/ListAccounts` to `https://aistudio.google.com`.

| Module | Role |
|---|---|
| `wire.ts` | Pure. `parseListModels` (filters `ListModels` to free chat LLMs using AI Studio's capability/tier flags `m[64]`/`m[77]`/`m[82]`/`m[74]`), `parseListAccounts` (filters `ListAccounts` to actively signed-in sessions), thinking-level wire mapping (`RUb`: Minimal → `4`, Extra High → `6`), `toJspbSchema` (JSON Schema → JSPB `Schema`), `toJspbStruct`/`fromJspbStruct`, `toJspbTools`, `buildContents` (including `part[10]` functionCall + `part[14]` thoughtSignature and merged `part[11]` functionResponse turns), `contentDigestInput`, `buildSapisidAuth`, capability-driven `buildGenerateContentRequest`, streaming JSPB reader (`createStreamReader`, `parseJspb`, `parseErrorStatus`), `readMessage`, `summarizeThoughts`, and error wording |
| `page.ts` | `aistudioPage(call)`, injected into the background tab (MAIN world) with `op: 'probe' | 'mint'`. Bootstraps a WAA VM per `authUser` via `Waa/Create` (passing the loaded `/js/bg/<key>.js` script key so the bytecode matches `window.botguard.a`), dispatches synthetic mouse events so BotGuard records interaction telemetry, caches the `snapshot` handle (6h TTL), and mints `"!..."` tokens over `{ content: digest }` |
| `bridge.ts` | `listAIStudioAccounts`, `listAIStudioModels` (cached per `authUser`), `aistudioChat`, and `aistudioChatWithTools`, all from the app page: lazy background tab with 10-minute idle close (at 3 minutes nearly every run paid a cold start, since reading an answer takes longer; and closed on the page's `pagehide`, since that timer dies with the page and a reload would otherwise leave the tab behind and open another), `chrome.cookies` `SAPISIDHASH` auth, streaming `fetch` via `response.body.getReader()`, silence watchdog, `AbortSignal` (raced against the mint too, whose fetch in the tab has no deadline of its own), and a single fresh-VM retry on `403` / permission denied |

**Request shape.** `buildGenerateContentRequest` constructs AI Studio's positional JSPB array: `[0]` `models/<id>`, `[1]` multi-turn `contents` (`[[parts, 'user' | 'model'], ...]`, inline images in `part[2] = [mediaType, base64]`, text in `part[1]`, function calls in `part[10]` with `part[14]` thoughtSignature, merged function responses in `part[11]`), `[2]` safety settings (categories 7–10, threshold 5 = off), `[3]` generationConfig (maxOutputTokens, temp/topP/topK from `ListModels`: the model's whole output limit, 65536 on `gemini-4-hydrogen` and 32768 when the list didn't load, since thinking spends the same budget and a cap at half of it ran out on long runs at a high level; optional `application/json` + JSPB `Schema` at `[7]`/`[8]`, capability-gated `1` at `[13]`/`[45]` — sending `[45]` on models without capability `91` returns `400`, thinking `[1]` or `[1, null, null, level]` at `[16]`), `[4]` BotGuard token, `[5]` native `systemInstruction` (`[[[null, text]], 'user']`), `[6]` tools (function declarations `[[null, [[name, desc, schema], ...]]]` when `tools` is non-empty, or Google Search `[[null, null, null, [null, [[]]]]]` when `search` is on), and `[13]` timezone (`[[null, null, tz]]`) when Search is on. Calling `GenerateContent` directly never touches Drive or AI Studio's UI/localStorage preferences.

**Streaming & errors.** `GenerateContent` streams one compact JSON array (`[[msg, msg, ...]]`, or `[,[code, "message"]]` on failure). `createStreamReader` emits each message as its array closes; thought parts (`part[12] = 1`, formatted `**Title**\n\nbody`) stream live to `onThinking`, function-call parts (`part[10]`, with `part[14]` thoughtSignature) collect into `tool_calls`, and non-thought text parts accumulate into the answer. `finishProblem` maps `MAX_TOKENS`/`SAFETY`/`RECITATION` (STOP, unspecified and none reported are clean), and `statusProblem` maps gRPC status codes (quota 8, unauthenticated 16, permission 7). A body that ends before its outer array closes, with no finish reason, was cut off mid-answer and throws, rather than passing the start of an answer off as all of it.

**Settings.** `aistudioModel` (dynamic list of free chat models from `ListModels`, default `gemini-4-hydrogen`), `aistudioThinkingLevel` (scoped to the selected model's supported levels from `m[71][6]`), `aistudioResearch` (`'search'` = server-side Google Search grounding, `'tools'` = client-side `web_search` + `read_page` via `lib/agent.ts` with structured output and no `provide_verdict`, `'off'` = none), `aistudioAuthUser` (populated from actively signed-in accounts via `ListAccounts`; per browser, never synced through a folder), plus shared `structured_output` and `timeout` (silence watchdog). Supports photos natively via inline base64 parts.

## `ago.ts`

One `ago(ts?)` for every relative timestamp in the UI — `DateRail`'s row subtitles and `App`'s
staleness lines both call it. Tiers: `never` for a missing or zero timestamp, then `just now`,
`Nm ago`, `Nh ago`, `Nd ago`, and `Nmo ago` past 30 days. It exists because the rail and the panel
had grown separate copies that disagreed at the tail — the rail's stopped at days, so the same
timestamp read `45d ago` in one place and `2mo ago` in the other.

## `search.ts`

`searchDates(dates, query)` → everyone whose name or conversation contains the query, in the order
given (the rail's newest-updated-first), each with their name marked and/or the newest matching turn
cut to one line and the number of turns that match. A phrase, not a set of words, as in the
browser's own find. "Conversation" is what the panel shows as words: `text`, the user's `note`, and
the `asked` question a NOTE answers — not reactions.

**Case and accents fold**, so "jose" finds "José" — the leniency `asLabel` gives a log's speaker
labels. Testing a turn folds its whole string once, which is fast (about 40ms per query over 9MB —
twenty people, 5,000 turns each — under `bun`, and the rail defers the query anyway). Marking the
match is different: it needs offsets into the *original*, and folding changes lengths (a decomposed
accent, a Hangul syllable into three jamo), so `locate` folds a character at a time and remembers
where each folded unit came from. The two folds must agree, and `toLowerCase` makes exactly one
mapping by context — a capital sigma at the end of a word becomes `ς` — so `fold` maps `ς` to `σ`
everywhere. Without that, the whole-string test and the per-character `locate` disagree about
whether "ΟΔΟΣ" contains "οδος", in V8 and JavaScriptCore alike.

**The line is cut for a row that truncates on the right** (`cut`): twelve Latin letters of lead into
the match, from the start of a word when there is one, behind a `…`. CJK characters and emoji count
double — RED conversations are mostly Chinese, and twelve of its characters pushed the match to the
edge of the row. Walked by code point, so an emoji is never split.

## `birthday.ts`

`describeBirthday(text, now)` → `"14 March 1997 — 29 years old, and it is in 9 days"` for a full ISO
date, the text itself for anything else, and `null` only for empty. Replaced `meta.age`, a free-text
number that was wrong the moment it was written: a record is read on every call for months, so a
stored "28" quietly becomes a lie and nothing corrects it.

**The input is free text**, because what anyone knows about a birthday is often partial — a month
with no day, a year with no month, "sometime around Easter". A date picker rejects all of it, so the
choice was a string or an empty field, and an empty field is not the safer one. The staleness
argument above is about an *age* and doesn't reach the date: a partial birthday is as true next year
as today. The cost is that a partial one reaches the model as the words that were typed, and it works
out the rest — the calendar arithmetic this module exists to keep away from it. The exact case, the
one where a wrong answer would be confidently wrong, is still computed here.

Derived in code rather than handed to the model as a date plus `<right_now>` — that is arithmetic
across a calendar, which models get wrong in the quiet way this app can't afford, and every other
fact in the request is stated rather than inferred. Dates are built in local time (`new Date(iso)`
reads as UTC and lands a day early west of Greenwich) and round-trip-checked, so `2001-02-30` is
rejected rather than rolling into March. Age is compared as `(month, day)` so a leap year or a
daylight-saving hour can't shift it; 29 February falls forward to 1 March in a common year, the only
convention that doesn't skip three years in four. A string shaped like a date that isn't one comes
back verbatim rather than derived from — the caller gets nothing computed either way, and the user at
least sees what they typed. The countdown appears only within 30 days — a
birthday coming up is a set piece, a birthday in August is standing noise.

## `proposals.ts`

`applyProposalTo(record, adviceId, target, now)` and `undoProposalIn(record, adviceId, target)` —
pure functions over a record, returning it **unchanged by identity** when they decline, so a caller
can `===` and skip the write. Two ways in, one implementation: an amendment is applied when the
advice is stored, and again by hand if the user undid one and changed their mind.

Applying keeps `before` — the markdown and the two amendment clocks as they stood — which is what
Undo restores. Only those three fields: the judgment and the rebuild's own timestamps aren't touched
by an amendment, so restoring them would undo whatever else happened to them.

It declines rather than half-doing it: already applied (a second click, which would land an `append`
twice), no such document (inventing one would fabricate a judgment nothing produced), or the document
moved since the run that wrote the amendment (`applyProfileUpdate` would drop whichever quotes
stopped fitting and apply the rest). Undo declines on the last of those too, measured from
`appliedAt`: a snapshot restored over a newer rebuild would silently delete it.

`movedSince(profile, at)` answers all of that — one function, because a rebuild and a chat amendment
invalidate a proposal identically. Storage is bounded by dropping snapshots that can no longer be
used: applying to a document clears `before` on every earlier proposal aimed at it, so at most one
live snapshot exists per document per record.

## `storage.ts`

Thin wrappers over `chrome.storage.local`. `ensureActiveProfile()` creates a default profile on
first run and repairs a dangling active id; `getActiveConfig()` is what `coach/run.ts` calls.

`getPhotoConfig()` is `getActiveConfig()` for photos: the profile named by
`CoachSettings.photoProfileId`, else the active one, and a chosen profile that has since been deleted
falls back to the active one — the repair `ensureActiveProfile` already makes for a dangling active
id. It doesn't refuse a Qwen profile; `chatCompletion` does, with the message that says what to do,
for every route to it. It is separate from `getActiveConfig` because the model that writes the coach's
answers and the model that can look at a picture are often not the same one.

`getMind()` / `saveMind()` hold the coach itself — see [coach.md](coach.md#mindts). Here rather
than on a `DateRecord` because every record shares it: filing it under one would mean choosing which
record owns the coach, and losing it when that record is deleted. Empty `markdown` means "still
tracking the shipped seed", so an installation nobody has edited keeps getting knowledge-base
improvements from releases. `saveMind` is the fork, **per section**: it records in `Mind.forked` the
headings whose bodies differ from the seed *as it stands at that write*, and `mindText` refreshes the
rest from the current seed on read, so one edited section doesn't freeze the other five. A document
stored before the field existed migrates to the canonical headings it actually contains
(`legacyForked`) — the full list would fork sections the document never had and strand every section
shipped after the upgrade.

`saveMind(markdown, base?)` also takes **the document as the caller loaded it**. Given one, it
three-way merges the draft onto whatever is in storage now (`mergeMind`): a section the draft never
touched keeps whatever landed while the draft was open, a section it changed wins. Without a base it
replaces the document outright, which is right only when the caller knows nothing can have moved under
it. Both writers pass one — the editor its `loaded` snapshot, `suggestMove` the text it built the
amendment on — so a run finishing while the editor is open no longer loses its amendment to the Save
that follows. Writes are also **queued** through a promise chain: `chrome.storage.local` has no
compare-and-set, so this is a read-modify-write across two await points and two interleaved would lose
one. A chain suffices because every writer lives in the app page (the sync's `restoreMind` too); record
updates write IndexedDB `dates` and never touch this key, so there is nothing else to serialize
against.

With a sync folder linked, the copy merged onto is the newer of this browser's and the folder's
(`folderHooks.mind`), so an amendment made in another browser and not yet pulled here isn't written
over, and the stamp goes past it (`max(now, latest + 1)`), so a clock behind another computer's can't
make the new save read as the older one. The result is copied to the folder as it lands.

`restoreMind(mind)` puts the folder's coach in place of this one exactly as it was stored there,
stamp and forks included, so the two read as the same save. It goes through the same queue, so a run's
amendment landing at that moment goes before it or after it, never through it, and it writes only over
an older copy and says whether it did: an amendment that got in first stays, and its own push takes it
to the folder.

**The settings stamp.** `saveAllSettings` also writes `dateBroSettingsUpdatedAt` in the same `set`,
and that is what orders this browser's model profiles and house rules against the sync folder's copy
(`SharedSettings`, see [sync/](#sync)). Only a Save stamps: the "Default" that `ensureActiveProfile`
seeds is nobody's choice and must not outrank one. `getSharedSettings()` derives the stamp for
settings saved before it existed instead of migrating them: `dateBroSettings` is only ever written by
a Save, so present-without-a-stamp reads as `1` (saved, time unknown) and absent as `0` (the seed).
Anything saved outranks the seed, and anything saved since outranks both. A new stamp is
`max(now, stored + 1)`: past what it replaces, whatever this machine's clock says.

`saveAllSettings({ …, base })` **merges rather than overwrites**: given what the draft was loaded
from, it lays the draft over whatever is stored now (`mergeSettings`), so a sync that landed while the
modal was open, or another tab's Save, survives wherever the draft left it alone. With a sync folder
linked it lays the draft over the folder's copy instead when that is newer, as `saveMind` does with the
coach, so a profile saved in another browser and not pulled here yet isn't dropped (with this
browser's AI Studio accounts put back on it first, `keepAccounts`); an active profile
the merge dropped falls back to the first. The result is copied to the folder as it lands. `replaceSharedSettings(shared)` is the sync's way in: the folder's
profiles, house rules **and stamp**, written only over older settings (it says whether it wrote), and
keeping what is this browser's own: the active profile, the photo reader and, by profile id, the
Google account each AI Studio profile signs in with (`aistudioAuthUser`; a profile new here gets the
first account). The folder never holds that account: `lib/sync/sync.ts` strips it on every read and
write and from this browser's copy before comparing, so two browsers signed in to different accounts
are level rather than trading their slots on every sync. The active profile or the photo reader
naming a profile the copy doesn't have falls back the way it does after a delete. The two share a queue, since
each reads the settings before it writes them.

## `db.ts`

IndexedDB via `idb`. Database `date-bro` v1, one store `dates` keyed by `id` with a `by-updated`
index. `listDates()` returns newest-first. `saveDate()` stores `updatedAt` **as given** rather than
re-stamping it — both callers already set it, and a second stamp landed a millisecond or two after the
value the in-memory list was ordered on, so the rail's order and `listDates()`'s order were computed
from different numbers. `normalize()`
runs on every read instead of a migration step, filling fields that post-date a stored record —
including `turnsUpdatedAt`, which defaults to `0` rather than `updatedAt` because 0 is the value that
can't produce a false staleness chip. It also runs the migrations; see
[architecture.md](architecture.md#storage-layout) for what each one moves and why every default in
`normalize` reads from the migrated value rather than the original record.

**Deletions are remembered.** `deleteDate` records `{ [id]: deletedAt }` under `dateBroDeleted` in
`chrome.storage.local` *before* it deletes the record, so a copy from before the delete (another
browser's, by way of the sync folder) can't bring the person back when it is merged in. That order is
the recoverable one: half-landed, the person is still here under a deletion newer than they are, which
the next merge finishes; the other way round, the next sync quietly brings them back. `deletedAt`
is never earlier than the copy it deletes, so one saved on a computer whose clock runs ahead can't
outrank the delete. Not a second
IndexedDB store, which would mean a version upgrade, and an upgrade waits on every open tab still
running the old code. The map is a read-modify-write of one key, so writes are queued like `saveMind`'s.

`saveDate` and `deleteDate` copy what they wrote to a linked folder as it lands (`folderHooks.saved`,
see [sync/](#sync)). `applyPeopleChanges(changes)` is the sync's way in: deletions first for the same
reason, then every put and delete in **one transaction**, numbered on the way in as `saveDate`
numbers. Each lands **only over an older copy**, checked inside that transaction, because the person
may have been saved here since the sync read them; a deletion likewise removes only a copy saved at or
before it. Nor does a put land under a deletion at or after its stamp: a person deleted while the sync
ran has no record left to compare, and would come back. The map is read just before the transaction
opens, in turn with its writes, so a delete lands wholly before the two (and is read) or wholly after
(and removes what the sync put).

## `transcript.ts`

| Export | Purpose |
|---|---|
| `formatTurn(record, turn)` | One turn as the model sees it — number, speaker label, optional time/channel, and the user's own note inline. Takes a **`NumberedTurn`**, so it cannot be handed a turn without a number and has no fallback to invent one. It briefly did fall back to `index + 1`, which quietly reinstated the positional scheme and could *collide*: an unnumbered turn dropped at index 60 of a record already holding 60 and 61 rendered as `[61]`, giving two turns one citation. A type that can't be satisfied without a number is cheaper than a test for every route into that state. A pure function of `(turn, name)`, which is what makes the prefix cache work: the prompt sends one block per turn, so appending turn n+1 leaves the first n byte-identical. Dropping the positional dependency strengthened that — inserting a turn mid-transcript used to renumber and so rewrite every block below it, invalidating the cache from there down for a one-line change. There is deliberately no `formatTranscript` joining them — the prompt is the only consumer and needs them separate. **A photo turn** (`Turn.photo`) renders as `[12] MIRA: [photo] <description>`; `PHOTO_TAG` is one constant shared with the export and with the prompt's explanation of it, so the three can't drift on the literal, and every other turn is byte-identical to before. **A reaction** (`Turn.reactions`) renders on an indented line of its own under the words — `(reaction: ❤️)`, between them and the user's note — never on the end of them, where it was read as the end of the sentence; blank is ignored, and a turn without one is byte-identical to before |
| `numberTurns(record)` | Gives every turn a citation number and remembers the next one to hand out, returning a `NumberedRecord` so the invariant travels in the type rather than in a comment. Uniqueness of numbers *already* stored is assumed, not enforced — a duplicate is carried rather than repaired, because which turn an existing `[12]` meant is unanswerable and renumbering one silently re-aims it; what is enforced is that the counter clears every number any turn holds, so a duplicate can't become a triplicate. Pure, total, idempotent — returns the record by identity when there is nothing to do, like the `db.ts` migrations, so a hundred reads render the same bytes and nothing churns React. Two sources for "next", and the persisted `nextTurnNumber` is allowed to win: the turns can only say what survives, the counter says what has ever been handed out, which is exactly what deletion breaks (`max(number) + 1` re-issues a deleted number, and a profile citing it then points at different content). A record with no numbers at all is pre-field and gets 1…n **by position** — what the old renderer showed, so every `[4]` in a stored profile keeps its meaning. Applied in `normalize` (read), `saveDate` (write) and `useDates.update` (so memory matches what the UI renders) |
| `moveTurn(turns, id, before)` | The panel's Move: the turn with `id` taken out and put back above `before`, or last when `before` is null. By id, like every edit to the pool, and it never touches `number` — the array is the chronology and the number the identity, so a moved turn keeps every citation of it and the next `numberTurns` renumbers nothing. Hands the input back as it was when there is no such turn or the anchor isn't in the list (itself included). An insert falls back to the end instead, because a new turn has to land somewhere; a moved one can stay where it was. Tested in both directions, since down is where an index-based splice is off by one |
| `speakerLabel(record, speaker)` | `ME`, `NOTE`, `COACH`, or the person's name uppercased — the same label in prompts, UI, and pasted logs |
| `adviceTurn(suggestion)` | A suggestion as the `coach` turn that goes in the pool: the priority plus the option labels, two lines out of a four-hundred-word generation. Derived here rather than asked of the model — no output field to get wrong, no tokens spent, and the same suggestion always renders the same way. The whole `Suggestion` rides along in `Turn.advice` for the panel; only `text` reaches the prompt. The turn takes the suggestion's own id, so the two can't drift apart — and its `at`, stamped from `generatedAt` in the shape the user's own "when" entries use ("Sat, 15 Aug 2026, 11:36 pm", plus the year because this one is exact). The only turn in the app with a real timestamp; guarded with `Number.isFinite` because `db.ts` also builds these from suggestions stored by older versions, and an untimed turn is normal where `"Invalid Date"` in a prompt is not |
| `latestAdvice(turns)` | The advice the Next move tab opens on when nothing is chosen: the `coach` turn whose advice was **generated** last, not the last one in the list — a coach turn can be moved, and an older one moved below a newer one isn't the latest advice. A tie goes to the later position, which is what "the last one" meant before turns could move. A suggestion stored with no usable `generatedAt` counts as the oldest, because compared as it is `x >= undefined` is false both ways round and the answer would depend on order |
| `logLineReader(theirName)` | One labelled log line, read into `{ speaker, at, text }` — or `null` when the label isn't one this recognises, which is what separates a new turn from the continuation of a multi-line one. Built once per log, since the labels meaning "them" depend only on the name. Exported because `import/overlap.ts` needs *the same* reading: matching a recorded turn against a log line has to compare speakers, and a second label parser would be free to disagree about whether `Her:` is a speaker or where a `[Sat Aug 8, 9:10pm]` stamp ends — that stamp's colon is why splitting on the first `:` doesn't work |
| `parsePastedLog(raw, theirName)` | `Name: text` lines with the common label variants plus the person's own name, plus an optional bracketed timestamp right after the label — `Name [Tue 9pm]: text`. The bracket is free-form, same string the manual composer's "when" field takes; omit it and the line parses exactly as before. Unlabelled lines join the previous turn, so multi-line messages survive. Anything before the first recognised label is dropped. A reaction at the end of a message is lifted into `Turn.reactions` rather than left as its last words — looked for once the turn is whole, since a hand-typed multi-line message carries it on its last line. |
| `splitReaction(text)` | A reaction written at the end of a line, taken off it → `{ text, reactions? }`. Two spellings, one rule: `[reaction: ❤️]` is what the importers write (the source knows it is a reaction, so the line says so — taken whatever is inside it), and a bare `[❤️]` is what they wrote before, taken **only when the whole bracket is emoji** — pictographs, skin tones, flag halves and joiners, a custom `:name:`, and the digits and spaces of Telegram's count — so `[1]`, `[laughs]` and `[sticker 😂]` stay the words they are. Only off the end, and only when something is left in front of it: a line that is nothing but a bracket is the message, and a reaction with no message under it is not a turn. Shared by `parsePastedLog` and `migrateReactions` so a pasted log and a stored record can't disagree about what counts |
| `transcriptStats(record)` | Turn, word, and question counts per side — the UI header, and nothing else. The prompt used to carry them as `<counts>`; it doesn't, and the reasoning is in `transcriptSegments`. Built by *selecting* `them` and `me` rather than by excluding the rest, so anything that isn't one of the two people showing up stays out by construction: a `context` entry is the user writing something down, a `coach` entry is this app talking to itself. **A photo turn counts as a turn** — sending one is something a person did — **but adds no words and no questions**: its text is a description she never wrote, and a hundred-word one would otherwise read as her being talkative. **A reaction adds nothing**, being outside `text` — `sure [❤️]` used to be two words |

## `import/`

Reading a conversation out of WhatsApp Web, Telegram Web, Instagram, RED (小红书) or Discord, so the
transcript can arrive without a round trip through a terminal. The sources differ in how they
*reach* a message and agree on nothing else, so the module splits along that seam: one
self-contained extractor each, and one renderer they share.

| Export | Purpose |
|---|---|
| `render.ts` — `RawMessage`, `FetchArgs`, `renderLog(messages)` | The half that isn't source-specific: a side, a time, some text, and the asides that only exist bracketed (media, quoted reply, forward, reactions, shared link). Renders the same `Me [Wed Oct 30, 7:08pm]: text` lines a hand-pasted log uses, so **`parsePastedLog` is the only parser** and an imported log is indistinguishable from a typed one. `RawMessage.order` is deliberately *not* the timestamp — Telegram's bubbles don't all carry a time but its ids are sequential, so each source supplies whichever of the two it can always produce and ordering never rests on the one it can't. An untimed message borrows the previous stamp marked `~`, which survives the round trip because the parser's bracket is free-form. **A reaction is written `[reaction: ❤️]`, labelled and last**: bare, `[❤️]` after the words read as the end of the sentence — to the person reviewing the box and, once `parsePastedLog` kept it as the end of the turn, to the model. The parser lifts it into `Turn.reactions`; the drivers are untouched and still hand over one display string, the round trip is what's tested |
| `whatsapp.ts`, `telegram.ts`, `instagram.ts`, `red.ts`, `discord.ts` | One injected function each, run in the tab's **MAIN world**. WhatsApp encrypts message bodies at rest and Instagram keeps its auth tokens in the page's module registry, so both need `window.require`; Discord keeps its session token in an in-memory store reachable only through the page's webpack registry (see its row); RED needs the world for a different reason — its IM API rejects unsigned calls, and the page patches `window.fetch` to sign on the way out, so a plain `fetch()` from inside the page is signed for free where a reimplementation of the obfuscated signer would break on RED's next deploy. That, not convenience, is why the world matters. WhatsApp's reactions live in their own `Collections.Reactions`, filled only as bubbles render, so the importer calls `Reactions.find(id)` per message (reads storage) and emits one emoji per reacting person. A voice note's words come from the Social Voice Transcriber extension, on WhatsApp, Instagram, RED and Discord alike, when it already wrote them: they sit in that extension's storage, so each importer asks through the page (`askTranscripts`: it marks `<html>` with `data-svt-bridge` and answers a `postMessage` of `{ id, audio }` pairs with only what it made from that audio; WhatsApp sends `m.id.id` and `filehash`, Instagram the attachment fbid as both, RED the message id and `voiceFileId`, Discord the message id and the voice attachment's id), and the transcript becomes the text after the voice label, untagged, as the WeChat export writes it. Telegram only reads the DOM but runs there too, so the two sources that resume — WhatsApp and Telegram — keep their progress in one place. Instagram, RED and Discord resume nothing: each finishes in a single pass |
| `red.ts` — the parts with no sibling | The only source **matched down to the conversation's page** (`*://*.xiaohongshu.com/chat*`), because it's the only one whose thread id is in the url; a feed tab then fails the tab lookup instead of being injected into. Two urls reach the same thread — `/chat/<id>` from the chat list and `/chat?openUid=<id>` from the message page — and both are read, path first. `/chat*` not `/chat/*`: a match pattern's path is compared against the query too, so the trailing-slash form excluded exactly the url the message page hands out. Two things RED alone forces: its chat list is the only place carrying the peer's nickname, the user's own id and the thread's `store_id` bounds, so it is read before any history; and a message the web tier has no body for (`content_type: 0`, sent from the mobile app) comes back as a **fabricated row** stamped with the time of the request and the caller as sender, so those can never become turns — the run is marked in place on the next real message and counted in the fetch note |
| `discord.ts` — the parts with no sibling | The only driver that has to **find its own credentials**: Discord deletes `window.localStorage` and keeps the session token in an in-memory store, so the function walks the page's webpack registry for it, and two things about that walk are not obvious. The client is *several* webpack runtimes on one chunk array, and pushing a chunk calls back once per runtime, newest first — keeping the last `require` found a 100-module runtime holding none of the app, when the app (thousands of modules) is the first call, so every runtime is collected. And the store is recognised by `getName() === 'AuthenticationStore'` rather than by a method or an export key: Flux gives every store that name and it survives minification, where the key is `A`, `Ay` or `default` depending on the build, and a catch-all proxy in the registry answers *every* method name with a function, so `getToken` alone matches it. The token is used for same-origin requests to discord.com and is never returned, logged or put in an error. Past that it is the public REST API — `/channels/<id>/messages`, a hundred a page, `before=` paging — so unlike the others the payload is documented. The one other question it asks is `GET /channels/<id>`: in a one-to-one DM `recipients` is exactly the other person, so `out` is simply "the author isn't them" with no guess from the url, and a group DM or anything else is refused. Default messages, replies and calls become turns; everything else is a notice (an undocumented type 67 is the oldest row of a fresh DM). A forward is an empty message wrapping a snapshot, so the snapshot is read and marked `forwarded`; a reply quotes the copy Discord attaches. `order` is the timestamp: the snowflake id is 19 digits, past what a number holds exactly, and two messages in one DM cannot share a millisecond. The end is an **empty page**, not a short one — the docs promise at most `limit`, not a full page while more remain. A 429 is retried up to three times on its own `retry_after`; the page is shown no `x-ratelimit-*` headers on this route (measured), so there is nothing to pace against in advance. **Checked against a live DM** — default messages, stickers, the type-67 notice, paging, `last`, the early stop, and each failure path (429, 401, a 502 mid-walk, a non-list, a stalled request) with `fetch` stubbed to produce it. **Not exercised on real data:** calls, forwards, attachments, reactions, replies and link embeds, which are written from the documented payloads and degrade to a plainer label when a field is missing; a wrong label there is a field failure, like a renamed selector |
| `instagram.ts` — the request's variables | The query's `doc_id` is read back from the page's own Relay artifact (`FALLBACK_DOC` is only a stale last resort), and so are its **provided variables** — the `__relay_internal__pv__…` values Relay fills in itself, read off `params.providedVariables[name].get()`. The server refuses the query without every one the artifact declares: a deploy added `IGDStoryReplyGroupingEnabled`, the hand-written request lacked it, and Instagram answered `missing_required_variable_value` with no `data` at all, which surfaced as "gave an answer this doesn't understand" while the `doc_id` in that message was the *correct* one. So a resolved `doc_id` in that error points at the variables or the response shape, not at a stale id. The error now appends Instagram's own `errors[0].message`, which is the diagnosis. Two literals stay as the defaults for when the artifact isn't in the module registry |
| `instagram.ts` — attachments | Only text carries a `text_body`, so every other content type needs a label or `renderLog` has nothing to print and the message vanishes silently. Photos and videos sent together are one `SlideMessageMultiMediaContent` whose `ordered_photo_video_attachments` mix `XFBSlideAttachment` (photo) and `XFBSlideVideoAttachment`; it was missing from the table, and a six-item album imported as nothing. It reads `[2 × video + 4 × image]`, Discord's wording, and a lone photo stays `[image]` so a description can replace it. To see what Instagram can send now, walk the `InlineFragment` types in `require('IGDMessageListOffMsysQuery.graphql').operation` on a DM page |
| `instagram.ts` — which side is which | `out` rests on the id in `/direct/t/<id>` being the other participant's fbid, which holds for a 1:1 DM and not otherwise. Two guards refuse a thread where that footing is gone: more than two senders, and exactly two of whom neither is the url id. **One** sender who isn't the url id is deliberately *not* refused — an opener nobody has answered and an unanswered inbound DM read through a thread-shaped url are indistinguishable from the payload, and the first is far too ordinary to break — so it comes back as a note saying every line was marked as yours. Left silent, the second case hands the coach a monologue the user never wrote, which is the one failure worth surfacing without an error. `ACCOUNT_ID` is not the fix: measured on a logged-in page it is the string `"0"` and matches no sender |
| `overlap.ts` — `findOverlap(log, turns, theirName)` | Where a fetched log stops being new. An import is the same conversation continued, so most of what comes back is already recorded, and appending it all duplicates the overlap. It cannot be found by equality: the recorded turns may have been typed or hand-pasted while the log carries the render's own asides, so it matches on **shape** — case, punctuation and every bracketed aside stripped — then falls back to word overlap above 0.6, and reports the score so the UI can say "looks already recorded" rather than claim it. The modal acts on it with **Trim above it**, which drops everything through the seam line — confirmed only when the score is under 1, since above an exact seam the lines are provably recorded already and a prompt is friction on the path the banner just recommended, while a guess that discards an hour-long fetch is worth one question. Hidden when nothing below the seam is new, because trimming to that empties the box and reads as a failed fetch. Words come from `Intl.Segmenter`, not a space split: Chinese, Japanese and Thai put no spaces between words, so a space split saw one "word" per message however long, and the distinct-word gate then threw out every turn in such a conversation *except* those containing punctuation — a test of punctuation rather than of content. Once a turn anchors, the seam **extends forward** through the turns after it, matched against the lines after it within a small window: the gates exist to stop a weak turn anchoring, but a two-character trailing reply is confirmed by sitting exactly where the record says it does, and without that the seam stopped at the newest turn that could carry itself. A turn with no words in it (`[2 × image]`, `[sticker]`, a lone emoji) shapes to nothing, so there it is compared as written, minus its reaction; stopping at one marked everything after it as new. Found past a line the record lacks, a weak or wordless match scores under 1, since every sticker reads `[sticker]` and "ok" gets said a lot. Such a turn has to match the **whole** message, continuation lines included: trimming to the first line of a longer one leaves the rest without a label, and the parser drops it. The seam then sits on the message's last line. Scores only lines whose **speaker matches the turn's** — both people say "see you tomorrow", and without that the seam could land on whichever of the two scored first, attributing the boundary to a turn that was never recorded; it reads each line through `transcript.ts`'s `logLineReader`, so an unlabelled continuation line is never matched on its own. Walks back through the last 8 said turns with words in them, newest-first (a whole history lets an early "where are you from" win over the seam), skips a turn under 6 shaped characters (`ok` matches half a conversation), and ignores `context`/`coach` turns and photo descriptions, which no source can have said — a photo would otherwise take one of the eight slots for nothing. The only part of the modal whose answer can be wrong, which is why it is the part that lives here and has tests |
| `sources.ts` — `SOURCES`, `importFromSource(source, last, onProgress, signal?)` | The registry, and the loop that drives one source until it reports `done`. Each pass is time-boxed so the injected function returns while the page is still listening and resumes on the next one; the sources hold their own progress in the tab. The two resumable drivers refuse a pass whose open chat is not the one they started on — restarting on the new chat would hand this loop a second conversation, and its id dedup would merge the two into one transcript. **`signal` is only checked between passes**, because there is no reaching into a running `executeScript` — so Stop ends a WhatsApp or Telegram read within one pass, and for Instagram, RED and Discord, which do everything in pass 0, it stops the UI listening but not the work (what caps those is their own `MAX_PAGES`). The modal's Stop exists because the abort was previously reachable only by switching source or closing the modal, neither of which reads as a cancel for a walk that can run the better part of an hour. **Imports queue per tab**: because the abort lands a pass late, Fetch → Stop → Fetch inside that pass put two injected passes on the same list, the old one's `done` deleting the state the new pass 0 had just parked. A new import now waits for the one still on its tab to settle — at most one pass — and checks its signal before its first pass, so cancelling during the wait costs nothing and clears nothing. The slot is held until the leaving import's cleanup injection has *resolved*, not merely been issued: nothing orders two injections on one tab but the order they land in, and released a beat early the delete raced the new pass 0 and could take its freshly parked state with it |

These are load-bearing and easy to undo by accident.

**It runs from the app page, not the service worker.** The existing `chrome.scripting` calls live in
`qwen/`, which is worker-side, so the convention points the other way — but a whole history is
minutes of passes, and the app page is the context with no lifetime to worry about. It's the same
split the LLM backends make: keyed `fetch` from the page, only the Qwen stream bridged.

**The injected functions cannot close over anything.** `chrome.scripting` serialises them, so an
import or a module constant that looks harmless is `undefined` at the far end — which is why the
shared rendering sits outside them and every helper is inlined. `minify: false` keeps the serialised
source readable, and the build carries no transpiler helpers, so what is written is what is injected.

**`last` is the cheap direction, and the whole history is the expensive one.** Four of the five page
backwards from newest, so a capped fetch stops early rather than reading everything and trimming.
Telegram is the exception worth knowing: it only loads history cleanly going *forward*, so a whole
read rewinds to the first message and rides the list down, while a capped one climbs from where the
chat sits and can skip on a long haul. That's why the result lands in the modal's textarea for review
rather than importing itself — and why the trim happens *after* fetching, since the overshoot is what
resolves a reply quoting a message just outside the window.

**Every request a driver makes carries its own timeout.** `AbortSignal.timeout` on every fetch
in `instagram.ts`, `red.ts` and `discord.ts`, because those three do everything in pass 0 — so `sources.ts` never
reaches another `signal?.aborted` check and **Stop cannot end them**. A fetch that stalls with headers
received and no body never settles, so `.catch` never fires and `await` never returns: the pass would
hang forever and the app page would sit on it until the user closed the source tab. The timeout is the
only exit, and each is rethrown under its own wording — `AbortSignal.timeout` reports "signal timed
out", which in an import note reads as a bug in the extension rather than the network stalling.

**A hidden tab's timers are not a pacing tool.** The page being read is in the background — the user
is in this app — and Chrome throttles a hidden tab's timers. Measured in the Discord tab,
`setTimeout(350)` took about a second each for the first few, then 23 seconds, then a full minute once
a handful had chained (intensive throttling), and `AbortSignal.timeout` fires on the same minute
boundaries. So `discord.ts` does not pause between pages at all: a request's own round trip (~400ms;
twelve in a row drew no 429) is the pacing, and the 429 handling is the brake. Network requests are
not throttled, only the pause is. `instagram.ts` and `red.ts` still pause per page (350ms, 150ms)
and by the same reasoning are exposed to the slowdown on a long history — not measured on those tabs.

**Every driver takes the same `FetchArgs`, including the parts it ignores.** Instagram, RED and Discord are
plain request loops with no page to keep mounted, so they run to completion in one pass and always
answer `done: true` — but they still take `budgetMs` and `restart`, because `SourceDef.fetch` is the
contract and TypeScript compares function parameters bivariantly: a driver narrowed to what it
happens to read today type-checks perfectly while silently opting out of a field rename.

**Which tab gets read is a choice, and it's made twice: by the pattern, then by recency.** Where the
thread id lives in the url the pattern is narrowed to that page — RED's `/chat*`, Instagram's
`/direct/*`, Discord's `/channels/@me*` — so a feed tab (or a Discord server channel) is never a
candidate at all. That narrowing is not a tidy-up: with
`*://*.instagram.com/*` a feed tab matched as well as the DM, and since the lookup can only pick one,
an open DM plus an open feed answered "No Instagram DM is open" whenever the feed was the tab touched
last. Instagram stops at `/direct/*` rather than `/direct/t/*` on purpose — from the inbox the
driver's own error is the better one, since it names the `/direct/t/…` url to go to — and Discord's
`@me*`, not `@me/*`, is the same choice for the friends list. WhatsApp and
Telegram keep whole-site patterns because their open chat is only knowable from inside the page.
Among the tabs that do match, the most recently accessed wins with `active` breaking ties: clicking
into the conversation and coming back here is what an import *is*, so recency is the signal, and
array order was the bug. The two ranks are compared **as a pair, not folded into one number** — that
put epoch milliseconds against a 0/1 flag, so a tab reporting no `lastAccessed` (Chrome 121+) lost to
every tab that does and the fallback could never decide anything. Recency stays primary because
`active` is per *window*: a stale tab frontmost in a second window would otherwise outrank the
conversation just read here. When there was more than one candidate the result says so, because the peer
name confirms *which conversation* but nothing else would show that a choice had been made.

**What's tested is the orchestration, and one driver.** `sources.test.ts` fakes `chrome.tabs` and
`chrome.scripting` and covers the tab lookup, the pass loop and its `restart` flag, dedup across
passes, `order` sorting, the tail trim, the `MAX_PASSES` note and the error paths. `instagram.test.ts`
runs `fetchInstagram` against faked page globals and a faked endpoint, for what it makes of each attachment
type. The other drivers are uncovered: their brittle surface is site selectors (`.MessageList[data-list-key^=]`,
`WAWebCollections`) that only a real page can falsify — a mock of Telegram's DOM would test the mock.
Treat a site rename as a field failure, which is why a fetch lands in a textarea for review.

## `sync/`

A folder the user picks, kept in step with this browser: what lets the same people, profiles and coach
follow them to another browser, or to another computer through Dropbox or iCloud Drive. This
browser's storage stays the copy the app reads; the folder is where browsers meet, laid out as
[architecture.md](architecture.md#storage-layout) shows. The UI is `FolderSync` in
[components.md](components.md#feature-components).

**Every write, on either side, lands only over an older copy.** Another browser may have written since
this one last looked, and anything queued here before that write is older than it. That one rule is
what lets Chrome and Edge run at once against one folder.

`merge.ts` is pure.

| Export | Rule |
|---|---|
| `mergePeople(ours, theirs)` | One set, **nobody dropped**: per person the copy saved last (by `updatedAt`), unless either side deleted them at or after that save. Same-moment delete wins, since a delete is stamped after the copy it deleted. Whole records, not turns or fields, which is why `update` reads the folder's copy before it writes ([components.md](components.md#hooksusedatests)) |
| `supersedes(next, existing)` | The same rule for one file, which holds a person or their deletion |
| `peopleChanges(from, to)` | What `from` writes to hold a merge it took part in: `put`, `remove` (each with the deletion behind it, so a store can refuse it if its own copy turns out newer), `bury`, `unbury`. Compared by stamp, not content, because a merge hands back one side's object or the other's |
| `mergeSettings(base, draft, latest)` | A Settings draft over what was stored while it was open. A profile the draft added or changed is the draft's, one it left alone is the stored one (so an edit or a delete made elsewhere stands), one it deleted stays deleted, one added elsewhere is kept; the house rules are the draft's if it changed them. `mergeProfiles` is the profiles half, which the open modal also uses to rebase its draft |
| `joinSettings` / `joinMinds` | Linking only, when both sides were saved by someone: combined rather than one replacing the other, so nobody's API key goes missing for having been typed into the other browser. Every profile either has, the newer side's first, and one both have under different ids but with the same name and config (each install's seeded Default) once. The coach by `mergeMind` against the shipped seed, which both started from |

`sync.ts` is the engine, written against two small interfaces so it is tested without a browser:
`Dir` (read, write, list) and `Local` (this browser's stores, whose writes refuse to land over a newer
copy and say so). Every file is **checked, not trusted**, down to the fields something reads without a
guard: a person without `turns` in IndexedDB throws inside `normalize` on every read and takes the app
down. A file that fails is treated as absent (half-written by a sync client, or not Date Bro's), and
so is one not named for the id inside it, which is how a sync client keeps a clash
(`<id> (conflicted copy).json`). `syncFolder(dir, local, { join })` levels the two: people by
`mergePeople`, then the settings and the coach by `level`, where the copy saved last wins and **the
folder wins a tie**. Only never-saved seeds tie, and every browser taking the folder's is what stops
two of them trading seeds on every sync. Two copies alike but for the stamp leave the newer stamp in the
folder (a save here whose write didn't land), since it is what the next save anywhere builds past.
`join` is the first sync after a pick and the only one that combines. On a join, a copy either side
refuses is one saved there while the join ran (a Settings Save just after the pick, a save in another
browser), and the join goes again with both copies as they then stand. Here a join lands only over
the very copy it was built from, not merely an older one: it is stamped when it is made, after a Save
that landed while the people synced, and taken over that Save it would put it nowhere. A folder whose `format` is newer than this build's is refused whole (`NewerFolderError`), by
a sync and by every write copied to it, since another browser's newer build can upgrade it between two
syncs.

`hooks.ts` is how `db.ts` and `storage.ts` reach the folder without importing the code that writes
it, which imports them: `folderHooks.saved` copies each write to the folder as it lands, and
`folderHooks.mind` and `folderHooks.settings` hand `saveMind` and `saveAllSettings` the folder's
copies to merge onto. Both are empty while no folder
is usable, so every call is then a no-op.

`link.ts` is the browser half: `showDirectoryPicker` (Chromium only, and in Brave only behind
`brave://flags/#file-system-access-api`), the handle kept in its own database `date-bro-folder`, and
the status the UI shows (`useFolderStatus`). A folder picked is used as it is when it's already Date
Bro's (named `date-bro`, or holding a settings.json with a `format`), and otherwise gets a `date-bro`
folder made inside it, so Dropbox picked on one computer and Dropbox/date-bro on another land in the
same place. It syncs when the app opens and **whenever the window regains focus**: `focus`, not only
`visibilitychange`, because two browsers side by side are both visible and only focus moves between
them. Every folder operation goes through one queue, since each write reads the file before it
replaces it, and a queued sync is bound to the folder it was queued for: the focus that comes back as
the picker closes must not sync the new folder ahead of its join. That join is kept with the handle
(`joining`) until one finishes, so a join that fails, or a page closed before it ends, is done by the
next sync, Try again and Allow included, rather than left to "newer wins", which keeps one browser's
profiles and drops the other's. Until it has run, the folder's settings and coach are another browser's
rather than a newer copy of this one's, so nothing here is built on them (`folderHooks.settings` and
`.mind` answer null) and none of this browser's own is copied over them; people are copied as usual,
since each merges on its own. Access can lapse (a browser restart,
unless the user chose "Allow on every visit") and only a click may ask again, so the link pauses at
`needs-access` until `allowFolder` runs from one; what changed meanwhile is merged by the sync that
follows. A record from the folder that `normalize` would throw on is dropped at the door. What a sync
writes here is announced through `onFolderPull` as each part lands, not when the sync ends, so one that
fails partway still reports the people it took; `useDates.adoptPulled` and an open Settings draft
listen.

What still loses: two browsers editing **the same person** in the same instant, before either sees the
other's write. Records merge whole, so the later save wins. Different people, or the same person a
moment apart, come through whole. The settings and the coach lose the same way, and so does a save
here made in the instant a sync is taking another browser's newer copy of the same thing: the save
was built on the folder as it stood a moment before. Closing that would mean holding the folder queue
across every save, while the sync holds it and waits on the storage queues a save holds.

## `export-markdown.ts`

`recordToMarkdown(record, now?)` → one record as a document: the standing facts, both profiles with
the judgment behind them, the whole numbered conversation, and the research notes. `exportFilename`
names it `mira-2026-08-13.md`, built from the local calendar rather than `toISOString()`, which is UTC
and so names the file after yesterday west of Greenwich.

Two decisions carry it. **Absolute dates, never `ago()`** — this is the one thing here that leaves the
app, and a file saying "rebuilt 2d ago" is wrong the day after it is written with nothing left to
correct it. `now` is threaded into `describeBirthday` for the same reason: the age in the document and
the date at the top of it are read off one clock. And it renders **its own turn blocks** rather than
calling `formatTurn`, which is shaped by the prompt — byte-stable for the prefix cache, labelled for a
model that has to cite it. Here a message is a blockquote (the one rendering that keeps a multi-line
message from collapsing into the label above it) and a note is prose. The two share `speakerLabel`,
which is the part that must not drift.

The profile prose owns `##` for its own sections and here sits *under* one, so every heading in it
drops a level (`nest`) and the document keeps a single outline. A `coach` turn contributes its
two-line summary plus **the drafts** — the actual words that were offered, which nothing else records
— and not the read, the reasoning or the timing, which are panel furniture that would bury the
conversation they sit inside.

A photo turn's quote opens with `[photo]` — the same `PHOTO_TAG` the prompt uses — because this file is
read by someone who was not there, and a paragraph under her name that she never wrote is exactly the
thing to mark.

A reaction is an italic `_Reaction: ❤️_` line *under* the quote, between it and the user's note, not at
the end of the quoted words — for the same reader, who would otherwise take it for the end of what was said.
