// The Gemini `generateContent` wire format: our OpenAI-shaped messages and tools
// going out, the streamed reply coming back. Pure, like `anthropic-messages.ts`;
// the HTTP lives in `llm-client.ts`.

import { asObject } from './anthropic-messages'
import type { ChatMessage, JsonSchemaSpec } from './llm-client'
import { withExtraBody } from './provider-dialect'
import type { ToolCall, ToolDefinition } from './tools/types'
import type { LLMConfig } from '@/types/settings'

/**
 * Gemini wants the `thoughtSignature` it put on a turn's first function call
 * sent back with it. This value is what stands in when there is none: the agent
 * loop keeps only the verdict call of a parallel round, and that is not
 * necessarily the one that carried the signature.
 */
const SKIP_SIGNATURE = 'skip_thought_signature_validator'

/** Marks a call id the reply didn't carry: ours to match results by, not to send back. */
const LOCAL_ID = 'local-'
const wireId = (id: string) => (!id || id.startsWith(LOCAL_ID) ? {} : { id })

interface Part {
  text?: string
  thought?: boolean
  inlineData?: { mimeType: string; data: string }
  functionCall?: { id?: string; name?: string; args?: Record<string, unknown> }
  functionResponse?: { id?: string; name: string; response: { result: string } }
  thoughtSignature?: string
}

interface Content {
  role: 'user' | 'model'
  parts: Part[]
}

export function toGeminiContents(messages: ChatMessage[]): {
  system?: string
  contents: Content[]
} {
  const system: string[] = []
  const contents: Content[] = []
  // A result names its function, and our `tool` turns only carry the call's id.
  const names = new Map<string, string>()

  // Same-role turns are merged, which puts a round of parallel tool results in
  // one user turn.
  const append = (role: Content['role'], parts: Part[]) => {
    if (!parts.length) return
    const last = contents[contents.length - 1]
    if (last?.role === role) last.parts.push(...parts)
    else contents.push({ role, parts })
  }

  for (const message of messages) {
    if (message.role === 'system') {
      if (message.content.trim()) system.push(message.content)
      continue
    }

    if (message.role === 'tool') {
      const id = message.tool_call_id ?? ''
      append('user', [
        {
          functionResponse: {
            ...wireId(id),
            name: names.get(id) ?? '',
            response: { result: message.content || '(no output)' },
          },
        },
      ])
      continue
    }

    const parts: Part[] = (message.images ?? []).map((image) => ({
      inlineData: { mimeType: image.mediaType, data: image.data },
    }))
    if (message.content.trim()) parts.push({ text: message.content })
    message.tool_calls?.forEach((call, i) => {
      names.set(call.id, call.function.name)
      const signature = call.thoughtSignature ?? (i === 0 ? SKIP_SIGNATURE : undefined)
      parts.push({
        functionCall: { ...wireId(call.id), name: call.function.name, args: asObject(call.function.arguments) },
        ...(signature ? { thoughtSignature: signature } : {}),
      })
    })
    append(message.role === 'assistant' ? 'model' : 'user', parts)
  }

  return { system: system.length ? system.join('\n\n') : undefined, contents }
}

export interface GeminiBodyOptions {
  max_tokens: number
  temperature?: number
  /** Ask for a JSON reply. Implied by `jsonSchema`. */
  json?: boolean
  jsonSchema?: JsonSchemaSpec
  tools?: ToolDefinition[]
  tool_choice?: 'auto' | 'required' | 'none'
  /** Ask for summaries of the model's thinking. It thinks the same either way. */
  thoughts?: boolean
}

const TOOL_MODE = { auto: 'AUTO', required: 'ANY', none: 'NONE' } as const

export function buildGeminiBody(
  config: LLMConfig,
  messages: ChatMessage[],
  options: GeminiBodyOptions,
): Record<string, unknown> {
  const { system, contents } = toGeminiContents(messages)

  const generationConfig: Record<string, unknown> = { maxOutputTokens: options.max_tokens }
  if (options.temperature !== undefined) generationConfig.temperature = options.temperature
  if (options.json || options.jsonSchema) generationConfig.responseMimeType = 'application/json'
  // The `…JsonSchema` fields take standard JSON Schema; `responseSchema` and
  // `parameters` take an OpenAPI subset that refuses parts of ours.
  if (options.jsonSchema) generationConfig.responseJsonSchema = options.jsonSchema.schema
  if (options.thoughts) generationConfig.thinkingConfig = { includeThoughts: true }

  const body: Record<string, unknown> = { contents, generationConfig }
  if (system) body.systemInstruction = { parts: [{ text: system }] }
  if (options.tools?.length) {
    body.tools = [
      {
        functionDeclarations: options.tools.map((tool) => ({
          name: tool.function.name,
          description: tool.function.description,
          parametersJsonSchema: tool.function.parameters,
        })),
      },
    ]
    body.toolConfig = { functionCallingConfig: { mode: TOOL_MODE[options.tool_choice ?? 'auto'] } }
  }

  // Last, so the user's own fields win — `generationConfig.thinkingConfig.thinkingLevel`
  // is the one this is most likely to carry.
  return withExtraBody(body, config.extra_body)
}

/** One SSE chunk of `streamGenerateContent`: the fields we read. */
export interface GeminiChunk {
  candidates?: Array<{ content?: { parts?: Part[] }; finishReason?: string }>
  promptFeedback?: { blockReason?: string }
  error?: { code?: number; status?: string; message?: string }
}

export interface GeminiStreamState {
  content: string
  /** Every thought summary so far — replace-state for the UI. */
  thinking: string
  tool_calls: ToolCall[]
  finishReason?: string
  blockReason?: string
}

export function newGeminiStreamState(): GeminiStreamState {
  return { content: '', thinking: '', tool_calls: [] }
}

/** Folds one chunk into `state`. Returns true when the reasoning grew. */
export function applyGeminiChunk(state: GeminiStreamState, chunk: GeminiChunk): boolean {
  const candidate = chunk.candidates?.[0]
  // A gateway that writes out every protobuf default sends `…_UNSPECIFIED`, which
  // says nothing and must not overwrite a real `STOP`.
  const finish = candidate?.finishReason
  if (finish && finish !== 'FINISH_REASON_UNSPECIFIED') state.finishReason = finish
  const block = chunk.promptFeedback?.blockReason
  if (block && block !== 'BLOCK_REASON_UNSPECIFIED') state.blockReason = block

  let grew = false
  for (const part of candidate?.content?.parts ?? []) {
    if (part.functionCall) {
      state.tool_calls.push({
        id: part.functionCall.id || LOCAL_ID + crypto.randomUUID(),
        type: 'function',
        function: {
          name: part.functionCall.name ?? '',
          arguments: JSON.stringify(part.functionCall.args ?? {}),
        },
        ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
      })
    } else if (part.thought) {
      state.thinking += part.text ?? ''
      grew ||= !!part.text
    } else {
      state.content += part.text ?? ''
    }
  }
  return grew
}
