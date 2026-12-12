import { openDB, type IDBPDatabase } from 'idb'
import { useSyncExternalStore } from 'react'

import { applyPeopleChanges, listDates, listDeletions, normalize } from '@/lib/db'
import { getMind, getSharedSettings, replaceSharedSettings, restoreMind } from '@/lib/storage'
import type { DateRecord } from '@/types/date'
import { folderHooks } from './hooks'
import { isTombstone } from './merge'
import {
  FOLDER_NAME,
  isDateBroFolder,
  pushSaved,
  readMind,
  readPerson,
  readSharedSettings,
  syncFolder,
  type Dir,
  type Local,
  type Pulled,
} from './sync'

/**
 * A folder the user picks, kept in step with this browser: what lets the same
 * people, profiles and coach follow them to another browser, or to another
 * computer through Dropbox or iCloud Drive. This browser's storage stays the copy
 * the app reads; the folder is the meeting point.
 *
 * In step by three means. Every write here is copied to the folder as it lands
 * (`folderHooks.saved`). The whole folder is levelled with this browser when the
 * app opens and whenever its window comes back into focus, which is when another
 * browser's changes start to matter. And a write that builds on what is stored
 * reads the folder's copy first (`personFromFolder`, `folderHooks.mind`).
 */

// The parts of the File System Access API that lib.dom doesn't declare: they are
// Chromium's, and Chromium is the only engine this extension runs on.
type Access = 'granted' | 'denied' | 'prompt'
interface Permissions {
  queryPermission(descriptor: { mode: 'readwrite' }): Promise<Access>
  requestPermission(descriptor: { mode: 'readwrite' }): Promise<Access>
}
type Picker = (options: { id?: string; mode?: 'readwrite' }) => Promise<FileSystemDirectoryHandle>
const picker = () => (globalThis as { showDirectoryPicker?: Picker }).showDirectoryPicker
const permissions = (handle: FileSystemDirectoryHandle) => handle as FileSystemDirectoryHandle & Permissions

/**
 * The folder, kept between visits. A directory handle can only be kept in
 * IndexedDB, and in a database of its own rather than a new store in `date-bro`,
 * whose version upgrade would wait on every open tab still running the old code.
 */
interface Kept {
  handle: FileSystemDirectoryHandle
  /** What to call it on screen: a handle can't say where on disk it is. */
  label: string
  /**
   * Picked, and the sync that joins it not finished yet. Kept, so that a join that
   * failed, or a page closed before it ended, is done by the next sync rather than
   * left to "newer wins", which keeps one browser's profiles and drops the other's.
   */
  joining?: boolean
}

let keptDb: Promise<IDBPDatabase> | null = null
function kept() {
  if (!keptDb) {
    keptDb = openDB('date-bro-folder', 1, { upgrade: (db) => void db.createObjectStore('link') })
    // As in `db.ts`: a failed open is retried by the next call, not cached.
    keptDb.catch(() => {
      keptDb = null
    })
  }
  return keptDb
}
const KEY = 'folder'
const loadKept = async () => (await (await kept()).get('link', KEY)) as Kept | undefined
const keep = async (link: Kept) => void (await (await kept()).put('link', link, KEY))
const forget = async () => void (await (await kept()).delete('link', KEY))

const isError = (e: unknown, ...names: string[]) => e instanceof DOMException && names.includes(e.name)

function handleDir(root: FileSystemDirectoryHandle): Dir {
  const at = async (parts: string[], create: boolean) => {
    let dir = root
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create })
    return dir
  }
  const split = (path: string) => {
    const parts = path.split('/')
    return { parts, name: parts.pop()! }
  }
  return {
    async read(path) {
      const { parts, name } = split(path)
      try {
        return await (await (await (await at(parts, false)).getFileHandle(name)).getFile()).text()
      } catch (e) {
        if (isError(e, 'NotFoundError')) return null
        throw e
      }
    },
    // `createWritable` writes a swap file and moves it into place on `close`, so a
    // reader (another browser, a sync client) never sees half a file.
    async write(path, text) {
      const { parts, name } = split(path)
      const file = await (await (await at(parts, true)).getFileHandle(name, { create: true })).createWritable()
      await file.write(text)
      await file.close()
    },
    async list(path) {
      try {
        const names: string[] = []
        for await (const [name, entry] of await at(path.split('/'), false)) {
          if (entry.kind === 'file') names.push(name)
        }
        return names
      } catch (e) {
        if (isError(e, 'NotFoundError')) return []
        throw e
      }
    },
  }
}

