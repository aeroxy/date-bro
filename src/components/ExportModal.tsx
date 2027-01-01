import { useMemo, useState } from 'react'
import { Check, Copy, Download, FileDown } from 'lucide-react'

import { profileWords } from '@/coach/profile'
import { exportFilename, recordToMarkdown } from '@/lib/export-markdown'
import type { DateRecord } from '@/types/date'
import { Button } from './ui/Button'
import { Modal } from './ui/Modal'

export function ExportButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="rounded-md p-2 text-fg-3 transition hover:bg-surface-muted hover:text-fg"
      title="Export everything as markdown"
    >
      <FileDown size={15} />
    </button>
  )
}

/**
 * The document in runs of forty whole lines, each keeping its final newline.
 * Chrome ends a block with a newline only where the text didn't, so selecting
 * across these copies exactly what one unbroken run of text would.
 */
const blocksOf = (text: string) => text.match(/(?:[^\n]*\n){1,40}|[^\n]+/g) ?? []

/**
 * The whole record as one markdown document, to keep or to paste somewhere else.
 *
 * It shows the text rather than just offering two buttons, and that is the point
 * of the modal existing at all: this is everything the app knows about a person,
 * about to leave it. Seeing it is what makes handing it to another chat a
 * decision rather than a guess — and read-only, because the document is derived,
 * so an edit here would have nowhere to go.
 *
 * Built on render rather than held in state: a rebuild replaces `record`
 * wholesale, and a copy taken on open would quietly hand over the version from
 * before it landed.
 */
export function ExportModal({
  open,
  record,
  onClose,
}: {
  open: boolean
  record: DateRecord
  onClose: () => void
}) {
  // What was copied, not that something was. Same hazard the comment above is
  // about: a run landing mid-tick replaces `record`, `markdown` rebuilds under
  // it, and a boolean would leave the tick asserting that *this* text is on the
  // clipboard when the copied version is already gone.
  const [copied, setCopied] = useState<string | null>(null)
  const markdown = open ? recordToMarkdown(record) : ''
  const blocks = useMemo(() => blocksOf(markdown), [markdown])
  const isCopied = copied !== null && copied === markdown

  const download = () => {
    const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = url
    link.download = exportFilename(record)
    link.click()
    // Not revoked inline: the click is synchronous, the read the browser does of
    // the blob behind it is not, and revoking first cancels the download.
    //
    // `0` rather than a longer "safety" delay, which is a recurring review
    // suggestion and would buy nothing. Revocation drops the URL→Blob mapping for
    // *future* resolutions; a fetch that has already started holds its own
    // reference to the Blob, so it cannot be severed once running, and no amount
    // of main-thread load changes that. What `0` actually leans on is that the
    // click's task and the timer's task run in queue order, which is ordering
    // *between* task sources and therefore not something the spec promises — so a
    // bigger number would only widen an unspecified window, not close it. The fix
    // that would close it is `chrome.downloads.download()`, whose callback fires
    // once the download is accepted; it needs the `downloads` permission, which is
    // more than a text file this size is worth.
    setTimeout(() => URL.revokeObjectURL(url), 0)
  }

  const copy = () => {
    navigator.clipboard
      .writeText(markdown)
      .then(() => {
        setCopied(markdown)
        setTimeout(() => setCopied(null), 1600)
      })
      // Rejects when the document isn't focused. Nothing to say about it — the
      // tick doesn't appear, and the text is still on screen to select by hand.
      .catch(() => {})
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      wide
      eyebrow="Export"
      title={`Everything about ${record.name || 'them'}, as markdown`}
      footer={
        <>
          <span className="mr-auto text-[12px] text-fg-3">
            {profileWords(markdown)} words · {exportFilename(record)}
          </span>
          <Button variant="secondary" size="sm" onClick={copy}>
            {isCopied ? <Check size={13} className="text-yes" /> : <Copy size={13} />}
            {isCopied ? 'Copied' : 'Copy'}
          </Button>
          <Button variant="accent" size="sm" onClick={download}>
            <Download size={13} /> Download
          </Button>
        </>
      }
    >
      <p className="mb-3 text-[12px] leading-relaxed text-fg-3">
        The facts, both profiles with what they're based on, the whole conversation, and the
        research notes. Nothing here is sent anywhere — it's built in this tab.
      </p>
      {/* Blocks, because of accessibility mode, which any Mac app that reads the
          screen (dictation, window tools) turns on for the whole browser. Chrome
          then describes the text to that app in units of one text node, and a
          long history in a single node froze the page for over a second. Out of
          view, a block is skipped until it's needed, yet Cmd+F and a selection
          still reach it: a list that rendered only what's on screen would lose
          both. The height is a guess at a block not yet seen, for the scrollbar. */}
      <pre className="whitespace-pre-wrap break-words rounded-md border border-border bg-surface-sunken px-3.5 py-3 text-[11.5px] leading-relaxed text-fg-2">
        {blocks.map((block, i) => (
          <div key={i} className="[contain-intrinsic-size:auto_960px] [content-visibility:auto]">
            {block}
          </div>
        ))}
      </pre>
    </Modal>
  )
}
