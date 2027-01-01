import { createCachedExecutor, executeTool, runAgentWithValidation } from '@/lib/agent'
import { completeJSON, type JsonSchemaSpec } from '@/lib/llm-client'
import { needsConsolidation } from '@/lib/research-notes'
import { getActiveConfig, getMind, getSettings, saveMind } from '@/lib/storage'
import { ALL_TOOLS, buildVerdictSchema, VERDICT_NAME } from '@/lib/tools/definitions'
import type { ToolCall, ToolDefinition } from '@/lib/tools/types'
import type { LLMConfig } from '@/types/settings'
import type {
  PersonJudgment,
  PersonProfile,
  ProfileProposal,
  SelfJudgment,
  SelfProfile,
  Suggestion,
  ThinkingSummary,
} from '@/types/coach'
import type { ChatEngine, DateRecord } from '@/types/date'

import { mindText } from './mind'
import { applyProfileUpdate, type ProfileUpdate } from './profile'
import {
  buildChatMessages,
  buildPersonMessages,
  buildSelfMessages,
  buildSuggestionMessages,
} from './prompts'
import {
  CHAT_SCHEMA,
  PERSON_SCHEMA,
  SELF_SCHEMA,
  SUGGESTION_SCHEMA,
  validateChat,
  validatePerson,
  validateSelf,
  validateSuggestion,
} from './schemas'

async function context() {
  const [config, settings, mind] = await Promise.all([
    getActiveConfig(),
    getSettings(),
    getMind(),
  ])
  const keyed = ['openai', 'anthropic', 'gemini'].includes(config.backend)
  if (keyed && (!config.base_url.trim() || !config.model.trim())) {
    throw new Error('Set a base URL and model in Settings, or switch to the Qwen or AI Studio backend.')
  }
  return { config, customPrompt: settings.customPrompt, mind: mindText(mind) }
}

/**
 * Whether — and how — the suggestion engine gets web research this call.
 * Qwen never receives our tool schemas: it's a delegated agent that already
 * researches natively, server-side (see qwen-service.ts's `auto_search`).
 * AI Studio defaults to Google Search grounding (`aistudioResearch: 'search'`),
 * and in `'tools'` mode receives `web_search` + `read_page` with `SUGGESTION_SCHEMA`
 * (no `provide_verdict` needed because AI Studio supports function calling alongside
 * structured output). The keyed backends ('openai', 'anthropic', 'gemini') get `web_search` +
 * `read_page` plus the `provide_verdict` channel unless `tools_enabled === false`.
 */
function resolveSuggestionOutput(config: LLMConfig): {
  tools: ToolDefinition[]
  verdictName?: string
  jsonSchema?: JsonSchemaSpec
} {
  if (config.backend === 'aistudio') {
    if (config.aistudioResearch === 'tools') {
      return { tools: [...ALL_TOOLS], jsonSchema: SUGGESTION_SCHEMA }
    }
    return { tools: [] }
  }
  if (config.backend === 'qwen-chat' || config.tools_enabled === false) {
    return { tools: [] }
  }
  return { tools: [...ALL_TOOLS, buildVerdictSchema(SUGGESTION_SCHEMA)], verdictName: VERDICT_NAME }
}

/**
 * The wire shape into the stored one. Two fixed slots in, an array of nought to
 * two proposals out — the slot is what says which document each aims at, so
 * there is no target here to have been named wrongly.
 *
 * `changed: false` is the usual answer for a slot and becomes nothing at all,
 * which is what keeps the field off the stored suggestion — and off the advice
 * turn — on every run that had nothing to say. An empty array is stored as
 * absent for the same reason.
 *
 * A slot aimed at a profile nobody has built yet becomes nothing too. There is
 * no document for it to amend and `applyProposalTo` won't invent one, so what
 * would be stored is a card offering something that does nothing. This is the
 * only place that is dealt with: `validateProposal` lets it through, because
 * refusing it costs a retry and then the whole run. `bases` are the two
 * profiles as the run was built from them, the same strings `validate` got.
 *
 * So does a slot that isn't an object at all (`""`, `false`, "none"), which
 * `validateProposal` also lets through. Nothing here checks for one: `.changed`
 * of a string or a boolean is `undefined`, which is what drops it.
 */
function toProposals(
  them: ProfileUpdate | undefined,
  me: ProfileUpdate | undefined,
  bases: { them: string; me: string },
): ProfileProposal[] | undefined {
  const proposals: ProfileProposal[] = []
  if (them?.changed && bases.them.trim()) proposals.push({ target: 'them', update: them })
  if (me?.changed && bases.me.trim()) proposals.push({ target: 'me', update: me })
  return proposals.length ? proposals : undefined
}

/** A human-readable line for the UI while research is in flight. */
function describeToolCall(call: ToolCall): string {
  try {
    const args = JSON.parse(call.function.arguments) as Record<string, unknown>
    if (call.function.name === 'web_search' && typeof args.query === 'string') return `Searching: ${args.query}`
    if (call.function.name === 'read_page' && typeof args.url === 'string') return `Reading: ${args.url}`
  } catch {
    /* malformed args — fall through to the generic label */
  }
  return `Running ${call.function.name}`
}

