import { aistudioPage, type PageAnswers, type PageCall, type PageResult, type Probe } from './page'
import {
  AISTUDIO_ORIGIN,
  buildContents,
  buildGenerateContentRequest,
  buildSapisidAuth,
  contentDigestInput,
  createStreamReader,
  DEFAULT_MAKERSUITE_API_KEY,
  finishProblem,
  GENERATE_CONTENT_URL,
  LIST_ACCOUNTS_URL,
  LIST_MODELS_URL,
  normalizeAIStudioModel,
  parseErrorStatus,
  parseListAccounts,
  parseListModels,
  readMessage,
  sha256Hex,
  statusProblem,
  summarizeThoughts,
  WAA_API_KEY,
  WAA_CREATE_URL,
  WAA_REQUEST_KEY,
  type AIStudioAccount,
  type AIStudioModelInfo,
  type Turn,
} from './wire'
import type { ThinkingSummary } from '@/types/coach'
import type { LLMConfig } from '@/types/settings'
import type { ChatCompletionWithToolsResult, ToolCall, ToolDefinition } from '@/lib/tools/types'

/**
 * Direct-fetch client for AI Studio's private `MakerSuiteService` RPCs,
 * borrowing the user's logged-in Google session.
 *
 * `ListModels` and `accounts.google.com/ListAccounts` are unsigned and run
 * straight from the app page (no background tab needed). `GenerateContent`
 * requires a BotGuard token (`request[4]`) tied to the SHA-256 digest of
 * `contents`, so a quiet background `aistudio.google.com` tab hosts AI Studio's
 * BotGuard runtime and mints tokens via `Waa/Create` + `botguard.a`.
 */

const READY_MS = 45_000
/**
 * Close the background tab after 10 idle minutes. Long enough to read an answer and
 * ask again without a cold start (a page load and a fresh BotGuard VM): at 3 minutes,
 * nearly every run opened a new tab. Short enough not to keep a heavy tab all day.
 */
const IDLE_CLOSE_MS = 10 * 60_000

export interface AIStudioCallOptions {
  signal?: AbortSignal
  onThinking?: (thinking: ThinkingSummary) => void
  /** JSON Schema the answer has to match, or null for free text. */
  schema: Record<string, unknown> | null
  /** Function declarations for client-side tool calling (`aistudioResearch: 'tools'`). */
  tools?: ToolDefinition[]
  /** Silence watchdog: no bytes for this long aborts the stream. */
  idleMs: number
}

let ownTab: number | null = null
let openingTab: Promise<number> | null = null
let inFlight = 0
let closeTimer: ReturnType<typeof setTimeout> | undefined

// The idle close is a timer in this page and dies with it: a page closed or
// reloaded inside those ten minutes left the tab open for the rest of the
// session, and the next page, knowing nothing of it, opened another.
globalThis.addEventListener?.('pagehide', () => {
  if (ownTab !== null) chrome.tabs.remove(ownTab).catch(() => {})
})

const modelsCache = new Map<number, AIStudioModelInfo[]>()
const modelsInFlight = new Map<number, Promise<AIStudioModelInfo[]>>()

/**
 * Fetches the browser's actively signed-in Google accounts via
 * `accounts.google.com/ListAccounts` (Origin/Referer set by DNR rule 3).
 */
export async function listAIStudioAccounts(): Promise<AIStudioAccount[]> {
  const resp = await fetch(LIST_ACCOUNTS_URL, {
    method: 'POST',
    credentials: 'include',
    signal: AbortSignal.timeout(15_000),
    headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body: ' ',
  })
  if (!resp.ok) throw new Error(`Couldn't read signed-in Google accounts (HTTP ${resp.status}).`)
  return parseListAccounts(await resp.json())
}

/**
 * Fetches all free-tier chat LLMs from `MakerSuiteService/ListModels` for
 * `authUser` (unsigned; no background tab needed). Cached per `authUser` for
 * the app session unless `force` is true.
 */
