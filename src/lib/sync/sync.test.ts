// See the note at the top of `coach/profile.test.ts` about the reference below.
/// <reference types="bun" />
import { describe, expect, test } from 'bun:test'

import { EMPTY_MIND, MIND_HEADINGS, mindText, SEED_MIND, writeMindSection, type Mind } from '@/coach/mind'
import type { DateRecord } from '@/types/date'
import type { LLMProfile } from '@/types/settings'
import type { Saved } from './hooks'
import type { SharedSettings } from './merge'
import { FOLDER_FORMAT, NewerFolderError, pushSaved, syncFolder, type Dir, type Local } from './sync'

/** A folder in memory, counting writes so a test can say nothing was rewritten. */
function folder(files: Record<string, string> = {}) {
  const store = new Map(Object.entries(files))
  let writes = 0
  const dir: Dir = {
    read: async (path) => store.get(path) ?? null,
    write: async (path, text) => {
      writes++
      store.set(path, text)
    },
    list: async (path) =>
      [...store.keys()]
        .filter((key) => key.startsWith(`${path}/`) && !key.slice(path.length + 1).includes('/'))
        .map((key) => key.slice(path.length + 1)),
  }
  return {
    dir,
    store,
    json: (path: string) => JSON.parse(store.get(path)!) as Record<string, unknown>,
    writes: () => writes,
  }
}

const person = (id: string, updatedAt: number, extra: Partial<DateRecord> = {}): DateRecord => ({
  id,
  name: id,
  createdAt: 1,
  updatedAt,
  turnsUpdatedAt: 0,
  stage: 'talking',
  meta: {},
  goal: '',
  turns: [],
  researchNotes: '',
  ...extra,
})

const profile = (id: string): LLMProfile => ({
  id,
  name: id,
  config: { backend: 'openai', base_url: 'https://x.invalid/v1', model: id },
})

/**
 * A browser, kept to the contract `Local` states: each write lands only over an
 * older copy. The real one is IndexedDB and `chrome.storage`; see `link.ts`.
 */
function browser(
  dates: DateRecord[] = [],
  settings: SharedSettings = { updatedAt: 0, profiles: [profile('seed')], customPrompt: '' },
  mind: Mind = EMPTY_MIND,
) {
  const state = {
    dates: new Map(dates.map((r) => [r.id, r])),
    deleted: new Map<string, number>(),
    settings,
    mind,
  }
  const local: Local = {
    people: async () => ({
      dates: [...state.dates.values()],
      deleted: [...state.deleted].map(([id, deletedAt]) => ({ id, deletedAt })),
    }),
    settings: async () => state.settings,
    mind: async () => state.mind,
    applyPeople: async ({ put, remove, bury, unbury }) => {
      for (const id of unbury) state.deleted.delete(id)
      for (const t of bury) state.deleted.set(t.id, Math.max(state.deleted.get(t.id) ?? 0, t.deletedAt))
      for (const r of put) {
        const here = state.dates.get(r.id)
        if (!here || here.updatedAt < r.updatedAt) state.dates.set(r.id, r)
      }
      for (const t of remove) {
        const here = state.dates.get(t.id)
        if (here && here.updatedAt <= t.deletedAt) state.dates.delete(t.id)
      }
    },
    replaceSettings: async (copy, base) => {
      if (base === undefined ? state.settings.updatedAt > copy.updatedAt : state.settings.updatedAt !== base) return false
      state.settings = copy
      return true
    },
    restoreMind: async (copy, base) => {
      if (base === undefined ? state.mind.updatedAt > copy.updatedAt : state.mind.updatedAt !== base) return false
      state.mind = copy
      return true
    },
  }
  return { state, local, names: () => [...state.dates.keys()].sort() }
}