/** What both rebuild engines return: a delta for the prose, the judgment whole. */
type Rebuild<J> = J & { profile: ProfileUpdate }

/**
 * Update what's known about the date. The model returns only what changed, so
 * the stored markdown is the input as well as the output — a rebuild that finds
 * nothing new returns `changed: false` and the document survives byte-for-byte.
 *
 * `message` is whatever the user typed into the box when they hit rebuild, and
 * it is read once and never stored. That is the whole difference between it and
 * the seed field this app deleted: the seed sat above the transcript and was
 * re-sent on every rebuild forever, where this rides the volatile tail, below
 * every breakpoint, and exists only for this call. What survives is whatever the
 * profile absorbed from it — which is the point, since the profile is the thing
 * carried forward and a pasted CV is not.
 *
 * `onThinking` carries the model's reasoning summary: Qwen, AI Studio and Gemini
 * always, Anthropic when the profile opts in, OpenAI when the provider returns any.
 */
export async function rebuildPersonContext(
  record: DateRecord,
  message: string,
  signal?: AbortSignal,
  onThinking?: (thinking: ThinkingSummary) => void,
): Promise<PersonProfile> {
  const { config, customPrompt, mind } = await context()
  // One snapshot, validated against and then applied to. They have to be the
  // same string: an `edit` is checked for fitting *this* document, and checking
  // one copy while amending another would pass quotes that then silently miss.
  const base = record.themProfile?.markdown ?? ''
  const { profile, ...judgment } = await completeJSON<Rebuild<PersonJudgment>>(
    config,
    buildPersonMessages(record, message, mind, customPrompt),
    (r) => validatePerson(r, base),
    { signal, jsonSchema: PERSON_SCHEMA, onThinking, sessionId: record.id },
  )
  return {
    generatedAt: Date.now(),
    turnsAt: record.turnsUpdatedAt,
    markdown: applyProfileUpdate(base, profile),
    judgment,
  }
}

/** The same, for the read of the user in this specific connection. */
export async function rebuildSelfContext(
  record: DateRecord,
  message: string,
  signal?: AbortSignal,
  onThinking?: (thinking: ThinkingSummary) => void,
): Promise<SelfProfile> {
  const { config, customPrompt, mind } = await context()
  const base = record.meProfile?.markdown ?? ''
  const { profile, ...judgment } = await completeJSON<Rebuild<SelfJudgment>>(
    config,
    buildSelfMessages(record, message, mind, customPrompt),
    (r) => validateSelf(r, base),
    { signal, jsonSchema: SELF_SCHEMA, onThinking, sessionId: record.id },
  )
  return {
    generatedAt: Date.now(),
    turnsAt: record.turnsUpdatedAt,
    markdown: applyProfileUpdate(base, profile),
    judgment,
  }
}

/**
 * The coach amending itself, for the two engines allowed to.
 *
 * Applied to a fresh read, not to the copy the run was built from — a run takes
 * time and the user may have edited the document by hand in the meantime.
 * `mindText` resolves the seed, so an amendment lands on the full document rather
 * than on an empty one, and `saveMind` then forks only the section it actually
 * rewrote, leaving the rest still tracking releases. Base and draft come from the
 * same read, so the merge carries only the section this amendment touched: the
 * user may be sitting in the editor with the document open, and without the base
 * this would replace whatever they are part-way through typing.
 *
 * A failed write is never allowed to take the answer with it. By the time this
 * runs the reply or the suggestion is finished and paid for; losing it because
 * storage refused a write is the worse of the two outcomes by a wide margin, and
 * the amendment is the part a run can afford to drop.
 */
async function writeMindAmendment(amendment?: ProfileUpdate): Promise<void> {
  if (!amendment?.changed) return
  try {
    const current = mindText(await getMind())
    await saveMind(applyProfileUpdate(current, amendment), current)
  } catch {
    /* the coach doesn't learn from this run; the user still gets their answer */
  }
}

/**
 * One instruction to amend a profile. Not a conversation: the request carries no
 * history, and nothing here is kept but the document it changes.
 *
 * Returns rather than persists, and deliberately. The amendment and the reply
 * are one result, and a failed call should leave the stored profile exactly as
 * it was rather than half-written — so the caller applies both at once, once
 * this has resolved.
 *
 * `changed` is the headings this reply touched, for the caption the user sees
 * once. A rewrite reports none, because there is no meaningful list to give —
 * it replaced everything.
 */
