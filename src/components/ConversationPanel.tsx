import {
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  Download,
  Image as ImageIcon,
  MoveVertical,
  Pencil,
  Phone,
  Plus,
  Sparkles,
  Trash2,
  Users,
} from 'lucide-react'

import { cn } from '@/lib/cn'
import { findOverlap } from '@/lib/import/overlap'
import {
  getImportLast,
  importFromSource,
  setImportLast,
  SOURCES,
  type SourceDef,
  type SourceId,
} from '@/lib/import/sources'
import { addDescription, placeDescription, removeDescription } from '@/lib/photo-attachment'
import { moveTurn, parsePastedLog, speakerLabel, transcriptStats } from '@/lib/transcript'
import type { Channel, DateRecord, Speaker, Turn } from '@/types/date'
import { PhotoPicker, PhotoStrip, usePhotoReader } from './PhotoReader'
import { Button } from './ui/Button'
import { Chip, Eyebrow } from './ui/Card'
import { Field, Input, Textarea } from './ui/Field'
import { Select } from './ui/Select'
import { Spinner } from './ui/Spinner'
import { dialogOpen, Modal } from './ui/Modal'

const CHANNEL_ICON = {
  text: null,
  call: <Phone size={11} />,
  irl: <Users size={11} />,
} satisfies Record<Channel, React.ReactNode>

// How many turns to render at once. Older turns render in on scroll-up
// rather than all at mount, so long imported transcripts stay smooth.
const PAGE_SIZE = 40

const MOVE_PILL =
  'flex items-center gap-1 rounded-full border border-action-300 bg-action-soft px-2 py-0.5 text-[10px] font-semibold text-action-700 transition hover:border-action'

