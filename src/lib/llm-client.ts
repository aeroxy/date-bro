import { jsonrepair } from 'jsonrepair'

import {
  ANTHROPIC_VERSION,
  applyAnthropicStreamEvent,
  buildAnthropicBody,
  finishAnthropicStream,
  newAnthropicStreamState,
  readAnthropicResponse,
  type AnthropicBodyOptions,
  type AnthropicStreamEvent,
} from './anthropic-messages'
import {
  applyGeminiChunk,
  buildGeminiBody,
  newGeminiStreamState,
  type GeminiBodyOptions,
  type GeminiChunk,
} from './gemini-generate'
import {
  applyOpenAIChunk,
  finishOpenAIStream,
  newOpenAIStreamState,
  reasoningSoFar,
  type OpenAIStreamChunk,
} from './openai-stream'
import { aistudioChat, aistudioChatWithTools } from './aistudio/bridge'
import { summarizeThoughts } from './aistudio/wire'
import { reasoningFrom, splitThinkBlock, stripThinkBlock, withExtraBody } from './provider-dialect'
import { normalizeQwenModel } from './qwen/qwen-service'
import type { ThinkingSummary } from '@/types/coach'
import type { LLMConfig } from '@/types/settings'
import type { ChatCompletionWithToolsResult, ToolCall, ToolDefinition } from './tools/types'

/**
 * One stratum of a turn, ordered slowest-changing first. `cache` marks the end
 * of a prefix worth caching — see `layeredUser`.
 */
export interface ContentSegment {
  text: string
  cache?: boolean
}

/** An image as it travels: base64 with no `data:` prefix, and its media type. */
export interface ImagePart {
  mediaType: string
  data: string
}

/**
 * An image as a `data:` URL: how an OpenAI-style request carries it, and what an
 * `<img>` can show. One definition, because the picture the user is shown to check
 * a description against and the one the model was sent have to be the same bytes.
 */
export const dataUrl = (image: ImagePart) => `data:${image.mediaType};base64,${image.data}`

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  /**
   * The same text as `content`, split at its mutation-rate boundaries. Only the
   * Anthropic path reads it (one `text` block per segment, `cache_control` on
   * the marked ones); every other backend uses the flattened `content` and gets
   * the identical bytes, which is all OpenAI's automatic prefix caching needs.
   */
  segments?: ContentSegment[]
  /**
   * Pictures for the model to look at, sent ahead of `content`. The keyed
   * backends translate them (`image_url` parts, `image` blocks); Qwen has no way
   * to carry one and refuses rather than answer as if none had been sent.
   */
  images?: ImagePart[]
  tool_call_id?: string
  tool_calls?: ToolCall[]
}

/**
 * A user turn built from strata. `content` is derived here rather than passed
 * in, so the flattened string and the segmented one cannot drift apart.
 */
export function layeredUser(segments: ContentSegment[]): ChatMessage {
  const kept = segments.filter((s) => s.text.trim())
  return { role: 'user', content: kept.map((s) => s.text).join('\n\n'), segments: kept }
}

/**
 * Drop fields the OpenAI wire format doesn't know about, and turn `images` into
 * the parts array that format wants — `content` stays a bare string for every
 * message without one, so nothing that never carried a picture changes shape.
 */
function toOpenAIMessages(messages: ChatMessage[]): Record<string, unknown>[] {
  return messages.map(({ role, content, images, tool_call_id, tool_calls }) => ({
    role,
    content: images?.length
      ? [
          ...images.map((image) => ({
            type: 'image_url',
            image_url: { url: dataUrl(image) },
          })),
          // A blank text part is rejected by some servers, and a picture with
          // nothing to say about it is a legitimate message.
          ...(content.trim() ? [{ type: 'text', text: content }] : []),
        ]
      : content,
    ...(tool_call_id ? { tool_call_id } : {}),
    ...(tool_calls ? { tool_calls } : {}),
  }))
}

interface ChatCompletionResponse {
  choices: Array<{
    // The three reasoning fields are all `unknown`: none is in the OpenAI spec,
    // so a provider is free to put anything under any of them, and
    // `reasoningFrom` is what decides which of them this response actually used.
    message: {
      content: string
      tool_calls?: ToolCall[]
      reasoning_content?: unknown
      reasoning?: unknown
      reasoning_details?: unknown
    }
    finish_reason: string
  }>
}

/** JSON Schema passed to providers that support OpenAI's strict json_schema. */
export interface JsonSchemaSpec {
  name: string
  schema: Record<string, unknown>
}

