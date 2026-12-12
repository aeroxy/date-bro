// See the note at the top of `coach/profile.test.ts` about the reference below.
/// <reference types="bun" />
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { getMind, getPhotoConfig, getSharedSettings, replaceSharedSettings, restoreMind, saveAllSettings } from './storage'
import { folderHooks } from '@/lib/sync/hooks'
import type { LLMProfile } from '@/types/settings'

const profile = (id: string, model: string): LLMProfile => ({
  id,
  name: id,
  config: { backend: 'openai', base_url: 'https://x.invalid/v1', model },
})
const signedIn = (id: string, model: string, account: number): LLMProfile => ({
  ...profile(id, model),
  config: { ...profile(id, model).config, aistudioAuthUser: account },
})

// The three keys below are the storage layout in `wiki/architecture.md`; spelling
// them out here is what makes a rename fail this test rather than a user.
let store: Record<string, unknown>
const seed = (photoProfileId?: string) => {
  store = {
    dateBroLLMProfiles: [profile('text', 'text-model'), profile('vision', 'vision-model')],
    dateBroActiveProfileId: 'text',
    dateBroSettings: { customPrompt: '', ...(photoProfileId ? { photoProfileId } : {}) },
  }
}

beforeEach(() => {
  ;(globalThis as { chrome?: unknown }).chrome = {
    storage: {
      local: {
        // A key or a list of them, and only the ones present, as Chrome answers.
        get: async (keys: string | string[]) =>
          Object.fromEntries([keys].flat().filter((k) => k in store).map((k) => [k, store[k]])),
        set: async (items: Record<string, unknown>) => void Object.assign(store, items),
      },
    },
  }
})

afterEach(() => {
  delete (globalThis as { chrome?: unknown }).chrome
})

describe('getPhotoConfig', () => {
  test('is the active profile until another is chosen', async () => {
    seed()
    expect((await getPhotoConfig()).model).toBe('text-model')
  })

  test('is the chosen profile, whichever one is active', async () => {
    seed('vision')
    expect((await getPhotoConfig()).model).toBe('vision-model')
  })

  test('falls back to the active profile when the chosen one has been deleted', async () => {
    seed('gone')
    expect((await getPhotoConfig()).model).toBe('text-model')
  })
})

describe('the settings stamp', () => {
  test('is 0 for settings nobody saved, so the seeded Default loses to any real ones', async () => {
    store = { dateBroLLMProfiles: [profile('Default', '')] }
    expect((await getSharedSettings()).updatedAt).toBe(0)
  })

  test('is 1 for settings saved before the stamp existed', async () => {
    seed()
    expect((await getSharedSettings()).updatedAt).toBe(1)
  })

  test('is the time of the last Save from then on', async () => {
    seed()
    const before = Date.now()
    await saveAllSettings({ profiles: [profile('text', 'm')], activeId: 'text', settings: { customPrompt: 'hi' } })
    const shared = await getSharedSettings()
    expect(shared.updatedAt).toBeGreaterThanOrEqual(before)
    expect(shared.customPrompt).toBe('hi')
  })

  test('goes past the stored one, even when this clock is behind the machine that stamped it', async () => {
    seed()
    const ahead = Date.now() + 60_000
    store.dateBroSettingsUpdatedAt = ahead
    await saveAllSettings({ profiles: [profile('text', 'm')], activeId: 'text', settings: { customPrompt: '' } })
    expect((await getSharedSettings()).updatedAt).toBe(ahead + 1)
  })
})