describe('linking a folder', () => {
  test('writes everything this browser holds into an empty one', async () => {
    const f = folder()
    const a = browser([person('ava', 5)], { updatedAt: 3, profiles: [profile('openai')], customPrompt: 'be brief' })
    a.state.deleted.set('gone', 4)

    const pulled = await syncFolder(f.dir, a.local, { join: true })

    expect(pulled).toEqual({ put: [], remove: [], settings: false, mind: false })
    expect(f.json('dates/ava.json').updatedAt).toBe(5)
    expect(f.json('dates/gone.json')).toEqual({ id: 'gone', deletedAt: 4 })
    expect(f.json('settings.json')).toEqual({
      format: FOLDER_FORMAT,
      updatedAt: 3,
      profiles: [profile('openai')],
      customPrompt: 'be brief',
    })
    expect(f.json('mind.json')).toEqual({ ...EMPTY_MIND })
  })

  test('a second browser gets everyone, keeps its own, and the first gets those on its next sync', async () => {
    const f = folder()
    const a = browser([person('ava', 5), person('both', 9)])
    const b = browser([person('ben', 6), person('both', 7)])
    await syncFolder(f.dir, a.local, { join: true })

    const pulled = await syncFolder(f.dir, b.local, { join: true })
    expect(b.names()).toEqual(['ava', 'ben', 'both'])
    expect(b.state.dates.get('both')!.updatedAt).toBe(9)
    expect(pulled.put.toSorted()).toEqual(['ava', 'both'])

    await syncFolder(f.dir, a.local)
    expect(a.names()).toEqual(['ava', 'ben', 'both'])
  })

  test("joins two browsers' saved settings instead of one replacing the other", async () => {
    const f = folder()
    const a = browser([], { updatedAt: 5, profiles: [profile('openai')], customPrompt: '' })
    const b = browser([], { updatedAt: 9, profiles: [profile('anthropic')], customPrompt: 'be brief' })
    await syncFolder(f.dir, a.local, { join: true })

    const pulled = await syncFolder(f.dir, b.local, { join: true })
    expect(pulled.settings).toBe(true)
    expect(b.state.settings.profiles.map((p) => p.id)).toEqual(['anthropic', 'openai'])
    expect(b.state.settings.customPrompt).toBe('be brief')
    expect(f.json('settings.json').updatedAt).toBe(b.state.settings.updatedAt)

    // The first browser takes the join as the newer copy.
    expect((await syncFolder(f.dir, a.local)).settings).toBe(true)
    expect(a.state.settings).toEqual(b.state.settings)
  })

  test("joins two browsers' edited coaches section by section", async () => {
    const [first, second] = MIND_HEADINGS as [string, string]
    const edited = (heading: string, body: string, updatedAt: number): Mind => ({
      markdown: writeMindSection(SEED_MIND, heading, body),
      updatedAt,
      forked: [heading],
    })
    const f = folder()
    const a = browser([], undefined, edited(first, 'Learned in Chrome.', 5))
    const b = browser([], undefined, edited(second, 'Learned in Edge.', 9))
    await syncFolder(f.dir, a.local, { join: true })
    await syncFolder(f.dir, b.local, { join: true })

    const text = mindText(b.state.mind)
    expect(text).toContain('Learned in Chrome.')
    expect(text).toContain('Learned in Edge.')
  })

  test('a join the folder refused, for a copy another browser saved meanwhile, joins that copy too', async () => {
    const f = folder()
    await pushSaved(f.dir, { kind: 'settings', value: { updatedAt: 5, profiles: [profile('a')], customPrompt: '' } })
    const b = browser([], { updatedAt: 6, profiles: [profile('b')], customPrompt: '' })
    // The other browser saves again just after this one has read the folder.
    const read = f.dir.read
    let reads = 0
    f.dir.read = async (path) => {
      if (path === 'settings.json' && ++reads === 2) {
        const newer = { format: FOLDER_FORMAT, updatedAt: Date.now() + 60_000, profiles: [profile('a'), profile('a2')], customPrompt: '' }
        f.store.set(path, JSON.stringify(newer))
      }
      return read(path)
    }
    await syncFolder(f.dir, b.local, { join: true })
    const ids = (profiles: LLMProfile[]) => profiles.map((p) => p.id).sort()
    expect(ids(f.json('settings.json').profiles as LLMProfile[])).toEqual(['a', 'a2', 'b'])
    expect(ids(b.state.settings.profiles)).toEqual(['a', 'a2', 'b'])
  })

  test('a Settings Save made here while the join ran is joined too', async () => {
    const f = folder()
    await pushSaved(f.dir, { kind: 'settings', value: { updatedAt: 5, profiles: [profile('a')], customPrompt: '' } })
    const saved = browser([], { updatedAt: 6, profiles: [profile('b')], customPrompt: '' })
    const seed = browser()
    // The Save lands just before the sync's own copy does, and is newer than it.
    for (const here of [saved, seed]) {
      const replace = here.local.replaceSettings
      let calls = 0
      here.local.replaceSettings = async (copy, base) => {
        if (++calls === 1) {
          const ids = here.state.settings.updatedAt ? ['b', 'c'] : ['mine']
          here.state.settings = { updatedAt: Date.now() + 60_000, profiles: ids.map(profile), customPrompt: '' }
        }
        return replace(copy, base)
      }
    }
    const ids = (profiles: LLMProfile[]) => profiles.map((p) => p.id).sort()

    await syncFolder(f.dir, saved.local, { join: true })
    expect(ids(saved.state.settings.profiles)).toEqual(['a', 'b', 'c'])
    expect(ids(f.json('settings.json').profiles as LLMProfile[])).toEqual(['a', 'b', 'c'])

    // From a seed there is nothing to join, until the Save makes it someone's.
    const g = folder()
    await pushSaved(g.dir, { kind: 'settings', value: { updatedAt: 5, profiles: [profile('a')], customPrompt: '' } })
    await syncFolder(g.dir, seed.local, { join: true })
    expect(ids(seed.state.settings.profiles)).toEqual(['a', 'mine'])
    expect(ids(g.json('settings.json').profiles as LLMProfile[])).toEqual(['a', 'mine'])
  })

  test('a Settings Save made here after the join read this browser is joined too', async () => {
    const f = folder()
    await pushSaved(f.dir, { kind: 'settings', value: { updatedAt: 5, profiles: [profile('a')], customPrompt: '' } })
    const b = browser([], { updatedAt: 6, profiles: [profile('b')], customPrompt: '' })
    // The Save lands just after the sync read this browser, and is older than the
    // join, which is stamped when it is made.
    const settings = b.local.settings
    let reads = 0
    b.local.settings = async () => {
      const read = await settings()
      if (++reads === 1) b.state.settings = { updatedAt: 7, profiles: [profile('b'), profile('c')], customPrompt: '' }
      return read
    }
    await syncFolder(f.dir, b.local, { join: true })
    const ids = (profiles: LLMProfile[]) => profiles.map((p) => p.id).sort()
    expect(ids(b.state.settings.profiles)).toEqual(['a', 'b', 'c'])
    expect(ids(f.json('settings.json').profiles as LLMProfile[])).toEqual(['a', 'b', 'c'])
  })

  test("doesn't join outside a link: the copy saved last wins", async () => {
    const f = folder()
    const a = browser([], { updatedAt: 5, profiles: [profile('openai')], customPrompt: '' })
    const b = browser([], { updatedAt: 9, profiles: [profile('anthropic')], customPrompt: '' })
    await syncFolder(f.dir, a.local)
    await syncFolder(f.dir, b.local)
    expect(f.json('settings.json').profiles).toEqual([profile('anthropic')])
  })

  test('takes a saved copy over the seed a fresh install makes, and two seeds settle on one', async () => {
    const f = folder()
    const saved = browser([], { updatedAt: 1, profiles: [profile('mine')], customPrompt: '' })
    const fresh = browser()
    await syncFolder(f.dir, saved.local, { join: true })
    await syncFolder(f.dir, fresh.local, { join: true })
    expect(fresh.state.settings.profiles).toEqual([profile('mine')])

    // Two seeds tie at 0; the folder's wins, so they stop trading places.
    const g = folder()
    const x = browser([], { updatedAt: 0, profiles: [profile('x')], customPrompt: '' })
    const y = browser([], { updatedAt: 0, profiles: [profile('y')], customPrompt: '' })
    await syncFolder(g.dir, x.local, { join: true })
    await syncFolder(g.dir, y.local, { join: true })
    const settled = g.writes()
    await syncFolder(g.dir, x.local)
    await syncFolder(g.dir, y.local)
    expect(y.state.settings.profiles).toEqual([profile('x')])
    expect(g.writes()).toBe(settled)
  })
})

