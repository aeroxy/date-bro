// See the note at the top of `coach/profile.test.ts` about the reference below.
/// <reference types="bun" />
import { afterEach, describe, expect, test } from 'bun:test'

import { chatCompletion, chatCompletionWithTools, wellFormed, type ChatMessage } from './llm-client'
import type { LLMConfig } from '@/types/settings'

/** A JSON escape for either half of a surrogate pair, alone on the wire. */
const LONE_ESCAPE = /\\u[dD][89a-fA-F]/

describe('wellFormed', () => {
  // Conversations imported before `clip` landed still carry an orphaned
  // surrogate in their stored log, so the repair has to happen on the way out
  // too — otherwise those chats 400 forever.
  test('drops a lone high surrogate anywhere in the body', () => {
    const body = { messages: [{ role: 'user', content: 'done its job \uD83D] and on' }] }
    const clean = wellFormed(body)
    expect(clean.messages[0]!.content).toBe('done its job ] and on')
    expect(JSON.parse(JSON.stringify(clean))).toEqual(clean)
    expect(JSON.stringify(clean)).not.toMatch(LONE_ESCAPE)
  })

  test('drops a lone low surrogate too', () => {
    expect(wellFormed('a\uDE83b')).toBe('ab')
    expect(JSON.stringify(wellFormed({ a: 'x\uDE83' }))).not.toMatch(LONE_ESCAPE)
  })

  test('leaves a whole emoji, and every non-string, untouched', () => {
    const body = { text: 'a 🚃 b', n: 4, ok: true, nil: null, list: ['🚃', 1] }
    expect(wellFormed(body)).toEqual(body)
  })

  test('leaves a non-plain object whole, so it keeps its own toJSON', () => {
    const date = new Date(0)
    expect(wellFormed({ at: date }).at).toBe(date)
  })
})

/**
 * The scrub is only worth anything if the send paths actually call it, and
 * that wiring is what silently regresses — `wellFormed` stays exported, correct
 * and tested while a deleted call site sends the orphan anyway.
 */
