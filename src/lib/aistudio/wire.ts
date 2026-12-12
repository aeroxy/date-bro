import type { ThinkingSummary } from '@/types/coach'
import type { ToolCall, ToolDefinition } from '@/lib/tools/types'

export const AISTUDIO_ORIGIN = 'https://aistudio.google.com'
export const MAKERSUITE_BASE = 'https://alkalimakersuite-pa.clients6.google.com'
export const GENERATE_CONTENT_URL = `${MAKERSUITE_BASE}/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService/GenerateContent`
export const LIST_MODELS_URL = `${MAKERSUITE_BASE}/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService/ListModels`
export const LIST_ACCOUNTS_URL =
  'https://accounts.google.com/ListAccounts?gpsia=1&source=ogb&mo=1&origin=https://aistudio.google.com'
export const WAA_CREATE_URL = 'https://waa-pa.clients6.google.com/$rpc/google.internal.waa.v1.Waa/Create'

/** Public browser API key embedded in AI Studio's bootstrap HTML (`WIu0Nc`), used as fallback. */
export const DEFAULT_MAKERSUITE_API_KEY = 'AIzaSyDdP816MREB3SkjZO04QXbjsigfcI0GWOs'
/** Public browser API key for WAA/BotGuard bootstrap, embedded in AI Studio's JS bundle. */
export const WAA_API_KEY = 'AIzaSyBGb5fGAyC-pRcRU6MUHb__b_vKha71HRE'
/** WAA request key for AI Studio (`NDa.Lfb`). */
export const WAA_REQUEST_KEY = 'lmnUSbltwc5ULv48iKLX'

/** Fallback model id used when no model is configured yet or `ListModels` hasn't loaded. */
export const DEFAULT_AISTUDIO_MODEL = 'gemini-4-hydrogen'

