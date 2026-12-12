import type { Mind } from '@/coach/mind'
import type { DateRecord } from '@/types/date'
import type { Saved } from './hooks'
import {
  isTombstone,
  joinMinds,
  joinSettings,
  mergePeople,
  peopleChanges,
  sameMind,
  sameSettings,
  shareable,
  supersedes,
  type People,
  type PeopleChanges,
  type SharedSettings,
  type Tombstone,
} from './merge'

/**
 * A linked folder holds:
 *
 *   settings.json    { format, updatedAt, profiles, customPrompt }, the profiles
 *                    without their AI Studio account (see `shareable`)
 *   mind.json        the coach, as `getMind` returns it
 *   dates/<id>.json  a person, or { id, deletedAt } once deleted
 *
 * One file per person, so two browsers working on different people never write
 * the same file, and a sync client (Dropbox, iCloud Drive, OneDrive) moves only
 * what changed. Plain JSON, readable without the app.
 *
 * `format` is raised only for a change an older build would misread; adding a
 * field isn't one. It lives in settings.json alone, and an older build refuses
 * the whole folder rather than writing its own layout into a newer one.
 */
export const FOLDER_FORMAT = 1
export const FOLDER_NAME = 'date-bro'
const SETTINGS = 'settings.json'
const MIND = 'mind.json'
const PEOPLE = 'dates'
const personPath = (id: string) => `${PEOPLE}/${id}.json`

/** The folder, as far as syncing needs it. Paths are relative and `/`-separated. */
export interface Dir {
  /** null when there is no such file. */
  read(path: string): Promise<string | null>
  write(path: string, text: string): Promise<void>
  /** The names of the files in a directory; none when it doesn't exist. */
  list(path: string): Promise<string[]>
}

/**
 * This browser, as far as syncing needs it. The three writes land only over an
 * older copy, and the two that can refuse say whether they wrote: this browser may
 * have saved something since the sync read it, and that save is newer than
 * anything the sync chose.
 */
export interface Local {
  people(): Promise<People>
  settings(): Promise<SharedSettings>
  mind(): Promise<Mind>
  applyPeople(changes: PeopleChanges): Promise<void>
  /** With `base`, only over the copy stamped that: see `level`'s join. */
  replaceSettings(settings: SharedSettings, base?: number): Promise<boolean>
  restoreMind(mind: Mind, base?: number): Promise<boolean>
}

/** What a sync changed here, for whatever is holding the old copies. */
export interface Pulled {
  put: string[]
  remove: Tombstone[]
  settings: boolean
  mind: boolean
}

