import { describe, expect, test } from 'bun:test'

import { CHAT_SCHEMA, PERSON_SCHEMA, SELF_SCHEMA, SUGGESTION_SCHEMA } from '@/coach/schemas'
import { ALL_TOOLS } from '@/lib/tools/definitions'
import {
  buildContents,
  buildGenerateContentRequest,
  buildSapisidAuth,
  contentDigestInput,
  createStreamReader,
  DEFAULT_AISTUDIO_MODEL,
  finishProblem,
  fromJspbStruct,
  normalizeAIStudioModel,
  parseErrorStatus,
  parseJspb,
  parseListAccounts,
  parseListModels,
  readMessage,
  resolveThinkingLevelWire,
  sha1Hex,
  statusProblem,
  summarizeThoughts,
  toJspbSchema,
  toJspbStruct,
  toJspbTools,
  type AIStudioModelInfo,
  type Turn,
} from './wire'

const part = (text: string, { thought = false, signature }: { thought?: boolean; signature?: string } = {}) => {
  const p: unknown[] = Array(signature ? 15 : thought ? 13 : 2).fill(null)
  p[1] = text
  if (thought) p[12] = 1
  if (signature) p[14] = signature
  return p
}
const message = (parts: unknown[][], finish?: number) => [
  [finish === undefined ? [[parts, 'model']] : [[parts, 'model'], finish]],
  null,
  [9800, 12, 9812],
]
const trailer = [null, null, null, ['1797050684197868', 87709746, 4178204144]]

const messages = [
  message([part('**Reading the thread**\n\nShe opened with a joke about [brackets], "quotes" and \\ too.\n\n', { thought: true })]),
  message([part('**Drafting**\n\nTwo options.\n\n', { thought: true })]),
  message([part('{"a": "x]["}')]),
  message([part('')]),
  message([part('', { signature: 'EtrUAwrW1AMBWNUH+/=' })], 1),
  trailer,
]
const body = JSON.stringify([messages])

/** Deterministic slices, so a failure replays. */
function slices(text: string, seed: number): string[] {
  const out: string[] = []
  let state = seed
  for (let i = 0; i < text.length; ) {
    state = (state * 1103515245 + 12345) % 2147483648
    const size = 1 + (state % 40)
    out.push(text.slice(i, i + size))
    i += size
  }
  return out
}

function fakeListModel(opts: {
  name: string
  display: string
  maxOut?: number
  caps: number[]
  cats?: number[]
  levels?: number[]
  paidFlag?: number
  paidTiers?: number[]
}): unknown[] {
  const m: unknown[] = Array(92).fill(null)
  m[0] = opts.name
  m[3] = opts.display
  m[6] = opts.maxOut ?? 65536
  m[8] = 1
  m[9] = 0.95
  m[10] = 64
  m[64] = opts.caps
  if (opts.levels) m[71] = [null, null, null, 0, null, opts.levels[0], opts.levels]
  if (opts.cats) m[74] = opts.cats
  if (opts.paidFlag !== undefined) m[77] = opts.paidFlag
  if (opts.paidTiers) m[82] = opts.paidTiers
  return m
}

describe('createStreamReader', () => {
  for (const seed of [1, 7, 42, 999]) {
    test(`a body cut at arbitrary points reads the same (seed ${seed})`, () => {
      const reader = createStreamReader()
      const got = slices(body, seed).flatMap((s) => reader.push(s))
      expect(got).toEqual(messages)
      expect(reader.closed).toBe(true)
      expect(reader.status).toBeNull()
    })
  }

  test('is not closed until the outer array is', () => {
    const reader = createStreamReader()
    reader.push(body.slice(0, -1))
    expect(reader.closed).toBe(false)
    reader.push(body.slice(-1))
    expect(reader.closed).toBe(true)
  })

  test('a failure before any message: the elided first slot, then the status', () => {
    const reader = createStreamReader()
    expect(reader.push('[,[3,"Request contains an invalid argument."]]')).toEqual([])
    expect(reader.closed).toBe(true)
    expect(reader.status).toEqual({ code: 3, message: 'Request contains an invalid argument.' })
  })

  test('a failure partway keeps what streamed before it', () => {
    const reader = createStreamReader()
    const got = reader.push(`[[${JSON.stringify(messages[0])}],[8,"Resource has been exhausted"]]`)
    expect(got).toEqual([messages[0]])
    expect(reader.status).toEqual({ code: 8, message: 'Resource has been exhausted' })
  })
})

