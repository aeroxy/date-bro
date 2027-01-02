import { afterEach, describe, expect, test } from 'bun:test'
import { fetchInstagram } from './instagram'
import { renderLog } from './render'

// The driver is injected into Instagram's page, so the page is what gets faked:
// its url, its module registry, and the one endpoint it answers from.
const THEM = '123'
const MODULES: Record<string, unknown> = {
  DTSGInitialData: { token: 'dtsg' },
  LSD: { token: 'lsd' },
  CurrentUserInitialData: { ACCOUNT_ID: '0' },
  'IGDMessageListOffMsysQuery.graphql': { params: { id: '1', providedVariables: {} } },
}

const real = { fetch: globalThis.fetch }
const g = globalThis as Record<string, any>

afterEach(() => {
  g.fetch = real.fetch
  delete g.location
  delete g.document
  delete g.require
})

async function log(contents: object[]): Promise<string> {
  g.location = { hostname: 'www.instagram.com', pathname: `/direct/t/${THEM}/` }
  g.document = { cookie: '', documentElement: { hasAttribute: () => false } }
  g.require = (name: string) => MODULES[name]
  const edges = contents.map((content, i) => ({
    node: { message_id: `m${i}`, timestamp_ms: String(1_700_000_000_000 + i), sender_fbid: THEM, content },
  }))
  g.fetch = async () =>
    new Response(
      JSON.stringify({
        data: {
          fetch__SlideThread: {
            as_ig_direct_thread: { slide_messages: { edges, page_info: { has_next_page: false } } },
          },
        },
      }),
    )
  const r = await fetchInstagram({ last: 0, budgetMs: 0, restart: true })
  if (!('messages' in r)) throw new Error(r.error)
  return renderLog(r.messages!).replace(/^Them \[.*?\]: /gm, '')
}

const image = { __typename: 'XFBSlideAttachment' }
const video = { __typename: 'XFBSlideVideoAttachment' }
const album = (...items: object[]) => ({
  __typename: 'SlideMessageMultiMediaContent',
  ordered_photo_video_attachments: items,
})

describe('fetchInstagram: attachments', () => {
  test('photos and videos sent together say how many of each', async () => {
    expect(await log([album(video, image, image, image, video, image)])).toBe('[2 × video + 4 × image]')
  })

  test('one of a kind carries no count, so a lone photo stays a placeholder a description can replace', async () => {
    expect(await log([album(image), album(image, video)])).toBe('[image]\n[image + video]')
  })

  test.each([
    ['SlideMessageImageContent', 'image'],
    ['SlideMessageVideosContent', 'video'],
    ['SlideMessageRavenImageContent', 'disappearing photo'],
    ['SlideMessageRavenVideoContent', 'disappearing video'],
    ['SlideMessageAnimatedMediaContent', 'gif'],
    ['SlideMessageStoreStickerContent', 'sticker'],
    ['SlideMessageCutoutStickerXMAContent', 'sticker'],
    ['SlideMessageAIStickerXMAContent', 'sticker'],
    ['SlideMessageAvatarStickerXMAContent', 'sticker'],
    ['SlideMessageFilesContent', 'file'],
  ])('%s is a line, not a dropped message', async (type, label) => {
    expect(await log([{ __typename: type }])).toBe(`[${label}]`)
  })
})
