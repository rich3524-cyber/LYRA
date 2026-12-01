import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/prisma', () => ({
  prisma: {
    workspace:     { findFirst: vi.fn() },
    socialAccount: { upsert: vi.fn(), updateMany: vi.fn() },
  },
}))
vi.mock('@/services/social/webhook-verify', () => ({ verifyZernioSignature: vi.fn(() => true) }))
vi.mock('@/services/social/provider/mappers', () => ({ toNormalizedComment: vi.fn() }))
vi.mock('@/lib/self-comment', () => ({ isSelfComment: vi.fn(() => false) }))
vi.mock('@/lib/queues', () => ({ aiRespondQueue: { add: vi.fn() } }))
vi.mock('@/services/ai/crisis-detector', () => ({ checkAndTriggerCrisis: vi.fn() }))

import { prisma } from '@/lib/prisma'
import { verifyZernioSignature } from '@/services/social/webhook-verify'
import { POST } from './route'

function send(body: unknown) {
  return POST(new Request('http://localhost/api/zernio/webhook', {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', 'X-Zernio-Signature': 'sig' },
    body:    JSON.stringify(body),
  }))
}

function connectedEvent(overrides: Record<string, unknown> = {}) {
  return {
    id:      'evt-1',
    event:   'account.connected',
    account: {
      accountId: 'zac_new',
      profileId: 'zprof_tenmore',
      platform:  'instagram',
      username:  'golddexa',
      ...overrides,
    },
  }
}

describe('Zernio webhook — account.connected', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.ZERNIO_WEBHOOK_SECRET = 'secret'
    vi.mocked(verifyZernioSignature).mockReturnValue(true)
    vi.mocked(prisma.workspace.findFirst).mockResolvedValue({ id: 'ws-1' } as never)
    vi.mocked(prisma.socialAccount.upsert).mockResolvedValue({} as never)
  })

  // Without this handler an account connected through a platform-invite link
  // exists in Zernio and never appears in LYRA -- the interactive OAuth
  // callback that normally writes this row is never visited.
  it('creates the SocialAccount for an account connected via an invite link', async () => {
    const res = await send(connectedEvent())

    expect(res.status).toBe(200)
    expect(prisma.socialAccount.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        workspaceId_platform_platformId: {
          workspaceId: 'ws-1',
          platform:    'INSTAGRAM',
          platformId:  'zac_new',
        },
      },
      create: expect.objectContaining({
        workspaceId:     'ws-1',
        platform:        'INSTAGRAM',
        zernioAccountId: 'zac_new',
        handle:          'golddexa',
        provider:        'ZERNIO',
      }),
    }))
  })

  // The workspace is resolved from the Zernio profile, and that is the only
  // tenant boundary available here -- ZERNIO_API_KEY spans every customer.
  it('resolves the workspace by the Zernio profile the account landed in', async () => {
    await send(connectedEvent())

    expect(prisma.workspace.findFirst).toHaveBeenCalledWith({
      where:  { zernioProfileId: 'zprof_tenmore' },
      select: { id: true },
    })
  })

  it('ignores a connection to a profile that is not a LYRA workspace', async () => {
    vi.mocked(prisma.workspace.findFirst).mockResolvedValue(null as never)

    const res = await send(connectedEvent())

    expect(res.status).toBe(200)
    expect(prisma.socialAccount.upsert).not.toHaveBeenCalled()
  })

  it('ignores a platform slug that does not map to a LYRA platform', async () => {
    const res = await send(connectedEvent({ platform: 'telegram' }))

    expect(res.status).toBe(200)
    expect(prisma.socialAccount.upsert).not.toHaveBeenCalled()
  })

  it('ignores an event with no accountId', async () => {
    const res = await send({ id: 'e', event: 'account.connected', account: { profileId: 'p', platform: 'instagram' } })

    expect(res.status).toBe(200)
    expect(prisma.socialAccount.upsert).not.toHaveBeenCalled()
  })

  // Reconnecting something previously disconnected must come back to life, or
  // the comment sync keeps skipping it (both sync paths filter isActive).
  it('reactivates a previously disconnected account on reconnect', async () => {
    await send(connectedEvent())

    const [args] = vi.mocked(prisma.socialAccount.upsert).mock.calls[0]!
    expect(args.update).toEqual(expect.objectContaining({ isActive: true }))
  })

  it('falls back to the accountId when no username is supplied', async () => {
    await send(connectedEvent({ username: undefined }))

    const [args] = vi.mocked(prisma.socialAccount.upsert).mock.calls[0]!
    expect(args.create).toEqual(expect.objectContaining({ handle: 'zac_new' }))
  })

  it('rejects an unsigned event without touching the database', async () => {
    vi.mocked(verifyZernioSignature).mockReturnValue(false)

    const res = await send(connectedEvent())

    expect(res.status).toBe(401)
    expect(prisma.workspace.findFirst).not.toHaveBeenCalled()
  })
})
