import type { FetchArgs, RawMessage } from './render'

/**
 * The WhatsApp Web chat you have open, paged in through the app's own store.
 *
 * WhatsApp keeps message bodies encrypted at rest — the IndexedDB rows are
 * AES-CBC under a key that never leaves the page — so reading the database gives
 * ciphertext. The running app holds the decrypted models and its module loader
 * sits on `window.require`, so this asks the app instead: `loadEarlierMsgs` pages
 * history in exactly as scrolling up would.
 *
 * Resumable across calls. Progress lives on `window.__dbWaImport` and each call
 * returns only what it found since the last one, so a long history is many short
 * injections rather than one that outstays its welcome.
 *
 * Everything is inlined: `chrome.scripting` serialises this function, so it
 * cannot close over an import or a module constant.
 */
export async function fetchWhatsApp(args: FetchArgs) {
  if (!location.hostname.endsWith('web.whatsapp.com')) {
    return { error: 'That tab is not on web.whatsapp.com.' }
  }
  const req = (globalThis as Record<string, any>).require
  if (typeof req !== 'function') {
    return { error: 'WhatsApp changed its bundle — window.require is gone, so this can no longer ask the app for the chat.' }
  }

  let Collections: any
  let LoadMessages: any
  let Reactions: any
  try {
    Collections = req('WAWebCollections')
    LoadMessages = req('WAWebChatLoadMessages')
    Reactions = Collections.Reactions
  } catch (e) {
    return { error: `WhatsApp module missing (${(e as Error).message}) — the bundle moved.` }
  }

  const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms))
  // A cold tab boots its collections asynchronously and starts with none. This
  // wait sits outside `budgetMs` and can outlast it: there is nothing to resume
  // next pass until the app exists, so only the paging below is budgeted.
  for (let i = 0; i < 60 && !Collections.Chat.getModelsArray().length; i++) await sleep(500)

  // Which chat is on screen. `Cmd.activeChat` is the app's own answer; the
  // `active` flag on the models is the fallback for when that module moves.
  let chat: any = null
  try {
    chat = req('WAWebCmd').Cmd.activeChat || null
  } catch {
    chat = null
  }
  if (!chat) chat = Collections.Chat.getModelsArray().find((c: any) => c.active) || null
  if (!chat) {
    return { error: 'No WhatsApp chat is open — click into the conversation you want, then try again.' }
  }

  const chatId = chat.id?._serialized || String(chat.id)
  const w = globalThis as Record<string, any>
  let st = w.__dbWaImport
  // Another chat opened between passes: starting over on it would hand the
  // caller two conversations under one import, merged by its id dedup into one
  // transcript. Refused, as in `telegram.ts`; a tab reload (no state at all)
  // is the case that may rebuild.
  if (!args.restart && st && st.chatId !== chatId) {
    return { error: 'The open WhatsApp chat changed mid-import — go back to the conversation and fetch again.' }
  }
  if (args.restart || !st) {
    st = w.__dbWaImport = { chatId, sent: new Set<string>(), done: false }
  }

  // For media the model's `body` is the base64 thumbnail, not anything a human
  // wrote — the caption is the only text, and a bare photo has none.
  const MEDIA: Record<string, string> = {
    image: 'photo',
    video: 'video',
    ptt: 'voice message',
    audio: 'audio',
    document: 'document',
    sticker: 'sticker',
    album: 'album',
    location: 'location',
    vcard: 'contact card',
    multi_vcard: 'contact cards',
    product: 'product',
    poll_creation: 'poll',
    gif: 'gif',
  }
  // Encryption notices, group housekeeping, and messages whose keys never
  // arrived. None of them are things either person said.
  const SKIP = new Set(['e2e_notification', 'ciphertext', 'gp2', 'protocol', 'notification_template', 'groups_v4_invite'])
  // A photo sent in HD arrives twice: the SD copy (`SD_IMAGE_PARENT`) and the
  // HD one as its own message (`HD_IMAGE_CHILD`), which WhatsApp's own UI folds
  // into the parent's "HD" badge. Emitting both put every HD photo in twice.
  // Matched on the suffix so the other children the protocol pairs the same
  // way — `HD_VIDEO_CHILD`, `MOTION_PHOTO_CHILD` — fold into their parent too.
  const kept = (m: any) => !SKIP.has(m.type) && !String(m.pairedMediaType || '').endsWith('_CHILD')

  const clock = (secs: number) => {
    const s = Math.round(Number(secs) || 0)
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
  }

  const mediaLabel = (m: any): string => {
    if (m.type === 'call_log') {
      const kind = m.isVideoCall ? 'video call' : 'voice call'
      const how = m.callOutcome && m.callOutcome !== 'Completed' ? `, ${m.callOutcome.toLowerCase()}` : ''
      const len = m.callDuration ? `, ${clock(m.callDuration)}` : ''
      return `${kind}${how}${len}`
    }
    if (m.type === 'revoked') return 'deleted'
    let label = MEDIA[m.type] || m.type
    if (m.isViewOnce) label = `view-once ${label}`
    if (m.duration && (m.type === 'ptt' || m.type === 'video' || m.type === 'audio')) label += ` ${clock(m.duration)}`
    if (m.type === 'document' && m.filename) label += ` ${m.filename}`
    if (m.type === 'album' && albumSize.get(String(m.id))) label += `, ${albumSize.get(String(m.id))} items`
    return label
  }

  const textOf = (m: any): string => {
    if (m.type === 'chat') return m.body || ''
    if (m.type === 'poll_creation') return m.pollName || ''
    if (m.type === 'location') return [m.loc, m.address].filter(Boolean).join(' ')
    if (m.type === 'vcard' || m.type === 'multi_vcard') return m.vcardFormattedName || ''
    return m.caption || ''
  }

  // loadEarlierMsgs pages roughly fifty at a time, the same call the UI makes on
  // scroll-up; noEarlierMsgs is how the app itself knows it reached the start.
  // Pages arrive newest-first, which is what makes `last` the cheap direction.
  const deadline = Date.now() + args.budgetMs
  while (!st.done && Date.now() < deadline) {
    // Counted as the list below keeps them, so "last 50" isn't 50 less whatever
    // it skips.
    if (args.last && chat.msgs.getModelsArray().filter(kept).length >= args.last) {
      st.done = true
      break
    }
    const before = chat.msgs.getModelsArray().length
    try {
      await LoadMessages.loadEarlierMsgs({ chat, msgCollection: chat.msgs })
    } catch (e) {
      return { error: `WhatsApp refused to page further back: ${(e as Error).message}` }
    }
    const after = chat.msgs.getModelsArray().length
    if (chat.msgs.msgLoadState?.noEarlierMsgs || after === before) st.done = true
  }

  // Reactions are not on the message: the app keeps them in their own
  // collection and fills it as bubbles render, so `get` only knows the messages
  // that have been on screen. `find` reads the rest from storage (checked on a
  // live chat: 13 found by `get`, 25 by `find`). One emoji per person who
  // reacted; the aggregate is the fallback for when the senders list is absent.
  // Fetched before the snapshot below is taken, so no await sits between that
  // snapshot and the end of the pass — a message arriving during the lookups
  // is in the snapshot instead of lost to a pass that then reports `done`.
  // Parallel, and raced against a clock: a lookup that never settles must not
  // hold the injection open, and a hidden tab's throttled timers still end it.
  const reactionsOf = new Map<string, string>()
  let unreadable = 0
  const pending = chat.msgs
    .getModelsArray()
    .filter((m: any) => kept(m) && !st.sent.has(String(m.id)))
  await Promise.race([
    Promise.all(
      pending.map(async (m: any) => {
        try {
          const entry = await Reactions.find(m.id)
          let found = ''
          for (const agg of entry?.reactions?.getModelsArray?.() || []) {
            const senders = agg.senders?.getModelsArray?.() || []
            found += senders.length ? senders.map((x: any) => x.reactionText || '').join('') : agg.aggregateEmoji || ''
          }
          if (found) reactionsOf.set(String(m.id), found)
        } catch {
          unreadable++
        }
      }),
    ),
    sleep(15000).then(() => {
      unreadable++
    }),
  ])

  // A voice note's words, when the Social Voice Transcriber extension already
  // wrote them. They live in that extension's storage, which this one can't
  // read, so it is asked through the page both run in: it marks `<html>` with
  // `data-svt-bridge` when it's listening and answers a `postMessage` with what
  // it holds for each `{ id, audio }`, only what it made from that exact audio.
  // Bounded, so an extension that never answers can't hold the import open.
  // Spelled out in each driver because this runs injected.
  const askTranscripts = async (items: { id: string; audio: string }[]) => {
    const texts = new Map<string, string>()
    if (!items.length || !document.documentElement.hasAttribute('data-svt-bridge')) return texts
    const nonce = Math.random().toString(36).slice(2)
    let hear: (e: MessageEvent) => void = () => {}
    await Promise.race([
      new Promise<void>((resolve) => {
        hear = (e: MessageEvent) => {
          const d = e.data
          if (e.source !== window || d?.svt !== 'transcripts' || d.nonce !== nonce) return
          for (const [id, text] of Object.entries(d.texts || {})) {
            if (typeof text === 'string' && text.trim()) texts.set(id, text)
          }
          resolve()
        }
        window.addEventListener('message', hear)
        window.postMessage({ svt: 'transcripts?', nonce, items }, location.origin)
      }),
      sleep(5000),
    ])
    window.removeEventListener('message', hear)
    return texts
  }
  // Before the snapshot below, for the same reason as the reactions. The id is
  // the row's `data-id`, the last field of the message key; the audio, the
  // message's `filehash`.
  const transcriptOf = await askTranscripts(
    pending
      .filter((m: any) => m.type === 'ptt' && m.filehash && m.id?.id)
      .map((m: any) => ({ id: m.id.id, audio: m.filehash })),
  )

  const messages: RawMessage[] = []
  const models = chat.msgs.getModelsArray()
  // The album message carries no list of its items; each item points back at it
  // instead (`MEDIA_ALBUM`, `parentMsgKey`). An HD copy points at its SD photo,
  // not the album, so it isn't counted twice. Items are newer than their album
  // and pages load newest-first, so every item is loaded by the time it is.
  const albumSize = new Map<string, number>()
  for (const m of models) {
    if (m.associationType !== 'MEDIA_ALBUM' || !m.parentMsgKey) continue
    const k = String(m.parentMsgKey)
    albumSize.set(k, (albumSize.get(k) || 0) + 1)
  }
  for (let i = 0; i < models.length; i++) {
    const m = models[i]
    const key = String(m.id)
    if (st.sent.has(key)) continue
    st.sent.add(key)
    if (!kept(m)) continue
    const q = m.quotedMsg
    const reactions = reactionsOf.get(key) || ''
    messages.push({
      id: key,
      // `t` is whole seconds, so a burst of messages inside one second would
      // otherwise share a sort key and come back in whatever order the dedup Map
      // happened to yield. The collection is already chronological, so its
      // position breaks the tie — counted from the *end*, because each pass
      // prepends an older page and shifts every index from the front, and a
      // message emitted on an earlier pass keeps the key it was given. Two
      // same-second messages straddling a page boundary would then swap. The
      // multiplier keeps one second's worth of positions out of the next second.
      order: m.t * 1e6 + (i - models.length),
      ts: m.t * 1000,
      out: !!m.id.fromMe,
      // A transcript reads as what was said, after the `voice message 0:42` label,
      // the way the WeChat export writes one.
      text: (m.type === 'ptt' && transcriptOf.get(m.id?.id)) || textOf(m),
      media: m.type === 'chat' ? null : mediaLabel(m),
      // A payload bound, not the wire's protection — `render.ts`'s `clip` re-cuts
      // every reply to 40 code points, and that is the one guarding the request.
      // Splitting by code point here anyway, because `slice`'s UTF-16 units can
      // orphan half an emoji and a cheap bound shouldn't hand the next stage a
      // broken string to repair. Spelled out rather than shared with `clip`
      // because this runs injected, where nothing can be imported.
      reply: q ? Array.from(textOf(q) || MEDIA[q.type] || q.type || '').slice(0, 60).join('') : null,
      via: m.isForwarded ? 'forwarded' : null,
      reactions: reactions || null,
    })
  }

  const result = {
    peer: chat.formattedTitle || chat.name || chatId,
    messages,
    done: st.done,
    // A message whose reactions can't be read still imports, without them, and
    // the user is told rather than left to wonder where they went.
    note: unreadable ? 'Some reactions could not be read from WhatsApp, so those messages came in without them.' : null,
  }
  // Only needed between passes; once the walk is finished it is a Set of every
  // message id left sitting on the user's WhatsApp tab.
  if (st.done) delete w.__dbWaImport
  return result
}