export interface CompletionOptions {
  temperature?: number
  max_tokens?: number
  signal?: AbortSignal
  /** Strict server-side structured output. Ignored by the Qwen backend. */
  jsonSchema?: JsonSchemaSpec
  /**
   * The answer is prose, not a JSON object. The OpenAI and Gemini paths have
   * something to turn off: both ask for JSON by default, which is right for every
   * engine and would make a provider wrap a paragraph in braces. Anthropic has no
   * JSON mode to opt out of, and Qwen never had one.
   */
  prose?: boolean
  /**
   * The model's reasoning, so the UI has something to show for a long think. Each
   * call replaces the last.
   *
   * Streamed by Qwen, AI Studio and Gemini, by the Anthropic backend when the
   * profile opts into `anthropic_thinking`, and by the OpenAI-compatible path.
   * With `stream: false` that last one fires once, after the response lands —
   * whichever field the provider returned its reasoning in (see `reasoningFrom`),
   * or a leading `<think>` block if that is where the model put it. Late is worth
   * having: it is the difference between reading why the answer says what it says
   * and taking it on faith. Nothing fires when the provider sent no reasoning at
   * all, which includes every OpenAI-compatible provider until the user turns
   * thinking on for it — usually via `extra_body`, since how you do that is not in
   * any spec.
   */
  onThinking?: (thinking: ThinkingSummary) => void
  /**
   * A stable identity for this conversation, sent as `x-claude-code-session-id`
   * on the Anthropic path. Pass `record.id` — immutable for the life of a
   * record, which is exactly the property needed.
   *
   * This exists because prompt cache entries are partitioned by session, and a
   * session id that churns means every request writes a fresh entry and reads
   * nothing. claude-proxy (github.com/aeroxy/claude-proxy) derives one from the
   * *first user message* when
   * the client doesn't send this header (`disguise::session_id`), and its
   * `first_user_text` joins every content block of `messages[0]` — which for us
   * is the entire prompt, transcript and timestamp included. So the derived id
   * changed on every single call, and a byte-identical system block was still
   * read 0 times. Sending our own id short-circuits the derivation.
   *
   * Harmless against api.anthropic.com directly, which ignores headers it
   * doesn't know.
   */
  sessionId?: string
}

// Deliberately generous: reasoning models count reasoning_content against
// max_tokens, so a tight budget gets fully consumed thinking and returns empty
// content with finish_reason 'length'.
const DEFAULT_MAX_TOKENS = 8192

/**
 * Two ways a budget runs out, and the partial case is the one that used to get
 * through. A response cut off *mid-object* still has content, so every check
 * here passed it along; `jsonrepair` then closed the dangling braces into a
 * perfectly valid object with its trailing fields missing, and validation
 * complained about whatever happened to be last in the shape — pointing at a
 * field the model never had trouble with.
 *
 * Found while chasing a different bug that turned out not to be this one (that
 * was `open_questions` colliding with a profile section — see
 * `PERSON_SECTIONS`). Latent rather than observed, but it fails in exactly the
 * way that costs the most time: silently, and by blaming the wrong thing.
 */
function truncatedMessage(maxTokens: number, partial = false): string {
  return partial
    ? `Response was cut off at max_tokens (${maxTokens}) partway through, so only part of the JSON arrived. Raise "Max tokens" in settings.`
    : `Response was cut off at max_tokens (${maxTokens}) before any output — reasoning models spend this budget thinking first. Raise "Max tokens" in settings.`
}

/**
 * Half of a UTF-16 surrogate pair with no partner. Text clipped by unit count
 * rather than code point is the usual source — see `clip` in `import/render.ts`,
 * which is where this stopped being produced; this catches what was already
 * stored before that, plus anything the user pastes in.
 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

/**
 * Strings the API can actually accept: no half of a surrogate pair left alone.
 * `JSON.stringify` serializes such a half as a literal `\ud83d` escape, which
 * a strict parser (serde_json — the Anthropic API, and any Rust proxy in front
 * of it) rejects outright, so one invisible character 400s the whole request.
 *
 * Applied to the value before serializing, never to the serialized JSON: in the
 * latter an escape we want gone is indistinguishable from the same six
 * characters a user typed. Dropping the half is the only repair available —
 * nothing completes a pair whose partner is gone.
 *
 * Every path out of the page goes through it: `postJSON` and `postSSE` for the
 * keyed backends, and `qwenCompletion` separately, because that one hands its
 * payload to the background worker by structured clone — which preserves a lone
 * surrogate intact — and the worker serializes it there.
 */
export function wellFormed<T>(v: T): T {
  if (typeof v === 'string') return v.replace(LONE_SURROGATE, '') as T
  if (Array.isArray(v)) return v.map(wellFormed) as T
  // Plain objects only. A Date or a class instance is left whole so it keeps
  // its own `toJSON`; every body we send is built here or parsed from stored
  // JSON, so nothing that travels is missed by the narrower test.
  const proto = v && typeof v === 'object' ? Object.getPrototypeOf(v) : undefined
  if (proto === Object.prototype || proto === null)
    return Object.fromEntries(
      Object.entries(v as object).map(([k, x]) => [wellFormed(k), wellFormed(x)]),
    ) as T
  return v
}

export async function chatCompletion(
  config: LLMConfig,
  messages: ChatMessage[],
  options: CompletionOptions = {},
): Promise<string> {
  if (config.backend === 'qwen-chat') return qwenCompletion(config, messages, options)
  if (config.backend === 'aistudio') return aistudioCompletion(config, messages, options)
  if (config.backend === 'anthropic') return anthropicCompletion(config, messages, options)
  if (config.backend === 'gemini') return geminiCompletion(config, messages, options)
  return openAICompletion(config, messages, options)
}

/**
 * Calls AI Studio's private `GenerateContent` RPC directly via streaming `fetch`
 * from the app page, minting the required BotGuard token in a background
 * `aistudio.google.com` tab (see `aistudio/bridge.ts`). Strict output sends the
 * engine's schema as a JSPB `Schema` when the profile asks for it; prose calls
 * never get one. Inline images ride in `part[2]` directly.
 */
