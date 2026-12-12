import type { Mind } from '@/coach/mind'
import type { DateRecord } from '@/types/date'
import type { SharedSettings, Tombstone } from './merge'

/** A write a linked folder should hear about, the moment it lands here. */
export type Saved =
  | { kind: 'person'; value: DateRecord | Tombstone }
  | { kind: 'settings'; value: SharedSettings }
  | { kind: 'mind'; value: Mind }

/**
 * How `db.ts` and `storage.ts` reach a linked folder without importing the code
 * that writes it, which imports them. `link.ts` fills these in while a folder is
 * linked and usable, and empties them otherwise, so every call is a no-op then.
 *
 * `mind` is the folder's coach, for `saveMind` to merge onto when it is newer
 * than this browser's: an amendment made in another browser that this one hasn't
 * pulled yet would otherwise be written over.
 */
export const folderHooks: {
  saved?: (change: Saved) => void
  mind?: () => Promise<Mind | null>
} = {}