export class NewerFolderError extends Error {
  constructor() {
    super('This folder was written by a newer Date Bro. Update this one to sync with it.')
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const parse = (text: string | null): unknown => {
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * Checked rather than trusted, down to the fields something reads without a guard.
 * A person without `turns` written into IndexedDB would throw inside `normalize` on
 * every read after it, and take the whole app down with it. A file that fails is
 * treated as absent: half-written by a sync client, or not Date Bro's at all.
 */
function asPerson(v: unknown): DateRecord | Tombstone | null {
  if (!isObject(v) || typeof v.id !== 'string') return null
  if (typeof v.deletedAt === 'number') return { id: v.id, deletedAt: v.deletedAt }
  const ok =
    typeof v.name === 'string' &&
    typeof v.createdAt === 'number' &&
    typeof v.updatedAt === 'number' &&
    typeof v.stage === 'string' &&
    typeof v.goal === 'string' &&
    isObject(v.meta) &&
    Array.isArray(v.turns) &&
    v.turns.every(
      (t) => isObject(t) && typeof t.id === 'string' && typeof t.speaker === 'string' && typeof t.text === 'string',
    )
  return ok ? (v as unknown as DateRecord) : null
}

function asSettings(v: unknown): SharedSettings | null {
  if (
    !isObject(v) ||
    typeof v.updatedAt !== 'number' ||
    typeof v.customPrompt !== 'string' ||
    !Array.isArray(v.profiles) ||
    !v.profiles.every(
      (p) => isObject(p) && typeof p.id === 'string' && typeof p.name === 'string' && isObject(p.config),
    )
  ) {
    return null
  }
  // An account an earlier build wrote is another browser's.
  return shareable({
    updatedAt: v.updatedAt,
    profiles: v.profiles as SharedSettings['profiles'],
    customPrompt: v.customPrompt,
  })
}

function asMind(v: unknown): Mind | null {
  if (
    !isObject(v) ||
    typeof v.markdown !== 'string' ||
    typeof v.updatedAt !== 'number' ||
    !Array.isArray(v.forked) ||
    !v.forked.every((h) => typeof h === 'string')
  ) {
    return null
  }
  return { markdown: v.markdown, updatedAt: v.updatedAt, forked: v.forked as string[] }
}

/** The format is read before the shape, so a newer layout is refused rather than taken for damage. */
async function readSettings(dir: Dir): Promise<{ format: number; settings: SharedSettings | null }> {
  const raw = parse(await dir.read(SETTINGS))
  return { format: isObject(raw) && typeof raw.format === 'number' ? raw.format : 0, settings: asSettings(raw) }
}

export const readMind = async (dir: Dir): Promise<Mind | null> => asMind(parse(await dir.read(MIND)))

/** The folder's settings, or null when it holds none this build can read. */
export async function readSharedSettings(dir: Dir): Promise<SharedSettings | null> {
  const { format, settings } = await readSettings(dir)
  return format > FOLDER_FORMAT ? null : settings
}

/**
 * Only a file named for the id it holds. A sync client keeps a clash as a second
 * file ("<id> (conflicted copy).json"); read as the person, it would pit two
 * copies of them against each other on every sync.
 */
export async function readPerson(dir: Dir, id: string): Promise<DateRecord | Tombstone | null> {
  const copy = asPerson(parse(await dir.read(personPath(id))))
  return copy?.id === id ? copy : null
}

async function readPeople(dir: Dir): Promise<People> {
  const names = (await dir.list(PEOPLE)).filter((name) => name.endsWith('.json'))
  const copies = await Promise.all(names.map((name) => readPerson(dir, name.slice(0, -'.json'.length))))
  const people: People = { dates: [], deleted: [] }
  for (const copy of copies) {
    if (!copy) continue
    if (isTombstone(copy)) people.deleted.push(copy)
    else people.dates.push(copy)
  }
  return people
}

/** Whether a folder someone picked is a Date Bro folder already, rather than the place to make one. */
export const isDateBroFolder = async (dir: Dir): Promise<boolean> => (await readSettings(dir)).format > 0

// Each write reads the file first and lands only over an older copy, the folder's
// half of the rule `Local` keeps. Another browser may have written since this one
// last read the folder, and a copy queued here before that write is older than it.
async function writePerson(dir: Dir, copy: DateRecord | Tombstone): Promise<void> {
  const existing = await readPerson(dir, copy.id)
  if (existing && !supersedes(copy, existing)) return
  await dir.write(personPath(copy.id), JSON.stringify(copy, null, 2))
}

/** Whether it landed: a newer copy in the folder stays. */
async function writeSettings(dir: Dir, settings: SharedSettings): Promise<boolean> {
  const { format, settings: existing } = await readSettings(dir)
  if (format > FOLDER_FORMAT) throw new NewerFolderError()
  if (existing && existing.updatedAt >= settings.updatedAt) return false
  await dir.write(SETTINGS, JSON.stringify({ format: FOLDER_FORMAT, ...shareable(settings) }, null, 2))
  return true
}

/** Whether it landed, as `writeSettings`. */
async function writeMind(dir: Dir, mind: Mind): Promise<boolean> {
  const existing = await readMind(dir)
  if (existing && existing.updatedAt >= mind.updatedAt) return false
  await dir.write(MIND, JSON.stringify(mind, null, 2))
  return true
}

/** A write made here, copied to the folder as it lands. */
export async function pushSaved(dir: Dir, saved: Saved): Promise<void> {
  if (saved.kind === 'settings') {
    await writeSettings(dir, saved.value)
    return
  }
  // Checked on every write, not only by a sync: another browser's newer build can
  // upgrade the folder between two of this one's syncs.
  if ((await readSettings(dir)).format > FOLDER_FORMAT) throw new NewerFolderError()
  if (saved.kind === 'person') await writePerson(dir, saved.value)
  else await writeMind(dir, saved.value)
}

/**
 * The settings or the coach, levelled: the copy saved last wins, the folder's on a
 * tie. Only the never-saved seeds tie, and every browser taking the folder's is
 * what stops two of them trading their seeds on every sync.
 *
 * `join` combines the two instead, when both were saved by someone. Returns whether
 * this browser's copy changed.
 */
async function level<T extends { updatedAt: number }>(
  ours: T,
  theirs: T | null,
  rules: {
    same: (a: T, b: T) => boolean
    join?: (a: T, b: T) => T
    take: (copy: T, base?: number) => Promise<boolean>
    write: (copy: T) => Promise<boolean>
    /** Both copies as they stand now: this browser's, then the folder's. */
    reread: () => Promise<[T, T | null]>
  },
): Promise<boolean> {
  // A copy refused is one saved on that side while this ran, newer than what this
  // decided on. Outside a join, it is simply the copy that wins. On a join (a
  // Settings Save just after the pick, a save in another browser meanwhile), it
  // goes again with both copies as they now stand, or what only one side had would
  // be left to that newer copy and lost.
  const again = async (took: boolean) => {
    if (!rules.join) return took
    const [mine, there] = await rules.reread()
    return (await level(mine, there, rules)) || took
  }
  if (!theirs) return (await rules.write(ours)) ? false : again(false)
  if (rules.same(ours, theirs)) {
    // The newer stamp goes to the folder all the same (a copy saved here whose
    // write didn't land): it is what the next save anywhere builds past, so a
    // computer whose clock runs behind this one's can't save under it.
    if (ours.updatedAt > theirs.updatedAt) await rules.write(ours)
    return false
  }
  if (rules.join && ours.updatedAt > 0 && theirs.updatedAt > 0) {
    const joined = rules.join(ours, theirs)
    // Only over the copy it was built from. A Save landing after that was read is
    // one the join never saw, however the stamps fall: the join is stamped when it
    // is made, after the Save, and taken over it would put it nowhere.
    const took = await rules.take(joined, ours.updatedAt)
    return took && (await rules.write(joined)) ? true : again(took)
  }
  // On a join, from the seed: over the seed alone, for the same reason.
  if (theirs.updatedAt >= ours.updatedAt) {
    return (await rules.take(theirs, rules.join ? ours.updatedAt : undefined)) || again(false)
  }
  return (await rules.write(ours)) ? false : again(false)
}

/**
 * Brings this browser and the folder level: each ends with what the other had and
 * it didn't. People by `mergePeople`, so nobody is dropped; the settings and the
 * coach by `level`.
 *
 * `join` is for the first sync after a folder is picked, when both sides may hold
 * months of their own: the settings and the coach are combined rather than one
 * replacing the other.
 */
export async function syncFolder(dir: Dir, local: Local, { join = false } = {}): Promise<Pulled> {
  const [{ format, settings: theirSettings }, theirMind, theirPeople, people, settings, mind] =
    await Promise.all([
      readSettings(dir),
      readMind(dir),
      readPeople(dir),
      local.people(),
      // Without this browser's accounts, as the folder's copy is read, so that two
      // copies differing only there are the same save, not a change to trade.
      local.settings().then(shareable),
      local.mind(),
    ])
  if (format > FOLDER_FORMAT) throw new NewerFolderError()

  const merged = mergePeople(people, theirPeople)
  const here = peopleChanges(people, merged)
  await local.applyPeople(here)
  // One file holds a person or their deletion, so the folder's `remove` and
  // `unbury` need no write of their own: each comes with a `bury` or a `put` there.
  const there = peopleChanges(theirPeople, merged)
  for (const copy of [...there.put, ...there.bury]) await writePerson(dir, copy)

  const now = Date.now()
  return {
    put: here.put.map((r) => r.id),
    remove: here.remove,
    settings: await level(settings, theirSettings, {
      same: sameSettings,
      join: join ? (a, b) => joinSettings(a, b, now) : undefined,
      take: (copy, base) => local.replaceSettings(copy, base),
      write: (copy) => writeSettings(dir, copy),
      reread: () => Promise.all([local.settings().then(shareable), readSharedSettings(dir)]),
    }),
    mind: await level(mind, theirMind, {
      same: sameMind,
      join: join ? (a, b) => joinMinds(a, b, now) : undefined,
      take: (copy, base) => local.restoreMind(copy, base),
      write: (copy) => writeMind(dir, copy),
      reread: () => Promise.all([local.mind(), readMind(dir)]),
    }),
  }
}
