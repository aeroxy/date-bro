import { EMPTY_MIND, forkedHeadings, legacyForked, mergeMind, mindText, type Mind } from '@/coach/mind'
import { folderHooks } from '@/lib/sync/hooks'
import { keepAccounts, mergeSettings, type SettingsDraft, type SharedSettings } from '@/lib/sync/merge'
import { DEFAULT_CONFIG, newLLMProfile, type CoachSettings, type LLMConfig, type LLMProfile } from '@/types/settings'

const KEYS = {
  llmProfiles: 'dateBroLLMProfiles',
  activeProfileId: 'dateBroActiveProfileId',
  settings: 'dateBroSettings',
  mind: 'dateBroCoachMind',
  settingsUpdatedAt: 'dateBroSettingsUpdatedAt',
} as const

const DEFAULT_SETTINGS: CoachSettings = { customPrompt: '' }

export async function getLLMProfiles(): Promise<LLMProfile[]> {
  const result = await chrome.storage.local.get(KEYS.llmProfiles)
  return result[KEYS.llmProfiles] ?? []
}

export async function saveLLMProfiles(profiles: LLMProfile[]): Promise<void> {
  await chrome.storage.local.set({ [KEYS.llmProfiles]: profiles })
}

export async function getActiveProfileId(): Promise<string | null> {
  const result = await chrome.storage.local.get(KEYS.activeProfileId)
  return result[KEYS.activeProfileId] ?? null
}

export async function setActiveProfileId(id: string | null): Promise<void> {
  await chrome.storage.local.set({ [KEYS.activeProfileId]: id })
}

type ActiveProfile = { profiles: LLMProfile[]; activeId: string }

/**
 * The profile the app is currently running on, creating a default if empty.
 *
 * Concurrent callers share one pass. On a first run two of them would each read
 * an empty list and create a *different* default profile, and the one that
 * saved second could leave `activeId` pointing at the profile the other write
 * dropped — which reads back as no profile at all. Cleared once settled, so
 * this only ever collapses calls that genuinely overlap.
 */
let inFlight: Promise<ActiveProfile> | null = null

export function ensureActiveProfile(): Promise<ActiveProfile> {
  inFlight ??= resolveActiveProfile().finally(() => {
    inFlight = null
  })
  return inFlight
}

async function resolveActiveProfile(): Promise<ActiveProfile> {
  let profiles = await getLLMProfiles()
  if (profiles.length === 0) {
    profiles = [newLLMProfile()]
    await saveLLMProfiles(profiles)
  }
  const stored = await getActiveProfileId()
  const activeId = profiles.some((p) => p.id === stored) ? stored! : profiles[0]!.id
  if (activeId !== stored) await setActiveProfileId(activeId)
  return { profiles, activeId }
}

export async function getActiveConfig(): Promise<LLMConfig> {
  const { profiles, activeId } = await ensureActiveProfile()
  return profiles.find((p) => p.id === activeId)?.config ?? { ...DEFAULT_CONFIG }
}

export async function getSettings(): Promise<CoachSettings> {
  const result = await chrome.storage.local.get(KEYS.settings)
  return { ...DEFAULT_SETTINGS, ...(result[KEYS.settings] ?? {}) }
}

/**
 * The config that reads photos: the profile chosen in Settings, else the active
 * one. Kept apart from `getActiveConfig` because the model that writes the coach's
 * answers and the model that can look at a picture are often not the same one —
 * Qwen, the zero-key default, cannot see at all.
 *
 * A chosen profile that has since been deleted falls back to the active one, the
 * same repair `ensureActiveProfile` makes for a dangling active id. Nothing here
 * refuses a Qwen profile: `chatCompletion` does that, with the message that says
 * what to do about it, and it does so for every route to it.
 */
export async function getPhotoConfig(): Promise<LLMConfig> {
  const [{ profiles, activeId }, settings] = await Promise.all([ensureActiveProfile(), getSettings()])
  const chosen = profiles.find((p) => p.id === settings.photoProfileId)
  return (chosen ?? profiles.find((p) => p.id === activeId))?.config ?? { ...DEFAULT_CONFIG }
}

/**
 * The coach itself — see `coach/mind.ts`.
 *
 * Here rather than on a `DateRecord` because it isn't about a particular person.
 * Filing it under one of them would mean choosing which record owns a coach that
 * every record shares, and losing it when that record is deleted.
 *
 * Empty `markdown` means "still tracking the shipped seed", so an installation
 * nobody has edited keeps getting knowledge-base improvements from releases.
 * `saveMind` is the fork — per section, not per document: it records which
 * headings the document being saved has diverged on, and `mindText` refreshes
 * the rest from the seed on every read.
 */
