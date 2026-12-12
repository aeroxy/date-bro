// See the note at the top of `coach/profile.test.ts` about the reference below.
/// <reference types="bun" />
import { describe, expect, test } from 'bun:test'

import { EMPTY_MIND, MIND_HEADINGS, mindText, SEED_MIND, writeMindSection, type Mind } from '@/coach/mind'
import type { DateRecord } from '@/types/date'
import type { LLMProfile } from '@/types/settings'
import {
  joinMinds,
  joinSettings,
  keepAccounts,
  mergePeople,
  mergeProfiles,
  mergeSettings,
  peopleChanges,
  shareable,
  supersedes,
  type People,
  type SharedSettings,
  type Tombstone,
} from './merge'

const person = (id: string, updatedAt: number, name = id): DateRecord =>
  ({ id, name, updatedAt, turns: [] }) as unknown as DateRecord

const people = (dates: DateRecord[], deleted: [string, number][] = []): People => ({
  dates,
  deleted: deleted.map(([id, deletedAt]) => ({ id, deletedAt })),
})

/** id → updatedAt of whoever survived, so a test reads which copy won. */
const survivors = (p: People) => Object.fromEntries(p.dates.map((r) => [r.id, r.updatedAt]))
const buried = (p: People) => Object.fromEntries(p.deleted.map((t) => [t.id, t.deletedAt]))

describe('mergePeople', () => {
  test('keeps the copy saved last, whichever side has it', () => {
    const merged = mergePeople(
      people([person('a', 20), person('b', 10)]),
      people([person('a', 10), person('b', 20)]),
    )
    expect(survivors(merged)).toEqual({ a: 20, b: 20 })
  })

  test('drops nobody: a person on one side only is kept', () => {
    const merged = mergePeople(people([person('mine', 5)]), people([person('theirs', 7)]))
    expect(survivors(merged)).toEqual({ mine: 5, theirs: 7 })
    expect(merged.deleted).toEqual([])
  })

  test('a delete beats an older copy, from either side', () => {
    // Deleted there after our last save of them: they go.
    const there = mergePeople(people([person('a', 10)]), people([], [['a', 15]]))
    expect(survivors(there)).toEqual({})
    expect(buried(there)).toEqual({ a: 15 })

    // Deleted here; their copy is from before that: it doesn't bring them back.
    const here = mergePeople(people([], [['a', 15]]), people([person('a', 10)]))
    expect(survivors(here)).toEqual({})
    expect(buried(here)).toEqual({ a: 15 })
  })

  test('a newer edit beats an older delete, and the delete is dropped', () => {
    const back = mergePeople(people([], [['a', 10]]), people([person('a', 15)]))
    expect(survivors(back)).toEqual({ a: 15 })
    expect(back.deleted).toEqual([])

    const kept = mergePeople(people([person('a', 15)]), people([], [['a', 10]]))
    expect(survivors(kept)).toEqual({ a: 15 })
    expect(kept.deleted).toEqual([])
  })

  test('a delete stamped the same moment as the copy wins: it can only have come after', () => {
    const merged = mergePeople(people([person('a', 10)]), people([], [['a', 10]]))
    expect(survivors(merged)).toEqual({})
  })

  test('on a tie keeps our object, so nothing is rewritten for an equal save', () => {
    const ours = person('a', 10, 'ours')
    const merged = mergePeople(people([ours]), people([person('a', 10, 'theirs')]))
    expect(merged.dates[0]).toBe(ours)
  })

  test('two deletes of one person keep the later', () => {
    const merged = mergePeople(people([], [['a', 10]]), people([], [['a', 30]]))
    expect(buried(merged)).toEqual({ a: 30 })
  })

  test('lists people newest first, the order the rail shows them in', () => {
    const merged = mergePeople(people([person('old', 1)]), people([person('new', 9), person('mid', 5)]))
    expect(merged.dates.map((r) => r.id)).toEqual(['new', 'mid', 'old'])
  })
})

