import { useCallback, useEffect, useRef, useState } from 'react'

import { deleteDate, listDates, saveDate } from '@/lib/db'
import { isFolderLinked, personFromFolder } from '@/lib/sync/link'
import type { Tombstone } from '@/lib/sync/merge'
import { numberTurns } from '@/lib/transcript'
import { newDate, type DateRecord } from '@/types/date'

const LAST_KEY = 'dateBroLastOpened'

/**
 * All dates live in memory once loaded — the whole dataset is a few hundred KB
 * of text at most — and every mutation writes straight through to IndexedDB.
 * No optimistic-update machinery, because there's no server to disagree with.
 *
 * `create` and `remove` write first, then commit. `update` commits first and
 * writes after, and has to: the mirror it commits to is what a second mutation
 * in the same tick merges from, so deferring the commit behind the await drops
 * the first one's fields. The cost is that a rejected `saveDate` leaves memory
 * ahead of the store; it isn't rolled back, because a rollback would also undo
 * whatever landed during the await. Callers surface the failure instead — see
 * `persist` in App.tsx.
 */
export function useDates() {
  const [dates, setDates] = useState<DateRecord[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  /**
   * Mirror of `dates` for the mutation helpers — reading state inside a
   * `setState` updater and assigning out of it isn't safe under StrictMode's
   * double-invocation, and every mutation needs the current record to merge.
   *
   * The mirror is the authority the helpers read, and each of them assigns the
   * list it computed **before** calling `setDates`. Two things follow. Writing a
   * ref during render is the unsafe thing this mirror exists to avoid — React may
   * render and throw the result away, so the sync belongs in an effect. And
   * because state lands a render later, syncing *only* in the effect would leave
   * two mutations in one tick both merging into the pre-first-mutation record,
   * silently dropping the first one's fields.
   */
  const datesRef = useRef<DateRecord[]>([])
  useEffect(() => {
    datesRef.current = dates
  }, [dates])

  /** Single writer: keeps the mirror and the state in step. */
  const commit = useCallback((list: DateRecord[]) => {
    datesRef.current = list
    setDates(list)
  }, [])

  // `loaded` is set in `finally` on purpose: a failed open (blocked IndexedDB,
  // a corrupt store) would otherwise leave the app on its loading spinner
  // forever with nothing on screen to explain why.
  useEffect(() => {
    ;(async () => {
      try {
        const all = await listDates()
        commit(all)
        const last = (await chrome.storage.local.get(LAST_KEY))[LAST_KEY] as string | undefined
        setActiveId(all.find((d) => d.id === last)?.id ?? all[0]?.id ?? null)
      } catch (e) {
        setLoadError((e as Error).message)
      } finally {
        setLoaded(true)
      }
    })()
  }, [commit])

  useEffect(() => {
    // Remembering the last-opened date is a convenience, not state anything
    // depends on — log a failed write and carry on rather than reject unhandled.
    if (activeId) {
      chrome.storage.local
        .set({ [LAST_KEY]: activeId })
        .catch((e: unknown) => console.error('[Date Bro] Failed to remember the open date:', e))
    }
  }, [activeId])

  const active = dates.find((d) => d.id === activeId) ?? null

  /** Folder reads for `update`, one after another, so updates land in the order they were made. */
  const folderReads = useRef<Promise<unknown>>(Promise.resolve())

  /**
   * `patch` may be a function of the record as it stands right now. Use that
   * form whenever the new value is derived from the old one and time has passed
   * since you last read it — a model call takes half a minute, and a plain
   * object patch built from a snapshot silently overwrites anything written in
   * the meantime.
   *
   * Returns the record as written, so a caller that needs to keep working with
   * it doesn't have to reconstruct the merge itself.
   *
   * Also maintains the rail's order. `listDates()` reads through the
   * `by-updated` index newest-first and `create()` prepends, so newest-updated-
   * first is the invariant — but this was replacing in place, so a record touched
   * mid-session kept its old slot and showed "just now" from below people last
   * touched days ago, then jumped on reload.
   *
   * With a folder linked, the record built on is the newer of this copy and the
   * folder's. Records merge whole, so a run that started here and lands after
   * the user added a turn in another browser would otherwise write that turn
   * away. The read comes before the commit, which is what queues it: a second
   * update made meanwhile waits its turn and merges from the first one's result.
   * Unlinked, nothing is awaited and the commit stays synchronous.
   */
  const update = useCallback(
    async (
      id: string,
      patch: Partial<DateRecord> | ((current: DateRecord) => Partial<DateRecord>),
      /**
       * `evidence: false` for a write that touches `turns` without changing
       * what either person said or did — the coach's own advice being appended,
       * deleted or moved. It matters: staleness is a claim about the *evidence*,
       * so without this every "What do I say?" would immediately mark both
       * profiles "conversation has moved on" — off the back of a line the coach
       * wrote itself.
       */
      opts?: { evidence?: boolean },
    ): Promise<DateRecord | null> => {
      let there: DateRecord | null = null
      if (isFolderLinked()) {
        const read = folderReads.current.then(() => personFromFolder(id))
        folderReads.current = read.catch(() => {})
        // Unreadable is no reason to refuse the write; it goes ahead on this copy.
        there = await read.catch(() => null)
      }
      const mine = datesRef.current.find((d) => d.id === id)
      if (!mine) return null
      const current = there && there.updatedAt > mine.updatedAt ? there : mine
      const resolved = typeof patch === 'function' ? patch(current) : patch
      // Past the copy this builds on, whatever this machine's clock says: another
      // computer's running ahead would otherwise make the new save the older one.
      const now = Math.max(Date.now(), current.updatedAt + 1)
      // Numbered here rather than left to `saveDate`, because `commit` puts this
      // object in memory and the UI reads the numbers straight out of it. Let
      // storage do it alone and a turn just inserted would render with a
      // positional fallback in the gutter until the next reload — the old
      // behaviour, back for one session, in the one place the user would compare
      // it against a citation.
      const next: DateRecord = numberTurns({
        ...current,
        ...resolved,
        updatedAt: now,
        // Only a write that touches the transcript moves the staleness clock.
        ...(resolved.turns && opts?.evidence !== false ? { turnsUpdatedAt: now } : {}),
      })
      // Front, not a re-sort: `next.updatedAt` is `now`, so it is by definition
      // the newest. Sorting would paper over a broken invariant instead of
      // keeping it.
      commit([next, ...datesRef.current.filter((d) => d.id !== id)])
      await saveDate(next)
      return next
    },
    [commit],
  )

  const create = useCallback(
    async (name: string) => {
      const record = newDate(name.trim() || 'Untitled')
      await saveDate(record)
      commit([record, ...datesRef.current])
      setActiveId(record.id)
      return record
    },
    [commit],
  )

  const remove = useCallback(
    async (id: string) => {
      await deleteDate(id)
      // Computed off the mirror rather than inside the updater — see above;
      // a setState updater has to stay pure.
      const next = datesRef.current.filter((d) => d.id !== id)
      if (id === activeId) setActiveId(next[0]?.id ?? null)
      commit(next)
    },
    [activeId, commit],
  )

  /**
   * Catches up with what a folder sync wrote (see `onFolderPull`): the people it
   * put, read back normalized, and the people it deleted.
   *
   * Only those, and each only over an older copy here, rather than the whole list
   * read again. An edit made while the sync ran is in this list a moment before
   * it is stored, and a fresh read taken in that moment would put it back the
   * way it was. The open person stays open if they are still there.
   *
   * Returns the ids it took out of the list.
   */
  const adoptPulled = useCallback(
    async ({ put, remove }: { put: string[]; remove: Tombstone[] }): Promise<string[]> => {
      if (!put.length && !remove.length) return []
      const stored = new Map((await listDates()).map((d) => [d.id, d]))
      const here = new Map(datesRef.current.map((d) => [d.id, d]))
      let changed = false
      const gone: string[] = []
      for (const id of put) {
        const theirs = stored.get(id)
        const mine = here.get(id)
        if (theirs && (!mine || theirs.updatedAt > mine.updatedAt)) {
          here.set(id, theirs)
          changed = true
        }
      }
      for (const { id, deletedAt } of remove) {
        if ((here.get(id)?.updatedAt ?? Infinity) <= deletedAt) {
          here.delete(id)
          gone.push(id)
          changed = true
        }
      }
      if (!changed) return gone
      const next = [...here.values()].sort((a, b) => b.updatedAt - a.updatedAt)
      commit(next)
      setActiveId((id) => (id && here.has(id) ? id : (next[0]?.id ?? null)))
      return gone
    },
    [commit],
  )

  return { dates, active, activeId, setActiveId, loaded, loadError, create, update, remove, adoptPulled }
}
