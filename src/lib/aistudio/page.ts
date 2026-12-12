export type PageCall =
  | { op: 'probe' }
  | {
      op: 'mint'
      digest: string
      authUser: number
      forceRefresh?: boolean
      waaUrl: string
      waaApiKey: string
      waaRequestKey: string
      defaultApiKey: string
    }

export interface Probe {
  /** The tab is on AI Studio rather than a sign-in page. */
  onStudio: boolean
  /** `kPYdqb` from the bootstrap script: false means signed out, null means still loading. */
  signedIn: boolean | null
  /** `window.botguard.a` has loaded and is ready to run a WAA bytecode challenge. */
  botguardReady: boolean
}

export interface PageAnswers {
  probe: Probe
  mint: { token: string; apiKey: string }
}

export type PageResult = ({ ok: true } & Partial<PageAnswers[keyof PageAnswers]>) | { error: string }

/**
 * Runs inside the background `aistudio.google.com` tab (MAIN world). Everything
 * is inlined: `chrome.scripting` serializes this function, so it cannot close
 * over runtime imports or module-level variables.
 *
 * The tab only hosts AI Studio's BotGuard runtime (`window.botguard.a`): we
 * bootstrap a WAA VM per `authUser` via `Waa/Create` and call its `snapshot`
 * callback over the SHA-256 content digest. The actual `GenerateContent` fetch
 * runs directly from the app page (`bridge.ts`).
 */
