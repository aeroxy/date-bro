// See the note at the top of `coach/profile.test.ts` about the reference below.
/// <reference types="bun" />
import { describe, expect, test } from 'bun:test'

import {
  applyGeminiChunk,
  buildGeminiBody,
  newGeminiStreamState,
  toGeminiContents,
} from './gemini-generate'
import type { ChatMessage } from './llm-client'
import type { ToolCall } from './tools/types'
import type { LLMConfig } from '@/types/settings'

const config: LLMConfig = { backend: 'gemini', base_url: 'https://example.invalid/v1beta', model: 'm' }

const call = (id: string, name: string, thoughtSignature?: string): ToolCall => ({
  id,
  type: 'function',
  function: { name, arguments: '{"q":"x"}' },
  ...(thoughtSignature ? { thoughtSignature } : {}),
})

describe('toGeminiContents', () => {
  test('hoists system, names tool results, and merges a parallel round into one turn', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'rules' },
      { role: 'user', content: 'hi', images: [{ mediaType: 'image/png', data: 'AA==' }] },
      { role: 'assistant', content: '', tool_calls: [call('a', 'web_search', 'sig'), call('b', 'read_page')] },
      { role: 'tool', tool_call_id: 'a', content: 'found' },
      { role: 'tool', tool_call_id: 'b', content: '' },
    ]
    const { system, contents } = toGeminiContents(messages)
    expect(system).toBe('rules')
    expect(contents).toEqual([
      { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'AA==' } }, { text: 'hi' }] },
      {
        role: 'model',
        parts: [
          { functionCall: { id: 'a', name: 'web_search', args: { q: 'x' } }, thoughtSignature: 'sig' },
          { functionCall: { id: 'b', name: 'read_page', args: { q: 'x' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { id: 'a', name: 'web_search', response: { result: 'found' } } },
          { functionResponse: { id: 'b', name: 'read_page', response: { result: '(no output)' } } },
        ],
      },
    ])
  })

  // The agent loop keeps only the verdict call of a parallel round.
  test('stands in for the signature when the first call of a turn has none', () => {
    const { contents } = toGeminiContents([
      { role: 'assistant', content: '', tool_calls: [call('b', 'provide_verdict')] },
    ])
    expect(contents[0]!.parts[0]!.thoughtSignature).toBe('skip_thought_signature_validator')
  })

  test('leaves out an empty call id', () => {
    const { contents } = toGeminiContents([
      { role: 'assistant', content: '', tool_calls: [call('', 'web_search', 'sig')] },
      { role: 'tool', content: 'found' },
    ])
    expect(contents[0]!.parts[0]!.functionCall).toEqual({ name: 'web_search', args: { q: 'x' } })
    expect(contents[1]!.parts[0]!.functionResponse).toEqual({ name: 'web_search', response: { result: 'found' } })
  })
})

describe('buildGeminiBody', () => {
  const messages: ChatMessage[] = [{ role: 'user', content: 'hi' }]

  test('a schema implies a JSON reply', () => {
    const body = buildGeminiBody(config, messages, {
      max_tokens: 10,
      jsonSchema: { name: 's', schema: { type: 'object' } },
    })
    expect(body.generationConfig).toEqual({
      maxOutputTokens: 10,
      responseMimeType: 'application/json',
      responseJsonSchema: { type: 'object' },
    })
  })

  test('the extra body merges into generationConfig but cannot replace the turns', () => {
    const body = buildGeminiBody(
      {
        ...config,
        extra_body: '{"contents": [], "generationConfig": {"thinkingConfig": {"thinkingLevel": "xhigh"}}}',
      },
      messages,
      { max_tokens: 10, thoughts: true },
    )
    expect(body.contents).toHaveLength(1)
    expect(body.generationConfig).toEqual({
      maxOutputTokens: 10,
      thinkingConfig: { includeThoughts: true, thinkingLevel: 'xhigh' },
    })
  })
})

describe('applyGeminiChunk', () => {
  test('keeps thoughts out of the answer and the signature on its call', () => {
    const state = newGeminiStreamState()
    const parts = (...p: object[]) => ({ candidates: [{ content: { parts: p } }] })
    expect(applyGeminiChunk(state, parts({ text: 'hmm', thought: true }))).toBe(true)
    expect(applyGeminiChunk(state, parts({ text: '{"a":' }))).toBe(false)
    applyGeminiChunk(state, parts({ text: '1}' }))
    applyGeminiChunk(
      state,
      parts({ functionCall: { id: 'c1', name: 'web_search', args: { q: 'x' } }, thoughtSignature: 'sig' }),
    )
    applyGeminiChunk(state, { candidates: [{ finishReason: 'STOP' }] })
    expect(state).toEqual({
      content: '{"a":1}',
      thinking: 'hmm',
      tool_calls: [call('c1', 'web_search', 'sig')],
      finishReason: 'STOP',
    })
  })
})

describe('tool requests and odd replies', () => {
  const tool = { type: 'function' as const, function: { name: 'web_search', description: 'd', parameters: { type: 'object' } } }

  test('declares tools with their schema, and no JSON mode beside them', () => {
    const body = buildGeminiBody(config, [{ role: 'user', content: 'hi' }], {
      max_tokens: 10,
      tools: [tool],
      tool_choice: 'required',
    })
    expect(body.tools).toEqual([
      { functionDeclarations: [{ name: 'web_search', description: 'd', parametersJsonSchema: { type: 'object' } }] },
    ])
    expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: 'ANY' } })
    expect(body.generationConfig).toEqual({ maxOutputTokens: 10 })
  })

  test('an unspecified reason never overwrites a real one', () => {
    const state = newGeminiStreamState()
    applyGeminiChunk(state, { candidates: [{ finishReason: 'STOP' }] })
    applyGeminiChunk(state, {
      candidates: [{ finishReason: 'FINISH_REASON_UNSPECIFIED' }],
      promptFeedback: { blockReason: 'BLOCK_REASON_UNSPECIFIED' },
    })
    expect(state.finishReason).toBe('STOP')
    expect(state.blockReason).toBeUndefined()
  })

  // Parallel calls with no id of their own must not share one, and ours stay here.
  test('a made-up call id matches the result but is not sent back', () => {
    const state = newGeminiStreamState()
    applyGeminiChunk(state, {
      candidates: [{ content: { parts: [{ functionCall: { id: '', name: 'a' } }, { functionCall: { id: '', name: 'b' } }] } }],
    })
    const [first, second] = state.tool_calls
    expect(first!.id).not.toBe(second!.id)
    const { contents } = toGeminiContents([
      { role: 'assistant', content: '', tool_calls: state.tool_calls },
      { role: 'tool', tool_call_id: first!.id, content: '1' },
      { role: 'tool', tool_call_id: second!.id, content: '2' },
    ])
    expect(contents[0]!.parts[0]!.functionCall).toEqual({ name: 'a', args: {} })
    expect(contents[1]!.parts).toEqual([
      { functionResponse: { name: 'a', response: { result: '1' } } },
      { functionResponse: { name: 'b', response: { result: '2' } } },
    ])
  })
})