export async function chatAboutProfile(
  record: DateRecord,
  engine: ChatEngine,
  message: string,
  signal?: AbortSignal,
  onThinking?: (thinking: ThinkingSummary) => void,
): Promise<{ reply: string; headline: string; markdown: string; changed: string[] }> {
  const { config, customPrompt, mind } = await context()
  const current = (engine === 'them' ? record.themProfile : record.meProfile)?.markdown ?? ''

  const { reply, headline, profile, mind: amendment } = await completeJSON<{
    reply: string
    headline?: string
    profile: ProfileUpdate
    mind?: ProfileUpdate
  }>(
    config,
    buildChatMessages(record, engine, message, mind, customPrompt),
    (r) => validateChat(r, current, mind),
    { signal, jsonSchema: CHAT_SCHEMA, onThinking, sessionId: record.id },
  )

  // Written here rather than handed back, and for the same reasons `suggestMove`
  // writes its own: the mind is no record's field, so there is no record-merge
  // for a caller to get right, and a storage failure may not take the reply with
  // it — the user asked a question and is owed the answer either way.
  //
  // This engine is the only one the user talks to, which is what earns it the
  // write. A correction they make about themselves is the one kind of finding
  // that generalises past the record it was typed in; every other engine is
  // inferring from a single transcript. See `mindInstructions`.
  await writeMindAmendment(amendment)

  return {
    reply: reply.trim(),
    // Empty means "leave it", which is the common and correct answer.
    headline: headline?.trim() ?? '',
    markdown: applyProfileUpdate(current, profile),
    changed: profile.changed ? (profile.sections ?? []).map((s) => s.heading) : [],
  }
}

/**
 * What to say or do next, given everything known so far. `onActivity` is
 * called with a human-readable line each time the coach searches or reads a
 * page, so the UI can show what it's doing while it's doing it.
 */
export async function suggestMove(
  record: DateRecord,
  message: string,
  signal?: AbortSignal,
  onActivity?: (label: string) => void,
  onThinking?: (thinking: ThinkingSummary) => void,
): Promise<Suggestion> {
  const { config, customPrompt, mind } = await context()
  const { tools, verdictName, jsonSchema } = resolveSuggestionOutput(config)
  const messages = buildSuggestionMessages(
    record,
    message,
    mind,
    customPrompt,
    tools.length > 0,
    // Derived from the same snapshot the caller re-derives it from when it
    // stores the answer, so the app applies whatever this asked for.
    needsConsolidation(record.researchNotes),
  )

  // All three amendments arrive as sibling `ProfileUpdate`s, one per document.
  // A slot each rather than a target field: the model never has to name the
  // document it means, so it cannot name it wrongly, and the two profiles stop
  // competing for one slot when a run has something to say about both.
  type Raw = Omit<Suggestion, 'id' | 'generatedAt' | 'question' | 'profiles'> & {
    mind?: ProfileUpdate
    profile_them?: ProfileUpdate
    profile_me?: ProfileUpdate
  }

  // Every document this response could amend, as this run was built from it, so
  // an `edit` is checked against the text the model was actually shown. The two
  // profiles are exactly what `profileBlock` put in the prompt. The mind write
  // below re-reads deliberately, and an edit that stops fitting in between is
  // dropped by `applyProfileUpdate` rather than landing somewhere else. Empty
  // is a profile nobody has built: nothing for an amendment to land in.
  const bases = {
    mind,
    them: record.themProfile?.markdown ?? '',
    me: record.meProfile?.markdown ?? '',
  }
  const validate = (r: object) => validateSuggestion(r, bases)
  const { mind: amendment, profile_them: proposedThem, profile_me: proposedMe, ...result } =
    tools.length > 0
      ? await runAgentWithValidation<Raw>(config, messages, {
          tools,
          executeTool: createCachedExecutor(executeTool),
          signal,
          jsonSchema,
          verdictName,
          validate,
          onToolCall: onActivity ? (call) => onActivity(describeToolCall(call)) : undefined,
          onThinking,
          sessionId: record.id,
        })
      : await completeJSON<Raw>(config, messages, validate, {
          signal,
          jsonSchema: SUGGESTION_SCHEMA,
          onThinking,
          sessionId: record.id,
        })

  // Returned, not written — still the difference between this and the mind
  // amendment below, though no longer because it waits for a click. A profile is
  // a field of the record, so its merge belongs to the caller that owns the
  // record: the app applies these in the same transaction that stores the
  // advice, keeping what an Undo would need. `lib/proposals.ts` is both halves.
  const proposals = toProposals(proposedThem, proposedMe, bases)

  // The coach amending itself. Written here rather than handed back for the
  // caller to store, unlike the profile amendments: the mind isn't a field of any
  // record, so there is no record-merge for a caller to get right.
  //
  // Applied to a fresh read, not to the copy this run was built from — a run
  // takes half a minute and the user may have edited it by hand in the meantime.
  // `mindText` resolves the seed, so an amendment lands on the full document
  // rather than on an empty one — and `saveMind` then forks only the section it
  // actually rewrote, leaving the rest still tracking releases.
  //
  // A failed write is not allowed to take the advice with it. The suggestion is
  // finished and half a minute paid for by the time this runs; losing all of it
  // because storage refused a write is the worse of the two outcomes by a wide
  // margin, and the amendment is the one this run can afford to drop.
  await writeMindAmendment(amendment)

  return {
    ...result,
    id: crypto.randomUUID(),
    generatedAt: Date.now(),
    turnsAt: record.turnsUpdatedAt,
    question: message.trim() || undefined,
    ...(proposals ? { profiles: proposals } : {}),
  }
}