describe('parseJspb & parseErrorStatus', () => {
  test('fills elided slots without touching strings', () => {
    expect(parseJspb('[,1]')).toEqual([null, 1])
    expect(parseJspb('[1,,2]')).toEqual([1, null, 2])
    expect(parseJspb('[3,"a,,]b",,[]]')).toEqual([3, 'a,,]b', null, []])
  })

  test('parses both wrapped and bare google.rpc.Status payloads', () => {
    expect(parseErrorStatus('[,[7,"The caller does not have permission"]]')).toEqual({
      code: 7,
      message: 'The caller does not have permission',
    })
    expect(parseErrorStatus('[16,"Unauthenticated"]')).toEqual({
      code: 16,
      message: 'Unauthenticated',
    })
    expect(parseErrorStatus('not json')).toBeNull()
  })
})

describe('parseListModels', () => {
  test('keeps free chat LLMs with exact capabilities and thinking levels, and drops paid/specialized models', () => {
    const raw = [
      [
        fakeListModel({
          name: 'models/gemini-4-neon',
          display: 'Gemini 4 Neon',
          caps: [1, 12, 18, 25, 91],
          cats: [10, 17],
          levels: [1, 2, 3, 5],
          paidFlag: 2,
          paidTiers: [1, 3],
        }),
        fakeListModel({
          name: 'models/gemini-4-hydrogen',
          display: 'Gemini 4 Hydrogen',
          caps: [1, 12, 18, 25, 91],
          cats: [10, 17],
          levels: [1, 2, 3, 5],
        }),
        fakeListModel({
          name: 'models/gemini-3.8-flash',
          display: 'Gemini 3.8 Flash',
          caps: [1, 12, 18, 25],
          cats: [10, 17],
          levels: [1, 2, 3],
        }),
        fakeListModel({
          name: 'models/gemini-3.1-flash-lite-image',
          display: 'Nano Banana 2 Lite',
          caps: [1, 25],
          cats: [17, 15, 10],
          levels: [4, 3],
        }),
        fakeListModel({
          name: 'models/gemini-transcribe-1',
          display: 'Gemini Transcribe 1',
          caps: [1],
          cats: [13, 10, 17],
        }),
        fakeListModel({
          name: 'models/gemini-robotics-er-2-preview',
          display: 'Gemini Robotics-ER 2 Preview',
          caps: [1, 12, 18, 25],
          cats: [10, 17],
          levels: [4, 1, 2, 3],
        }),
        fakeListModel({
          name: 'models/gemini-4-live',
          display: 'Gemini 4 Live',
          caps: [20],
          cats: [17],
        }),
        fakeListModel({
          name: 'models/gemma-4-31b-it',
          display: 'Gemma 4 31B IT',
          maxOut: 32768,
          caps: [1, 12, 25],
          cats: [3],
          levels: [4, 3],
        }),
      ],
    ]

    const got = parseListModels(raw)
    expect(got.map((m) => m.id)).toEqual(['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemma-4-31b-it'])
    expect(got[0]).toMatchObject({
      id: 'gemini-4-hydrogen',
      displayName: 'Gemini 4 Hydrogen',
      supportsGenConfig13: true,
      supportsGenConfig45: true,
      thinkingLevels: ['Low', 'Medium', 'High', 'Extra High'],
    })
    expect(got[1]).toMatchObject({
      id: 'gemini-3.8-flash',
      supportsGenConfig13: true,
      supportsGenConfig45: false,
      thinkingLevels: ['Low', 'Medium', 'High'],
    })
    expect(got[2]).toMatchObject({
      id: 'gemma-4-31b-it',
      maxOutputTokens: 32768,
      supportsGenConfig13: false,
      supportsGenConfig45: false,
      thinkingLevels: ['Minimal', 'High'],
    })
  })
})