describe('keeping in step', () => {
  test('an edit pushed from one browser reaches the other on its next sync', async () => {
    const f = folder()
    const a = browser([person('ava', 5)])
    const b = browser()
    await syncFolder(f.dir, a.local, { join: true })
    await syncFolder(f.dir, b.local, { join: true })

    const edited = person('ava', 8, { goal: 'a second date' })
    a.state.dates.set('ava', edited)
    await pushSaved(f.dir, { kind: 'person', value: edited })

    const pulled = await syncFolder(f.dir, b.local)
    expect(pulled.put).toEqual(['ava'])
    expect(b.state.dates.get('ava')!.goal).toBe('a second date')
  })

  test('a delete in one browser removes the person in the other', async () => {
    const f = folder()
    const a = browser([person('ava', 5)])
    const b = browser()
    await syncFolder(f.dir, a.local, { join: true })
    await syncFolder(f.dir, b.local, { join: true })

    a.state.dates.delete('ava')
    a.state.deleted.set('ava', 9)
    await pushSaved(f.dir, { kind: 'person', value: { id: 'ava', deletedAt: 9 } })

    const pulled = await syncFolder(f.dir, b.local)
    expect(pulled.remove).toEqual([{ id: 'ava', deletedAt: 9 }])
    expect(b.names()).toEqual([])
    expect(b.state.deleted.get('ava')).toBe(9)
  })

  test('an edit made after a delete elsewhere brings the person back everywhere', async () => {
    const f = folder({ 'dates/ava.json': JSON.stringify({ id: 'ava', deletedAt: 5 }) })
    const b = browser([person('ava', 9)])
    await syncFolder(f.dir, b.local)
    expect(f.json('dates/ava.json').updatedAt).toBe(9)
  })

  test('a second sync with nothing new changes nothing and writes nothing', async () => {
    const f = folder()
    const a = browser([person('ava', 5)], { updatedAt: 2, profiles: [profile('p')], customPrompt: '' })
    await syncFolder(f.dir, a.local, { join: true })
    const written = f.writes()
    expect(await syncFolder(f.dir, a.local)).toEqual({ put: [], remove: [], settings: false, mind: false })
    expect(f.writes()).toBe(written)
  })

  test('the same settings saved later here take their stamp to the folder', async () => {
    const f = folder()
    const same = { profiles: [profile('p')], customPrompt: '' }
    await pushSaved(f.dir, { kind: 'settings', value: { updatedAt: 5, ...same } })
    // Saved again here, and the write to the folder never landed.
    const a = browser([], { updatedAt: 9, ...same })
    expect((await syncFolder(f.dir, a.local)).settings).toBe(false)
    expect(f.json('settings.json').updatedAt).toBe(9)
  })

  test('a copy older than the one in the folder is not written over it', async () => {
    const f = folder()
    await pushSaved(f.dir, { kind: 'person', value: person('ava', 9, { goal: 'newer' }) })
    await pushSaved(f.dir, { kind: 'person', value: person('ava', 5, { goal: 'older' }) })
    expect(f.json('dates/ava.json').goal).toBe('newer')

    await pushSaved(f.dir, { kind: 'person', value: { id: 'ava', deletedAt: 7 } })
    expect(f.json('dates/ava.json').goal).toBe('newer')

    await pushSaved(f.dir, { kind: 'settings', value: { updatedAt: 9, profiles: [], customPrompt: 'newer' } })
    await pushSaved(f.dir, { kind: 'settings', value: { updatedAt: 5, profiles: [], customPrompt: 'older' } })
    expect(f.json('settings.json').customPrompt).toBe('newer')

    await pushSaved(f.dir, { kind: 'mind', value: { markdown: 'newer', updatedAt: 9, forked: [] } })
    await pushSaved(f.dir, { kind: 'mind', value: { markdown: 'older', updatedAt: 5, forked: [] } })
    expect(f.json('mind.json').markdown).toBe('newer')
  })

  test("doesn't take an older copy over one this browser saved while the sync ran", async () => {
    const f = folder()
    await pushSaved(f.dir, { kind: 'person', value: person('ava', 7, { goal: 'folder' }) })
    const a = browser([person('ava', 5)])
    // The edit lands between the sync reading this browser and writing to it.
    const people = a.local.people
    a.local.people = async () => {
      const read = await people()
      a.state.dates.set('ava', person('ava', 8, { goal: 'typed meanwhile' }))
      return read
    }
    await syncFolder(f.dir, a.local)
    expect(a.state.dates.get('ava')!.goal).toBe('typed meanwhile')
  })
})

