import { EMPTY_MIND, forkedHeadings, mergeMind, mindText, type Mind } from '@/coach/mind'
import type { DateRecord } from '@/types/date'
import type { LLMProfile } from '@/types/settings'

/**
 * The model profiles and the house rules: the half of the settings that is the
 * user's rather than this browser's. One unit because one Save writes both.
 *
 * Which profile is active and which one reads photos stay behind in each browser:
 * the Qwen and AI Studio backends run on that browser's own logins, so the right
 * choice differs from one browser to the next. So does the Google account each AI
 * Studio profile signs in with — see `shareable`.
 *
 * `updatedAt` is what orders two copies, and it has two values below any real
 * time: 0 for settings nobody saved here (the "Default" profile a fresh install
 * seeds on its own), 1 for settings saved before this stamp existed. So anything a
 * person saved outranks the seed, and anything saved since outranks both.
 */
export interface SharedSettings {
  updatedAt: number
  profiles: LLMProfile[]
  customPrompt: string
}

/**
 * The settings as they travel: without the Google account each AI Studio profile
 * signs in with. That is a slot in this browser's list of signed-in accounts, so
 * the same number names another account in another browser, or none.
 */
export const shareable = (settings: SharedSettings): SharedSettings => ({
  ...settings,
  profiles: settings.profiles.map((p) => withAccount(p, undefined)),
})

/**
 * Profiles from elsewhere with this browser's accounts on them, by profile id. One
 * this browser hasn't had gets none, which is the first account.
 */
export function keepAccounts(profiles: LLMProfile[], here: LLMProfile[]): LLMProfile[] {
  const accounts = new Map(here.map((p) => [p.id, p.config.aistudioAuthUser]))
  return profiles.map((p) => withAccount(p, accounts.get(p.id)))
}

function withAccount(p: LLMProfile, account: number | undefined): LLMProfile {
  if (p.config.aistudioAuthUser === account) return p
  const config = { ...p.config }
  delete config.aistudioAuthUser
  return { ...p, config: account === undefined ? config : { ...config, aistudioAuthUser: account } }
}

/**
 * A person who was deleted, and when. Kept so that a copy from before the delete,
 * merged in later, can't bring them back.
 */
export interface Tombstone {
  id: string
  deletedAt: number
}

export const isTombstone = (copy: DateRecord | Tombstone): copy is Tombstone => 'deletedAt' in copy

export interface People {
  dates: DateRecord[]
  deleted: Tombstone[]
}

/**
 * Two sides' people as one set, nobody dropped: per person, the copy saved last,
 * unless the other side deleted them at or after that save.
 *
 * Whole records, not turns or fields. A person changed on both sides since they
 * last matched keeps only the later change, which is why a linked browser reads
 * the folder's copy before it writes one (see `update` in `useDates`).
 *
 * Ties go to `ours`: the same `updatedAt` on both sides is the same save.
 */
export function mergePeople(ours: People, theirs: People): People {
  const records = new Map(theirs.dates.map((r) => [r.id, r]))
  for (const r of ours.dates) {
    const other = records.get(r.id)
    if (!other || r.updatedAt >= other.updatedAt) records.set(r.id, r)
  }
  const deletions = new Map(theirs.deleted.map((t) => [t.id, t]))
  for (const t of ours.deleted) {
    const other = deletions.get(t.id)
    if (!other || t.deletedAt >= other.deletedAt) deletions.set(t.id, t)
  }

  const dates: DateRecord[] = []
  const deleted: Tombstone[] = []
  for (const id of new Set([...records.keys(), ...deletions.keys()])) {
    const record = records.get(id)
    const tombstone = deletions.get(id)
    // A delete is never older than the copy it deleted: it is stamped after that
    // copy's last save. So the same time on both means the delete came last.
    if (tombstone && (!record || tombstone.deletedAt >= record.updatedAt)) deleted.push(tombstone)
    else if (record) dates.push(record)
  }
  // Newest first, the order the rail lists them in, so a merge reads the same
  // whichever side's records it started from.
  dates.sort((a, b) => b.updatedAt - a.updatedAt)
  return { dates, deleted }
}

/**
 * `mergePeople`'s rule for one person, where a store holds one copy of each: the
 * folder, which keeps a person or their deletion in the same file.
 */
export function supersedes(next: DateRecord | Tombstone, existing: DateRecord | Tombstone): boolean {
  const stamp = (copy: DateRecord | Tombstone) => (isTombstone(copy) ? copy.deletedAt : copy.updatedAt)
  if (stamp(next) !== stamp(existing)) return stamp(next) > stamp(existing)
  return isTombstone(next) && !isTombstone(existing)
}