describe('the send paths scrub what they serialize', () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  const config = (over: Partial<LLMConfig> = {}): LLMConfig => ({
    backend: 'openai',
    base_url: 'https://example.invalid/v1',
    model: 'test-model',
    ...over,
  })

  // The real shape: a reply preview clipped mid-emoji, sitting in a user turn.
  const poisoned = [{ role: 'user' as const, content: '[re: done its job \uD83D] hey' }]

  const capture = (respond: () => Response) => {
    const sent: string[] = []
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      sent.push(String(init.body))
      return respond()
    }) as unknown as typeof fetch
    return sent
  }

  test('postJSON sends no lone surrogate', async () => {
    const sent = capture(
      () =>
        new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })),
    )
    await chatCompletion(config({ stream: false }), poisoned)
    expect(sent).toHaveLength(1)
    expect(sent[0]).not.toMatch(LONE_ESCAPE)
    expect(sent[0]).toContain('[re: done its job ] hey')
  })

  // The Qwen payload never reaches `postJSON`: it crosses to the background
  // worker by structured clone, which carries a lone surrogate through intact,
  // and is serialized there. Hence its own call site, and its own test.
  test('the Qwen bridge hands the worker no lone surrogate', async () => {
    const seen: unknown[] = []
    const chrome = { runtime: { sendMessage: async (m: unknown) => (seen.push(m), { ok: true, result: 'ok' }) } }
    ;(globalThis as { chrome?: unknown }).chrome = chrome
    try {
      await chatCompletion(config({ backend: 'qwen-chat' }), poisoned)
    } finally {
      delete (globalThis as { chrome?: unknown }).chrome
    }
    expect(JSON.stringify(seen)).not.toMatch(LONE_ESCAPE)
    expect(JSON.stringify(seen)).toContain('[re: done its job ] hey')
  })

  test('postSSE sends no lone surrogate', async () => {
    const chunk = JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })
    const sent = capture(() => new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`))
    await chatCompletion(config(), poisoned)
    expect(sent).toHaveLength(1)
    expect(sent[0]).not.toMatch(LONE_ESCAPE)
  })
})

/**
 * A picture is only worth sending if it reaches the wire in the shape each
 * provider reads, and the failure to fear is the silent one — an image dropped on
 * the way out, and a model that answers as though it had been shown nothing.
 */
describe('pictures', () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  const config = (over: Partial<LLMConfig> = {}): LLMConfig => ({
    backend: 'openai',
    base_url: 'https://example.invalid/v1',
    model: 'test-model',
    stream: false,
    ...over,
  })

  const messages: ChatMessage[] = [
    { role: 'system', content: 'You read pictures.' },
    {
      role: 'user',
      content: 'Describe this image.',
      images: [{ mediaType: 'image/jpeg', data: 'QUJD' }],
    },
  ]

  const send = async (options: Parameters<typeof chatCompletion>[2] = {}) => {
    const sent: string[] = []
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      sent.push(String(init.body))
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
      )
    }) as unknown as typeof fetch
    await chatCompletion(config(), messages, options)
    return JSON.parse(sent[0]!) as {
      messages: { role: string; content: unknown }[]
      response_format?: unknown
    }
  }

  test('the OpenAI path sends an image as a data URL part, ahead of the text', async () => {
    const body = await send()
    expect(body.messages[1]!.content).toEqual([
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } },
      { type: 'text', text: 'Describe this image.' },
    ])
  })

  test('and leaves a message with no picture as the plain string it always was', async () => {
    const body = await send()
    expect(body.messages[0]!.content).toBe('You read pictures.')
  })

  test('a picture with nothing said about it is just the picture', async () => {
    const sent: string[] = []
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      sent.push(String(init.body))
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
      )
    }) as unknown as typeof fetch
    await chatCompletion(config(), [
      { role: 'user', content: '  ', images: [{ mediaType: 'image/png', data: 'QUJD' }] },
    ])
    expect(JSON.parse(sent[0]!).messages[0].content).toEqual([
      { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
    ])
  })

  test('asks for a JSON object by default, and not when the answer is prose', async () => {
    expect((await send()).response_format).toEqual({ type: 'json_object' })
    expect((await send({ prose: true })).response_format).toBeUndefined()
  })

  test('the Qwen bridge refuses a picture rather than describe nothing', async () => {
    const seen: unknown[] = []
    ;(globalThis as { chrome?: unknown }).chrome = {
      runtime: { sendMessage: async (m: unknown) => (seen.push(m), { ok: true, result: 'ok' }) },
    }
    try {
      await expect(chatCompletion(config({ backend: 'qwen-chat' }), messages)).rejects.toThrow(
        /no way to send an image/,
      )
    } finally {
      delete (globalThis as { chrome?: unknown }).chrome
    }
    // Refused before anything crossed to the worker.
    expect(seen).toHaveLength(0)
  })
})

describe('the gemini backend', () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  const config: LLMConfig = {
    backend: 'gemini',
    base_url: 'https://example.invalid/v1beta/',
    model: 'models/aicode/some-model',
    api_key: 'k',
  }
  const ask = () => chatCompletion(config, [{ role: 'user', content: 'hi' }])

  const reply = (finishReason?: string, text = '{"a":1}') => {
    const seen: { url: string; init: RequestInit }[] = []
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, init })
      const chunk = { candidates: [{ content: { parts: [{ text }] }, finishReason }] }
      return new Response(`data: ${JSON.stringify(chunk)}\r\n\r\n`)
    }) as unknown as typeof fetch
    return seen
  }

  test('streams from the model path with the key in its header', async () => {
    const seen = reply('STOP')
    expect(await ask()).toBe('{"a":1}')
    expect(seen[0]!.url).toBe(
      'https://example.invalid/v1beta/models/aicode/some-model:streamGenerateContent?alt=sse',
    )
    expect((seen[0]!.init.headers as Record<string, string>)['x-goog-api-key']).toBe('k')
  })

  /** Replies in turn: a string is a 400 body, anything else is one SSE chunk. */
  const script = (...replies: (string | object)[]) => {
    const bodies: any[] = []
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)))
      const next = replies[bodies.length - 1]!
      return typeof next === 'string'
        ? new Response(next, { status: 400 })
        : new Response(`data: ${JSON.stringify(next)}\n\n`)
    }) as unknown as typeof fetch
    return bodies
  }
  const chunk = (finishReason: string, ...parts: object[]) => ({ candidates: [{ content: { parts }, finishReason }] })
  const withThinking = () => {
    const seen: string[][] = []
    const call = chatCompletion(config, [{ role: 'user', content: 'hi' }], {
      onThinking: (t) => seen.push(t.titles),
    })
    return { call, seen }
  }

  test('titles thought summaries, and asks again without them when a model cannot think', async () => {
    const bodies = script(
      'Thinking_config.include_thoughts is only enabled when thinking is enabled',
      chunk('STOP', { text: '**Weighing it**\nhm', thought: true }, { text: 'ok' }),
    )
    const { call, seen } = withThinking()
    expect(await call).toBe('ok')
    expect(seen).toEqual([['Weighing it']])
    expect(bodies.map((b) => b.generationConfig.thinkingConfig)).toEqual([{ includeThoughts: true }, undefined])
  })

  test('any other 400 is thrown, not retried', async () => {
    const bodies = script('API key not valid')
    await expect(withThinking().call).rejects.toThrow('API key not valid')
    expect(bodies).toHaveLength(1)
  })

  const askWithTool = () =>
    chatCompletionWithTools(config, [{ role: 'user', content: 'hi' }], {
      tools: [{ type: 'function', function: { name: 'web_search', description: 'd', parameters: {} } }],
    })

  test('asks once more after a botched tool call', async () => {
    for (const slip of ['MALFORMED_FUNCTION_CALL', 'UNEXPECTED_TOOL_CALL']) {
      const bodies = script(chunk(slip), chunk('STOP', { functionCall: { id: 'c', name: 'web_search' } }))
      const result = await askWithTool()
      expect(result.tool_calls?.map((c) => c.function.name)).toEqual(['web_search'])
      expect(bodies).toHaveLength(2)
    }
  })

  test('but only once', async () => {
    const bodies = script(chunk('MALFORMED_FUNCTION_CALL'), chunk('MALFORMED_FUNCTION_CALL'))
    await expect(askWithTool()).rejects.toThrow('stopped early (MALFORMED_FUNCTION_CALL)')
    expect(bodies).toHaveLength(2)
  })

  test('surfaces a stream error and a blocked prompt, and asks for no JSON in prose', async () => {
    script({ error: { status: 'UNAVAILABLE', message: 'overloaded' } })
    await expect(ask()).rejects.toThrow('overloaded')
    script({ promptFeedback: { blockReason: 'SAFETY' } })
    await expect(ask()).rejects.toThrow('declined this request (SAFETY)')
    const bodies = script(chunk('STOP', { text: 'a picture' }))
    await chatCompletion(config, [{ role: 'user', content: 'hi' }], { prose: true })
    expect(bodies[0].generationConfig.responseMimeType).toBeUndefined()
  })

  test('refuses half an answer', async () => {
    reply('MAX_TOKENS')
    await expect(ask()).rejects.toThrow('cut off at max_tokens')
    reply('SAFETY')
    await expect(ask()).rejects.toThrow('stopped early (SAFETY)')
    reply(undefined)
    await expect(ask()).rejects.toThrow('stopped early (no finish reason)')
  })
})