async function aistudioCompletion(
  config: LLMConfig,
  messages: ChatMessage[],
  options: CompletionOptions,
): Promise<string> {
  return aistudioChat(
    config,
    messages.map(({ role, content, images }) => ({
      role,
      content: wellFormed(content),
      ...(images?.length ? { images } : {}),
    })),
    {
      signal: options.signal,
      onThinking: options.onThinking,
      schema: !options.prose && config.structured_output && options.jsonSchema ? options.jsonSchema.schema : null,
      idleMs: resolveTimeout(config),
    },
  )
}

/**
 * Qwen borrows the user's live chat.qwen.ai session, which needs
 * `chrome.cookies` and `chrome.declarativeNetRequest` to rewrite Origin/Referer.
 * Those work from any extension context, but the request itself is long-running
 * and the background worker is the one place with a keep-alive, so the app page
 * always bridges rather than fetching directly.
 */
async function qwenCompletion(
  config: LLMConfig,
  messages: ChatMessage[],
  options: CompletionOptions,
): Promise<string> {
  // Loud on purpose. The payload below is `{role, content}` and nothing else, so a
  // picture would be dropped without a word and the model would answer a question
  // about an image it was never shown — a confident description of nothing.
  if (messages.some((m) => m.images?.length)) {
    throw new Error(
      'The Qwen backend has no way to send an image, so the model would describe nothing. Use an OpenAI-compatible, Anthropic or Gemini profile with a vision model.',
    )
  }

  const requestId = crypto.randomUUID()
  const payload = {
    type: 'QWEN_CHAT_REQUEST',
    requestId,
    messages: messages.map(({ role, content }) => ({ role, content: wellFormed(content) })),
    qwenModel: normalizeQwenModel(config.qwenModel),
  }

  if (options.signal?.aborted) throw abortError()

  // Registered before the request goes out, so no early reasoning is missed.
  const stopListening = listenForQwenThinking(requestId, options.onThinking)

  try {
    const send = chrome.runtime.sendMessage(payload)
    if (!options.signal) return unwrapQwen(await send)

    // Once the abort promise wins the race below, nothing is awaiting `send` any
    // more — and it will usually reject (the worker tore the request down). Mark
    // it handled so cancelling doesn't log an unhandled rejection every time.
    send.catch(() => {})

    const signal = options.signal
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        chrome.runtime.sendMessage({ type: 'QWEN_CHAT_CANCEL', requestId }).catch(() => {})
        reject(abortError())
      }
      signal.addEventListener('abort', onAbort)
    })

    try {
      return unwrapQwen(await Promise.race([send, aborted]))
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  } finally {
    stopListening()
  }
}

/**
 * Reasoning summaries come back as background broadcasts rather than on the
 * response, since sendResponse only fires once. Filtered by requestId so two
 * concurrent calls can't cross-talk.
 */
function listenForQwenThinking(
  requestId: string,
  onThinking?: (thinking: ThinkingSummary) => void,
): () => void {
  if (!onThinking) return () => {}
  const listener = (message: { type?: string; requestId?: string; thinking?: ThinkingSummary }) => {
    if (message?.type === 'QWEN_CHAT_THINKING' && message.requestId === requestId && message.thinking) {
      onThinking(message.thinking)
    }
  }
  chrome.runtime.onMessage.addListener(listener)
  return () => chrome.runtime.onMessage.removeListener(listener)
}

function unwrapQwen(resp: { ok?: boolean; result?: string; error?: string; isAbort?: boolean } | undefined): string {
  if (resp?.ok) return stripThinkBlock(resp.result ?? '')
  if (resp?.isAbort) throw abortError()
  throw new Error(resp?.error || 'Qwen request failed — is the background worker alive?')
}

/**
 * One late reasoning summary from a non-streaming response, if it carried any.
 *
 * Shaped as `thoughts: [text]` with no titles, which is the same `ThinkingSummary`
 * the Anthropic path emits — the waiting UI already renders it and needs to know
 * nothing about which provider produced it. Silent when there was no reasoning,
 * so a provider that never returns any leaves the panel exactly as it was rather
 * than flashing an empty one.
 */
function reportReasoning(
  onThinking: ((thinking: ThinkingSummary) => void) | undefined,
  message: { reasoning_content?: unknown; reasoning?: unknown; reasoning_details?: unknown },
  inline?: string,
): void {
  if (!onThinking) return
  const reasoning = reasoningFrom(message, inline)
  if (reasoning) onThinking({ titles: [], thoughts: [reasoning] })
}

/**
 * One OpenAI-compatible request, streamed or not, in the shape both callers want.
 *
 * `stream: true` was simply never sent before this — the path was a single POST,
 * which cost two things. A 120s *total* timeout killed long thinky calls that
 * were working fine, and reasoning could only ever be reported after the answer
 * had already landed. Streaming fixes both: `postSSE` rearms its timeout on every
 * chunk, so the limit becomes 120s of silence, and the reasoning arrives while
 * the user is waiting on it.
 *
 * What it deliberately does not change is parsing. The stream is accumulated and
 * then handed on whole, so nothing downstream ever sees a partial JSON object —
 * a streamed response and a buffered one are the same value.
 *
 * Off is still supported (`stream: false` on the profile) because some
 * OpenAI-shaped servers and proxies don't implement it, or break it in
 * combination with strict `response_format`. A server that ignores the flag and
 * answers with an ordinary JSON body is the failure worth naming: the SSE parser
 * finds no chunks, and the error says which setting to turn off rather than
 * reporting an empty answer.
 */