describe('supersedes', () => {
  // The folder keeps one copy per person, and must pick between two by the rule
  // `mergePeople` picks by, or a browser and the folder would disagree for ever.
  test('agrees with mergePeople for every pairing of one copy against another', () => {
    const copies: (DateRecord | Tombstone)[] = [
      person('a', 10),
      person('a', 20),
      { id: 'a', deletedAt: 10 },
      { id: 'a', deletedAt: 20 },
    ]
    const side = (c: DateRecord | Tombstone): People =>
      'deletedAt' in c ? { dates: [], deleted: [c] } : { dates: [c], deleted: [] }
    for (const next of copies) {
      for (const existing of copies) {
        if (next === existing) continue
        const merged = mergePeople(side(existing), side(next))
        const winner = merged.dates[0] ?? merged.deleted[0]
        expect([next, existing, supersedes(next, existing)]).toEqual([next, existing, winner === next])
      }
    }
  })

  test('an equal save is not rewritten', () => {
    expect(supersedes(person('a', 10), person('a', 10))).toBe(false)
  })
})

describe('peopleChanges', () => {
  test('is what one side writes to hold the merge', () => {
    const ours = people(
      [person('same', 5), person('stale', 5), person('deletedThere', 5)],
      [['backThere', 5]],
    )
    const theirs = people(
      [person('same', 5), person('stale', 9), person('onlyThere', 3), person('backThere', 8)],
      [['deletedThere', 7]],
    )
    const changes = peopleChanges(ours, mergePeople(ours, theirs))

    expect(changes.put.map((r) => [r.id, r.updatedAt])).toEqual([
      ['stale', 9],
      ['backThere', 8],
      ['onlyThere', 3],
    ])
    // With the deletion that removes them, so a store can refuse it for a copy
    // saved since.
    expect(changes.remove).toEqual([{ id: 'deletedThere', deletedAt: 7 }])
    expect(changes.bury).toEqual([{ id: 'deletedThere', deletedAt: 7 }])
    expect(changes.unbury).toEqual(['backThere'])
  })

  test('is empty when the other side has nothing newer', () => {
    const ours = people([person('a', 9)], [['b', 4]])
    const changes = peopleChanges(ours, mergePeople(ours, people([person('a', 2)], [['b', 1]])))
    expect(changes).toEqual({ put: [], remove: [], bury: [], unbury: [] })
  })
})

const profile = (id: string, model = 'm', name = id): LLMProfile => ({
  id,
  name,
  config: { backend: 'openai', base_url: 'https://x.invalid/v1', model },
})
const ids = (profiles: LLMProfile[]) => profiles.map((p) => `${p.id}:${p.config.model}`)

describe('mergeProfiles', () => {
  const base = [profile('a'), profile('b'), profile('c')]

  test("is the draft when nothing was stored while it was open", () => {
    const draft = [profile('a', 'edited'), profile('c'), profile('new')]
    expect(mergeProfiles(base, draft, base)).toEqual(draft)
  })

  test('takes what was stored elsewhere wherever the draft left a profile alone', () => {
    const draft = [profile('a', 'edited here'), profile('b'), profile('c')]
    const latest = [profile('a', 'edited there'), profile('b', 'edited there'), profile('elsewhere')]
    // a: the draft changed it, so the draft's. b: untouched here, so the stored
    // edit. c: untouched here and deleted elsewhere, so gone. The profile added
    // elsewhere comes after the draft's.
    expect(ids(mergeProfiles(base, draft, latest))).toEqual([
      'a:edited here',
      'b:edited there',
      'elsewhere:m',
    ])
  })

  test('keeps a profile deleted here deleted, and one edited here that was deleted elsewhere', () => {
    const draft = [profile('b', 'edited here'), profile('c')]
    const latest = [profile('a', 'edited there'), profile('c')]
    expect(ids(mergeProfiles(base, draft, latest))).toEqual(['b:edited here', 'c:m'])
  })
})