describe('the AI Studio account', () => {
  // A slot in one browser's list of signed-in Google accounts, so it stays there.
  const signedIn = (id: string, account: number): LLMProfile => ({
    ...profile(id),
    config: { ...profile(id).config, aistudioAuthUser: account },
  })

  test('never reaches the folder, from a sync or a Save', async () => {
    const f = folder()
    const a = browser([], { updatedAt: 3, profiles: [signedIn('studio', 2)], customPrompt: '' })
    await syncFolder(f.dir, a.local, { join: true })
    expect(f.json('settings.json').profiles).toEqual([profile('studio')])

    await pushSaved(f.dir, { kind: 'settings', value: { updatedAt: 9, profiles: [signedIn('studio', 1)], customPrompt: '' } })
    expect(f.json('settings.json')).toMatchObject({ updatedAt: 9, profiles: [profile('studio')] })
  })

  test('two browsers on different accounts are level, and one an earlier build wrote is ignored', async () => {
    const written = JSON.stringify({ format: FOLDER_FORMAT, updatedAt: 5, profiles: [signedIn('studio', 3)], customPrompt: '' })
    const f = folder({ 'settings.json': written })
    const b = browser([], { updatedAt: 5, profiles: [signedIn('studio', 1)], customPrompt: '' })

    expect((await syncFolder(f.dir, b.local)).settings).toBe(false)
    expect(f.store.get('settings.json')).toBe(written)
    expect(b.state.settings.profiles).toEqual([signedIn('studio', 1)])
  })
})