/**
 * A record `normalize` throws on would throw inside every `listDates` once it was
 * stored, and take the app down with it. `sync.ts` checks the fields that matter;
 * this is the last word, at the door, for a file damaged in ways it doesn't check.
 */
function readable(record: DateRecord): boolean {
  try {
    normalize(record)
    return true
  } catch {
    return false
  }
}

const local: Local = {
  people: async () => {
    const [dates, deleted] = await Promise.all([listDates(), listDeletions()])
    return { dates, deleted }
  },
  settings: getSharedSettings,
  mind: getMind,
  applyPeople: async (changes) => {
    const put = changes.put.filter(readable)
    await applyPeopleChanges({ ...changes, put })
    if (put.length || changes.remove.length) announce({ put: put.map((r) => r.id), remove: changes.remove })
  },
  replaceSettings: async (settings, base) => {
    const took = await replaceSharedSettings(settings, base)
    if (took) announce({ settings: true })
    return took
  },
  restoreMind: async (mind, base) => {
    const took = await restoreMind(mind, base)
    if (took) announce({ mind: true })
    return took
  },
}

export type FolderStatus =
  | { state: 'unsupported' }
  | { state: 'off' }
  /** Kept from an earlier visit, and the browser wants to be asked again: see `allowFolder`. */
  | { state: 'needs-access'; folder: string }
  | { state: 'syncing'; folder: string }
  | { state: 'synced'; folder: string; at: number }
  | { state: 'failed'; folder: string; message: string }

let status: FolderStatus = { state: 'off' }
const watchers = new Set<() => void>()

function show(next: FolderStatus) {
  status = next
  for (const watch of watchers) watch()
}

export function useFolderStatus(): FolderStatus {
  return useSyncExternalStore(
    (watch) => {
      watchers.add(watch)
      return () => void watchers.delete(watch)
    },
    () => status,
  )
}

const pullWatchers = new Set<(pulled: Pulled) => void>()

/** Told what a sync changed here, after it did: whatever holds the old copies catches up. */
export function onFolderPull(watch: (pulled: Pulled) => void): () => void {
  pullWatchers.add(watch)
  return () => void pullWatchers.delete(watch)
}

/**
 * As each part of a sync lands here, not once the sync ends: one that fails after
 * taking the folder's people (writing the folder's half, say) has still changed
 * them here, and the next sync, finding nothing left to take, would never say so.
 * Told even when the folder was unlinked meanwhile: what landed is here either way.
 */
function announce(change: Partial<Pulled>) {
  const pulled: Pulled = { put: [], remove: [], settings: false, mind: false, ...change }
  for (const watch of pullWatchers) watch(pulled)
}

interface Link extends Kept {
  dir: Dir
}

/** The folder, while there is one to use: picked, and access granted. */
let active: Link | null = null
/** The folder, while it waits on `allowFolder`. Held here so the click asks at once. */
let waiting: Kept | null = null

export const isFolderLinked = () => active !== null

/**
 * Folder work one operation at a time: a sync and the writes copied as they land.
 * Each write reads the file before it replaces it, and two of those interleaved
 * would both read the old copy.
 */
let queue: Promise<unknown> = Promise.resolve()

function serial<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work)
  queue = run.catch(() => {})
  return run
}

function activate(kept: Kept): Link {
  const link: Link = { ...kept, dir: handleDir(kept.handle) }
  active = link
  waiting = null
  // Until the join has run, the folder's settings and coach are another browser's
  // rather than a newer copy of this one's: a Save here built on them would drop
  // every profile only this browser has, and one pushed over them would drop the
  // other browser's. Neither happens; the join combines the two. People need no
  // such care, since every one of them merges on their own.
  const settled = () => !link.joining
  folderHooks.saved = (saved) =>
    void serial(() => (saved.kind === 'person' || settled() ? pushSaved(link.dir, saved) : Promise.resolve())).catch(
      (e) => fail(link, e),
    )
  folderHooks.mind = () => (settled() ? readMind(link.dir) : Promise.resolve(null))
  folderHooks.settings = () => (settled() ? readSharedSettings(link.dir) : Promise.resolve(null))
  return link
}

function deactivate() {
  active = null
  folderHooks.saved = undefined
  folderHooks.mind = undefined
  folderHooks.settings = undefined
}

function fail(link: Link, e: unknown) {
  if (active !== link) return
  // Access lapses (a browser restart, a revoke in site settings) and nothing
  // here can renew it without a click. What changes meanwhile is merged in by
  // the sync that follows the click, so pausing loses nothing.
  if (isError(e, 'NotAllowedError', 'SecurityError')) {
    deactivate()
    waiting = link
    show({ state: 'needs-access', folder: link.label })
    return
  }
  const message = isError(e, 'NotFoundError')
    ? "Can't find the folder: it was moved, renamed or deleted. Choose it again."
    : (e as Error).message
  show({ state: 'failed', folder: link.label, message })
}