export async function listAIStudioModels(
  authUser = 0,
  { force = false }: { force?: boolean } = {},
): Promise<AIStudioModelInfo[]> {
  if (!force) {
    const cached = modelsCache.get(authUser)
    if (cached) return cached
  }
  const existing = modelsInFlight.get(authUser)
  if (existing && !force) return existing

  const req = (async () => {
    const auth = await readGoogleAuth()
    const resp = await fetch(LIST_MODELS_URL, {
      method: 'POST',
      credentials: 'include',
      signal: AbortSignal.timeout(15_000),
      headers: {
        'content-type': 'application/json+protobuf',
        'x-user-agent': 'grpc-web-javascript/0.1',
        'x-goog-api-key': DEFAULT_MAKERSUITE_API_KEY,
        'x-goog-authuser': String(authUser),
        authorization: auth,
      },
      body: '[]',
    })
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '')
      const status = parseErrorStatus(errText)
      throw new Error(status ? statusProblem(status) : `AI Studio ListModels failed (HTTP ${resp.status}).`)
    }
    const list = parseListModels(await resp.json())
    modelsCache.set(authUser, list)
    return list
  })().finally(() => {
    modelsInFlight.delete(authUser)
  })

  modelsInFlight.set(authUser, req)
  return req
}

export async function aistudioChat(
  config: LLMConfig,
  messages: Turn[],
  options: AIStudioCallOptions,
): Promise<string> {
  const { content } = await aistudioChatWithTools(config, messages, options)
  return content
}

export async function aistudioChatWithTools(
  config: LLMConfig,
  messages: Turn[],
  options: AIStudioCallOptions,
): Promise<ChatCompletionWithToolsResult> {
  if (options.signal?.aborted) throw abortError()
  clearTimeout(closeTimer)
  inFlight++
  try {
    return await runFetch(config, messages, options)
  } finally {
    inFlight--
    if (inFlight === 0 && ownTab !== null) {
      const idle = ownTab
      closeTimer = setTimeout(() => {
        if (inFlight > 0) return
        if (ownTab === idle) ownTab = null
        chrome.tabs.remove(idle).catch(() => {})
      }, IDLE_CLOSE_MS)
    }
  }
}