async function sendOpenAI(
  config: LLMConfig,
  body: Record<string, unknown>,
  options: { signal?: AbortSignal; onThinking?: (thinking: ThinkingSummary) => void },
): Promise<{ content: string; tool_calls?: ToolCall[]; finish_reason?: string }> {
  const url = `${resolveEndpoint(config)}/chat/completions`
  const headers = withCustomHeaders(bearerHeaders(config), config.custom_headers)
  const timeoutMs = resolveTimeout(config)

  if (config.stream === false) {
    const data = await postJSON<ChatCompletionResponse>(url, {
      headers,
      body: withExtraBody(body, config.extra_body),
      timeoutMs,
      signal: options.signal,
    })
    const choice = data.choices?.[0]
    const message = choice?.message
    if (!message) throw new Error('LLM returned an empty response')
    const { answer, thinking } = splitThinkBlock(message.content ?? '')
    reportReasoning(options.onThinking, message, thinking)
    return {
      content: answer,
      ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}),
      ...(choice.finish_reason ? { finish_reason: choice.finish_reason } : {}),
    }
  }

  const state = newOpenAIStreamState()
  await postSSE<OpenAIStreamChunk>(
    url,
    {
      headers,
      // `stream` is merged in below the user's extra body only in the sense that
      // `withExtraBody` drops it from theirs — the client owns this one, because
      // the flag decides how the response is *read* and a body that disagrees
      // with the reader is a hang, not a setting.
      body: { ...withExtraBody(body, config.extra_body), stream: true },
      timeoutMs,
      signal: options.signal,
    },
    (chunk) => {
      if (applyOpenAIChunk(state, chunk) && options.onThinking) {
        options.onThinking({ titles: [], thoughts: [reasoningSoFar(state)] })
      }
    },
  )

  if (!state.sawChunk) {
    throw new Error(
      'The provider answered without streaming — no SSE chunks arrived. Turn off "Stream responses" in Settings for this profile.',
    )
  }
  const { content, tool_calls, reasoning, finish_reason } = finishOpenAIStream(state)
  // Fired here as well as per chunk: a provider that sends its reasoning in one
  // final block, rather than as deltas, never grew it mid-stream.
  if (reasoning && options.onThinking) options.onThinking({ titles: [], thoughts: [reasoning] })
  return { content, ...(tool_calls ? { tool_calls } : {}), ...(finish_reason ? { finish_reason } : {}) }
}

async function openAICompletion(
  config: LLMConfig,
  messages: ChatMessage[],
  options: CompletionOptions,
): Promise<string> {
  const max_tokens = resolveMaxTokens(config, options.max_tokens)
  const temperature = options.temperature ?? config.temperature

  const body: Record<string, unknown> = {
    model: config.model,
    messages: toOpenAIMessages(messages),
    max_tokens,
  }
  // Omitted entirely when unset so the provider applies its own default — some
  // reasoning models reject an explicit temperature.
  if (temperature !== undefined) body.temperature = temperature

  if (options.jsonSchema && config.structured_output) {
    body.response_format = {
      type: 'json_schema',
      json_schema: { name: options.jsonSchema.name, schema: options.jsonSchema.schema, strict: true },
    }
  } else if (!options.prose) {
    body.response_format = { type: 'json_object' }
  }

  const { content, finish_reason } = await sendOpenAI(config, body, options)

  if (!content) {
    if (finish_reason === 'length') throw new Error(truncatedMessage(max_tokens))
    throw new Error('LLM returned an empty response')
  }
  // Cut off with content already emitted. Half a JSON object is not a cheaper
  // version of the answer — it's a broken one that parses.
  if (finish_reason === 'length') throw new Error(truncatedMessage(max_tokens, true))
  return content
}

async function anthropicCompletion(
  config: LLMConfig,
  messages: ChatMessage[],
  options: CompletionOptions,
): Promise<string> {
  const { content } = await anthropicRequest(
    config,
    messages,
    {
      max_tokens: resolveMaxTokens(config, options.max_tokens),
      temperature: options.temperature ?? config.temperature,
      jsonSchema: config.structured_output ? options.jsonSchema : undefined,
    },
    options.signal,
    options.onThinking,
    options.sessionId,
  )
  return content
}

/**
 * Anthropic Messages path: POSTs `{base_url}/messages`. Same bring-your-own-key
 * shape as the OpenAI path, so the API itself, a gateway, or a local proxy all
 * work — only the wire format differs, and `anthropic-messages.ts` translates
 * it.
 *
 * Always streams, for two reasons that hold even when nobody is watching the
 * reasoning: the timeout becomes idle-based rather than total (a full transcript
 * at high effort can outlast any sane wall-clock limit), and it's the only way
 * to surface a summary while the model is still thinking.
 */