export function normalizeAIStudioModel(input?: string | null): string {
  const trimmed = (input ?? '').trim().replace(/^models\//, '')
  return trimmed || DEFAULT_AISTUDIO_MODEL
}

/**
 * Thinking levels AI Studio exposes across its free models. Each model supports
 * a subset (reported by `ListModels` in `m[71][6]`), and an unsupported level
 * falls back to the model's default.
 */
export const AISTUDIO_THINKING_LEVELS = ['Minimal', 'Low', 'Medium', 'High', 'Extra High'] as const

export type AIStudioThinkingLevel = (typeof AISTUDIO_THINKING_LEVELS)[number]

/**
 * Wire enum values for `ThinkingConfig` field 4 (`generationConfig[16][3]`).
 * AI Studio maps `ListModels` level 5 ("Extra High") to wire value 6 (`RUb`).
 */
const THINKING_LEVEL_WIRE: Record<AIStudioThinkingLevel, number> = {
  Minimal: 4,
  Low: 1,
  Medium: 2,
  High: 3,
  'Extra High': 6,
}

const LIST_MODELS_LEVEL_TO_LABEL: Record<number, AIStudioThinkingLevel> = {
  4: 'Minimal',
  1: 'Low',
  2: 'Medium',
  3: 'High',
  5: 'Extra High',
}

export interface AIStudioModelInfo {
  /** Bare model id (without `models/` prefix), e.g. `gemini-4-hydrogen`. */
  id: string
  /** Display name from `ListModels` (`m[3]`), e.g. `Gemini 4 Hydrogen`. */
  displayName: string
  maxOutputTokens: number
  temperature: number
  topP: number
  topK?: number
  /** Capability flags from `ListModels` `m[64]`: 12=Search, 18=genConfig[13], 25=thinking, 91=genConfig[45]. */
  supportsSearch: boolean
  supportsThinking: boolean
  supportsGenConfig13: boolean
  supportsGenConfig45: boolean
  /** Thinking levels this model supports (from `m[71][6]`), in canonical display order. */
  thinkingLevels: AIStudioThinkingLevel[]
}

export interface AIStudioAccount {
  /** Session index sent in `X-Goog-AuthUser`. */
  authUser: number
  email: string
  name: string
}

/** Entitlement tiers in `ListModels` `m[82]` that require a paid API key / plan (`_.rk` / `_.qza`). */
const PAID_ENTITLEMENT_TIERS = new Set([1, 5, 6, 7, 8, 9])

/** Specialized non-chat categories in `ListModels` `m[74]`: 13=transcribe, 14=omni, 15=image-gen, 19=agents. */
const NON_CHAT_CATEGORIES = new Set([13, 14, 15, 19])

/**
 * Parses `MakerSuiteService/ListModels` (`[models, ...]`) into the free text/chat
 * LLMs usable without an API key, mirroring AI Studio's own capability and tier
 * checks (`m[64]` includes `1`, `m[77] !== 2`, `m[82]` free of paid tiers,
 * excluding image-gen / transcription / omni / agent / robotics models).
 */
export function parseListModels(raw: unknown): AIStudioModelInfo[] {
  const models = Array.isArray(raw) && Array.isArray(raw[0]) ? (raw[0] as unknown[]) : []
  const out: AIStudioModelInfo[] = []

  for (const entry of models) {
    if (!Array.isArray(entry)) continue
    const fullName = entry[0]
    if (typeof fullName !== 'string' || !fullName.startsWith('models/')) continue
    if (fullName.startsWith('models/gemini-robotics')) continue

    const caps = Array.isArray(entry[64]) ? (entry[64] as number[]) : []
    if (!caps.includes(1)) continue

    // Free-tier filter (`_.qk`: m[77] === 2; `_.rk`: m[82] has paid tier).
    if (entry[77] === 2) continue
    const tiers = Array.isArray(entry[82]) ? (entry[82] as number[]) : []
    if (tiers.some((t) => PAID_ENTITLEMENT_TIERS.has(t))) continue

    const cats = Array.isArray(entry[74]) ? (entry[74] as number[]) : []
    if (cats.some((c) => NON_CHAT_CATEGORIES.has(c))) continue

    const id = fullName.slice('models/'.length)
    const displayName = typeof entry[3] === 'string' && entry[3].trim() ? entry[3].trim() : id
    const maxOutputTokens = typeof entry[6] === 'number' && entry[6] > 0 ? entry[6] : 32768
    const temperature = typeof entry[8] === 'number' ? entry[8] : 1
    const topP = typeof entry[9] === 'number' ? entry[9] : 0.95
    const topK = typeof entry[10] === 'number' && entry[10] > 0 ? entry[10] : undefined

    const rawLevels =
      Array.isArray(entry[71]) && Array.isArray(entry[71][6]) ? (entry[71][6] as number[]) : []
    const levelSet = new Set(
      rawLevels
        .map((n) => LIST_MODELS_LEVEL_TO_LABEL[n])
        .filter((l): l is AIStudioThinkingLevel => l !== undefined),
    )
    const thinkingLevels = AISTUDIO_THINKING_LEVELS.filter((l) => levelSet.has(l))

    out.push({
      id,
      displayName,
      maxOutputTokens,
      temperature,
      topP,
      topK,
      supportsSearch: caps.includes(12),
      supportsThinking: caps.includes(25),
      supportsGenConfig13: caps.includes(18),
      supportsGenConfig45: caps.includes(91),
      thinkingLevels,
    })
  }

  return out
}

/**
 * Parses `accounts.google.com/ListAccounts` (`["gaia.l.a.r", [account, ...]]`)
 * into the browser's actively signed-in Google accounts. Signed-out remembered
 * entries have `a[7] = null` and `a[9] = 0` and are excluded.
 */
export function parseListAccounts(raw: unknown): AIStudioAccount[] {
  const entries = Array.isArray(raw) && Array.isArray(raw[1]) ? (raw[1] as unknown[]) : []
  const out: AIStudioAccount[] = []
  const seen = new Set<number>()

  for (const entry of entries) {
    if (!Array.isArray(entry)) continue
    const authUser = entry[7]
    const signedIn = entry[9]
    const email = entry[3]
    const name = entry[2]
    if (typeof authUser !== 'number' || signedIn !== 1 || typeof email !== 'string' || !email) continue
    if (seen.has(authUser)) continue
    seen.add(authUser)
    out.push({
      authUser,
      email,
      name: typeof name === 'string' ? name : '',
    })
  }

  return out.sort((a, b) => a.authUser - b.authUser)
}

export function resolveThinkingLevelWire(
  level?: AIStudioThinkingLevel,
  modelInfo?: Pick<AIStudioModelInfo, 'thinkingLevels'>,
): number | null {
  if (!level) return null
  if (modelInfo && !modelInfo.thinkingLevels.includes(level)) return null
  return THINKING_LEVEL_WIRE[level]
}

/** Safety settings AI Studio sends by default: categories 7-10, threshold 5 (BLOCK_NONE). */
const DEFAULT_SAFETY_SETTINGS = [
  [null, null, 7, 5],
  [null, null, 8, 5],
  [null, null, 9, 5],
  [null, null, 10, 5],
] as const

/** Google Search grounding tool entry for `GenerateContentRequest[6]`. */
const GOOGLE_SEARCH_TOOL = [null, null, null, [null, [[]]]] as const

// ---------------------------------------------------------------------------
// Schema (JSON Schema -> AI Studio JSPB `Schema`)

type JsonSchema = Record<string, unknown>

const SCHEMA_TYPES: Record<string, number> = {
  string: 1,
  number: 2,
  integer: 3,
  boolean: 4,
  array: 5,
  object: 6,
}

/** Keys we translate onto JSPB `Schema` (`_.Wk`). Anything else throws early in tests. */
const SCHEMA_KEYS = new Set([
  'type',
  'format',
  'description',
  'nullable',
  'enum',
  'items',
  'properties',
  'required',
  'minProperties',
  'maxProperties',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'pattern',
  'minItems',
  'maxItems',
])

/**
 * Converts a JSON Schema node into AI Studio's positional JSPB `Schema` array (`_.Wk`):
 *   [0]  type (1 string, 2 number, 3 integer, 4 boolean, 5 array, 6 object)
 *   [1]  format
 *   [2]  description
 *   [3]  nullable (1 when true)
 *   [4]  enum
 *   [5]  items (nested Schema)
 *   [6]  properties (`[[name, Schema], ...]`)
 *   [7]  required
 *   [8]  minProperties
 *   [9]  maxProperties
 *   [10] minimum
 *   [11] maximum
 *   [12] minLength
 *   [13] maxLength
 *   [14] pattern
 *   [20] maxItems
 *   [21] minItems
 *   [22] propertyOrdering
 *
 * `additionalProperties` is stripped because AI Studio's OpenAPI-style Schema
 * has no field for it (our schemas already close objects through `required`).
 */
export function toJspbSchema(schema: JsonSchema, path = 'schema'): unknown[] {
  if (typeof schema.type !== 'string') {
    throw new Error(`${path}: AI Studio needs a single "type" on every node`)
  }
  const typeCode = SCHEMA_TYPES[schema.type.toLowerCase()]
  if (typeCode === undefined) {
    throw new Error(`${path}: AI Studio has no schema type "${schema.type}"`)
  }

  const out: unknown[] = []
  const set = (idx: number, val: unknown) => {
    while (out.length <= idx) out.push(null)
    out[idx] = val
  }
  set(0, typeCode)

  for (const [key, value] of Object.entries(schema)) {
    if (key === 'type' || key === 'additionalProperties') continue
    if (!SCHEMA_KEYS.has(key)) throw new Error(`${path}: AI Studio's schema has no "${key}"`)
    switch (key) {
      case 'format':
        set(1, value)
        break
      case 'description':
        set(2, value)
        break
      case 'nullable':
        if (value) set(3, 1)
        break
      case 'enum':
        set(4, value)
        break
      case 'items':
        set(5, toJspbSchema(value as JsonSchema, `${path}.items`))
        break
      case 'properties': {
        const entries = Object.entries(value as Record<string, JsonSchema>)
        set(
          6,
          entries.map(([name, sub]) => [name, toJspbSchema(sub, `${path}.${name}`)]),
        )
        set(
          22,
          entries.map(([name]) => name),
        )
        break
      }
      case 'required':
        set(7, value)
        break
      case 'minProperties':
        set(8, value)
        break
      case 'maxProperties':
        set(9, value)
        break
      case 'minimum':
        set(10, value)
        break
      case 'maximum':
        set(11, value)
        break
      case 'minLength':
        set(12, value)
        break
      case 'maxLength':
        set(13, value)
        break
      case 'pattern':
        set(14, value)
        break
      case 'maxItems':
        set(20, value)
        break
      case 'minItems':
        set(21, value)
        break
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Struct / Value (`google.protobuf.Struct` & `google.protobuf.Value`, JSPB)

/**
 * Encodes a JS value as a positional JSPB `google.protobuf.Value`:
 *   [0] null_value (0)
 *   [1] number_value
 *   [2] string_value
 *   [3] bool_value (1 / 0)
 *   [4] struct_value (`[[[k, Value], ...]]`)
 *   [5] list_value (`[Value[]]`)
 */
export function toJspbValue(val: unknown): unknown[] {
  if (val === null || val === undefined) return [0]
  if (typeof val === 'number') return [null, val]
  if (typeof val === 'string') return [null, null, val]
  if (typeof val === 'boolean') return [null, null, null, val ? 1 : 0]
  if (Array.isArray(val)) return [null, null, null, null, null, [val.map(toJspbValue)]]
  if (typeof val === 'object') return [null, null, null, null, toJspbStruct(val as Record<string, unknown>)]
  return [null, null, String(val)]
}

/** Encodes a plain object as a JSPB `google.protobuf.Struct` (`[[[key, Value], ...]]`). */
export function toJspbStruct(obj: Record<string, unknown>): unknown[] {
  return [Object.entries(obj).map(([k, v]) => [k, toJspbValue(v)])]
}

/** Decodes a JSPB `google.protobuf.Value` back into a plain JSON value. */
export function fromJspbValue(raw: unknown): unknown {
  if (!Array.isArray(raw)) return null
  if (raw[1] !== null && raw[1] !== undefined) return Number(raw[1])
  if (raw[2] !== null && raw[2] !== undefined) return String(raw[2])
  if (raw[3] !== null && raw[3] !== undefined) return Boolean(raw[3])
  if (raw[4] !== null && raw[4] !== undefined) return fromJspbStruct(raw[4])
  if (raw[5] !== null && raw[5] !== undefined) {
    const items = Array.isArray(raw[5]) && Array.isArray(raw[5][0]) ? (raw[5][0] as unknown[]) : []
    return items.map(fromJspbValue)
  }
  return null
}

/** Decodes a JSPB `google.protobuf.Struct` (`[[[key, Value], ...]]`) into a plain object. */
export function fromJspbStruct(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const entries = Array.isArray(raw) && Array.isArray(raw[0]) ? (raw[0] as unknown[]) : []
  for (const entry of entries) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue
    out[entry[0]] = fromJspbValue(entry[1])
  }
  return out
}

/** Encodes `ToolDefinition[]` into AI Studio's `GenerateContentRequest[6]` function-declarations shape. */
export function toJspbTools(tools: ToolDefinition[]): unknown[] {
  return [
    [
      null,
      tools.map((t) => [
        t.function.name,
        t.function.description,
        toJspbSchema(t.function.parameters as JsonSchema, `tool.${t.function.name}`),
      ]),
    ],
  ]
}

// ---------------------------------------------------------------------------
// Request body (`MakerSuiteService/GenerateContent`, JSPB)

export interface AIStudioImage {
  mediaType: string
  data: string
}

export interface Turn {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  images?: AIStudioImage[]
  tool_call_id?: string
  tool_calls?: ToolCall[]
}

/** A JSPB `Content` turn: `[parts, role]`. */
export type JspbPart = unknown[]
export type JspbContent = [JspbPart[], 'user' | 'model']

function parseToolArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Fall back to empty args object on malformed arguments.
  }
  return {}
}

/**
 * Splits `messages` into AI Studio's native `systemInstruction` (`request[5]`)
 * and multi-turn `contents` (`request[1]`). Inline images travel ahead of a
 * turn's text in `part[2]` (`[mediaType, base64]`), assistant `tool_calls`
 * become `part[10]` (`functionCall`, preserving `part[14]` `thoughtSignature`),
 * and consecutive `tool` results merge into one `user` turn of `part[11]`
 * (`functionResponse`) parts.
 */
export function buildContents(messages: Turn[]): {
  systemText: string
  contents: JspbContent[]
} {
  const systemParts: string[] = []
  const contents: JspbContent[] = []
  const callNames = new Map<string, string>()

  for (const msg of messages) {
    if (msg.role === 'system') {
      if (msg.content) systemParts.push(msg.content)
      continue
    }

    if (msg.role === 'tool') {
      const name = msg.tool_call_id ? callNames.get(msg.tool_call_id) : undefined
      let part: JspbPart
      if (name && msg.tool_call_id) {
        part = Array(12).fill(null)
        part[11] = [name, toJspbStruct({ response: msg.content }), msg.tool_call_id]
      } else {
        part = [null, `[Tool Result]: ${msg.content}`]
      }
      // Consecutive tool results for a multi-call assistant turn ride in one user turn.
      const prev = contents[contents.length - 1]
      const prevIsToolResp =
        prev?.[1] === 'user' && prev[0].length > 0 && prev[0].every((p) => Array.isArray(p[11]))
      if (prevIsToolResp && Array.isArray(part[11])) {
        prev[0].push(part)
      } else {
        contents.push([[part], 'user'])
      }
      continue
    }

    const parts: JspbPart[] = []
    if (msg.images?.length) {
      for (const img of msg.images) {
        parts.push([null, null, [img.mediaType, img.data]])
      }
    }
    if (msg.content) {
      parts.push([null, msg.content])
    }
    if (msg.role === 'assistant' && msg.tool_calls?.length) {
      for (const call of msg.tool_calls) {
        callNames.set(call.id, call.function.name)
        const p: JspbPart = Array(call.thoughtSignature ? 15 : 11).fill(null)
        p[10] = [call.function.name, toJspbStruct(parseToolArgs(call.function.arguments)), call.id]
        if (call.thoughtSignature) p[14] = call.thoughtSignature
        parts.push(p)
      }
    }
    if (parts.length === 0) {
      parts.push([null, ''])
    }
    contents.push([parts, msg.role === 'assistant' ? 'model' : 'user'])
  }

  return { systemText: systemParts.join('\n\n'), contents }
}

/**
 * The exact string AI Studio SHA-256 hashes before minting the BotGuard token
 * (`_.Hy` / `_.Um`): every part across `contents` mapped to its text (`part[1]`),
 * inline data (`part[2][1]`), or Drive file id (`part[5][0]`), joined with `" "`.
 * System instructions are intentionally excluded on AI Studio's side too.
 */
export function contentDigestInput(contents: JspbContent[]): string {
  return contents
    .flatMap(([parts]) => parts)
    .map((part) => {
      if (typeof part[1] === 'string') return part[1]
      if (Array.isArray(part[2]) && typeof part[2][1] === 'string') return part[2][1]
      if (Array.isArray(part[5]) && typeof part[5][0] === 'string') return part[5][0]
      return ''
    })
    .join(' ')
}

export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return toHex(buf)
}