async function runFetch(
  config: LLMConfig,
  messages: Turn[],
  options: AIStudioCallOptions,
): Promise<ChatCompletionWithToolsResult> {
  const model = normalizeAIStudioModel(config.aistudioModel)
  const authUser = config.aistudioAuthUser ?? 0
  const hasTools = !!options.tools?.length
  const search = !hasTools && (config.aistudioResearch ?? 'search') === 'search'
  const thinkingLevel = config.aistudioThinkingLevel
  const { systemText, contents } = buildContents(messages)
  const [digest, models] = await Promise.all([
    sha256Hex(contentDigestInput(contents)),
    listAIStudioModels(authUser).catch(() => [] as AIStudioModelInfo[]),
  ])
  const modelInfo = models.find((m) => m.id === model)
  const timezone = search ? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined

  const attempt = async (
    forceRefresh: boolean,
  ): Promise<{ retry: true } | { retry: false; result: ChatCompletionWithToolsResult }> => {
    if (options.signal?.aborted) throw abortError()

    let tabId = await ensureTab(options.signal)
    let minted: PageAnswers['mint']
    try {
      // Raced with Stop: the mint's own fetch in the tab has no deadline, and a
      // stalled one would otherwise hold the run past the click.
      minted = await raceAbort(
        page(tabId, {
          op: 'mint',
          digest,
          authUser,
          forceRefresh,
          waaUrl: WAA_CREATE_URL,
          waaApiKey: WAA_API_KEY,
          waaRequestKey: WAA_REQUEST_KEY,
          defaultApiKey: DEFAULT_MAKERSUITE_API_KEY,
        }),
        options.signal,
      )
    } catch (e) {
      if (options.signal?.aborted) throw abortError()
      // If the tab's BotGuard script rotated or the tab vanished mid-mint, drop
      // it and try once with a fresh background tab.
      if (!forceRefresh && /version mismatch|Couldn't reach|returned nothing/.test((e as Error).message)) {
        await dropTab(tabId)
        tabId = await ensureTab(options.signal)
        minted = await raceAbort(
          page(tabId, {
            op: 'mint',
            digest,
            authUser,
            forceRefresh: true,
            waaUrl: WAA_CREATE_URL,
            waaApiKey: WAA_API_KEY,
            waaRequestKey: WAA_REQUEST_KEY,
            defaultApiKey: DEFAULT_MAKERSUITE_API_KEY,
          }),
          options.signal,
        )
      } else {
        throw e
      }
    }

    if (options.signal?.aborted) throw abortError()

    const auth = await readGoogleAuth()
    const payload = buildGenerateContentRequest({
      model,
      modelInfo,
      contents,
      systemText,
      botguardToken: minted.token,
      search,
      tools: options.tools,
      schema: options.schema,
      thinkingLevel,
      timezone,
    })

    // Per-call abort controller handles the idle watchdog without clobbering the caller's signal.
    const watchdog = new AbortController()
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const arm = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        timedOut = true
        watchdog.abort()
      }, options.idleMs)
    }
    const disarm = () => clearTimeout(timer)
    const signal = options.signal ? AbortSignal.any([options.signal, watchdog.signal]) : watchdog.signal

    arm()
    let response: Response
    try {
      response = await fetch(GENERATE_CONTENT_URL, {
        method: 'POST',
        credentials: 'include',
        signal,
        headers: {
          'content-type': 'application/json+protobuf',
          'x-user-agent': 'grpc-web-javascript/0.1',
          'x-goog-api-key': minted.apiKey,
          'x-goog-authuser': String(authUser),
          authorization: auth,
        },
        body: JSON.stringify(payload),
      })
    } catch (e) {
      disarm()
      if (options.signal?.aborted) throw abortError()
      if (timedOut) {
        throw new Error(`AI Studio sent nothing for ${Math.round(options.idleMs / 1000)}s, so the run was stopped.`)
      }
      throw e
    }

    if (!response.ok) {
      disarm()
      const errText = await response.text().catch(() => '')
      const status = parseErrorStatus(errText)
      if (!forceRefresh && (response.status === 403 || status?.code === 7)) {
        return { retry: true }
      }
      if (status) throw new Error(statusProblem(status))
      throw new Error(`AI Studio returned HTTP ${response.status}${errText ? `: ${errText.slice(0, 300)}` : ''}`)
    }

    if (!response.body) {
      disarm()
      throw new Error('AI Studio returned no response body.')
    }

    const stream = createStreamReader()
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let thought = ''
    let answer = ''
    const toolCalls: ToolCall[] = []
    let finish: number | undefined

    const consume = (chunk: string) => {
      if (!chunk) return
      let grew = false
      for (const msg of stream.push(chunk)) {
        const delta = readMessage(msg)
        if (delta.thought) {
          thought += delta.thought
          grew = true
        }
        answer += delta.text
        if (delta.functionCalls.length) toolCalls.push(...delta.functionCalls)
        if (delta.finish !== undefined) finish = delta.finish
      }
      if (grew) options.onThinking?.(summarizeThoughts(thought))
    }

    try {
      while (!stream.closed) {
        arm()
        const { value, done } = await reader.read()
        if (done) break
        consume(decoder.decode(value, { stream: true }))
      }
      consume(decoder.decode())
    } catch (e) {
      if (options.signal?.aborted) throw abortError()
      if (timedOut) {
        throw new Error(`AI Studio sent nothing for ${Math.round(options.idleMs / 1000)}s, so the run was stopped.`)
      }
      throw e
    } finally {
      disarm()
      reader.cancel().catch(() => {})
    }

    if (stream.status) {
      if (!forceRefresh && stream.status.code === 7 && !answer && toolCalls.length === 0) {
        return { retry: true }
      }
      throw new Error(statusProblem(stream.status))
    }
    const problem = finishProblem(finish)
    if (problem) throw new Error(problem)
    if (!answer.trim() && toolCalls.length === 0) {
      throw new Error('AI Studio sent back an empty answer.')
    }
    // The body ended before its outer array closed, and no finish reason came: the
    // connection dropped mid-answer, and what arrived is only the start of one.
    if (!stream.closed && finish === undefined) {
      throw new Error('AI Studio stopped sending partway through the answer. Try again.')
    }
    return {
      retry: false,
      result: {
        content: answer,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      },
    }
  }

  const first = await attempt(false)
  if (!first.retry) return first.result
  const second = await attempt(true)
  if (second.retry) {
    throw new Error(statusProblem({ code: 7, message: 'The caller does not have permission' }))
  }
  return second.result
}