export function ConversationPanel({
  record,
  onChange,
  viewingAdvice,
  onOpenAdvice,
  jumpTo,
  onJumped,
}: {
  record: DateRecord
  /**
   * A function of the turns as they stand when the change lands, not of the
   * `record` this render holds: with a folder linked, `update` reads the folder
   * first, so a second change made meanwhile, or one a newer copy there already
   * holds, would be written away by a list built from that render.
   * `evidence: false` for a change to `turns` that isn't evidence — see `useDates.update`.
   */
  onChange: (change: (turns: Turn[]) => Turn[], opts?: { evidence?: boolean }) => void
  /** Which coach turn the insight panel is currently showing, if any. */
  viewingAdvice?: string | null
  onOpenAdvice?: (id: string) => void
  /**
   * A turn to bring into view, because a search result in the rail was opened at
   * it. Handed back through `onJumped` once done — found or not — so it's a
   * one-off rather than somewhere the panel is held.
   */
  jumpTo?: string | null
  onJumped?: () => void
}) {
  const [speaker, setSpeaker] = useState<Speaker>('them')
  const [text, setText] = useState('')
  const [at, setAt] = useState('')
  const [channel, setChannel] = useState<Channel>('text')
  const [note, setNote] = useState('')
  // The entry being composed is a description of a photo that the user is writing
  // themselves, rather than one the model read. Same flag either way — see below.
  const [asPhoto, setAsPhoto] = useState(false)
  const [editing, setEditing] = useState<Turn | null>(null)
  // A note belongs where it happened, not wherever the composer happens to be.
  // The id is minted when the gap is clicked rather than during render, so the
  // modal doesn't remount itself out from under a half-typed note.
  // `before` is the id of the turn the new one goes above, not its index. Every
  // other edit in this file addresses a turn by id; a position captured on click
  // and spent after a modal round trip is the one thing here that couldn't
  // survive the list changing underneath it.
  const [inserting, setInserting] = useState<{ before: string; turn: Turn } | null>(null)
  // The turn being moved, by id for the same reason. Looked up in the list on every
  // render, so deleting it, or clearing the lot, ends the move without anything
  // having to remember to.
  const [moving, setMoving] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE)
  // What each does to the box, and why, is in `addDescription` / `removeDescription`.
  //
  // The read is this person's, not this panel's (`personId`): switching to someone
  // else unmounts the panel but not the read, and the description is handed back to
  // the next panel's box. It can therefore arrive twice — once live, once on coming
  // back — and React's development double-mount does the same, so the box keeps one
  // copy rather than stacking a second under the first.
  const reader = usePhotoReader({
    personId: record.id,
    onDescribed: (description) =>
      setText((prev) => (prev.includes(description) ? prev : addDescription(prev, description))),
    onDiscarded: (description) => setText((prev) => removeDescription(prev, description)),
  })

  const scrollRef = useRef<HTMLDivElement>(null)
  const loadMoreRef = useRef<HTMLDivElement>(null)
  const jumpRef = useRef<HTMLLIElement>(null)
  // The turn a jump just landed on, lit for a moment so the eye finds which line
  // it was among forty that look alike.
  const [lit, setLit] = useState<string | null>(null)
  const prevTurnCount = useRef(0)
  const prevScrollHeight = useRef(0)

  const visibleTurns = record.turns.slice(-visibleCount)
  const hiddenCount = record.turns.length - visibleTurns.length
  const movingIndex = moving ? record.turns.findIndex((t) => t.id === moving) : -1
  const movingTurn = movingIndex < 0 ? undefined : record.turns[movingIndex]
  const isMoving = movingTurn !== undefined

  // Escape puts it down — but not while any dialog is open, this panel's or the
  // app's (Settings, the profile): `Modal` listens for Escape on the window too,
  // and one press would close the dialog and drop the move with it. Captured, so
  // this asks before `Modal`'s own listener runs: React takes a closed dialog out
  // of the page between one listener and the next, and asked after, the dialog
  // the Escape was for would already be gone.
  useEffect(() => {
    if (!isMoving) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !dialogOpen()) setMoving(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [isMoving])

  // Scroll to the bottom on mount, and whenever a turn is appended (add or
  // import) — but not when older turns page in at the top, or a turn is
  // edited/deleted in place.
  useLayoutEffect(() => {
    const grew = record.turns.length > prevTurnCount.current
    prevTurnCount.current = record.turns.length
    const el = scrollRef.current
    if (el && grew) el.scrollTop = el.scrollHeight
  }, [record.turns.length])

  // Loading older turns shifts everything down; hold the viewport steady by
  // restoring the distance from the bottom instead of jumping to the top.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el && prevScrollHeight.current) {
      el.scrollTop += el.scrollHeight - prevScrollHeight.current
      prevScrollHeight.current = 0
    }
  }, [visibleCount])

  useEffect(() => {
    const sentinel = loadMoreRef.current
    const el = scrollRef.current
    if (!sentinel || !el || hiddenCount === 0) return
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return
        prevScrollHeight.current = el.scrollHeight
        setVisibleCount((c) => c + PAGE_SIZE)
      },
      { root: el },
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [hiddenCount])

  // Older turns render in a page at a time, so a search hit from months back is
  // usually not on the page at all: render back far enough to include it, then
  // bring it to the middle of the view. Declared after the scroll-to-bottom on
  // mount, because it has to run after it — opening someone at a hit is the one
  // mount that doesn't start at the bottom.
  useLayoutEffect(() => {
    if (!jumpTo) return
    const index = record.turns.findIndex((t) => t.id === jumpTo)
    if (index >= 0 && visibleCount < record.turns.length - index) {
      // With a page above it: rendered back to exactly this turn, it is the
      // first one on the page and can only sit at the top of the view, however
      // far it is asked to scroll. This runs again once it is there.
      setVisibleCount(record.turns.length - index + PAGE_SIZE)
      return
    }
    const box = scrollRef.current
    const row = jumpRef.current
    if (box && row) {
      // Set on this box alone. `scrollIntoView` scrolls every ancestor that can
      // scroll, `overflow: hidden` ones included, and the app shell is one.
      const top = row.getBoundingClientRect().top - box.getBoundingClientRect().top
      // Centred, or from its top when it's taller than the view.
      box.scrollTop += top - Math.max(0, (box.clientHeight - row.offsetHeight) / 2)
      setLit(jumpTo)
    }
    onJumped?.()
  }, [jumpTo, visibleCount, record.turns])

  useEffect(() => {
    if (!lit) return
    const timer = setTimeout(() => setLit(null), 1600)
    return () => clearTimeout(timer)
  }, [lit])

  const stats = transcriptStats(record)

  // A note isn't spoken, so the fields that describe *how* something was said
  // don't apply to it — see `Speaker` in types/date.ts.
  const isNote = speaker === 'context'

  const add = () => {
    // Not while a photo is still being read: the description would arrive after
    // this turn was added and land in an empty box, next to a thumbnail of a
    // picture that is already in the conversation.
    if (!text.trim() || reader.photo.status === 'reading') return
    const turn: Turn = {
      id: crypto.randomUUID(),
      speaker,
      text: text.trim(),
      at: at.trim() || undefined,
      channel: isNote || channel === 'text' ? undefined : channel,
      note: isNote ? undefined : note.trim() || undefined,
      photo: asPhoto || reader.photo.status === 'read' ? true : undefined,
    }
    onChange((turns) => [...turns, turn])
    setText('')
    setNote('')
    reader.clear()
    // Reset with the rest of what described the entry just added. Left ticked it
    // would file the next thing typed as a description of a picture, which nothing
    // in the box would show until it landed italic in the thread.
    setAsPhoto(false)
    // `at` too. It describes the message just added, not the next one, and
    // leaving it filled meant the following turn silently inherited a timestamp
    // that was only ever right for the one before it.
    setAt('')
    // The speaker deliberately does *not* flip. It used to, on the theory that
    // conversations alternate — but people send three messages in a row and then
    // read four back, so the flip was wrong about as often as it was right, and
    // a wrong speaker is worse than an unset one: it's silent, and it puts words
    // in the other person's mouth in the one list this app treats as fact.
  }

  // `before` null is the end. Evidence like any other change to the order — who
  // answered what is part of what the coach reads — except for a coach turn, for
  // the reason adding or deleting one isn't.
  const moveTo = (before: string | null) => {
    if (!movingTurn) return
    onChange((turns) => moveTurn(turns, movingTurn.id, before), {
      evidence: movingTurn.speaker !== 'coach',
    })
    setMoving(null)
    // Lit where it lands, as a jump is: the eye is on the gap, and the turn now
    // sitting in it looks like the forty around it.
    setLit(movingTurn.id)
  }

  return (
    <section className="flex h-full min-w-0 flex-1 flex-col">
      <div className="flex items-center gap-3 border-b border-border px-5 py-2.5">
        <Eyebrow>Conversation</Eyebrow>
        <span className="h-px flex-1 bg-border" />
        {stats.total > 0 ? (
          <span className="tabular text-[11px] text-fg-3">
            {stats.themTurns}/{stats.myTurns} turns · {stats.themWords}/{stats.myWords} words ·{' '}
            {stats.themQuestions}/{stats.myQuestions} asked
          </span>
        ) : null}
        {record.turns.length > 0 ? (
          <Button
            variant="ghost"
            size="sm"
            className="text-fg-3 hover:bg-no-soft hover:text-no-strong"
            onClick={() => {
              if (confirm(`Clear all ${record.turns.length} turns? This can't be undone.`)) {
                onChange(() => [])
              }
            }}
          >
            <Trash2 size={13} /> Clear
          </Button>
        ) : null}
        <Button variant="ghost" size="sm" onClick={() => setImporting(true)}>
          <Download size={13} /> Import
        </Button>
      </div>

      {/* Outside the list, so it stays in view however far away the place the turn
          belongs is scrolled. */}
      {movingTurn ? (
        <div className="flex items-center gap-2 border-b border-border bg-action-soft px-5 py-1.5 text-[12px] text-action-700">
          <MoveVertical size={12} className="flex-none" />
          <span className="min-w-0 flex-1 truncate">
            Moving turn {movingTurn.number}: hover the gap where it belongs and click{' '}
            <span className="font-semibold">Move here</span>. Esc cancels.
          </span>
          <button
            onClick={() => setMoving(null)}
            className="rounded-md px-2 py-0.5 font-semibold transition hover:bg-surface"
          >
            Cancel
          </button>
        </div>
      ) : null}

      <div ref={scrollRef} className="scroll-slim flex-1 overflow-y-auto px-5 py-4">
        {record.turns.length === 0 ? (
          <div className="mx-auto max-w-md py-16 text-center">
            <p className="text-[13.5px] leading-relaxed text-fg-3">
              Nothing recorded yet. Add turns one at a time below, or paste a whole thread — every
              line starting <code className="font-mono text-[12px] text-fg-2">Me:</code> or{' '}
              <code className="font-mono text-[12px] text-fg-2">{record.name}:</code> becomes a turn.
            </p>
            <p className="mt-3 text-[13.5px] leading-relaxed text-fg-3">
              Anything you know that nobody typed — how you met, what they do, what you're like
              around them — goes in with <span className="font-semibold text-fg-2">NOTE</span>. This
              is the only place the coach reads from, so everything lives here.
            </p>
            <p className="mt-3 text-[13.5px] leading-relaxed text-fg-3">
              Paste or drop a photo or a screenshot — of their profile, say — anywhere on this
              page, and it's read into text for you to check.
            </p>
          </div>
        ) : null}

        {hiddenCount > 0 ? (
          <div ref={loadMoreRef} className="mb-3 text-center">
            <button
              onClick={() => {
                const el = scrollRef.current
                if (el) prevScrollHeight.current = el.scrollHeight
                setVisibleCount((c) => c + PAGE_SIZE)
              }}
              className="rounded-md px-3 py-1 text-[11.5px] font-medium text-fg-3 hover:bg-surface-muted hover:text-fg"
            >
              Load {Math.min(hiddenCount, PAGE_SIZE)} earlier turns ({hiddenCount} hidden)
            </button>
          </div>
        ) : null}

        <ol className="space-y-2.5">
          {visibleTurns.map((turn, i) => {
            const index = hiddenCount + i
            const mine = turn.speaker === 'me'
            // Neither side said it, so it sits in the middle and doesn't wear a
            // bubble — a note that looked like a message would be read back as
            // one at a glance, which is exactly the confusion it exists to avoid.
            // Advice the coach gave is centred for the same reason.
            const isContext = turn.speaker === 'context'
            const isCoach = turn.speaker === 'coach'
            const centred = isContext || isCoach
            const showing = isCoach && viewingAdvice === turn.id
            return (
              <li
                key={turn.id}
                ref={turn.id === jumpTo ? jumpRef : undefined}
                className={cn(
                  'group relative flex min-w-0 gap-3 rounded-lg',
                  centred ? 'flex-row justify-center' : mine ? 'flex-row-reverse' : 'flex-row',
                  // On at once, then fading: the transition is only there on the
                  // way out. A turn being moved wears it until it lands, then
                  // fades from where it landed.
                  lit === turn.id || moving === turn.id
                    ? 'bg-action-soft ring-6 ring-action-soft'
                    : 'transition duration-1000',
                )}
              >
                {/* Sits in the gap above this line and inserts before it, so
                    every position is reachable — the composer covers the end.
                    All three speakers, not just NOTE: inserting a missed message
                    was already possible via NOTE-then-change-the-who, but that's
                    a modal round trip to correct something the thread could just
                    have asked for. Invisible isn't gone: without
                    pointer-events-none they stay clickable across the full width
                    while reading as absent.

                    While a turn is being moved, the gap offers to put it there
                    instead — except the two either side of it, where it already
                    is. */}
                <span className="pointer-events-none absolute -top-2.5 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 opacity-0 transition focus-within:pointer-events-auto focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
                  {!isMoving ? (
                    (['them', 'me', 'context'] as Speaker[]).map((s) => (
                      <button
                        key={s}
                        onClick={() =>
                          setInserting({
                            before: turn.id,
                            turn: { id: crypto.randomUUID(), speaker: s, text: '' },
                          })
                        }
                        title={`Insert ${s === 'context' ? 'a note' : `a turn from ${speakerLabel(record, s)}`} here`}
                        className="flex items-center gap-0.5 rounded-full border border-dashed border-border bg-surface px-2 py-0.5 text-[10px] text-fg-3 transition hover:border-action hover:text-action"
                      >
                        <Plus size={9} />
                        {speakerLabel(record, s)}
                      </button>
                    ))
                  ) : index === movingIndex || index === movingIndex + 1 ? null : (
                    <button onClick={() => moveTo(turn.id)} className={MOVE_PILL}>
                      <MoveVertical size={9} />
                      Move here
                    </button>
                  )}
                </span>
                {/* The same number the model cites this turn by — `formatTurn`
                    renders `turn.number` into the prompt, so a `[14]` in a
                    profile is findable here. It was `hiddenCount + i + 1`, which
                    matched only because the prompt was equally positional: both
                    re-aimed together the moment a turn was inserted above. So the
                    column is in allocation order, not transcript order, and has
                    gaps — 60, 62, 61 down the page is correct.

                    No positional fallback, deliberately. Every path into
                    `record.turns` numbers them (`normalize` on read, `update`
                    before it commits to memory), and a guessed number here would
                    sit beside citations the coach wrote and disagree with them.
                    An empty cell is the honest failure. */}
                <span className="tabular mt-2 w-5 flex-none text-right font-mono text-[10px] text-neutral-300">
                  {turn.number}
                </span>
                <div
                  className={cn(
                    'min-w-0',
                    centred ? 'max-w-[min(560px,86%)] text-center' : 'max-w-[min(560px,78%)]',
                    mine && !centred && 'text-right',
                  )}
                >
                  {/* The question the answer belongs to. It already rides into
                      the prompt inside the line's label; without it here the
                      reader gets a three-word fragment with no subject. */}
                  {turn.asked ? (
                    <p className="mb-1 text-[11px] italic leading-snug text-fg-3">{turn.asked}</p>
                  ) : null}
                  {/* The bubble is the summary; the panel holds the drafts, the
                      reasoning and what to watch for. Clicking opens it there
                      rather than expanding inline — the advice was written to be
                      read next to the profile it came from, and a conversation
                      that unfolds into four hundred words stops being one. */}
                  {isCoach ? (
                    <button
                      onClick={() => onOpenAdvice?.(turn.id)}
                      className={cn(
                        'block w-full whitespace-pre-wrap break-words rounded-md border px-3 py-2 text-left text-[12.5px] leading-relaxed transition',
                        showing
                          ? 'border-action-300 bg-action-soft text-fg'
                          : 'border-dashed border-border bg-surface-sunken text-fg-2 hover:border-action-300 hover:bg-action-soft hover:text-fg',
                      )}
                    >
                      {turn.text}
                      <span className="mt-1.5 flex items-center gap-1 text-[10.5px] font-semibold text-action-700">
                        <Sparkles size={9} />
                        {showing ? 'shown in the panel' : 'see the drafts'}
                      </span>
                    </button>
                  ) : (
                    <div
                      className={cn(
                        'inline-block whitespace-pre-wrap break-words text-left text-[13.5px] leading-relaxed',
                        isContext
                          ? 'rounded-md border border-dashed border-border bg-surface-sunken px-3 py-1.5 text-[12.5px] text-fg-2'
                          : 'rounded-lg px-3.5 py-2',
                        !isContext &&
                          (mine
                            ? 'bg-ink text-white'
                            : 'border border-border bg-surface text-fg shadow-xs'),
                        // A description, not something said — set apart from a
                        // paragraph she wrote, which it would otherwise read as.
                        turn.photo && 'italic',
                      )}
                    >
                      {turn.text}
                    </div>
                  )}
                  {/* Under the bubble rather than inside it: it is something
                      tapped, not typed, and inside it would read as the end of
                      the sentence — which is how it was mistaken for one. */}
                  {turn.reactions?.trim() ? (
                    <div className={cn('mt-1', mine && 'text-right')}>
                      <span
                        className="inline-block rounded-full border border-border bg-surface px-2 py-px text-[12px] leading-snug shadow-xs"
                        title="A reaction on this message, not something that was said"
                      >
                        {turn.reactions.trim()}
                      </span>
                    </div>
                  ) : null}
                  <div
                    className={cn(
                      'mt-1 flex items-center gap-2 text-[10.5px] text-fg-3',
                      centred ? 'justify-center' : mine && 'justify-end',
                    )}
                  >
                    <span className="font-mono uppercase tracking-[0.1em]">
                      {speakerLabel(record, turn.speaker)}
                    </span>
                    {turn.photo ? (
                      <span
                        className="inline-flex items-center gap-1"
                        title="A description of a photo, not words anyone typed"
                      >
                        <ImageIcon size={11} />
                        photo
                      </span>
                    ) : null}
                    {turn.at ? <span>{turn.at}</span> : null}
                    {turn.channel && turn.channel !== 'text' ? (
                      <span className="inline-flex items-center gap-1">
                        {CHANNEL_ICON[turn.channel]}
                        {turn.channel === 'irl' ? 'in person' : 'call'}
                      </span>
                    ) : null}
                    {/* Hidden until hover, so it also has to appear on keyboard
                        focus.
                        Invisible isn't gone: without pointer-events-none, delete
                        stays clickable under the cursor while it reads as absent. */}
                    <span className="pointer-events-none flex items-center gap-1 opacity-0 transition focus-within:pointer-events-auto focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
                      {/* No edit on advice. It's a record of what was said to
                          the user, not something they wrote — rewriting it
                          would leave the panel showing drafts the summary above
                          no longer describes. Delete still works. */}
                      {isCoach ? null : (
                        <button
                          onClick={() => setEditing(turn)}
                          className="rounded p-0.5 hover:text-fg"
                          title="Edit"
                        >
                          <Pencil size={11} />
                        </button>
                      )}
                      <button
                        onClick={() => setMoving(moving === turn.id ? null : turn.id)}
                        className={cn('rounded p-0.5 hover:text-fg', moving === turn.id && 'text-action-700')}
                        title={moving === turn.id ? 'Cancel the move' : 'Move'}
                      >
                        <MoveVertical size={11} />
                      </button>
                      {/* Not evidence for a coach turn, as the insight panel's
                          delete of the same advice isn't: the coach's own line is
                          not something either person said. */}
                      <button
                        onClick={() =>
                          onChange((turns) => turns.filter((t) => t.id !== turn.id), {
                            evidence: turn.speaker !== 'coach',
                          })
                        }
                        className="rounded p-0.5 hover:text-no"
                        title="Delete"
                      >
                        <Trash2 size={11} />
                      </button>
                    </span>
                  </div>
                  {turn.note ? (
                    <p
                      className={cn(
                        'mt-1 break-words text-[11.5px] italic leading-snug text-fg-3',
                        mine && 'text-right',
                      )}
                    >
                      {turn.note}
                    </p>
                  ) : null}
                </div>
              </li>
            )
          })}
        </ol>
        {/* The one place no gap reaches: there's no line below the last to sit
            above. */}
        {isMoving && movingIndex < record.turns.length - 1 ? (
          <div className="mt-2.5 flex justify-center">
            <button onClick={() => moveTo(null)} className={MOVE_PILL}>
              <MoveVertical size={9} />
              Move to the end
            </button>
          </div>
        ) : null}
      </div>

      {/* Photos are pasted or dropped anywhere on the page, not just into this box:
          the listeners are on the document (see `usePhotoReader`). */}
      <div className="border-t border-border bg-surface-sunken px-5 py-3">
        <div className="mb-2 flex items-center gap-2">
          <div className="flex overflow-hidden rounded-md border border-border">
            {(['them', 'me', 'context'] as Speaker[]).map((s) => (
              <button
                key={s}
                onClick={() => setSpeaker(s)}
                title={s === 'context' ? "Something you know that nobody typed" : undefined}
                className={cn(
                  'px-3 py-1 text-[12px] font-semibold transition',
                  speaker === s ? 'bg-ink text-white' : 'bg-surface text-fg-3 hover:text-fg',
                )}
              >
                {speakerLabel(record, s)}
              </button>
            ))}
          </div>
          <Input
            value={at}
            onChange={(e) => setAt(e.target.value)}
            placeholder={isNote ? "when you found out — optional" : "when — 'Tue 9pm', 'next morning'"}
            className="h-8 max-w-[220px] text-[12.5px]"
          />
          {isNote ? null : (
            <>
              <Select
                value={channel}
                onChange={(c) => setChannel(c as Channel)}
                className="h-8 w-[130px] text-[12.5px]"
                options={[
                  { value: 'text', label: 'Text' },
                  { value: 'call', label: 'Call' },
                  { value: 'irl', label: 'In person' },
                ]}
              />
              <Input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="your note — tone, what you left out"
                className="h-8 flex-1 text-[12.5px]"
              />
            </>
          )}
        </div>
        <PhotoStrip reader={reader} />
        <div className="flex items-end gap-2">
          <Textarea
            // Tall enough to read a description in while checking it against the
            // thumbnail; two rows is for a message.
            rows={reader.photo.status === 'read' ? 7 : 2}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) add()
            }}
            placeholder={
              asPhoto
                ? 'What the photo shows…   (⌘↵ to add)'
                : isNote
                  ? `Something you know that isn't in the messages — ${record.name} said it on a call, a friend mentioned it, you remembered it.   (⌘↵ to add — or paste or drop a photo)`
                  : `What ${speaker === 'me' ? 'you' : record.name} said…   (⌘↵ to add — or paste or drop a photo)`
            }
            className="flex-1"
          />
          <PhotoPicker reader={reader} />
          <Button onClick={add} disabled={!text.trim() || reader.photo.status === 'reading'}>
            {isNote ? 'Add note' : 'Add turn'}
          </Button>
        </div>
        {/* The hand-written way in. A model reads a picture (the button above, a
            paste or a drop), but the one that is set up may not be able to — Qwen can't read
            images at all — and the user often knows what a picture shows anyway.
            It is the same kind of entry either way, so it is the same flag: filed
            as a description, read by the coach as a report, kept out of the word
            count. While a picture is attached the model's reading is what makes it
            one, so the box shows that and doesn't offer a choice it would ignore. */}
        <label
          className={cn(
            'mt-2 flex w-fit items-center gap-2 text-[11.5px]',
            asPhoto || reader.photo.status === 'read' ? 'text-fg-2' : 'text-fg-3',
            reader.photo.status === 'reading' || reader.photo.status === 'read'
              ? 'cursor-default'
              : 'cursor-pointer',
          )}
          title="Files this as a description of a photo rather than something anyone said: the coach reads it as a report, and it isn't counted as words they wrote."
        >
          <input
            type="checkbox"
            checked={asPhoto || reader.photo.status === 'read'}
            disabled={reader.photo.status === 'reading' || reader.photo.status === 'read'}
            onChange={(e) => setAsPhoto(e.target.checked)}
            className="h-3.5 w-3.5 accent-[var(--color-action)]"
          />
          <ImageIcon size={11} />
          This describes a photo
        </label>
      </div>

      {/* Keyed by turn, so reopening one you cancelled starts from the saved text. */}
      {editing ? (
        <EditTurnModal
          key={editing.id}
          turn={editing}
          record={record}
          onClose={() => setEditing(null)}
          onSave={(updated) => {
            onChange((turns) => turns.map((t) => (t.id === updated.id ? updated : t)))
            setEditing(null)
          }}
        />
      ) : null}

      {inserting ? (
        <EditTurnModal
          key={inserting.turn.id}
          turn={inserting.turn}
          record={record}
          isNew
          onClose={() => setInserting(null)}
          onSave={(created) => {
            if (created.text.trim()) {
              const before = inserting.before
              // Resolved when it lands, not when the pill was clicked. An anchor
              // that has since been deleted leaves nothing to sit above, so the
              // entry appends rather than landing somewhere arbitrary.
              onChange((turns) => {
                const next = [...turns]
                const at = next.findIndex((t) => t.id === before)
                next.splice(at < 0 ? next.length : at, 0, created)
                return next
              })
            }
            setInserting(null)
          }}
        />
      ) : null}

      {/* Mounted only while open, so each open starts with an empty box. */}
      {importing ? (
        <ImportModal
          record={record}
          onClose={() => setImporting(false)}
          onImport={(turns, mode) => {
            onChange((current) => (mode === 'replace' ? turns : [...current, ...turns]))
            setImporting(false)
          }}
        />
      ) : null}
    </section>
  )
}