export async function sha1Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text))
  return toHex(buf)
}

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('')
}

export interface SapisidCookies {
  sapisid?: string | null
  sapisid1p?: string | null
  sapisid3p?: string | null
}

/**
 * Builds Google's `Authorization` header (`SAPISIDHASH`, `SAPISID1PHASH`,
 * `SAPISID3PHASH`), matching AI Studio's `_.hp([])` / `izb`.
 */
export async function buildSapisidAuth(
  cookies: SapisidCookies,
  origin = AISTUDIO_ORIGIN,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<string> {
  const parts: string[] = []
  const base = cookies.sapisid || cookies.sapisid3p
  if (base) parts.push(`SAPISIDHASH ${nowSec}_${await sha1Hex(`${nowSec} ${base} ${origin}`)}`)
  if (cookies.sapisid1p) {
    parts.push(`SAPISID1PHASH ${nowSec}_${await sha1Hex(`${nowSec} ${cookies.sapisid1p} ${origin}`)}`)
  }
  if (cookies.sapisid3p) {
    parts.push(`SAPISID3PHASH ${nowSec}_${await sha1Hex(`${nowSec} ${cookies.sapisid3p} ${origin}`)}`)
  }
  return parts.join(' ')
}

export interface GenerateContentRequestParams {
  model: string
  modelInfo?: AIStudioModelInfo
  contents: JspbContent[]
  systemText: string
  botguardToken: string
  search: boolean
  tools?: ToolDefinition[]
  schema: JsonSchema | null
  thinkingLevel?: AIStudioThinkingLevel
  timezone?: string
}

/**
 * Builds the positional JSPB body for `MakerSuiteService/GenerateContent`:
 *   [0]  model (`models/<id>`)
 *   [1]  contents (`[[part, ...], role][]`)
 *   [2]  safetySettings (categories 7-10, threshold 5 = off)
 *   [3]  generationConfig:
 *          [3]  maxOutputTokens (the model's own from `ListModels`, 32768 when that didn't load)
 *          [4]  temperature
 *          [5]  topP
 *          [6]  topK
 *          [7]  responseMimeType (`application/json` when `schema` is set)
 *          [8]  responseSchema (JSPB `Schema`)
 *          [13] 1 (only on models advertising capability 18)
 *          [16] thinkingConfig (`[1]` or `[1, null, null, level]`, on thinking models)
 *          [45] 1 (only on models advertising capability 91 — rejected with 400 elsewhere)
 *   [4]  BotGuard token (`"!..."`)
 *   [5]  systemInstruction (`[[[null, text]], "user"]`)
 *   [6]  tools (function declarations when `tools` is non-empty, else Google Search when `search` is true)
 *   [13] extraContext (`[[null, null, timezone]]`, sent when Search is on)
 */
export function buildGenerateContentRequest(params: GenerateContentRequestParams): unknown[] {
  const info = params.modelInfo
  const genConfig: unknown[] = []
  const setGen = (idx: number, val: unknown) => {
    while (genConfig.length <= idx) genConfig.push(null)
    genConfig[idx] = val
  }

  // The model's whole limit, as AI Studio's own UI asks for: thinking is spent out
  // of the same budget, and half of it ran out on long runs at a high level.
  setGen(3, info?.maxOutputTokens ?? 32768)
  setGen(4, info?.temperature ?? 1)
  setGen(5, info?.topP ?? 0.95)
  const topK = info ? info.topK : 64
  if (topK !== undefined) setGen(6, topK)

  if (params.schema) {
    setGen(7, 'application/json')
    setGen(8, toJspbSchema(params.schema))
  }

  const supports13 = info ? info.supportsGenConfig13 : params.model === DEFAULT_AISTUDIO_MODEL
  if (supports13) setGen(13, 1)

  if (!info || info.supportsThinking) {
    const levelWire = resolveThinkingLevelWire(params.thinkingLevel, info)
    setGen(16, levelWire !== null ? [1, null, null, levelWire] : [1])
  }

  const supports45 = info ? info.supportsGenConfig45 : params.model === DEFAULT_AISTUDIO_MODEL
  if (supports45) setGen(45, 1)

  const body: unknown[] = [
    `models/${params.model}`,
    params.contents,
    DEFAULT_SAFETY_SETTINGS.map((row) => [...row]),
    genConfig,
    params.botguardToken,
  ]

  const set = (idx: number, val: unknown) => {
    while (body.length <= idx) body.push(null)
    body[idx] = val
  }
  if (params.systemText) set(5, [[[null, params.systemText]], 'user'])
  // Function calling and Google Search are mutually exclusive in AI Studio.
  if (params.tools?.length) {
    set(6, toJspbTools(params.tools))
  } else if (params.search && (!info || info.supportsSearch)) {
    set(6, [GOOGLE_SEARCH_TOOL])
    if (params.timezone) set(13, [[null, null, params.timezone]])
  }
  return body
}

// ---------------------------------------------------------------------------
// The response stream

/** `google.rpc.Status`, the trailer a failed stream ends with. */
export interface StreamStatus {
  code: number
  message: string
}

export interface StreamReader {
  /** Feed the next slice of the body. Returns the messages it completed. */
  push(text: string): unknown[][]
  /** The outer array has closed: the body is complete. */
  readonly closed: boolean
  readonly status: StreamStatus | null
}

/**
 * Cuts the streaming JSON body into messages as it arrives:
 *
 *   [[message, message, ...]]               success
 *   [[message, ...], [code, "message"]]     failure partway
 *   [,[code, "message"]]                    failure before any message
 *
 * A message is complete when its own array closes, and the body when the outer
 * array closes.
 */
export function createStreamReader(): StreamReader {
  let buffer = ''
  let pos = 0
  let depth = 0
  let inString = false
  let escaped = false
  let element = 0
  let start = -1
  let closed = false
  let status: StreamStatus | null = null

  return {
    push(text) {
      buffer += text
      const done: unknown[][] = []
      for (; pos < buffer.length; pos++) {
        const c = buffer[pos]
        if (inString) {
          if (escaped) escaped = false
          else if (c === '\\') escaped = true
          else if (c === '"') inString = false
          continue
        }
        if (c === '"') {
          inString = true
        } else if (c === '[' || c === '{') {
          depth++
          if ((element === 0 && depth === 3) || (element === 1 && depth === 2)) start = pos
        } else if (c === ']' || c === '}') {
          if (start >= 0 && element === 0 && depth === 3) {
            done.push(parseJspb(buffer.slice(start, pos + 1)) as unknown[])
            start = -1
          } else if (start >= 0 && element === 1 && depth === 2) {
            const trailer = parseJspb(buffer.slice(start, pos + 1)) as unknown[]
            status = {
              code: typeof trailer[0] === 'number' ? trailer[0] : 2,
              message: typeof trailer[1] === 'string' ? trailer[1] : '',
            }
            start = -1
          }
          depth--
          if (depth === 0) closed = true
        } else if (c === ',' && depth === 1) {
          element++
        }
      }
      return done
    },
    get closed() {
      return closed
    },
    get status() {
      return status
    },
  }
}

/**
 * `JSON.parse`, plus JSPB's elided array slots (`[,x]`, `[x,,y]`, `[x,]`), which
 * the success stream doesn't use but the failure trailer does.
 */
export function parseJspb(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    let out = ''
    let inString = false
    let escaped = false
    let prev = ''
    for (const c of text) {
      if (inString) {
        out += c
        if (escaped) escaped = false
        else if (c === '\\') escaped = true
        else if (c === '"') {
          inString = false
          prev = '"'
        }
        continue
      }
      if (/\s/.test(c)) {
        out += c
        continue
      }
      if ((c === ',' || c === ']') && (prev === '[' || prev === ',') && !(c === ']' && prev === '[')) {
        out += 'null'
      }
      if (c === '"') inString = true
      out += c
      prev = c
    }
    return JSON.parse(out)
  }
}