async function anthropicRequest(
  config: LLMConfig,
  messages: ChatMessage[],
  bodyOptions: AnthropicBodyOptions,
  signal?: AbortSignal,
  onThinking?: (thinking: ThinkingSummary) => void,
  sessionId?: string,
): Promise<ChatCompletionWithToolsResult> {
  const headers: Record<string, string> = {
    'anthropic-version': ANTHROPIC_VERSION,
    // api.anthropic.com refuses browser-origin requests without this opt-in;
    // endpoints that don't check for it ignore it.
    'anthropic-dangerous-direct-browser-access': 'true',
  }
  if (config.api_key) headers['x-api-key'] = config.api_key
  // Sent whenever we have one — see `CompletionOptions.sessionId`. A proxy that
  // reads it stops deriving an id from the prompt (which changes every call);
  // anything that doesn't recognise it ignores it.
  if (sessionId) headers['x-claude-code-session-id'] = sessionId

  // No point asking for the summary when nothing is listening — it turns
  // thinking on for models that default it off, and costs tokens to produce.
  const wantsThinking = !!onThinking && config.anthropic_thinking === true

  const state = newAnthropicStreamState()
  await postSSE<AnthropicStreamEvent>(
    `${resolveEndpoint(config)}/messages`,
    {
      headers: withCustomHeaders(headers, config.custom_headers),
      body: buildAnthropicBody(config, messages, {
        ...bodyOptions,
        stream: true,
        thinkingSummary: wantsThinking,
      }),
      timeoutMs: resolveTimeout(config),
      signal,
    },
    (event) => {
      if (event.type === 'error') {
        const error = (event as { error?: { type?: string; message?: string } }).error
        throw new Error(`LLM API error (${error?.type ?? 'stream'}): ${error?.message ?? 'unknown'}`)
      }
      // Anthropic summarises without headings, so it fills `thoughts` and leaves
      // `titles` empty — the panel falls back to tool activity for its steps.
      if (applyAnthropicStreamEvent(state, event) && onThinking) {
        onThinking({ titles: [], thoughts: [state.thinking] })
      }
    },
  )

  const { content, tool_calls, stopReason, refusalDetail } = readAnthropicResponse(
    finishAnthropicStream(state),
  )
  if (stopReason === 'refusal') {
    throw new Error(`The model declined this request${refusalDetail ? ` (${refusalDetail})` : ''}.`)
  }

  const text = stripThinkBlock(content)
  if (!text && !tool_calls) {
    if (stopReason === 'max_tokens') throw new Error(truncatedMessage(bodyOptions.max_tokens))
    throw new Error('LLM returned an empty response')
  }
  // See the note on `truncatedMessage`: a partial answer parses and then fails
  // validation on whatever happened to be last in the shape, which sends the
  // caller looking in the wrong place entirely.
  if (stopReason === 'max_tokens') throw new Error(truncatedMessage(bodyOptions.max_tokens, true))
  return { content: text, tool_calls }
}

async function geminiCompletion(
  config: LLMConfig,
  messages: ChatMessage[],
  options: CompletionOptions,
): Promise<string> {
  const { content } = await geminiRequest(
    config,
    messages,
    {
      max_tokens: resolveMaxTokens(config, options.max_tokens),
      temperature: options.temperature ?? config.temperature,
      json: !options.prose,
      jsonSchema: config.structured_output && !options.prose ? options.jsonSchema : undefined,
    },
    options.signal,
    options.onThinking,
  )
  return content
}

/**
 * Gemini path: POSTs `{base_url}/models/{model}:streamGenerateContent`. Always
 * streams, for the reasons `anthropicRequest` does.
 *
 * The model goes into the path unencoded: a proxy may namespace it with a slash
 * (`aicode/…`), and a pasted `models/…` prefix is dropped rather than doubled.
 */