function EditTurnModal({
  turn,
  record,
  isNew,
  onClose,
  onSave,
}: {
  turn: Turn
  record: DateRecord
  isNew?: boolean
  onClose: () => void
  onSave: (turn: Turn) => void
}) {
  const [draft, setDraft] = useState<Turn>(turn)
  const isNote = draft.speaker === 'context'
  const noun = isNote ? 'note' : 'turn'

  // A photo can be read into an existing turn, which is the only way an imported
  // `[image]` ever becomes something the coach can use: the importers can name a
  // picture and never see it. The description replaces the placeholder
  // (`placeDescription`), and the reader callbacks run long after the render that
  // made them, so they read the draft through a ref.
  const latest = useRef(draft)
  latest.current = draft
  const undo = useRef<((current: string) => string) | null>(null)
  const reader = usePhotoReader({
    inModal: true,
    onDescribed: (description) => {
      const placed = placeDescription(latest.current.text, description)
      undo.current = placed.undo
      setDraft((d) => ({ ...d, text: placed.text }))
    },
    onDiscarded: () => {
      const take = undo.current
      undo.current = null
      if (take) setDraft((d) => ({ ...d, text: take(d.text) }))
    },
  })
  const reading = reader.photo.status === 'reading'
  const read = reader.photo.status === 'read'
  // What the box would do if clicked, so it reads right whichever way it is set.
  // Nothing while a photo is held: the box is locked on, and a hint to untick a
  // box that won't untick is worse than none.
  const photoHint = read
    ? ''
    : draft.photo
      ? 'Untick it if this is actually their message.'
      : 'Tick it if this describes a picture rather than something said.'

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow={speakerLabel(record, draft.speaker)}
      title={`${isNew ? 'Add' : 'Edit'} ${noun}`}
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={onClose}>
            Cancel
          </Button>
          {/* Not mid-read: closing the dialog aborts it, and a description that was
              going to land would be lost to a click made a second too soon. A photo
              that has been read flags the turn, as adding one from the composer does;
              otherwise the flag is whatever the checkbox below left it. */}
          <Button
            variant="accent"
            size="sm"
            disabled={reading}
            onClick={() => onSave({ ...draft, photo: reader.photo.status === 'read' ? true : draft.photo })}
          >
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field
          label={
            draft.photo || reader.photo.status === 'read'
              ? 'What the photo shows'
              : isNote
                ? 'What you know'
                : 'Said'
          }
          hint={<PhotoPicker reader={reader} compact />}
        >
          <PhotoStrip reader={reader} />
          <Textarea
            rows={reader.photo.status === 'read' ? 8 : 5}
            value={draft.text}
            onChange={(e) => setDraft({ ...draft, text: e.target.value })}
          />
        </Field>
        {/* The flag is the user's to own — see `Turn.photo` for why it is sticky once
            set. Offered on every turn, not only on one that is already a photo: this
            is how a description written by hand gets filed as one, and how a turn
            imported as a bare `[image]` becomes a description with no model involved.
            A photo read into this dialog flags the turn on Save whatever the box
            says, so while one is held it shows that rather than offering a choice it
            would ignore. */}
        <label className={cn('flex items-start gap-2.5', read ? 'cursor-default' : 'cursor-pointer')}>
          <input
            type="checkbox"
            checked={!!draft.photo || read}
            disabled={read}
            onChange={(e) => setDraft({ ...draft, photo: e.target.checked ? true : undefined })}
            className="mt-0.5 h-3.5 w-3.5 accent-[var(--color-action)]"
          />
          <span className="text-[12.5px] leading-relaxed text-fg-2">
            <span className="font-semibold text-fg">A description of a photo</span> — not words
            anyone typed, so the coach reads it as a report and it isn't counted as something
            they said. {photoHint}
          </span>
        </label>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Who">
            <Select
              value={draft.speaker}
              // Switching an entry to a note drops the fields that only describe
              // speech, so saving can't leave a note carrying a channel — and
              // switching away drops `asked`, which is a note's alone. Left on,
              // it renders "asked: …" against a line she actually said.
              onChange={(next) =>
                setDraft(
                  next === 'context'
                    ? {
                        ...draft,
                        speaker: next,
                        channel: undefined,
                        note: undefined,
                        // A reaction is on a message; a note has nothing to react to.
                        reactions: undefined,
                      }
                    : { ...draft, speaker: next as Speaker, asked: undefined },
                )
              }
              options={[
                { value: 'them', label: speakerLabel(record, 'them') },
                { value: 'me', label: speakerLabel(record, 'me') },
                { value: 'context', label: speakerLabel(record, 'context') },
              ]}
            />
          </Field>
          <Field label={isNote ? 'When you found out' : 'When'}>
            <Input
              value={draft.at ?? ''}
              onChange={(e) => setDraft({ ...draft, at: e.target.value })}
            />
          </Field>
        </div>
        {isNote ? null : (
          <>
            {/* Its own field because it is not part of what was said: the
                importers used to leave it on the end of the text, and the coach
                read it as the end of the sentence. */}
            <Field label="Reaction" hint="emoji left on this message, not part of what was said">
              <Input
                value={draft.reactions ?? ''}
                onChange={(e) => setDraft({ ...draft, reactions: e.target.value || undefined })}
              />
            </Field>
            <Field label="Your note" hint="tone, body language, what didn't make it into text">
              <Input
                value={draft.note ?? ''}
                onChange={(e) => setDraft({ ...draft, note: e.target.value })}
              />
            </Field>
          </>
        )}
      </div>
    </Modal>
  )
}