/** Reads Google's SAPISID cookies via `chrome.cookies` and signs the `Authorization` header. */
async function readGoogleAuth(): Promise<string> {
  const get = async (name: string) =>
    (await chrome.cookies.get({ url: AISTUDIO_ORIGIN, name }))?.value ?? null
  const [sapisid, sapisid1p, sapisid3p] = await Promise.all([
    get('SAPISID'),
    get('__Secure-1PAPISID'),
    get('__Secure-3PAPISID'),
  ])
  const auth = await buildSapisidAuth({ sapisid, sapisid1p, sapisid3p })
  if (!auth) {
    throw new Error(
      'AI Studio wants you to sign in. Open aistudio.google.com in this browser, sign in, then try again.',
    )
  }
  return auth
}

/** Ensures one live background `aistudio.google.com` tab with BotGuard loaded. */
async function ensureTab(signal?: AbortSignal): Promise<number> {
  if (ownTab !== null) {
    try {
      const tab = await chrome.tabs.get(ownTab)
      if (tab.url?.startsWith(AISTUDIO_ORIGIN)) {
        const probe = await page(ownTab, { op: 'probe' }).catch(() => null)
        if (probe?.onStudio && probe.botguardReady && probe.signedIn !== false) return ownTab
      }
    } catch {
      ownTab = null
    }
  }

  openingTab ??= openBackgroundTab().finally(() => {
    openingTab = null
  })
  return raceAbort(openingTab, signal)
}

async function openBackgroundTab(): Promise<number> {
  let tabId = ownTab
  if (tabId !== null) {
    try {
      const tab = await chrome.tabs.get(tabId)
      if (!tab.url?.startsWith(AISTUDIO_ORIGIN)) {
        await chrome.tabs.update(tabId, { url: `${AISTUDIO_ORIGIN}/prompts/new_chat` })
      }
    } catch {
      tabId = null
      ownTab = null
    }
  }
  if (tabId === null) {
    const tab = await chrome.tabs.create({ url: `${AISTUDIO_ORIGIN}/prompts/new_chat`, active: false })
    if (tab.id === undefined) throw new Error("Couldn't open an AI Studio tab.")
    tabId = tab.id
    ownTab = tabId
    await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {})
  }
  await waitReady(tabId)
  return tabId
}

async function dropTab(tabId: number): Promise<void> {
  if (ownTab === tabId) ownTab = null
  await chrome.tabs.remove(tabId).catch(() => {})
}

async function waitReady(tabId: number): Promise<Probe> {
  const end = Date.now() + READY_MS
  while (Date.now() < end) {
    const probe = await page(tabId, { op: 'probe' }).catch(() => null)
    if (probe && !probe.onStudio) {
      const tab = await chrome.tabs.get(tabId).catch(() => null)
      if (tab?.url && !tab.url.startsWith(AISTUDIO_ORIGIN) && tab.status === 'complete') {
        throw new Error(
          'AI Studio wants you to sign in. Open aistudio.google.com in this browser, sign in, then try again.',
        )
      }
    }
    if (probe?.onStudio) {
      if (probe.signedIn === false) {
        throw new Error(
          'AI Studio wants you to sign in. Open aistudio.google.com in this browser, sign in, then try again.',
        )
      }
      if (probe.botguardReady) return probe
    }
    await delay(400)
  }
  throw new Error("AI Studio's BotGuard runtime didn't finish loading. Check aistudio.google.com, then try again.")
}

/** One pass in the background tab, returning its typed answer or throwing its error. */
async function page<C extends PageCall>(tabId: number, call: C): Promise<PageAnswers[C['op']]> {
  let injected: chrome.scripting.InjectionResult<Awaited<PageResult>>[]
  try {
    injected = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: aistudioPage,
      args: [call],
    })
  } catch (e) {
    throw new Error(`Couldn't reach the AI Studio tab: ${(e as Error).message}`)
  }
  const result = injected[0]?.result
  if (!result) throw new Error('The AI Studio tab returned nothing.')
  if ('error' in result) throw new Error(result.error)
  return result as unknown as PageAnswers[C['op']]
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      },
    )
  })
}

function abortError() {
  return new DOMException('The user aborted a request.', 'AbortError')
}