describe('mergeSettings', () => {
  test('house rules are the draft’s if it changed them, else the stored ones', () => {
    const base = { profiles: [], customPrompt: 'loaded' }
    expect(mergeSettings(base, { profiles: [], customPrompt: 'typed' }, { profiles: [], customPrompt: 'synced' }).customPrompt).toBe('typed')
    expect(mergeSettings(base, base, { profiles: [], customPrompt: 'synced' }).customPrompt).toBe('synced')
  })
})

const settings = (updatedAt: number, profiles: LLMProfile[], customPrompt = ''): SharedSettings => ({
  updatedAt,
  profiles,
  customPrompt,
})

describe('joinSettings', () => {
  test("keeps every profile either browser has, the one saved last first", () => {
    const joined = joinSettings(
      settings(5, [profile('openai'), profile('shared', 'old')]),
      settings(9, [profile('anthropic'), profile('shared', 'new')]),
      100,
    )
    expect(ids(joined.profiles)).toEqual(['anthropic:m', 'shared:new', 'openai:m'])
  })

  test('lists a profile both seeded under different ids once', () => {
    const seed = (id: string) => profile(id, 'qwen', 'Default')
    const joined = joinSettings(settings(5, [seed('x'), profile('mine')]), settings(9, [seed('y')]), 100)
    expect(ids(joined.profiles)).toEqual(['y:qwen', 'mine:m'])
  })

  test('stamps past both, so neither browser reads the join as older than its own', () => {
    expect(joinSettings(settings(5, []), settings(9, []), 100).updatedAt).toBe(100)
    // A clock behind the other machine's still lands after it.
    expect(joinSettings(settings(5, []), settings(900, []), 100).updatedAt).toBe(901)
  })

  test('takes the house rules saved last, unless they are empty', () => {
    expect(joinSettings(settings(5, [], 'older'), settings(9, [], 'newer'), 100).customPrompt).toBe('newer')
    expect(joinSettings(settings(5, [], 'older'), settings(9, [], ' '), 100).customPrompt).toBe('older')
  })
})

describe('the AI Studio account', () => {
  const signedIn = (id: string, account: number): LLMProfile => {
    const p = profile(id)
    return { ...p, config: { ...p.config, aistudioAuthUser: account } }
  }
  const accounts = (profiles: LLMProfile[]) => profiles.map((p) => p.config.aistudioAuthUser)

  test('stays out of what travels', () => {
    const travels = shareable(settings(5, [signedIn('a', 2), profile('b')]))
    expect(travels).toEqual(settings(5, [profile('a'), profile('b')]))
  })

  test("is this browser's on a copy from elsewhere, and the first for a profile new here", () => {
    // `a` with a slot another browser wrote, as an earlier build did.
    const there = [signedIn('a', 3), profile('b'), profile('c', 'new')]
    expect(accounts(keepAccounts(there, [signedIn('a', 1), signedIn('b', 2)]))).toEqual([1, 2, undefined])
  })
})

describe('joinMinds', () => {
  const [first, second] = MIND_HEADINGS as [string, string]
  const edited = (heading: string, body: string, updatedAt: number, from = SEED_MIND): Mind => {
    const markdown = writeMindSection(from, heading, body)
    return { markdown, updatedAt, forked: [heading] }
  }

  test("keeps both browsers' edits to different sections", () => {
    const joined = joinMinds(edited(first, 'Ours.', 5), edited(second, 'Theirs.', 9), 100)
    const text = mindText(joined)
    expect(text).toContain('Ours.')
    expect(text).toContain('Theirs.')
    expect(joined.forked.toSorted()).toEqual([first, second].toSorted())
    expect(joined.updatedAt).toBe(100)
  })

  test('takes ours where both edited the same section', () => {
    const joined = joinMinds(edited(first, 'Ours.', 5), edited(first, 'Theirs.', 9), 100)
    expect(mindText(joined)).toContain('Ours.')
    expect(mindText(joined)).not.toContain('Theirs.')
  })

  test('is the other side when ours was never edited', () => {
    const theirs = edited(second, 'Theirs.', 9)
    expect(mindText(joinMinds({ ...EMPTY_MIND, updatedAt: 1 }, theirs, 100))).toBe(mindText(theirs))
  })
})