export async function getMind(): Promise<Mind> {
  const result = await chrome.storage.local.get(KEYS.mind)
  const stored = result[KEYS.mind] as Partial<Mind> | undefined
  // Field by field rather than spread over `EMPTY_MIND`: a spread copies a key
  // that is present-but-undefined straight over the default it was supposed to
  // fall back to, and every reader of this calls `.trim()` on `markdown`.
  return {
    markdown: stored?.markdown ?? EMPTY_MIND.markdown,
    updatedAt: stored?.updatedAt ?? EMPTY_MIND.updatedAt,
    // A document stored before `forked` existed was saved under the rule that
    // any write forks everything, so every section it *has* is migrated as
    // forked — reading it as "nothing forked" would refresh all of them from the
    // seed and silently discard edits made under the old rule. Only the sections
    // it has, though: see `legacyForked` for why marking the full canonical list
    // strands every section shipped after the upgrade.
    forked: stored?.forked ?? legacyForked(stored?.markdown ?? ''),
  }
}

/**
 * Writes are queued rather than issued as they arrive.
 *
 * `chrome.storage.local` has no compare-and-set, so this is a read-modify-write
 * across two await points, and two of them interleaved lose one. One writer is a
 * user hitting Save and the other is a 30-second model run finishing — the
 * overlap is narrow but it is exactly when both have something to say. A promise
 * chain is enough because both writers live in the app page; there is no second
 * context writing this key.
 *
 * `.catch` on the tail, not on the returned promise: a failed save must still
 * reject for its own caller, while leaving the queue usable for the next one.
 */
let mindWrites: Promise<unknown> = Promise.resolve()

/**
 * `base` is the document as the caller loaded it. Pass it and a concurrent
 * amendment survives — see `mergeMind`. Omitting it keeps the old behaviour of
 * replacing the document outright, which is right only when the caller knows
 * nothing can have changed under it.
 *
 * With a folder linked, "concurrent" takes in another browser: the folder's coach
 * is what this merges onto when it is newer than this one's. The stamp goes past
 * the copy merged onto, so a clock behind another machine's can't make a new save
 * read as the older one.
 */
export async function saveMind(markdown: string, base?: string): Promise<Mind> {
  const write = mindWrites.then(async () => {
    const [stored, there] = await Promise.all([getMind(), folderHooks.mind?.().catch(() => null)])
    // The folder's on a tie, as a sync settles one.
    const latest = there && there.updatedAt >= stored.updatedAt ? there : stored
    const merged = base === undefined ? markdown : mergeMind(base, markdown, mindText(latest))
    const mind: Mind = {
      markdown: merged,
      updatedAt: Math.max(Date.now(), latest.updatedAt + 1),
      forked: forkedHeadings(merged),
    }
    await chrome.storage.local.set({ [KEYS.mind]: mind })
    folderHooks.saved?.({ kind: 'mind', value: mind })
    return mind
  })
  mindWrites = write.catch(() => {})
  return write
}

/**
 * The folder's coach in place of this one, exactly as it was stored there: its
 * stamp and its forks, so the two read as the same save. Through `saveMind`'s
 * queue, so a run's amendment landing at the same moment goes before it or after
 * it, never through it, and only over an older copy, so an amendment that went
 * first stays. Says whether it wrote.
 *
 * With `base`, only over the copy stamped that: a join built from it, which a save
 * landing meanwhile has to send round again whatever the two stamps say.
 */
export function restoreMind(mind: Mind, base?: number): Promise<boolean> {
  const write = mindWrites.then(async () => {
    const stamp = (await getMind()).updatedAt
    if (base === undefined ? stamp > mind.updatedAt : stamp !== base) return false
    await chrome.storage.local.set({ [KEYS.mind]: mind })
    return true
  })
  mindWrites = write.catch(() => {})
  return write
}

/**
 * Queued for the reason `saveMind` is: a Save and a sync both read the settings
 * before they write them, and two of those interleaved lose one.
 */
let settingsWrites: Promise<unknown> = Promise.resolve()

function queueSettings<T>(work: () => Promise<T>): Promise<T> {
  const write = settingsWrites.then(work)
  settingsWrites = write.catch(() => {})
  return write
}

