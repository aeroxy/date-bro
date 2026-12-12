import { useState } from 'react'
import { FolderSync } from 'lucide-react'

import { ago } from '@/lib/ago'
import { cn } from '@/lib/cn'
import {
  allowFolder,
  chooseFolder,
  syncFolderNow,
  unlinkFolder,
  useFolderStatus,
  type FolderStatus,
} from '@/lib/sync/link'
import { Button } from './ui/Button'
import { Eyebrow } from './ui/Card'

type Linked = Exclude<FolderStatus, { state: 'unsupported' | 'off' }>

function stateLine(status: Linked): string {
  switch (status.state) {
    case 'needs-access':
      return 'Paused until you allow it again.'
    case 'syncing':
      return 'Syncing…'
    case 'synced':
      return `Synced ${ago(status.at)}.`
    case 'failed':
      return status.message
  }
}

/**
 * The foot of Settings: the folder this browser keeps in step with (see
 * `sync/link.ts`). It acts at once rather than on Save, like nothing above it,
 * because there is no draft of a folder.
 */
export function FolderSection() {
  const status = useFolderStatus()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Started inside the click, with nothing awaited first: the picker and the
  // permission prompt both refuse to open outside one.
  const act = (work: () => Promise<void>) => () => {
    setBusy(true)
    setError(null)
    work()
      .catch((e: unknown) => setError((e as Error).message))
      .finally(() => setBusy(false))
  }

  return (
    <div className="border-t border-border pt-4">
      <Eyebrow className="mb-1.5 block">Sync folder</Eyebrow>
      {status.state === 'unsupported' ? (
        <p className="text-[12.5px] leading-relaxed text-fg-2">
          This browser can't link a folder.
          {'brave' in navigator
            ? ' In Brave, turn on brave://flags/#file-system-access-api and relaunch it.'
            : ' Chrome and Edge can.'}
        </p>
      ) : status.state === 'off' ? (
        <>
          <p className="text-[12.5px] leading-relaxed text-fg-2">
            Keep everyone, your model profiles (API keys included) and the coach in a folder as well.
            Link the same folder in another browser, or keep it in Dropbox, iCloud Drive or OneDrive
            for another computer, and they stay in step. A folder that already has some is merged
            with this browser, and nobody is dropped.
          </p>
          <Button variant="secondary" size="sm" className="mt-2.5" onClick={act(chooseFolder)} disabled={busy}>
            <FolderSync size={13} />
            Choose folder…
          </Button>
          <p className="mt-1.5 text-[11.5px] leading-snug text-fg-3">
            Pick a folder of its own, or one to make it in: the browser won't hand over Documents,
            Desktop or Downloads themselves.
          </p>
        </>
      ) : (
        <>
          <p role="status" className="flex flex-wrap items-baseline gap-x-2 text-[12.5px] leading-relaxed">
            <span className="font-semibold text-fg">{status.folder}</span>
            <span
              className={cn(
                'text-fg-3',
                status.state === 'needs-access' && 'text-warn-strong',
                status.state === 'failed' && 'break-words text-no',
              )}
            >
              {stateLine(status)}
            </span>
          </p>
          {status.state === 'needs-access' ? (
            <p className="mt-1 text-[11.5px] leading-snug text-fg-3">
              Browsers ask again after a restart. Choose "Allow on every visit" and this one won't.
            </p>
          ) : null}
          <div className="mt-2.5 flex flex-wrap gap-2">
            {status.state === 'needs-access' ? (
              <Button variant="secondary" size="sm" onClick={act(allowFolder)} disabled={busy}>
                Allow
              </Button>
            ) : status.state === 'failed' ? (
              <Button variant="secondary" size="sm" onClick={act(syncFolderNow)} disabled={busy}>
                Try again
              </Button>
            ) : null}
            <Button variant="ghost" size="sm" onClick={act(chooseFolder)} disabled={busy}>
              Change…
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={act(unlinkFolder)}
              disabled={busy}
              title="Stops syncing. Nothing is deleted, here or in the folder."
            >
              Unlink
            </Button>
          </div>
        </>
      )}
      {error ? <p className="mt-2 break-words text-[11.5px] leading-snug text-no">{error}</p> : null}
    </div>
  )
}

/**
 * Shown in the rail's header while syncing has stopped, the one place always on
 * screen: a sync that stops quietly reads as one still running, until the other
 * browser turns out not to have what was typed here.
 */
export function FolderNudge() {
  const status = useFolderStatus()
  if (status.state !== 'needs-access' && status.state !== 'failed') return null
  const paused = status.state === 'needs-access'
  const label = paused
    ? `Syncing with ${status.folder} is paused. Click to allow it again.`
    : `Syncing with ${status.folder} stopped: ${status.message} Click to try again.`
  return (
    <button
      // Straight from the click: `allowFolder` asks the browser, which needs one.
      onClick={() => void (paused ? allowFolder() : syncFolderNow())}
      className={cn('rounded-md p-1 transition hover:bg-surface-muted', paused ? 'text-warn-strong' : 'text-no')}
      title={label}
      aria-label={label}
    >
      <FolderSync size={15} />
    </button>
  )
}