export async function aistudioPage(call: PageCall): Promise<PageResult> {
  type SnapFn = (cb: (token: string) => void, args: unknown[]) => void
  type Entry = { snap: SnapFn; dispose?: () => void; createdAt: number }
  type State = {
    snaps: Record<number, Entry | undefined>
    inflight: Record<number, Promise<Entry> | undefined>
  }
  type BotGuardGlobal = { a?: (...args: unknown[]) => unknown; [key: string]: unknown }

  const w = window as unknown as { __dateBroAIS?: State; [key: string]: unknown }
  const state: State = (w.__dateBroAIS ??= { snaps: {}, inflight: {} })
  const SNAP_TTL_MS = 6 * 60 * 60_000

  const readBootstrap = (): { apiKey: string | null; signedIn: boolean | null } => {
    for (const s of document.querySelectorAll('script')) {
      const t = s.textContent || ''
      if (!t.includes('WIu0Nc')) continue
      try {
        const parsed = JSON.parse(t) as { WIu0Nc?: unknown; kPYdqb?: unknown }
        return {
          apiKey: typeof parsed.WIu0Nc === 'string' ? parsed.WIu0Nc : null,
          signedIn: typeof parsed.kPYdqb === 'boolean' ? parsed.kPYdqb : null,
        }
      } catch {
        // Not the JSON bootstrap tag.
      }
    }
    return { apiKey: null, signedIn: null }
  }

  const getCookie = (name: string): string | null => {
    const prefix = `${name}=`
    for (const part of document.cookie.split(';')) {
      const s = part.trim()
      if (s.startsWith(prefix)) return s.slice(prefix.length)
    }
    return null
  }

  const sha1Hex = async (text: string): Promise<string> => {
    const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text))
    return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('')
  }

  const buildAuth = async (): Promise<string> => {
    const origin = 'https://aistudio.google.com'
    const ts = Math.floor(Date.now() / 1000)
    const parts: string[] = []
    const base = getCookie('SAPISID') || getCookie('__Secure-3PAPISID')
    if (base) parts.push(`SAPISIDHASH ${ts}_${await sha1Hex(`${ts} ${base} ${origin}`)}`)
    const s1 = getCookie('__Secure-1PAPISID')
    if (s1) parts.push(`SAPISID1PHASH ${ts}_${await sha1Hex(`${ts} ${s1} ${origin}`)}`)
    const s3 = getCookie('__Secure-3PAPISID')
    if (s3) parts.push(`SAPISID3PHASH ${ts}_${await sha1Hex(`${ts} ${s3} ${origin}`)}`)
    return parts.join(' ')
  }

  const loadedBotGuardKey = (): string | null => {
    for (const entry of performance.getEntriesByType('resource')) {
      const match = entry.name.match(/\/js\/bg\/([^.]+)\.js/)
      if (match?.[1]) return match[1]
    }
    return null
  }

  switch (call.op) {
    case 'probe': {
      const bg = w.botguard as BotGuardGlobal | undefined
      const boot = readBootstrap()
      return {
        ok: true,
        onStudio: location.hostname === 'aistudio.google.com',
        signedIn: boot.signedIn,
        botguardReady: typeof bg?.a === 'function',
      }
    }

    case 'mint': {
      const initVm = async (): Promise<Entry> => {
        const auth = await buildAuth()
        if (!auth) {
          throw new Error(
            'AI Studio wants you to sign in. Open aistudio.google.com in this browser, sign in, then try again.',
          )
        }

        const loadedKey = loadedBotGuardKey()
        const waaBody = loadedKey ? [call.waaRequestKey, loadedKey] : [call.waaRequestKey]
        const waaResp = await fetch(call.waaUrl, {
          method: 'POST',
          credentials: 'include',
          headers: {
            'content-type': 'application/json+protobuf',
            'x-user-agent': 'grpc-web-javascript/0.1',
            'x-goog-api-key': call.waaApiKey,
            'x-goog-authuser': String(call.authUser),
            authorization: auth,
          },
          body: JSON.stringify(waaBody),
        })
        if (!waaResp.ok) {
          throw new Error(`WAA bootstrap failed (HTTP ${waaResp.status}).`)
        }
        const waaJson = (await waaResp.json()) as unknown[]
        if (typeof waaJson[1] !== 'string' || !waaJson[1]) {
          throw new Error('WAA bootstrap returned no challenge payload.')
        }

        // `Waa/Create` encodes its `fBb` JSPB challenge by shifting each UTF-8 byte by -97.
        const decodedBytes = Uint8Array.from(atob(waaJson[1]), (c) => (c.charCodeAt(0) + 97) & 0xff)
        const challenge = JSON.parse(new TextDecoder().decode(decodedBytes)) as unknown[]
        const program = challenge[4]
        const globalName = typeof challenge[5] === 'string' && challenge[5] ? challenge[5] : 'botguard'
        if (typeof program !== 'string' || program.length < 4) {
          throw new Error('WAA challenge contained no BotGuard program.')
        }

        const bg = w[globalName] as BotGuardGlobal | undefined
        if (!bg || typeof bg.a !== 'function') {
          throw new Error(`BotGuard runtime window.${globalName}.a is not loaded yet.`)
        }
        const vmSlot = `${program.slice(0, 3)}_`
        if (typeof bg[vmSlot] !== 'function') {
          throw new Error(`BotGuard script version mismatch (missing ${vmSlot}); reload the AI Studio tab.`)
        }

        const noop = () => {}
        const { snap, dispose } = await new Promise<{ snap: SnapFn; dispose?: () => void }>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('BotGuard VM initialization timed out.')), 15_000)
          try {
            bg.a!(
              program,
              (s: SnapFn, d?: () => void) => {
                clearTimeout(timer)
                resolve({ snap: s, dispose: d })
              },
              true,
              undefined,
              noop,
              [[], []],
              '',
              false,
              [noop, noop, noop, noop],
              undefined,
            )
          } catch (e) {
            clearTimeout(timer)
            reject(e)
          }
        })

        // BotGuard requires interaction telemetry in the VM before GenerateContent accepts its token.
        if (document.body) {
          document.body.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 120, clientY: 140 }))
          document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 120, clientY: 140 }))
          document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 120, clientY: 140 }))
        }
        await new Promise((r) => setTimeout(r, 150))

        const prev = state.snaps[call.authUser]
        try {
          prev?.dispose?.()
        } catch {
          // Ignore disposal errors from an expired VM.
        }
        const entry: Entry = { snap, dispose, createdAt: Date.now() }
        state.snaps[call.authUser] = entry
        return entry
      }

      try {
        let entry = state.snaps[call.authUser]
        const stale = !entry || call.forceRefresh || Date.now() - entry.createdAt > SNAP_TTL_MS
        if (stale) {
          if (call.forceRefresh) {
            delete state.snaps[call.authUser]
            delete state.inflight[call.authUser]
          }
          entry = await (state.inflight[call.authUser] ??= initVm().finally(() => {
            delete state.inflight[call.authUser]
          }))
        }

        const token = await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('BotGuard snapshot timed out.')), 15_000)
          try {
            entry!.snap(
              (tok) => {
                clearTimeout(timer)
                resolve(tok)
              },
              [{ content: call.digest }, undefined, undefined, undefined],
            )
          } catch (e) {
            clearTimeout(timer)
            reject(e)
          }
        })

        if (typeof token !== 'string' || !token.startsWith('!')) {
          delete state.snaps[call.authUser]
          return { error: 'BotGuard did not return a valid token.' }
        }

        const apiKey = readBootstrap().apiKey ?? call.defaultApiKey
        return { ok: true, token, apiKey }
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) }
      }
    }
  }
}