/**
 * A sync with the folder it was asked for, or none if that folder has been
 * replaced since: the window's focus coming back as the picker closes queues one
 * for the old folder, which must not run against the new one ahead of its join.
 *
 * The join, until one has finished: see `Kept.joining`.
 */
async function sync(link: Link): Promise<void> {
  if (active !== link) return
  const join = link.joining === true
  // Not on every refocus once synced: the line flickering to "Syncing…" and back
  // each time would say nothing.
  if (join || status.state !== 'synced') show({ state: 'syncing', folder: link.label })
  try {
    // What it changes here is announced as it lands: see `announce`.
    await syncFolder(link.dir, local, { join })
    if (active !== link) return
    if (join) {
      link.joining = false
      await keep({ handle: link.handle, label: link.label })
    }
    show({ state: 'synced', folder: link.label, at: Date.now() })
  } catch (e) {
    fail(link, e)
  }
}

let syncWaiting = false

/** A sync, folded into one that is already waiting to start. */
export function syncFolderNow(): Promise<void> {
  const link = active
  if (!link || syncWaiting) return Promise.resolve()
  syncWaiting = true
  return serial(() => {
    syncWaiting = false
    return sync(link)
  })
}

let starting: Promise<void> | null = null

/** On opening the app: picks the folder up again, if one was linked. Once per page. */
export function startFolderSync(): Promise<void> {
  starting ??= (async () => {
    if (!picker()) return show({ state: 'unsupported' })
    window.addEventListener('focus', () => void syncFolderNow())
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void syncFolderNow()
    })
    const link = await loadKept().catch(() => undefined)
    if (!link) return show({ state: 'off' })
    if ((await permissions(link.handle).queryPermission({ mode: 'readwrite' })) !== 'granted') {
      waiting = link
      return show({ state: 'needs-access', folder: link.label })
    }
    const linked = activate(link)
    await serial(() => sync(linked))
  })()
  return starting
}

/**
 * "Choose folder…". Must run inside the click: the picker needs one.
 *
 * The picked folder is used as it is when it is already Date Bro's (it's called
 * `date-bro`, or it has settings.json), and otherwise gets a `date-bro` folder made
 * inside it. Picking Dropbox on one computer and Dropbox/date-bro on another
 * lands both in the same place.
 *
 * The first sync joins: whatever the folder already holds is merged with what
 * this browser holds, with nothing asked and nothing dropped.
 */
export async function chooseFolder(): Promise<void> {
  const pick = picker()
  if (!pick) return
  let picked: FileSystemDirectoryHandle
  try {
    picked = await pick({ id: 'date-bro', mode: 'readwrite' })
  } catch (e) {
    // A cancel, or a folder the browser won't hand over (its own dialog said why).
    if (isError(e, 'AbortError')) return
    throw e
  }
  const ours = picked.name === FOLDER_NAME || (await isDateBroFolder(handleDir(picked)))
  const handle = ours ? picked : await picked.getDirectoryHandle(FOLDER_NAME, { create: true })
  const link = { handle, label: ours ? picked.name : `${picked.name}/${FOLDER_NAME}`, joining: true }
  await keep(link)
  const linked = activate(link)
  await serial(() => sync(linked))
}

/**
 * Asks the browser for the folder again, after a restart. Must run inside a click;
 * nothing else may ask. "Allow on every visit" is what stops it asking each time.
 */
export async function allowFolder(): Promise<void> {
  const link = waiting
  if (!link) return
  if ((await permissions(link.handle).requestPermission({ mode: 'readwrite' })) !== 'granted') return
  const linked = activate(link)
  await serial(() => sync(linked))
}

/** Stops syncing. Nothing is deleted, here or in the folder. */
export async function unlinkFolder(): Promise<void> {
  deactivate()
  waiting = null
  // Behind any write already under way, which goes to the folder it started for.
  await serial(forget)
  show({ state: 'off' })
}

/**
 * The folder's copy of a person, if it holds one and they weren't deleted there.
 * See `update` in `useDates`, which builds on whichever copy is newer.
 */
export async function personFromFolder(id: string): Promise<DateRecord | null> {
  const link = active
  if (!link) return null
  const copy = await readPerson(link.dir, id)
  return copy && !isTombstone(copy) ? normalize(copy) : null
}