function ImportModal({
  record,
  onClose,
  onImport,
}: {
  record: DateRecord
  onClose: () => void
  onImport: (turns: Turn[], mode: 'append' | 'replace') => void
}) {
  const [raw, setRaw] = useState('')
  const [source, setSource] = useState<SourceId | null>(null)
  // Blank means the whole history: the expensive answer is the honest default,
  // since a number picked for you silently drops the messages above it.
  const [last, setLast] = useState('')
  const [status, setStatus] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [fetching, setFetching] = useState(false)
  // A fetch outlives this component unless something stops it: the modal is
  // mounted only while open, so unmounting is every way out of it at once —
  // Cancel, the X, Escape, Append, Replace.
  const running = useRef<AbortController | null>(null)
  useEffect(() => () => running.current?.abort(), [])
  // Which fetch the UI is currently showing. Aborting only stops the *work*,
  // and only between passes — the pass already in flight still runs to its end
  // and still calls back — so every write below is gated on this instead of on
  // the abort having landed.
  const generation = useRef(0)

  // Find, scoped to the fetched log. The browser's own Cmd+F searches the whole
  // page, so on a modal laid over a conversation it answers with the very turns
  // the user opened this to replace — matches they can see, behind a dimmed
  // panel, and cannot act on. Captured here rather than by hiding the page
  // behind: that would also make the backdrop a blank rectangle.
  const [find, setFind] = useState('')
  const [finding, setFinding] = useState(false)
  const [at, setAt] = useState(0)
  const findBox = useRef<HTMLInputElement>(null)
  const logBox = useRef<HTMLTextAreaElement>(null)
  const backdrop = useRef<HTMLDivElement>(null)
  // One offscreen canvas for the whole modal, for `reveal`'s text measuring.
  // Built on first use rather than per call: the live-query effect reveals on
  // every keystroke, and each call was allocating a canvas to throw away. The
  // font is still re-read from computed style each time, so nothing is cached
  // that could go stale.
  const ruler = useRef<CanvasRenderingContext2D | null>(null)

  // The textarea can reserve space for a scrollbar inside its own content box;
  // the backdrop, which never scrolls, cannot. Where that space is real — a
  // platform with classic scrollbars, or macOS set to always show them — the
  // two wrap at different widths and drift a row apart, the same failure the
  // leading fix removed, reached by a different route. Measured rather than
  // assumed in either direction: on overlay scrollbars the gutter is 2px and
  // this does nothing.
  useLayoutEffect(() => {
    const box = logBox.current
    const layer = backdrop.current
    if (!box || !layer) return
    const border = parseFloat(getComputedStyle(box).borderRightWidth) || 0
    const gutter = box.offsetWidth - box.clientWidth - border * 2
    // `paddingLeft` is the untouched twin of the padding being overridden, so
    // the base comes from the layer itself and no spacing value is hardcoded.
    const base = parseFloat(getComputedStyle(layer).paddingLeft) || 0
    layer.style.paddingRight = gutter > 0.5 ? `${base + gutter}px` : ''
    // Bounded rather than run on every render: it reads layout and writes style,
    // which is a forced reflow, and the only thing that changes a gutter is the
    // log growing past the box.
  }, [raw, finding])

  // Where the log stops being new. Recomputed with the log because a fetch, an
  // edit and a paste all change the answer — but deferred, because it shapes
  // every line and a whole-history import is tens of thousands of them. The
  // banner is a summary of the log, not feedback on the keystroke, so it is
  // allowed to arrive a frame late rather than hold up the character.
  const settled = useDeferredValue(raw)
  const overlap = useMemo(
    () => findOverlap(settled, record.turns, record.name),
    [settled, record.turns, record.name],
  )
  // `overlap`'s offsets index `settled`, which lags `raw` by a render while the
  // log is being typed in. Painting or selecting them against the live text in
  // that window marks the wrong characters — the mark slides by the length of
  // the edit — so anything that *cuts* the log waits for the two to agree.
  // The banner itself keeps reading from `overlap`: its line number arriving a
  // frame late is the trade deferring it made, and blanking the whole row for
  // that frame would only turn a stale number into a flicker.
  const seam = settled === raw ? overlap : null

  // As typed, not lowercased: the regex below folds case per character, so a
  // match is always exactly `needle.length` long — the number every span here
  // is cut and selected with.
  const needle = find
  const hits = useMemo(() => {
    if (!needle) return []
    // A case-insensitive regex rather than `indexOf` over a lowercased copy:
    // lowercasing can change a string's length (`İ` becomes two code units), and
    // every offset after such a character then points one short of the match —
    // into the wrong span of a textarea that is about to be selected and marked.
    // The `g` regex reports non-overlapping matches, so "aa" in "aaaa" is two
    // and not three — the count has to mean the number of times Next stops.
    const re = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
    return Array.from(raw.matchAll(re), (m) => m.index)
  }, [raw, needle])

  /**
   * Select a span of the log and scroll it into the middle of the box.
   *
   * Deliberately does **not** focus the textarea. It used to, and that made
   * the find field unusable: the live-query effect reveals on every keystroke,
   * so the first character typed moved focus to the log with the match
   * selected, and the second character *replaced that match* — typing "hello"
   * silently edited four characters into a transcript about to be appended as
   * fact. Focus was only ever there to coax a native scroll-to-selection that
   * Chrome does not do anyway, and Chrome paints an unfocused selection grey,
   * so nothing is lost by leaving focus where the user put it.
   */
  function reveal(start: number, length: number) {
    const box = logBox.current
    if (!box) return
    box.setSelectionRange(start, start + length)
    // Chrome does not scroll a textarea to a programmatic selection — measured,
    // not assumed: focus-then-select, blur-focus-select and select-then-refocus
    // all leave `scrollTop` exactly where it was, so a match 100 lines down gets
    // selected somewhere the user can't see. The row is found by hand instead.
    const cs = getComputedStyle(box)
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5
    const inner = box.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)
    const ctx = (ruler.current ??= document.createElement('canvas').getContext('2d'))
    if (ctx) ctx.font = cs.font
    // Wrapped rows count toward the offset, and each line is *measured* rather
    // than counted: a character is not a column. RED logs are largely Chinese,
    // where every glyph is two columns wide even in a monospace face, so
    // `length / cols` put the target at half its true depth and the scroll
    // landed short by more than centring could absorb.
    const before = raw.slice(0, start).split('\n')
    // The line the match sits on is counted too, up to the match: a hit deep in
    // a long message is several wrapped rows below that line's first one, and
    // dropping the prefix put the scroll that many rows short — for exactly the
    // paragraph-length messages where centring has the least slack.
    const prefix = before.pop() ?? ''
    let rows = 0
    for (const line of before) {
      const width = ctx ? ctx.measureText(line).width : 0
      rows += width > 0 && inner > 0 ? Math.max(1, Math.ceil(width / inner)) : 1
    }
    if (ctx && inner > 0) rows += Math.floor(ctx.measureText(prefix).width / inner)
    box.scrollTop = Math.max(0, rows * lh - box.clientHeight / 2)
  }

  /**
   * Drop everything through the seam line, leaving only what is new.
   *
   * The banner has always said where the log stops being new; without this the
   * only way to act on it was to select those lines and delete them by hand,
   * which on a whole-history fetch is a lot of scrolling to do the thing you
   * were just told to do.
   *
   * Confirmed only when the seam is a resemblance rather than an exact match.
   * Above an exact seam the lines are provably already recorded, so there is
   * nothing to lose and a prompt is friction on the path the banner recommends;
   * below 1 the boundary is a guess, and a guess that discards a fetch which
   * can take the better part of an hour is worth one question.
   */
  function trimToSeam() {
    if (!seam) return
    if (
      seam.score < 1 &&
      !confirm(
        `Drop the first ${seam.line + 1} lines, keeping the ${seam.fresh} new one${seam.fresh > 1 ? 's' : ''}? The match is on wording, not an exact one.`,
      )
    ) {
      return
    }
    // Past the newline that ends the seam line. A seam on the last line slices
    // past the end, which is the empty log that says so.
    setRaw(raw.slice(seam.start + seam.length + 1))
  }

  // `at` is only reset when the query changes, but editing the log or running a
  // second fetch recomputes the matches under it — leaving a counter reading
  // "7 / 2". Clamped at the point of use so the number shown and the number
  // stepped from are the same one.
  const cursor = hits.length ? Math.min(at, hits.length - 1) : 0

  /**
   * The log, cut into the runs that get painted and the runs that don't.
   *
   * A textarea cannot colour its own contents, and Chrome does not paint an
   * unfocused selection — checked, after shipping a version that relied on it:
   * `setSelectionRange` with focus in the find field draws nothing at all. So
   * the highlight is a second copy of the text sitting behind the transparent
   * textarea, in the same font at the same width, wrapping identically, with a
   * background behind the runs that matter. Focus never has to move for it.
   *
   * Children are O(matches), not O(lines): the text between two marks is one
   * string node however long it is.
   */
  const painted = useMemo(() => {
    // Marks either side of the current match. Bounded because each is a DOM
    // node and a one-letter query on a whole history matches tens of thousands
    // of times; wide enough that scrolling never outruns it.
    const PAINT_SPAN = 400
    // The find owns the highlighter while it is in use; the seam gets it the
    // rest of the time. Two overlapping range sets would have to be merged, and
    // nobody is reading a seam marker while typing a query.
    const ranges = hits.length
      ? // A window around where the user is, not the first N. Capping at the
        // front meant match 501 stepped to a selection nothing painted — the
        // same invisible-match failure this layer exists to fix, moved behind a
        // threshold instead of removed.
        hits
          .slice(Math.max(0, cursor - PAINT_SPAN), cursor + PAINT_SPAN)
          .map((start) => ({
            start,
            end: start + needle.length,
            current: start === hits[cursor],
          }))
      : seam
        ? [{ start: seam.start, end: seam.start + seam.length, current: false }]
        : []
    if (!ranges.length) return null
    const out: ReactNode[] = []
    let cut = 0
    ranges.forEach((r, i) => {
      if (r.start > cut) out.push(raw.slice(cut, r.start))
      out.push(
        <mark
          key={i}
          className={cn(
            'rounded-[3px] text-transparent',
            r.current ? 'bg-action/35' : hits.length ? 'bg-action/15' : 'bg-warn/25',
          )}
        >
          {raw.slice(r.start, r.end)}
        </mark>,
      )
      cut = r.end
    })
    // The trailing newline keeps the last line scrollable to the same depth the
    // textarea reaches; without it the two can disagree by a row at the bottom.
    out.push(`${raw.slice(cut)}\n`)
    return out
  }, [raw, hits, needle.length, cursor, seam])

  /** Select the nth match, wrapping. */
  function jump(n: number) {
    if (!hits.length) return
    const i = ((n % hits.length) + hits.length) % hits.length
    setAt(i)
    reveal(hits[i]!, needle.length)
  }

  // The query changing makes every offset stale, so the first match is the only
  // honest place to be. Keyed on the query alone, deliberately: `hits` is
  // recomputed in the same render, so it is already the new one here — and
  // adding it would re-run this on every edit to the log, throwing the user
  // back to match 1 mid-review.
  useEffect(() => {
    setAt(0)
    if (hits.length) jump(0)
  }, [needle])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'f') return
      e.preventDefault()
      setFinding(true)
      // Next frame, because the field may not exist yet on the first press.
      requestAnimationFrame(() => findBox.current?.select())
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  // Memoised: this runs on every keystroke, and a pasted thread can be long.
  const parsed = useMemo(
    () => (raw.trim() ? parsePastedLog(raw, record.name) : []),
    [raw, record.name],
  )

  const active = SOURCES.find((s) => s.id === source)

  // The remembered count lands a tick after mount, so it must not overwrite a
  // number the user has already started typing.
  const typedLast = useRef(false)
  useEffect(() => {
    void getImportLast().then((v) => {
      if (v && !typedLast.current) setLast(v)
    })
  }, [])

  // Switching tabs drops whatever the last fetch said: an error or a "142
  // messages" line describes a source you are no longer looking at. It also
  // ends that fetch rather than leaving it to finish into a source nobody is
  // looking at, and takes the spinner with it — nothing is running any more.
  function selectSource(id: SourceId | null) {
    generation.current++
    running.current?.abort()
    setFetching(false)
    setSource(id)
    setError(null)
    setStatus(null)
  }

  /**
   * Stop the fetch and stay where you are.
   *
   * Clicking the active source's own tab already did this — `selectSource`
   * aborts — but a tab that reads as the one you are already on is not
   * somewhere anyone looks for a cancel, which left "close the modal" as the
   * only obvious way out of a read that can run for the better part of an hour.
   *
   * Bumping the generation is what makes the in-flight pass's `onProgress`
   * stop writing over this status; the abort is only observed at the next pass
   * boundary, so the two resumable sources keep driving the tab for up to one
   * more pass, and Instagram, RED and Discord to the end of their single one.
   */
  function stopFetch() {
    generation.current++
    running.current?.abort()
    setFetching(false)
    setError(null)
    setStatus('Stopped — nothing was imported.')
  }

  /** What the last fetch put in the box, so an edit can be told from a paste. */
  const fetched = useRef('')

  async function fetchFrom(def: SourceDef) {
    // A second fetch overwrites the box, and by then the box may hold work: a
    // run trimmed, a mangled line repaired. Guarded like Replace all, and only
    // when there is something to lose — an untouched log, or one this fetch put
    // there itself, is replaced without ceremony.
    if (raw.trim() && raw !== fetched.current && !confirm('Replace what is in the box? Your edits to it will be lost.')) {
      return
    }
    // Blank or 0 means the whole history — the expensive answer, so it has to
    // be asked for rather than fallen into. Which is why anything else that
    // isn't a count ("5o", "50 msgs") is refused here instead of read as 0:
    // `Number` made it NaN, NaN made it 0, and a typo in the box started a
    // minutes-long read of everything, with nothing saying why.
    const typed = last.trim()
    if (typed && !/^\d+$/.test(typed)) {
      setError(`"${typed}" isn't a number of messages — a whole number, or blank for all.`)
      setStatus(null)
      return
    }
    const n = Number(typed) || 0
    setFetching(true)
    setError(null)
    setStatus('Looking for the tab…')
    // Whatever was running loses the tab to this fetch, so it is ended rather
    // than merely dropped. The Fetch/Stop swap makes a double-click unreachable
    // today, but Fetch → Stop → Fetch is not: Stop only lands at the next pass
    // boundary, and `importFromSource` queues this fetch behind that pass on
    // the same tab, so the abort is what keeps the wait to at most one pass.
    running.current?.abort()
    const controller = new AbortController()
    running.current = controller
    const mine = ++generation.current
    // Two ways to stop being the fetch the UI is showing: another source was
    // picked (a newer generation), or this one was cancelled. The abort half
    // matters because a pass already in flight still finishes — so a fetch the
    // user walked away from could complete on that last pass, exit the loop
    // without ever rechecking the signal, and persist its count and its log
    // into a modal that has closed.
    const current = () => generation.current === mine && !controller.signal.aborted
    try {
      const result = await importFromSource(
        def,
        n,
        (found) => {
          if (current()) setStatus(`${found} messages so far…`)
        },
        controller.signal,
      )
      if (!current()) return
      // Stored on the way out, so what comes back next time is a count that
      // actually ran — not one from an attempt that died on "no tab open".
      void setImportLast(n ? String(n) : '')
      fetched.current = result.text
      setRaw(result.text)
      setStatus(
        [
          `${result.count} messages`,
          result.peer ? `from ${result.peer}` : null,
          result.note,
        ]
          .filter(Boolean)
          .join(' · '),
      )
    } catch (e) {
      // Cancelling is something the user did, not something that went wrong.
      if ((e as Error).name === 'AbortError' || !current()) return
      setError((e as Error).message)
      setStatus(null)
    } finally {
      if (current()) setFetching(false)
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      wide
      eyebrow="Import"
      title="Import a conversation"
      footer={
        <>
          <span className="mr-auto text-[12px] text-fg-3">
            {parsed.length ? `${parsed.length} turns found` : 'Nothing recognised yet'}
          </span>
          <Button variant="secondary" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={!parsed.length}
            onClick={() => {
              // Same guard as Clear, for the same reason: this discards the
              // recorded conversation and nothing gets it back.
              if (
                !record.turns.length ||
                confirm(
                  `Replace all ${record.turns.length} recorded turns with these ${parsed.length}? This can't be undone.`,
                )
              ) {
                onImport(parsed, 'replace')
              }
            }}
          >
            Replace all
          </Button>
          <Button
            variant="accent"
            size="sm"
            disabled={!parsed.length}
            onClick={() => onImport(parsed, 'append')}
          >
            Append
          </Button>
        </>
      }
    >
      {/* Everything on this row holds its width, and what doesn't fit wraps under
          rather than squeezing — left to itself flexbox squeezed the tab strip and
          clipped a label to one letter. The hint for the count lives in the
          paragraph below instead of beside the box: it used to sit here and
          absorb whatever width was left, the only part of the row that could give,
          and with six sources the fixed parts leave it 32px — a word a line, and a
          row twice as tall. The height is held at one line of the box whether or
          not a source is picked, so choosing one doesn't nudge the whole modal
          down.
          The strip wraps too, and that takes both classes: it can't shrink, so
          once the row is narrower than it (about 490px of window) it had nothing
          to give and stuck out, and because the modal body scrolls vertically the
          overflow turned into a horizontal scrollbar across the whole body.
          `flex-wrap` alone does nothing — `shrink-0` keeps the strip at its full
          width, so it never has less room than it needs — and `max-w-full` is
          what gives it less. */}
      <div className="mb-3 flex min-h-10 flex-wrap items-center gap-x-2 gap-y-2">
        <div className="flex max-w-full shrink-0 flex-wrap overflow-hidden rounded-md border border-border">
          <button
            onClick={() => selectSource(null)}
            className={cn(
              'px-3 py-1 text-[12px] font-semibold whitespace-nowrap transition',
              source === null ? 'bg-ink text-white' : 'bg-surface text-fg-3 hover:text-fg',
            )}
          >
            Paste
          </button>
          {SOURCES.map((s) => (
            <button
              key={s.id}
              onClick={() => selectSource(s.id)}
              className={cn(
                'border-l border-border px-3 py-1 text-[12px] font-semibold whitespace-nowrap transition',
                source === s.id ? 'bg-ink text-white' : 'bg-surface text-fg-3 hover:text-fg',
              )}
            >
              {s.label}
            </button>
          ))}
        </div>
        {active ? (
          <>
            <Input
              value={last}
              onChange={(e) => {
                typedLast.current = true
                setLast(e.target.value)
              }}
              placeholder="all"
              className="h-8 w-[92px] shrink-0 text-[12.5px]"
              aria-label="How many recent messages"
            />
            {fetching ? (
              <Button variant="secondary" size="sm" className="ml-auto shrink-0" onClick={stopFetch}>
                <Spinner /> Stop
              </Button>
            ) : (
              <Button
                variant="accent"
                size="sm"
                className="ml-auto shrink-0"
                onClick={() => fetchFrom(active)}
              >
                <Download size={13} /> Fetch
              </Button>
            )}
          </>
        ) : null}
      </div>

      {active ? (
        <p className="mb-3 text-[12.5px] leading-relaxed text-fg-3">
          Reads the conversation you have open in your {active.label} tab, straight from the page —
          the only thing it talks to is {active.label} itself. Open {active.where}, click into the
          chat, then Fetch. The box takes how many of the most recent messages to read — blank
          reads the whole history. The log lands below for you to check before it goes in.
          {active.id === 'telegram' ? (
            <>
              {' '}
              Telegram only loads history cleanly in one direction, so a capped fetch climbs backwards
              and can skip on a long haul — leave the count blank for the slower, complete read.
            </>
          ) : null}
        </p>
      ) : (
        <p className="mb-3 text-[12.5px] leading-relaxed text-fg-3">
          One message per line, labelled. <code className="font-mono text-fg-2">Me:</code> for you;{' '}
          <code className="font-mono text-fg-2">{record.name}:</code>,{' '}
          <code className="font-mono text-fg-2">Them:</code>, or{' '}
          <code className="font-mono text-fg-2">Her:</code>/
          <code className="font-mono text-fg-2">Him:</code> for them. Unlabelled lines join the
          message above, so multi-line texts survive. Add a timestamp in brackets right after the
          label if you have one — <code className="font-mono text-fg-2">Me [Tue 9pm]:</code> —
          free-form, same as the "when" field below; it's optional and safe to leave off.
        </p>
      )}

      {error ? (
        <p className="mb-3 rounded-md border border-no-strong/30 bg-no-soft px-3 py-2 text-[12.5px] leading-relaxed text-no-strong">
          {error}
        </p>
      ) : status ? (
        <p className="mb-3 text-[12px] text-fg-3">{status}</p>
      ) : null}

      {overlap ? (
        <p className="mb-3 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[12px] text-fg-3">
          <span>
            {overlap.score === 1 ? 'Already recorded' : 'Looks already recorded'} through line{' '}
            <span className="font-semibold text-fg-2">{overlap.line + 1}</span>
            {overlap.back
              ? ` (your last ${overlap.back} recorded turn${overlap.back > 1 ? "s aren't" : " isn't"} in this log)`
              : ''}{' '}—{' '}
            {/* "of text": `fresh` skips blank lines, so a blank-separated paste
                shows more rows below the seam than the number says. */}
            {overlap.fresh
              ? `the ${overlap.fresh} line${overlap.fresh > 1 ? 's' : ''} of text below ${overlap.fresh > 1 ? 'are' : 'is'} new.`
              : 'nothing below it is new.'}
          </span>
          {/* The match is a resemblance, not a fact — the recorded turn may have
              been typed by hand — so the way to check it is to go and look. */}
          <button
            type="button"
            // No-op for the frame where the seam was found in text the box has
            // since moved on from; a click that lands nowhere beats one that
            // selects the wrong line.
            onClick={() => seam && reveal(seam.start, seam.length)}
            className="font-semibold text-action underline-offset-2 hover:underline"
          >
            Show me
          </button>
          {/* Only when there is something below the seam to keep: trimming to a
              seam with nothing new empties the box, which reads as the fetch
              having failed rather than as "you already have all of this". */}
          {seam && seam.fresh ? (
            <button
              type="button"
              onClick={trimToSeam}
              className="font-semibold text-action underline-offset-2 hover:underline"
            >
              Trim above it
            </button>
          ) : null}
          {overlap.score < 1 ? (
            <span className="text-fg-3">Matched on wording, so check before appending.</span>
          ) : null}
        </p>
      ) : null}

      {finding ? (
        <div className="mb-2 flex items-center gap-2">
          <Input
            ref={findBox}
            value={find}
            onChange={(e) => setFind(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                jump(e.shiftKey ? cursor - 1 : cursor + 1)
              }
              // Escape steps out one layer at a time — clear the query, then
              // close the find bar — and never reaches the modal from here: it
              // listens for Escape on the window, and losing a fetched log to
              // the second of two quick presses meant for the search field is
              // not a trade anyone would make. Letting an empty box pass it
              // through was exactly that trade.
              if (e.key === 'Escape') {
                e.stopPropagation()
                if (find) setFind('')
                else setFinding(false)
              }
            }}
            placeholder="Find in the log"
            className="h-8 flex-1 text-[12.5px]"
            aria-label="Find in the imported log"
          />
          <span className="min-w-[64px] text-[11.5px] tabular-nums text-fg-3">
            {!find ? '' : hits.length ? `${cursor + 1} / ${hits.length}` : 'no matches'}
          </span>
          <Button variant="secondary" size="sm" disabled={!hits.length} onClick={() => jump(cursor - 1)}>
            Prev
          </Button>
          <Button variant="secondary" size="sm" disabled={!hits.length} onClick={() => jump(cursor + 1)}>
            Next
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              setFinding(false)
              setFind('')
            }}
          >
            Done
          </Button>
        </div>
      ) : null}

      <div className="relative rounded-md bg-surface">
        <div
          ref={backdrop}
          aria-hidden
          className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words rounded-md border border-transparent px-3 py-2 font-mono text-[12.5px] leading-relaxed text-transparent"
        >
          {painted}
        </div>
        <Textarea
          ref={logBox}
          rows={14}
          // The backdrop only lines up while it shows the same text at the same
          // offset, so the textarea hands over its scroll on every change to it.
          onScroll={(e) => {
            const b = backdrop.current
            if (!b) return
            b.scrollTop = e.currentTarget.scrollTop
            b.scrollLeft = e.currentTarget.scrollLeft
          }}
          value={raw}
          onChange={(e) => setRaw(e.target.value)}
          // `leading-relaxed` and `block` are load-bearing, not decoration. The
          // base already sets the leading, but `tailwind-merge` reads a v4
          // `text-*` as owning line-height too, so `text-[12.5px]` silently
          // dropped it and the two layers computed 1.5 against 1.625 — the
          // highlight drifting a row lower every twelve lines. `block` removes
          // the inline-block line box that made the backdrop 5px the taller.
          className="relative block bg-transparent font-mono text-[12.5px] leading-relaxed"
          placeholder={`Me [Sat 11pm]: hey — how was the thing on Saturday?\n${record.name} [Sun 9am]: honestly a disaster, my sister showed up late and then\nmade it everyone's problem\nMe: oh no. the classic`}
        />
      </div>
      {parsed.length ? (
        <div className="mt-3 space-y-1.5">
          <Eyebrow>Preview</Eyebrow>
          {parsed.slice(0, 6).map((t) => (
            <div key={t.id} className="flex gap-2 text-[12.5px]">
              <Chip tone={t.speaker === 'me' ? 'action' : 'live'}>
                {speakerLabel(record, t.speaker)}
              </Chip>
              {t.at ? <span className="flex-none text-[11px] text-fg-3">{t.at}</span> : null}
              <span className="line-clamp-1 text-fg-2">{t.text}</span>
              {t.reactions ? (
                <span className="flex-none" title="A reaction on this message">
                  {t.reactions}
                </span>
              ) : null}
            </div>
          ))}
          {parsed.length > 6 ? (
            <p className="text-[11.5px] text-fg-3">+{parsed.length - 6} more</p>
          ) : null}
        </div>
      ) : null}
    </Modal>
  )
}