async function geminiRequest(
  config: LLMConfig,
  messages: ChatMessage[],
  bodyOptions: GeminiBodyOptions,
  signal?: AbortSignal,
  onThinking?: (thinking: ThinkingSummary) => void,
): Promise<ChatCompletionWithToolsResult> {
  const baseUrl = resolveEndpoint(config)
  const model = config.model.trim().replace(/^models\//, '')
  const headers: Record<string, string> = config.api_key ? { 'x-goog-api-key': config.api_key } : {}

  let thoughts = !!onThinking
  const send = async () => {
    const state = newGeminiStreamState()
    await postSSE<GeminiChunk>(
      `${baseUrl}/models/${model}:streamGenerateContent?alt=sse`,
      {
        headers: withCustomHeaders(headers, config.custom_headers),
        body: buildGeminiBody(config, messages, { ...bodyOptions, thoughts }),
        timeoutMs: resolveTimeout(config),
        signal,
      },
      (chunk) => {
        if (chunk.error) {
          throw new Error(`LLM API error (${chunk.error.status ?? 'stream'}): ${chunk.error.message ?? 'unknown'}`)
        }
        if (applyGeminiChunk(state, chunk) && onThinking) onThinking(summarizeThoughts(state.thinking))
      },
    )
    return state
  }

  // A model that can't think refuses the request for summaries rather than
  // ignoring it, so ask again without.
  let state = await send().catch((e: Error) => {
    if (!thoughts || !/\(400\)[\s\S]*think/i.test(e.message)) throw e
    thoughts = false
    return send()
  })
  // A tool call the model botched is worth one more ask: throwing would discard
  // the research this run has already done.
  if (state.finishReason === 'MALFORMED_FUNCTION_CALL' || state.finishReason === 'UNEXPECTED_TOOL_CALL') {
    state = await send()
  }

  const { finishReason, blockReason } = state
  if (blockReason) throw new Error(`The model declined this request (${blockReason}).`)
  const text = stripThinkBlock(state.content)
  const tool_calls = state.tool_calls.length ? state.tool_calls : undefined
  if (finishReason === 'MAX_TOKENS') {
    throw new Error(truncatedMessage(bodyOptions.max_tokens, !!text || !!tool_calls))
  }
  // Anything else but STOP — a safety stop, a malformed call, a stream that
  // just ended — leaves an answer that may parse and still be half of one.
  if (finishReason !== 'STOP') {
    throw new Error(`The model stopped early (${finishReason ?? 'no finish reason'}).`)
  }
  if (!text && !tool_calls) throw new Error('LLM returned an empty response')
  return { content: text, tool_calls }
}

function resolveEndpoint(config: LLMConfig): string {
  const baseUrl = config.base_url.trim().replace(/\/+$/, '')
  if (!baseUrl) throw new Error('No base URL configured. Open Settings.')
  if (!config.model.trim()) throw new Error('No model configured. Open Settings.')
  return baseUrl
}

function resolveMaxTokens(config: LLMConfig, override?: number): number {
  return override ?? config.max_tokens ?? DEFAULT_MAX_TOKENS
}

function resolveTimeout(config: LLMConfig): number {
  return (config.timeout ?? 120) * 1000
}

function bearerHeaders(config: LLMConfig): Record<string, string> {
  return config.api_key ? { Authorization: `Bearer ${config.api_key}` } : {}
}

/**
 * Settings warns that anything but a JSON object of string values is ignored, so
 * this has to ignore exactly that much — parsing alone would merge array indices
 * and non-string values the user was told wouldn't be sent. Keep in step with
 * `headersProblem` in SettingsModal.
 */
function withCustomHeaders(
  base: Record<string, string>,
  custom?: string,
): Record<string, string> {
  if (!custom) return base
  let parsed: unknown
  try {
    parsed = JSON.parse(custom)
  } catch {
    /* malformed custom headers — ignore rather than block the call */
    return base
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return base
  const entries = Object.entries(parsed)
  if (entries.some(([, v]) => typeof v !== 'string')) return base
  return { ...base, ...(Object.fromEntries(entries) as Record<string, string>) }
}

interface PostJSONOptions {
  headers: Record<string, string>
  body: unknown
  timeoutMs: number
  signal?: AbortSignal
}

const RETRY_DELAYS = [3000, 10000]
const RETRYABLE_STATUS = [429, 500, 502, 503, 504]

/**
 * The one HTTP path every keyed backend shares. Retries `[3s, 10s]` on 429/5xx
 * and on transient network/timeout errors; never on a user abort, and never on
 * an error a caller threw itself.
 */
async function postJSON<T>(url: string, options: PostJSONOptions): Promise<T> {
  const { headers, body, timeoutMs, signal } = options
  // Serialized once, outside the retry loop: the scrub walks the whole body,
  // and retries send the identical bytes.
  const payload = JSON.stringify(wellFormed(body))
  let lastError: Error | null = null

  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    const canRetry = attempt < RETRY_DELAYS.length
    const controller = new AbortController()
    const timer = setTimeout(
      () => controller.abort(new DOMException('Request timed out', 'TimeoutError')),
      timeoutMs,
    )

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: payload,
        signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
      })
      // Timer deliberately still armed: the body reads below are part of the
      // request, and a server that sends headers and then trickles would
      // otherwise hang forever. Cleared in `finally`, on every exit path.

      if (!response.ok) {
        const errorText = await response.text().catch(() => 'Unknown error')
        if (RETRYABLE_STATUS.includes(response.status) && canRetry) {
          lastError = new Error(`HTTP ${response.status}: ${errorText}`)
          clearTimeout(timer)
          await delay(RETRY_DELAYS[attempt]!)
          continue
        }
        throw new Error(`LLM API error (${response.status}): ${errorText}`)
      }

      return (await response.json()) as T
    } catch (e) {
      if (isTransient(e, signal) && canRetry) {
        lastError = e instanceof Error ? e : new Error(String(e))
        clearTimeout(timer)
        await delay(RETRY_DELAYS[attempt]!)
        continue
      }
      throw e instanceof Error ? e : new Error(String(e))
    } finally {
      // Every exit path: returned body, thrown error, or `continue` into a retry.
      clearTimeout(timer)
    }
  }

  throw lastError ?? new Error('LLM request failed')
}

/**
 * The streaming sibling of postJSON: same retry policy and error messages, but
 * it hands each parsed SSE event to `onEvent` and resolves once the stream ends.
 *
 * Two deliberate differences. The timeout is **idle** rather than total — rearmed
 * on every chunk — so a model that thinks for five minutes doesn't trip it, while
 * a genuinely dead connection still does. And a failure is only retried while
 * nothing has been delivered yet: once events are out, the caller has already
 * shown reasoning and appended state, so replaying from scratch would double it.
 */