/**
 * Everything the settings modal owns, in one `set`.
 *
 * Three separate writes could half-land — profiles stored but the active id
 * not, leaving the app pointed at a profile that no longer exists, or the other
 * way round. One `set` writes all three keys or none of them.
 *
 * And the stamp with them, which is what orders this copy of the settings
 * against another browser's — see `SharedSettings`. Only here: the "Default" that
 * `ensureActiveProfile` seeds is nobody's choice, so it must not outrank one.
 *
 * `base` is what the draft was loaded from. Pass it and whatever was stored while
 * the modal was open (a sync from another browser, another tab's Save) survives
 * wherever the draft left it alone — see `mergeSettings`. With a folder linked,
 * the folder's copy is what the draft goes onto when it is newer, as `saveMind`
 * does with the coach: a profile saved in another browser and not pulled here
 * yet would otherwise be dropped by this Save.
 */
export function saveAllSettings(bundle: {
  profiles: LLMProfile[]
  activeId: string | null
  settings: CoachSettings
  base?: SettingsDraft
}): Promise<void> {
  return queueSettings(async () => {
    const [stored, there] = await Promise.all([getSharedSettings(), folderHooks.settings?.().catch(() => null)])
    // The folder's on a tie, as a sync settles one, with this browser's accounts on it.
    const latest =
      there && there.updatedAt >= stored.updatedAt
        ? { ...there, profiles: keepAccounts(there.profiles, stored.profiles) }
        : stored
    const drafted = { profiles: bundle.profiles, customPrompt: bundle.settings.customPrompt }
    const { profiles, customPrompt } = bundle.base ? mergeSettings(bundle.base, drafted, latest) : drafted
    const updatedAt = Math.max(Date.now(), latest.updatedAt + 1)
    // The merge can drop the active profile (deleted elsewhere, left alone here):
    // the first one then, the repair `ensureActiveProfile` makes on a read.
    const activeId = profiles.some((p) => p.id === bundle.activeId) ? bundle.activeId : (profiles[0]?.id ?? null)
    await chrome.storage.local.set({
      [KEYS.llmProfiles]: profiles,
      [KEYS.activeProfileId]: activeId,
      [KEYS.settings]: { ...bundle.settings, customPrompt },
      [KEYS.settingsUpdatedAt]: updatedAt,
    })
    folderHooks.saved?.({ kind: 'settings', value: { updatedAt, profiles, customPrompt } })
  })
}

/**
 * The half of the settings that travels between browsers — see `SharedSettings`.
 *
 * The stamp is derived for settings saved before it existed rather than written
 * once by a migration: `dateBroSettings` is only ever written by a Save, so its
 * presence alone says somebody chose these.
 */
export async function getSharedSettings(): Promise<SharedSettings> {
  const stored = await chrome.storage.local.get([KEYS.llmProfiles, KEYS.settings, KEYS.settingsUpdatedAt])
  const settings = stored[KEYS.settings] as CoachSettings | undefined
  return {
    updatedAt: (stored[KEYS.settingsUpdatedAt] as number | undefined) ?? (settings ? 1 : 0),
    profiles: (stored[KEYS.llmProfiles] as LLMProfile[] | undefined) ?? [],
    customPrompt: settings?.customPrompt ?? DEFAULT_SETTINGS.customPrompt,
  }
}

/**
 * The folder's shared settings in place of these, keeping its stamp so the two
 * read as the same save afterwards, and only over older ones, so a Save that
 * landed first stays. Says whether it wrote. With `base`, only over the copy
 * stamped that, as `restoreMind`.
 *
 * What stays is this browser's own: which profile is active, which reads photos,
 * and the Google account each AI Studio profile signs in with (see `shareable`).
 * A profile the copy doesn't have, active or reading photos, falls back the way it
 * does after a delete — `ensureActiveProfile`, `getPhotoConfig`.
 */
export function replaceSharedSettings(shared: SharedSettings, base?: number): Promise<boolean> {
  return queueSettings(async () => {
    const [current, settings] = await Promise.all([getSharedSettings(), getSettings()])
    if (base === undefined ? current.updatedAt > shared.updatedAt : current.updatedAt !== base) return false
    await chrome.storage.local.set({
      [KEYS.llmProfiles]: keepAccounts(shared.profiles, current.profiles),
      [KEYS.settings]: { ...settings, customPrompt: shared.customPrompt },
      [KEYS.settingsUpdatedAt]: shared.updatedAt,
    })
    return true
  })
}