/** Extracts a `google.rpc.Status` from a non-2xx body (either `[,[code, msg]]` or `[code, msg]`). */
export function parseErrorStatus(text: string): StreamStatus | null {
  try {
    const parsed = parseJspb(text)
    if (!Array.isArray(parsed)) return null
    if (typeof parsed[0] === 'number') {
      return { code: parsed[0], message: typeof parsed[1] === 'string' ? parsed[1] : '' }
    }
    if (Array.isArray(parsed[1]) && typeof parsed[1][0] === 'number') {
      return { code: parsed[1][0], message: typeof parsed[1][1] === 'string' ? parsed[1][1] : '' }
    }
  } catch {
    // Not a JSPB status payload.
  }
  return null
}

/** What one message adds. Text is a delta, never the whole answer so far. */
export interface MessageDelta {
  thought: string
  text: string
  functionCalls: ToolCall[]
  finish?: number
}

/**
 * One `GenerateContentResponse`: candidate `[0][0]`, its content `[0]` holding
 * parts `[0]` and finish reason `[1]`. A part's text is `[1]`, `[10]` is a
 * `functionCall` (`[name, argsStruct, id]`), `[12] = 1` marks a thought summary,
 * and `[14]` is the opaque thought signature (preserved on function calls so
 * continuations can replay it). The trailing event-id message carries nothing.
 */