describe('what it reads', () => {
  test("ignores files that aren't a person named for their id", async () => {
    const f = folder({
      'dates/ava (conflicted copy).json': JSON.stringify(person('ava', 99)),
      'dates/ben.json': JSON.stringify(person('not-ben', 5)),
      'dates/cy.json': '{"id":"cy","name":"cy","updatedAt":', // half a file
      'dates/dee.json': JSON.stringify({ id: 'dee', name: 'dee', updatedAt: 5 }), // no turns
      'dates/eve.json.crswap': JSON.stringify(person('eve', 5)),
      'dates/.DS_Store': '',
    })
    const b = browser()
    await syncFolder(f.dir, b.local)
    expect(b.names()).toEqual([])
  })

  test("refuses a folder a newer build wrote, and writes nothing to it", async () => {
    const f = folder({
      'settings.json': JSON.stringify({ format: FOLDER_FORMAT + 1, somethingNew: true }),
    })
    const a = browser([person('ava', 5)])
    await expect(syncFolder(f.dir, a.local, { join: true })).rejects.toBeInstanceOf(NewerFolderError)
    // A write copied as it lands is refused too: another browser's newer build can
    // upgrade the folder between two of this one's syncs.
    const saves: Saved[] = [
      { kind: 'settings', value: { updatedAt: 9, profiles: [], customPrompt: '' } },
      { kind: 'person', value: person('ava', 9) },
      { kind: 'person', value: { id: 'ava', deletedAt: 9 } },
      { kind: 'mind', value: { markdown: 'x', updatedAt: 9, forked: [] } },
    ]
    for (const saved of saves) {
      await expect(pushSaved(f.dir, saved)).rejects.toBeInstanceOf(NewerFolderError)
    }
    expect(f.writes()).toBe(0)
  })
})