/**
 * What `from` has to write to hold `to`, where `to` is a merge `from` took part
 * in. Compared by `updatedAt` rather than by content: a merge hands back one side's
 * object or the other's, so an equal stamp is the same save.
 *
 * `remove` carries the deletion that removes each person, so a store can refuse
 * it when its own copy turns out to be newer by the time the change is written.
 */
export interface PeopleChanges {
  put: DateRecord[]
  remove: Tombstone[]
  bury: Tombstone[]
  unbury: string[]
}

export function peopleChanges(from: People, to: People): PeopleChanges {
  const have = new Map(from.dates.map((r) => [r.id, r.updatedAt]))
  const buried = new Map(from.deleted.map((t) => [t.id, t.deletedAt]))
  const stillBuried = new Set(to.deleted.map((t) => t.id))
  return {
    put: to.dates.filter((r) => have.get(r.id) !== r.updatedAt),
    // `to` holds everyone `from` does, as a record or as a deletion, so a record
    // `from` has and `to` doesn't is one of these.
    remove: to.deleted.filter((t) => have.has(t.id)),
    bury: to.deleted.filter((t) => buried.get(t.id) !== t.deletedAt),
    unbury: from.deleted.filter((t) => !stillBuried.has(t.id)).map((t) => t.id),
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

export type SettingsDraft = Pick<SharedSettings, 'profiles' | 'customPrompt'>

/**
 * A Settings draft's profiles, saved over whatever was stored while it was open: a
 * sync from another browser, another tab of this one. `base` is what the draft was
 * loaded from.
 *
 * One the draft added or changed is the draft's; one it left alone is the stored
 * one, so an edit or a delete made elsewhere stands; one it deleted stays deleted.
 * A profile added elsewhere is kept, after the draft's.
 */
export function mergeProfiles(base: LLMProfile[], draft: LLMProfile[], latest: LLMProfile[]): LLMProfile[] {
  const before = new Map(base.map((p) => [p.id, p]))
  const stored = new Map(latest.map((p) => [p.id, p]))
  const drafted = new Set(draft.map((p) => p.id))
  const kept = draft.flatMap((p) => {
    const was = before.get(p.id)
    if (!was || !same(p, was)) return [p]
    const now = stored.get(p.id)
    return now ? [now] : []
  })
  return [...kept, ...latest.filter((p) => !drafted.has(p.id) && !before.has(p.id))]
}

/** The whole draft by `mergeProfiles`, and the house rules by its rule: the draft's if it changed them. */
export function mergeSettings(base: SettingsDraft, draft: SettingsDraft, latest: SettingsDraft): SettingsDraft {
  return {
    profiles: mergeProfiles(base.profiles, draft.profiles, latest.profiles),
    customPrompt: draft.customPrompt === base.customPrompt ? latest.customPrompt : draft.customPrompt,
  }
}

/**
 * Two browsers' settings, both saved by someone, as one: what linking the second
 * of them to a folder does, so that nobody's API key goes missing for having been
 * typed into the other browser.
 *
 * Every profile either has, with the copy saved last first. A profile on both
 * sides is that copy's version, and one the other side has under another id but
 * with the same name and config (the "Default" each install seeds) appears once.
 * The house rules are the copy saved last, unless it has none.
 */
export function joinSettings(ours: SharedSettings, theirs: SharedSettings, now: number): SharedSettings {
  const [last, first] = theirs.updatedAt > ours.updatedAt ? [theirs, ours] : [ours, theirs]
  const ids = new Set(last.profiles.map((p) => p.id))
  const configs = new Set(last.profiles.map((p) => JSON.stringify([p.name, p.config])))
  const extra = first.profiles.filter((p) => !ids.has(p.id) && !configs.has(JSON.stringify([p.name, p.config])))
  return {
    updatedAt: Math.max(now, ours.updatedAt + 1, theirs.updatedAt + 1),
    profiles: [...last.profiles, ...extra],
    customPrompt: last.customPrompt.trim() ? last.customPrompt : first.customPrompt,
  }
}

/**
 * Two browsers' coaches, both edited, as one: every section either side changed
 * from the shipped seed, and `ours` where both changed the same one. `mergeMind`
 * with the seed as the common ancestor, which is what both started from.
 */
export function joinMinds(ours: Mind, theirs: Mind, now: number): Mind {
  const markdown = mergeMind(mindText(EMPTY_MIND), mindText(ours), mindText(theirs))
  return {
    markdown,
    updatedAt: Math.max(now, ours.updatedAt + 1, theirs.updatedAt + 1),
    forked: forkedHeadings(markdown),
  }
}

export const sameSettings = (a: SettingsDraft, b: SettingsDraft) =>
  same([a.profiles, a.customPrompt], [b.profiles, b.customPrompt])

export const sameMind = (a: Mind, b: Mind) => same([a.markdown, a.forked], [b.markdown, b.forked])