describe('parseListAccounts', () => {
  test('returns only actively signed-in accounts sorted by authUser index', () => {
    const raw = [
      'gaia.l.a.r',
      [
        ['gaia.l.a', 1, 'Second', 'second@example.com', 'https://img', 0, 0, 1, null, 1, '222'],
        ['gaia.l.a', 1, 'SignedOut', 'old@example.com', 'https://img', 0, null, null, null, 0, '333'],
        ['gaia.l.a', 1, 'First', 'first@example.com', 'https://img', 1, 1, 0, null, 1, '111'],
      ],
    ]
    expect(parseListAccounts(raw)).toEqual([
      { authUser: 0, email: 'first@example.com', name: 'First' },
      { authUser: 1, email: 'second@example.com', name: 'Second' },
    ])
  })
})

describe('readMessage', () => {
  test('splits thought summaries from answer text, and reads the finish reason', () => {
    expect(readMessage(messages[0] as unknown[])).toEqual({
      thought: '**Reading the thread**\n\nShe opened with a joke about [brackets], "quotes" and \\ too.\n\n',
      text: '',
      functionCalls: [],
      finish: undefined,
    })
    expect(readMessage(messages[2] as unknown[])).toEqual({
      thought: '',
      text: '{"a": "x]["}',
      functionCalls: [],
      finish: undefined,
    })
    expect(readMessage(messages[4] as unknown[]).finish).toBe(1)
  })

  test('the event-id trailer carries nothing', () => {
    expect(readMessage(trailer as unknown[])).toEqual({
      thought: '',
      text: '',
      functionCalls: [],
      finish: undefined,
    })
  })

  test('reads function calls and preserves part[14] thoughtSignature', () => {
    const fcPart: unknown[] = Array(15).fill(null)
    fcPart[10] = ['web_search', toJspbStruct({ query: 'bouldering gym sg' }), 'call_123']
    fcPart[14] = 'Et4CSIG=='
    const fcPart2: unknown[] = Array(11).fill(null)
    fcPart2[10] = ['read_page', toJspbStruct({ url: 'https://example.com' }), 'call_456']
    const delta = readMessage(message([fcPart, fcPart2], 1))
    expect(delta.finish).toBe(1)
    expect(delta.functionCalls).toEqual([
      {
        id: 'call_123',
        type: 'function',
        function: { name: 'web_search', arguments: '{"query":"bouldering gym sg"}' },
        thoughtSignature: 'Et4CSIG==',
      },
      {
        id: 'call_456',
        type: 'function',
        function: { name: 'read_page', arguments: '{"url":"https://example.com"}' },
      },
    ])
  })
})