export function readMessage(message: unknown[]): MessageDelta {
  const candidate = (message[0] as unknown[][] | null | undefined)?.[0]
  const parts = ((candidate?.[0] as unknown[] | null | undefined)?.[0] ?? []) as unknown[][]
  let thought = ''
  let text = ''
  const functionCalls: ToolCall[] = []
  for (const part of parts) {
    if (!Array.isArray(part)) continue
    if (typeof part[1] === 'string') {
      if (part[12] === 1 || part[12] === true) thought += part[1]
      else text += part[1]
    }
    if (Array.isArray(part[10]) && typeof part[10][0] === 'string' && part[10][0]) {
      const fc = part[10] as unknown[]
      const id = typeof fc[2] === 'string' && fc[2] ? fc[2] : `call_${crypto.randomUUID().replace(/-/g, '')}`
      const thoughtSignature = typeof part[14] === 'string' && part[14] ? part[14] : undefined
      functionCalls.push({
        id,
        type: 'function',
        function: {
          name: fc[0] as string,
          arguments: JSON.stringify(fromJspbStruct(fc[1])),
        },
        ...(thoughtSignature ? { thoughtSignature } : {}),
      })
    }
  }
  const finish = typeof candidate?.[1] === 'number' ? candidate[1] : undefined
  return { thought, text, functionCalls, finish }
}