describe('saveAllSettings with the draft it was loaded from', () => {
  test('keeps what was stored meanwhile wherever the draft left it alone', async () => {
    seed()
    const base = { profiles: [profile('text', 'text-model'), profile('vision', 'vision-model')], customPrompt: '' }
    // A sync while the modal was open: vision edited and a profile added elsewhere.
    store.dateBroLLMProfiles = [profile('text', 'text-model'), profile('vision', 'v2'), profile('new', 'n')]
    store.dateBroSettings = { customPrompt: 'synced' }

    await saveAllSettings({
      profiles: [profile('text', 'edited here'), profile('vision', 'vision-model')],
      activeId: 'text',
      settings: { customPrompt: '' },
      base,
    })

    const shared = await getSharedSettings()
    expect(shared.profiles.map((p) => p.config.model)).toEqual(['edited here', 'v2', 'n'])
    expect(shared.customPrompt).toBe('synced')
  })

  test("goes onto the folder's copy when it is newer than the stored one", async () => {
    seed()
    const base = { profiles: [profile('text', 'text-model'), profile('vision', 'vision-model')], customPrompt: '' }
    // Saved in another browser, on a clock ahead of this one, and not pulled here yet.
    const ahead = Date.now() + 60_000
    folderHooks.settings = async () => ({
      updatedAt: ahead,
      profiles: [...base.profiles, profile('there', 'added there')],
      customPrompt: 'theirs',
    })
    try {
      await saveAllSettings({
        profiles: [profile('text', 'edited here'), profile('vision', 'vision-model')],
        activeId: 'text',
        settings: { customPrompt: '' },
        base,
      })
    } finally {
      folderHooks.settings = undefined
    }

    const shared = await getSharedSettings()
    expect(shared.profiles.map((p) => p.config.model)).toEqual(['edited here', 'vision-model', 'added there'])
    expect(shared.customPrompt).toBe('theirs')
    expect(shared.updatedAt).toBe(ahead + 1)
  })

  test("goes onto the folder's copy on a tie, as a sync settles one", async () => {
    seed()
    const base = { profiles: [profile('text', 'text-model'), profile('vision', 'vision-model')], customPrompt: '' }
    // Two different copies under one stamp: the stored settings read as 1, saved before stamps existed.
    folderHooks.settings = async () => ({
      updatedAt: 1,
      profiles: [...base.profiles, profile('there', 'added there')],
      customPrompt: '',
    })
    try {
      await saveAllSettings({ profiles: base.profiles, activeId: 'text', settings: { customPrompt: 'mine' }, base })
    } finally {
      folderHooks.settings = undefined
    }

    const shared = await getSharedSettings()
    expect(shared.profiles.map((p) => p.id)).toEqual(['text', 'vision', 'there'])
    expect(shared.customPrompt).toBe('mine')
  })

  test("keeps this browser's accounts on the folder's copy, and the draft's where it changed one", async () => {
    seed()
    const base = {
      profiles: [signedIn('text', 'text-model', 2), signedIn('vision', 'vision-model', 1)],
      customPrompt: '',
    }
    store.dateBroLLMProfiles = base.profiles
    // Saved in another browser and not pulled here yet. The folder carries no account.
    folderHooks.settings = async () => ({
      updatedAt: Date.now() + 60_000,
      profiles: [profile('text', 'edited there'), profile('vision', 'vision-model')],
      customPrompt: '',
    })
    try {
      await saveAllSettings({
        profiles: [base.profiles[0]!, signedIn('vision', 'vision-model', 0)],
        activeId: 'text',
        settings: { customPrompt: '' },
        base,
      })
    } finally {
      folderHooks.settings = undefined
    }

    expect(store.dateBroLLMProfiles).toEqual([
      signedIn('text', 'edited there', 2),
      signedIn('vision', 'vision-model', 0),
    ])
  })

  test('an active profile the merge dropped falls back to the first', async () => {
    seed()
    const base = { profiles: [profile('text', 'text-model'), profile('vision', 'vision-model')], customPrompt: '' }
    // `text`, the active one, deleted in another browser while the modal was open.
    store.dateBroLLMProfiles = [profile('vision', 'vision-model')]

    await saveAllSettings({ profiles: base.profiles, activeId: 'text', settings: { customPrompt: '' }, base })

    expect(store.dateBroLLMProfiles).toEqual([profile('vision', 'vision-model')])
    expect(store.dateBroActiveProfileId).toBe('vision')
  })
})

describe('replaceSharedSettings', () => {
  test("takes the copy's profiles, house rules and stamp, and keeps this browser's own choices", async () => {
    seed('vision')
    await replaceSharedSettings({ updatedAt: 42, customPrompt: 'theirs', profiles: [profile('other', 'x')] })

    expect(await getSharedSettings()).toEqual({
      updatedAt: 42,
      customPrompt: 'theirs',
      profiles: [profile('other', 'x')],
    })
    // Which profile is active and which reads photos belong to this browser.
    expect(store.dateBroActiveProfileId).toBe('text')
    expect(store.dateBroSettings).toEqual({ customPrompt: 'theirs', photoProfileId: 'vision' })
  })

  test('keeps the Google account each AI Studio profile signs in with here', async () => {
    seed()
    store.dateBroLLMProfiles = [signedIn('text', 'text-model', 2), profile('vision', 'vision-model')]
    await replaceSharedSettings({
      updatedAt: 42,
      customPrompt: '',
      profiles: [profile('text', 'edited there'), profile('new', 'x')],
    })
    expect(store.dateBroLLMProfiles).toEqual([signedIn('text', 'edited there', 2), profile('new', 'x')])
  })

  test('refuses a copy older than the one stored, which a Save made while a sync ran', async () => {
    seed()
    store.dateBroSettingsUpdatedAt = 50
    expect(await replaceSharedSettings({ updatedAt: 42, customPrompt: 'older', profiles: [] })).toBe(false)
    expect((await getSharedSettings()).customPrompt).toBe('')
    expect(await replaceSharedSettings({ updatedAt: 50, customPrompt: 'same moment', profiles: [] })).toBe(true)
  })
})

describe('restoreMind', () => {
  test('takes a newer copy whole, and refuses an older one', async () => {
    seed()
    const mind = { markdown: '## A\n\nB', updatedAt: 9, forked: ['A'] }
    expect(await restoreMind(mind)).toBe(true)
    expect(await getMind()).toEqual(mind)
    expect(await restoreMind({ markdown: 'older', updatedAt: 5, forked: [] })).toBe(false)
    expect((await getMind()).markdown).toBe(mind.markdown)
  })
})