describe('Struct / Value & function-calling round trip', () => {
  test('round-trips nested objects, arrays, numbers, booleans, strings, and null', () => {
    const obj = {
      q: 'hello',
      n: 42,
      flag: true,
      off: false,
      empty: null,
      nested: { a: [1, 'two', { deep: true }] },
    }
    expect(fromJspbStruct(toJspbStruct(obj))).toEqual(obj)
  })

  test('encodes ALL_TOOLS into AI Studio function declarations', () => {
    const encoded = toJspbTools(ALL_TOOLS) as [null, [string, string, unknown[]][]][]
    expect(encoded).toHaveLength(1)
    const decls = encoded[0]![1]!
    expect(decls.map((d) => d[0])).toEqual(['web_search', 'read_page'])
    expect(decls[0]![2]![0]).toBe(6)
  })

  test('merges consecutive tool results into one user turn and replays thoughtSignature', () => {
    const turns: Turn[] = [
      { role: 'user', content: 'Find two spots.' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'web_search', arguments: '{"query":"spot a"}' },
            thoughtSignature: 'SIG_A',
          },
          {
            id: 'call_2',
            type: 'function',
            function: { name: 'web_search', arguments: '{"query":"spot b"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'Result A' },
      { role: 'tool', tool_call_id: 'call_2', content: 'Result B' },
    ]
    const { contents } = buildContents(turns)
    expect(contents).toHaveLength(3)
    expect(contents[1]![1]).toBe('model')
    expect(contents[1]![0]).toHaveLength(2)
    expect(contents[1]![0][0]![10]).toEqual(['web_search', toJspbStruct({ query: 'spot a' }), 'call_1'])
    expect(contents[1]![0][0]![14]).toBe('SIG_A')
    expect(contents[1]![0][1]![10]).toEqual(['web_search', toJspbStruct({ query: 'spot b' }), 'call_2'])
    expect(contents[1]![0][1]![14]).toBeUndefined()

    expect(contents[2]![1]).toBe('user')
    expect(contents[2]![0]).toHaveLength(2)
    expect(contents[2]![0][0]![11]).toEqual(['web_search', toJspbStruct({ response: 'Result A' }), 'call_1'])
    expect(contents[2]![0][1]![11]).toEqual(['web_search', toJspbStruct({ response: 'Result B' }), 'call_2'])
    // Non-text parts hash as "" in AI Studio's _.Um.
    expect(contentDigestInput(contents)).toBe('Find two spots.    ')
  })

  test('tools override Search and coexist with structured output in buildGenerateContentRequest', () => {
    const body = buildGenerateContentRequest({
      model: 'gemini-4-hydrogen',
      contents: [[[[null, 'Find a café']], 'user']],
      systemText: 'Coach.',
      botguardToken: '!tok',
      search: true,
      tools: ALL_TOOLS,
      schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      timezone: 'Asia/Singapore',
    })
    expect((body[3] as unknown[])[7]).toBe('application/json')
    expect(body[6]).toEqual(toJspbTools(ALL_TOOLS))
    expect(body[13]).toBeUndefined()
  })
})

describe('summarizeThoughts', () => {
  test('one title and paragraph per summary', () => {
    expect(summarizeThoughts('**One**\n\nfirst\n\n**Two**\n\nsecond **bold** word\n\n')).toEqual({
      titles: ['One', 'Two'],
      thoughts: ['first', 'second **bold** word'],
    })
  })

  test('a summary still arriving shows what is there', () => {
    expect(summarizeThoughts('**One**\n\nfirst\n\n**Tw')).toEqual({ titles: ['One'], thoughts: ['first\n\n**Tw'] })
  })

  test('text with no titles is one untitled thought', () => {
    expect(summarizeThoughts('just thinking')).toEqual({ titles: [], thoughts: ['just thinking'] })
    expect(summarizeThoughts('')).toEqual({ titles: [], thoughts: [] })
  })
})

describe('problems', () => {
  test('STOP and no finish reason are clean', () => {
    expect(finishProblem(1)).toBeNull()
    expect(finishProblem(0)).toBeNull()
    expect(finishProblem(undefined)).toBeNull()
    expect(finishProblem(2)).toContain('output limit')
    expect(finishProblem(3)).toContain('SAFETY')
  })

  test('the status says what to do', () => {
    expect(statusProblem({ code: 8, message: 'x' })).toContain('quota')
    expect(statusProblem({ code: 16, message: '' })).toContain('signed in')
    expect(statusProblem({ code: 13, message: 'boom' })).toBe('AI Studio returned an error (code 13): boom')
  })
})

describe('toJspbSchema', () => {
  test('encodes object, array, enum, minItems, required and propertyOrdering into JSPB slots', () => {
    const jspb = toJspbSchema({
      type: 'object',
      additionalProperties: false,
      required: ['tags', 'ok'],
      properties: {
        tags: {
          type: 'array',
          minItems: 1,
          items: { type: 'string', enum: ['a', 'b'] },
        },
        ok: { type: 'boolean' },
      },
    })
    expect(jspb[0]).toBe(6)
    expect(jspb[7]).toEqual(['tags', 'ok'])
    expect(jspb[22]).toEqual(['tags', 'ok'])
    const props = jspb[6] as [string, unknown[]][]
    expect(props[0]![0]).toBe('tags')
    expect(props[0]![1]![0]).toBe(5)
    expect(props[0]![1]![21]).toBe(1)
    expect((props[0]![1]![5] as unknown[])[0]).toBe(1)
    expect((props[0]![1]![5] as unknown[])[4]).toEqual(['a', 'b'])
    expect(props[1]).toEqual(['ok', [4]])
  })

  for (const spec of [PERSON_SCHEMA, SELF_SCHEMA, CHAT_SCHEMA, SUGGESTION_SCHEMA]) {
    test(`${spec.name} converts cleanly into JSPB Schema`, () => {
      const out = toJspbSchema(spec.schema)
      expect(out[0]).toBe(6)
      expect(Array.isArray(out[6])).toBe(true)
      expect(Array.isArray(out[22])).toBe(true)
    })
  }

  test('refuses untyped or unknown schema keywords, naming where', () => {
    expect(() => toJspbSchema({ type: 'object', properties: { a: { anyOf: [] } } })).toThrow(
      'schema.a: AI Studio needs a single "type" on every node',
    )
    expect(() => toJspbSchema({ type: 'string', const: 'x' })).toThrow('has no "const"')
  })
})

describe('buildContents & contentDigestInput', () => {
  test('separates system instructions from multi-turn contents and puts inline images ahead of text', () => {
    const turns: Turn[] = [
      { role: 'system', content: 'You coach.' },
      {
        role: 'user',
        content: 'Describe this.',
        images: [{ mediaType: 'image/jpeg', data: 'QUJD' }],
      },
      { role: 'assistant', content: '{"bad"' },
      { role: 'user', content: 'Fix the JSON.' },
    ]
    const { systemText, contents } = buildContents(turns)
    expect(systemText).toBe('You coach.')
    expect(contents).toEqual([
      [
        [
          [null, null, ['image/jpeg', 'QUJD']],
          [null, 'Describe this.'],
        ],
        'user',
      ],
      [[[null, '{"bad"']], 'model'],
      [[[null, 'Fix the JSON.']], 'user'],
    ])
    expect(contentDigestInput(contents)).toBe('QUJD Describe this. {"bad" Fix the JSON.')
  })

  test('image-only turns omit an empty text part', () => {
    const { contents } = buildContents([
      { role: 'user', content: '', images: [{ mediaType: 'image/png', data: 'YWJj' }] },
    ])
    expect(contents).toEqual([[[[null, null, ['image/png', 'YWJj']]], 'user']])
    expect(contentDigestInput(contents)).toBe('YWJj')
  })
})

describe('buildSapisidAuth', () => {
  test('builds SAPISIDHASH, SAPISID1PHASH, and SAPISID3PHASH with SHA-1', async () => {
    const origin = 'https://aistudio.google.com'
    const ts = 1700000000
    const header = await buildSapisidAuth(
      { sapisid: 'aaa', sapisid1p: 'bbb', sapisid3p: 'ccc' },
      origin,
      ts,
    )
    expect(header).toBe(
      [
        `SAPISIDHASH ${ts}_${await sha1Hex(`${ts} aaa ${origin}`)}`,
        `SAPISID1PHASH ${ts}_${await sha1Hex(`${ts} bbb ${origin}`)}`,
        `SAPISID3PHASH ${ts}_${await sha1Hex(`${ts} ccc ${origin}`)}`,
      ].join(' '),
    )
  })

  test('falls back to __Secure-3PAPISID for SAPISIDHASH when SAPISID is absent', async () => {
    const origin = 'https://aistudio.google.com'
    const ts = 1700000000
    const h = await sha1Hex(`${ts} ccc ${origin}`)
    expect(await buildSapisidAuth({ sapisid3p: 'ccc' }, origin, ts)).toBe(
      `SAPISIDHASH ${ts}_${h} SAPISID3PHASH ${ts}_${h}`,
    )
  })
})

describe('buildGenerateContentRequest', () => {
  const hydrogenInfo: AIStudioModelInfo = {
    id: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    maxOutputTokens: 65536,
    temperature: 1,
    topP: 0.95,
    topK: 64,
    supportsSearch: true,
    supportsThinking: true,
    supportsGenConfig13: true,
    supportsGenConfig45: true,
    thinkingLevels: ['Low', 'Medium', 'High', 'Extra High'],
  }

  const gemmaInfo: AIStudioModelInfo = {
    id: 'gemma-4-31b-it',
    displayName: 'Gemma 4 31B IT',
    maxOutputTokens: 32768,
    temperature: 1,
    topP: 0.95,
    topK: 64,
    supportsSearch: true,
    supportsThinking: true,
    supportsGenConfig13: false,
    supportsGenConfig45: false,
    thinkingLevels: ['Minimal', 'High'],
  }

  test('populates model, contents, safety, genConfig, token, systemInstruction, Search, and timezone', () => {
    const { systemText, contents } = buildContents([
      { role: 'system', content: 'Be direct.' },
      { role: 'user', content: 'Hi' },
    ])
    const body = buildGenerateContentRequest({
      model: 'gemini-4-hydrogen',
      modelInfo: hydrogenInfo,
      contents,
      systemText,
      botguardToken: '!tok',
      search: true,
      schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      thinkingLevel: 'Extra High',
      timezone: 'Asia/Singapore',
    })
    expect(body[0]).toBe('models/gemini-4-hydrogen')
    expect(body[1]).toEqual(contents)
    expect(body[2]).toEqual([
      [null, null, 7, 5],
      [null, null, 8, 5],
      [null, null, 9, 5],
      [null, null, 10, 5],
    ])
    const gen = body[3] as unknown[]
    expect(gen[3]).toBe(65536)
    expect(gen[7]).toBe('application/json')
    expect((gen[8] as unknown[])[0]).toBe(6)
    expect(gen[13]).toBe(1)
    expect(gen[16]).toEqual([1, null, null, 6])
    expect(gen[45]).toBe(1)
    expect(body[4]).toBe('!tok')
    expect(body[5]).toEqual([[[null, 'Be direct.']], 'user'])
    expect(body[6]).toEqual([[null, null, null, [null, [[]]]]])
    expect(body[13]).toEqual([[null, null, 'Asia/Singapore']])
  })

  test('respects per-model capabilities: omits gen[13]/gen[45] and unsupported thinking levels', () => {
    const body = buildGenerateContentRequest({
      model: 'gemma-4-31b-it',
      modelInfo: gemmaInfo,
      contents: [[[[null, 'Hi']], 'user']],
      systemText: '',
      botguardToken: '!tok',
      search: false,
      schema: null,
      thinkingLevel: 'Extra High',
      timezone: 'Asia/Singapore',
    })
    expect(body).toHaveLength(5)
    const gen = body[3] as unknown[]
    expect(gen).toHaveLength(17)
    expect(gen[13]).toBeNull()
    expect(gen[16]).toEqual([1])

    const minimal = buildGenerateContentRequest({
      model: 'gemma-4-31b-it',
      modelInfo: gemmaInfo,
      contents: [[[[null, 'Hi']], 'user']],
      systemText: '',
      botguardToken: '!tok',
      search: false,
      schema: null,
      thinkingLevel: 'Minimal',
    })
    expect((minimal[3] as unknown[])[16]).toEqual([1, null, null, 4])
  })

  test("asks for each model's own output limit, and 32768 when the model list didn't load", () => {
    const maxOut = (modelInfo?: AIStudioModelInfo) =>
      (
        buildGenerateContentRequest({
          model: modelInfo?.id ?? 'gemini-4-hydrogen',
          modelInfo,
          contents: [[[[null, 'Hi']], 'user']],
          systemText: '',
          botguardToken: '!tok',
          search: false,
          schema: null,
        })[3] as unknown[]
      )[3]
    expect(maxOut(hydrogenInfo)).toBe(65536)
    expect(maxOut(gemmaInfo)).toBe(32768)
    expect(maxOut(undefined)).toBe(32768)
  })
})

test('resolveThinkingLevelWire & normalizeAIStudioModel', () => {
  expect(resolveThinkingLevelWire('Extra High', { thinkingLevels: ['Low', 'High', 'Extra High'] })).toBe(6)
  expect(resolveThinkingLevelWire('Extra High', { thinkingLevels: ['Low', 'Medium', 'High'] })).toBeNull()
  expect(resolveThinkingLevelWire('Minimal', { thinkingLevels: ['Minimal', 'High'] })).toBe(4)
  expect(resolveThinkingLevelWire(undefined)).toBeNull()
  expect(normalizeAIStudioModel('models/gemini-3.8-flash')).toBe('gemini-3.8-flash')
  expect(normalizeAIStudioModel('')).toBe(DEFAULT_AISTUDIO_MODEL)
})