async function postSSE<T>(
  url: string,
  options: PostJSONOptions,
  onEvent: (event: T) => void,
): Promise<void> {
  const { headers, body, timeoutMs, signal } = options
  const payload = JSON.stringify(wellFormed(body))
  let lastError: Error | null = null

  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    const canRetry = attempt < RETRY_DELAYS.length
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const rearm = () => {
      clearTimeout(timer)
      timer = setTimeout(
        () => controller.abort(new DOMException('Request timed out', 'TimeoutError')),
        timeoutMs,
      )
    }
    rearm()
    let delivered = false

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...headers },
        body: payload,
        signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
      })

      if (!response.ok) {
        const errorText = await response.text().catch(() => 'Unknown error')
        if (RETRYABLE_STATUS.includes(response.status) && canRetry) {
          lastError = new Error(`HTTP ${response.status}: ${errorText}`)
          clearTimeout(timer)
          await delay(RETRY_DELAYS[attempt]!)
          continue
        }
        throw new Error(`LLM API error (${response.status}): ${errorText}`)
      }
      if (!response.body) throw new Error('LLM returned no response body')

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''

      const emit = (block: string) => {
        const event = parseSSEBlock<T>(block)
        if (!event) return
        // `delivered` is set after the handler returns, so an `error` event
        // arriving first still throws from a retryable position.
        onEvent(event)
        delivered = true
      }
      // Events are separated by a blank line; the regex tolerates CRLF.
      const drain = () => {
        let boundary: RegExpExecArray | null
        while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
          const block = buffer.slice(0, boundary.index)
          buffer = buffer.slice(boundary.index + boundary[0].length)
          emit(block)
        }
      }

      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          rearm()
          buffer += decoder.decode(value, { stream: true })
          drain()
        }
        // A stream may end without the trailing blank line, and the decoder can
        // still be holding the tail of a multi-byte character split across the
        // last two chunks. Flush both and parse whatever is left, or the final
        // event — usually the one closing out the answer — is silently dropped.
        buffer += decoder.decode()
        drain()
        if (buffer.trim()) emit(buffer)
      } finally {
        // Leaving mid-stream — a throw from `onEvent`, or a retry — otherwise
        // leaves the body open holding the connection. A no-op once `done`.
        reader.cancel().catch(() => {})
      }

      clearTimeout(timer)
      return
    } catch (e) {
      clearTimeout(timer)
      if (!delivered && isTransient(e, signal) && canRetry) {
        lastError = e instanceof Error ? e : new Error(String(e))
        await delay(RETRY_DELAYS[attempt]!)
        continue
      }
      throw e instanceof Error ? e : new Error(String(e))
    }
  }

  throw lastError ?? new Error('LLM request failed')
}

/**
 * One `data:`-carrying SSE block → the event object. The `event:` line is
 * redundant on both dialects (Anthropic repeats the type in the JSON, OpenAI
 * never sends one), so only `data:` is read. Returns null for keep-alive
 * comments, for OpenAI's `[DONE]` sentinel, and for anything unparseable.
 */
function parseSSEBlock<T>(block: string): T | null {
  const data = block
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim())
    .join('')
  if (!data || data === '[DONE]') return null
  try {
    return JSON.parse(data) as T
  } catch {
    return null
  }
}

export interface ToolCompletionOptions {
  tools: ToolDefinition[]
  tool_choice?: 'auto' | 'required' | 'none'
  temperature?: number
  max_tokens?: number
  signal?: AbortSignal
  jsonSchema?: JsonSchemaSpec
  /** See CompletionOptions. Fires per agent turn — each turn thinks afresh. */
  onThinking?: (thinking: ThinkingSummary) => void
  /** See CompletionOptions. Constant across every turn of one agent run. */
  sessionId?: string
}

/**
 * Tool-aware variant of chatCompletion. Returns the raw model message so the
 * caller (the agent loop) can inspect tool_calls. The 'openai', 'anthropic' and
 * 'gemini' backends all genuinely participate in tool-calling — Qwen is itself a
 * delegated agent with its own server-side web search, so forwarding our tool
 * schemas to it would be meaningless; this short-circuits to a plain completion
 * instead.
 */
export async function chatCompletionWithTools(
  config: LLMConfig,
  messages: ChatMessage[],
  options: ToolCompletionOptions,
): Promise<ChatCompletionWithToolsResult> {
  if (config.backend === 'qwen-chat') {
    // Loud on purpose. Tested against a live session on 2026-08-09: send Qwen a
    // `tools` array and it is dropped server-side with no error and no change in
    // input_tokens, and the model answers in prose imitating a call —
    // `update_section(section="Work", content="…")` as text. Nothing throws, and
    // that text would get stored as a profile. Silently short-circuiting here
    // would reproduce the same invisible failure one layer up, so a caller that
    // believes it is getting tool calls finds out immediately instead.
    if (options.tools.length) {
      throw new Error(
        'The Qwen backend cannot tool-call — it drops the tools array server-side. Route this through completeJSON instead.',
      )
    }
    const content = await chatCompletion(config, messages, {
      signal: options.signal,
      onThinking: options.onThinking,
      jsonSchema: options.jsonSchema,
    })
    return { content }
  }
  if (config.backend === 'aistudio') {
    if (options.tools.length && config.aistudioResearch !== 'tools') {
      throw new Error(
        "AI Studio only takes client tools when Research is set to 'Browser tools'. Route this through completeJSON instead.",
      )
    }
    return aistudioChatWithTools(
      config,
      messages.map(({ role, content, images, tool_call_id, tool_calls }) => ({
        role,
        content: wellFormed(content),
        ...(images?.length ? { images } : {}),
        ...(tool_call_id ? { tool_call_id } : {}),
        ...(tool_calls?.length ? { tool_calls: wellFormed(tool_calls) } : {}),
      })),
      {
        signal: options.signal,
        onThinking: options.onThinking,
        tools: options.tools,
        schema: config.structured_output && options.jsonSchema ? options.jsonSchema.schema : null,
        idleMs: resolveTimeout(config),
      },
    )
  }
  if (config.backend === 'anthropic') {
    return anthropicRequest(
      config,
      messages,
      {
        max_tokens: resolveMaxTokens(config, options.max_tokens),
        temperature: options.temperature ?? config.temperature,
        // Strict output only once tools are gone — see toolCompletionRequest.
        jsonSchema:
          options.tools.length === 0 && config.structured_output ? options.jsonSchema : undefined,
        tools: options.tools,
        tool_choice: options.tool_choice ?? 'auto',
      },
      options.signal,
      options.onThinking,
      options.sessionId,
    )
  }
  if (config.backend === 'gemini') {
    return geminiRequest(
      config,
      messages,
      {
        max_tokens: resolveMaxTokens(config, options.max_tokens),
        temperature: options.temperature ?? config.temperature,
        jsonSchema:
          options.tools.length === 0 && config.structured_output ? options.jsonSchema : undefined,
        tools: options.tools,
        tool_choice: options.tool_choice ?? 'auto',
      },
      options.signal,
      options.onThinking,
    )
  }
  return toolCompletionRequest(config, messages, options)
}