/**
 * The thought summaries so far, as the waiting panel's `ThinkingSummary`. Each
 * one is `**Title**` then a paragraph, so they split into the same titles and
 * thoughts Qwen's backend fills; text before the first title, or with none at
 * all, is a thought of its own.
 */
export function summarizeThoughts(text: string): ThinkingSummary {
  const titles: string[] = []
  const thoughts: string[] = []
  const heading = /^\*\*([^*\n]+)\*\*[ \t]*$/gm
  const marks = [...text.matchAll(heading)].map((m) => ({
    at: m.index ?? 0,
    length: m[0].length,
    title: m[1]!.trim(),
  }))
  const lead = (marks.length ? text.slice(0, marks[0]!.at) : text).trim()
  if (lead) {
    titles.push('')
    thoughts.push(lead)
  }
  marks.forEach((mark, i) => {
    const end = i + 1 < marks.length ? marks[i + 1]!.at : text.length
    titles.push(mark.title)
    thoughts.push(text.slice(mark.at + mark.length, end).trim())
  })
  // A lone untitled thought is the Anthropic shape: no titles at all.
  if (titles.length === 1 && !titles[0]) return { titles: [], thoughts }
  return { titles, thoughts }
}

const FINISH_NAMES: Record<number, string> = { 2: 'MAX_TOKENS', 3: 'SAFETY', 4: 'RECITATION' }

/** Null for a clean finish (STOP, unspecified, or none reported); otherwise what to tell the user. */
export function finishProblem(finish: number | undefined): string | null {
  if (finish === undefined || finish === 0 || finish === 1) return null
  if (finish === 2) {
    return "AI Studio cut the answer off at the model's output limit. Try again, or pick a lower thinking level in Settings."
  }
  return `AI Studio stopped the answer early (${FINISH_NAMES[finish] ?? `finish reason ${finish}`}).`
}

/** A status trailer as the error the user sees. */
export function statusProblem(status: StreamStatus): string {
  const said = status.message ? `: ${status.message}` : ''
  switch (status.code) {
    case 8:
      return `AI Studio's quota for this model is used up for now${said}. Try later, or pick another model in Settings.`
    case 16:
      return `AI Studio says this browser isn't signed in${said}. Sign in at aistudio.google.com, then try again.`
    case 7:
      return `AI Studio refused the run${said}. Make sure this Google account has opened aistudio.google.com and accepted its terms, then try again.`
    default:
      return `AI Studio returned an error (code ${status.code})${said}`
  }
}
