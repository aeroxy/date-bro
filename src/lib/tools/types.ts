// Tool-calling protocol types — OpenAI-compatible.

// A JSON Schema fragment describing a tool's parameters. Intentionally
// permissive (OpenAI's tool spec allows arbitrary JSON Schema here) — the
// `provide_verdict` channel reuses a full engine schema, nested objects and
// all, as a tool's parameters.
export interface ToolParameterSchema {
  type?: string
  properties?: Record<string, unknown>
  required?: string[]
  additionalProperties?: boolean
  items?: unknown
  enum?: unknown[]
  description?: string
  [key: string]: unknown
}

export interface ToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: ToolParameterSchema
  }
}

export interface ToolCallFunction {
  name: string
  arguments: string
}

export interface ToolCall {
  id: string
  /** The id Gemini gave the call, when it gave one: sent back with it, while `id` is ours to match by. */
  providerId?: string
  type: 'function'
  function: ToolCallFunction
  /** Opaque Gemini/AI Studio thought signature (`part[14]`), replayed on the continuation turn. */
  thoughtSignature?: string
}

export interface ChatCompletionWithToolsResult {
  content: string
  tool_calls?: ToolCall[]
}

export interface ToolHandlerContext {
  signal?: AbortSignal
}