async function toolCompletionRequest(
  config: LLMConfig,
  messages: ChatMessage[],
  options: ToolCompletionOptions,
): Promise<ChatCompletionWithToolsResult> {
  const { tools, tool_choice = 'auto', jsonSchema } = options
  const temperature = options.temperature ?? config.temperature
  const max_tokens = resolveMaxTokens(config, options.max_tokens)

  const body: Record<string, unknown> = {
    model: config.model,
    messages: toOpenAIMessages(messages),
    max_tokens,
  }
  // Only advertise tools when there are any — some OpenAI-compatible backends
  // reject an empty `tools: []` alongside `tool_choice`.
  if (tools.length > 0) {
    body.tools = tools
    body.tool_choice = tool_choice
  }
  if (temperature !== undefined) body.temperature = temperature

  // Strict structured output only applies once tools are gone (see coach/run.ts
  // — resolveOutput never sets both). Without it, the default json_object mode
  // would conflict with tool_calls on many providers, so omit response_format
  // entirely here and let provide_verdict carry the shape instead.
  if (jsonSchema && tools.length === 0) {
    body.response_format = {
      type: 'json_schema',
      json_schema: { name: jsonSchema.name, schema: jsonSchema.schema, strict: true },
    }
  }

  const { content, tool_calls, finish_reason } = await sendOpenAI(config, body, options)

  if (finish_reason === 'length') {
    // Partial tool-call arguments are the same trap as partial content: they
    // parse into something shaped right and missing whatever came last.
    throw new Error(truncatedMessage(max_tokens, !!content || !!tool_calls?.length))
  }
  return { content, tool_calls }
}

/** Robust JSON extraction: fence → outermost object → jsonrepair → give up. */
export function parseJSON<T>(raw: string): T {
  const fence = raw.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/)
  const object = raw.match(/\{[\s\S]*\}/)
  const candidate = fence ? fence[1]! : object ? object[0] : raw

  const asObject = (val: unknown): T => {
    if (val === null || typeof val !== 'object' || Array.isArray(val)) {
      throw new Error('not a JSON object')
    }
    return val as T
  }

  try {
    return asObject(JSON.parse(candidate))
  } catch {
    // LLMs routinely emit unescaped quotes, trailing commas, or truncated
    // tails. Last resort, not the happy path.
    try {
      return asObject(JSON.parse(jsonrepair(candidate)))
    } catch (e) {
      throw new Error(`Couldn't parse the model's response as JSON: ${(e as Error).message}\n\n${raw.slice(0, 300)}`)
    }
  }
}

/**
 * One call, parsed and validated. On a validation failure the bad output goes
 * back to the model with the specific complaint — one retry, then it throws.
 */
export async function completeJSON<T extends object>(
  config: LLMConfig,
  messages: ChatMessage[],
  validate: (result: T) => string | null,
  options: CompletionOptions = {},
): Promise<T> {
  const raw = await chatCompletion(config, messages, options)
  let result: T | null = null
  let error: string
  try {
    result = parseJSON<T>(raw)
    error = validate(result) ?? ''
    if (!error) return result
  } catch (e) {
    error = (e as Error).message
  }

  const retryMessages: ChatMessage[] = [
    ...messages,
    { role: 'assistant', content: raw },
    {
      role: 'user',
      content: `That response was rejected: ${error}\n\nReturn the corrected JSON object only — no prose, no code fence.`,
    },
  ]

  const retryRaw = await chatCompletion(config, retryMessages, options)
  const retried = parseJSON<T>(retryRaw)
  const retryError = validate(retried)
  if (retryError) throw new Error(`Model returned invalid output twice: ${retryError}`)
  return retried
}

function delay(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}

function abortError() {
  return new DOMException('The user aborted a request.', 'AbortError')
}

// fetch() rejects a dropped connection with TypeError; our own timeout aborts
// with a TimeoutError DOMException. Both are worth retrying. A user abort is
// deliberate, and the Errors we throw ourselves are not transient.
function isTransient(e: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false
  if (e instanceof DOMException) return e.name === 'TimeoutError'
  return e instanceof TypeError
}
