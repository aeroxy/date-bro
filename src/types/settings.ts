import type { AIStudioThinkingLevel } from '@/lib/aistudio/wire'
import type { QwenModel } from '@/lib/qwen/qwen-service'

/**
 * Five backends, all zero-install:
 *   'openai'    — bring your own key, any OpenAI-compatible endpoint
 *   'anthropic' — bring your own key, any Anthropic `/v1/messages` endpoint
 *                 (the API itself, a gateway, or a local proxy)
 *   'gemini'    — bring your own key, any Gemini `generateContent` endpoint
 *                 (the API itself, a gateway, or a local proxy)
 *   'qwen-chat' — borrows the user's live chat.qwen.ai browser session, no key
 *   'aistudio'  — borrows the user's live aistudio.google.com session via direct
 *                 GenerateContent fetch (BotGuard minted in a background tab), no key
 *
 * (Chrome's built-in Gemini Nano is deliberately absent — it's far too small
 * to hold a transcript plus a knowledge base and return structured judgement.)
 */
export type LLMBackend = 'openai' | 'anthropic' | 'gemini' | 'qwen-chat' | 'aistudio'

export interface LLMConfig {
  backend: LLMBackend
  base_url: string
  model: string
  api_key?: string
  /** JSON object of extra headers, e.g. '{"X-Api-Key":"…"}'. */
  custom_headers?: string
  /**
   * JSON object merged into the request body, the user's values winning.
   *
   * For the fields no spec covers, which in practice means turning thinking on:
   * every provider invented its own way, and there are too many to enumerate in
   * code that would then be wrong within a month — `{"reasoning":{"effort":
   * "high"}}` on OpenRouter, `{"chat_template_kwargs":{"enable_thinking":true}}`
   * on vLLM, `{"enable_thinking":true}` on some Qwen-compatible servers. Applies
   * to the 'openai', 'anthropic' and 'gemini' paths, which all build a JSON body
   * we control; the Qwen backend has no body of its own to merge into.
   *
   * `model`, `messages`, `contents` and `stream` are dropped from it — those *are* the
   * request, and overriding them makes the call something other than the one the
   * caller asked for, which fails as a wrong answer rather than as an error.
   */
  extra_body?: string
  /** Strict server-side JSON: `response_format.json_schema` on the 'openai'
   * backend, `output_config.format` on 'anthropic', `responseJsonSchema` on
   * 'gemini'. Needs a provider (and, on Anthropic, a model) that supports it. */
  structured_output?: boolean
  /** Default true. Some local LLM servers (small models, llama.cpp, older
   * Ollama) don't support the function-calling protocol and will error or
   * hallucinate tool calls; turn off web research for those. Ignored by the
   * Qwen backend — it never receives our tool schemas either way, since it
   * already researches natively on its own. */
  tools_enabled?: boolean
  /** 'anthropic' only: ask for a summary of the model's reasoning and stream it
   * into the waiting UI. Off by default — it sends `thinking: {type:'adaptive'}`,
   * which turns thinking *on* for models where it's off by default (Opus 4.8,
   * 4.7) and is rejected outright by models that never had it (Haiku 4.5) and by
   * proxies that don't understand the field. */
  anthropic_thinking?: boolean
  /**
   * Default true: request `stream: true` and read the response as SSE.
   *
   * Worth having on for two reasons that have nothing to do with showing text as
   * it arrives — the answer is still assembled and parsed whole. The request
   * timeout becomes *idle* rather than total, so a model that thinks for five
   * minutes is fine while a dead socket still fails; and the model's reasoning
   * reaches the waiting panel while it is still thinking instead of after the
   * answer lands.
   *
   * Turn off for a server or proxy that doesn't implement streaming, or breaks it
   * alongside strict `response_format`. One that silently ignores the flag and
   * replies with an ordinary JSON body is detected and says so.
   */
  stream?: boolean
  temperature?: number
  /** Default 8192 — reasoning models spend this budget on reasoning first. */
  max_tokens?: number
  /** Request timeout, seconds. Default 120: these are long, thinky calls. */
  timeout?: number
  qwenModel?: QwenModel
  /** 'aistudio' only: bare model id from `ListModels` (sent on the wire as `models/<id>`). */
  aistudioModel?: string
  /** 'aistudio' only: thinking level label. Unset (or unsupported on the model) keeps the model's default. */
  aistudioThinkingLevel?: AIStudioThinkingLevel
  /**
   * 'aistudio' only: 'search' (default) enables server-side Google Search grounding;
   * 'tools' uses Date Bro's own web_search + read_page via native function calling;
   * 'off' runs without web research.
   */
  aistudioResearch?: 'search' | 'tools' | 'off'
  /**
   * 'aistudio' only: signed-in Google account index (`X-Goog-AuthUser`). 0 is the first.
   * This browser's own, so a linked folder never carries it: see `shareable`.
   */
  aistudioAuthUser?: number
}

export interface LLMProfile {
  id: string
  name: string
  config: LLMConfig
}

/** Coach-wide preferences that aren't tied to one date. */
export interface CoachSettings {
  /** Appended to every system prompt. House rules, tone, personal constraints. */
  customPrompt: string
  /**
   * The profile that turns a pasted photo into a description — see
   * `getPhotoConfig`. Unset means the active profile reads them.
   *
   * A profile id rather than a second config block: it needs exactly what a
   * profile already holds (endpoint, key, model), and a person who keeps Qwen as
   * their main backend and a vision-capable one for photos has already written
   * the second.
   */
  photoProfileId?: string
}

export const DEFAULT_CONFIG: LLMConfig = {
  backend: 'qwen-chat',
  base_url: 'https://api.openai.com/v1',
  model: '',
  structured_output: false,
  max_tokens: 8192,
  timeout: 120,
}

export function newLLMProfile(name = 'Default'): LLMProfile {
  return { id: crypto.randomUUID(), name, config: { ...DEFAULT_CONFIG } }
}
