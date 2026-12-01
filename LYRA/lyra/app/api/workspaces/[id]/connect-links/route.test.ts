import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/prisma', () => ({
  prisma: {
    workspaceAccess: { findFirst: vi.fn() },
    workspace:       { findUnique: vi.fn() },
  },
}))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit:    vi.fn(),
  rateLimitResponse: vi.fn(() => new Response(JSON.stringify({ error: 'Too many requests' }), { status: 429 })),
}))
vi.mock('@/services/social/zernio-client', () => ({
  zernioClient:  { createPlatformInvite: vi.fn() },
  ZernioApiError: class ZernioApiError extends Error {
    constructor(public status: number, message: string, public body?: unknown) { super(message) }
  },
}))
vi.mock('@/services/social/zernio-connect', () => ({ ensureZernioProfile: vi.fn() }))

import { requireAuth } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { checkRateLimit } from '@/lib/rate-limit'
import { zernioClient } from '@/services/social/zernio-client'
import { ensureZernioProfile } from '@/services/social/zernio-connect'
import { POST } from './route'

function ctx(id = 'ws-1') {
  return { params: Promise.resolve({ id }) }
}

function req(body: unknown) {
  return new Request('http://localhost/api/workspaces/ws-1/connect-links', {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify(body),
  })
}

describe('POST /api/workspaces/[id]/connect-links', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(requireAuth).mockResolvedValue({ id: 'owner-1' } as never)
    vi.mocked(checkRateLimit).mockResolvedValue({ allowed: true, remaining: 10 })
    vi.mocked(prisma.workspaceAccess.findFirst).mockResolvedValue({ id: 'wa-1' } as never)
    vi.mocked(prisma.workspace.findUnique).mockResolvedValue(
      { id: 'ws-1', name: 'Gold Dexa', zernioProfileId: 'zprof-1' } as never
    )
    vi.mocked(ensureZernioProfile).mockResolvedValue('zprof-1')
    vi.mocked(zernioClient.createPlatformInvite).mockResolvedValue({
      invite: {
        _id: 'inv-1', token: 'tok', platform: 'instagram',
        profileId: { _id: 'zprof-1', name: 'Gold Dexa' },
        expiresAt: '2026-12-08T00:00:00.000Z', isUsed: false,
        inviteUrl: 'https://zernio.com/api/v1/platform-invites/tok/connect',
      },
    } as never)
  })

  it('returns the connect link for the owner to send on', async () => {
    const res = await POST(req({ platform: 'INSTAGRAM' }), ctx())
    const body = await res.json() as { url: string }

    expect(res.status).toBe(201)
    expect(body.url).toBe('https://zernio.com/api/v1/platform-invites/tok/connect')
  })

  // facebook_login is the whole reason to prefer this flow for Instagram: the
  // owner picks the Page linked to their account, instead of Instagram Login
  // silently attaching whoever is signed in at instagram.com.
  it('defaults Instagram to the Facebook login method, which has a Page picker', async () => {
    await POST(req({ platform: 'INSTAGRAM' }), ctx())

    expect(zernioClient.createPlatformInvite).toHaveBeenCalledWith('instagram', 'zprof-1', 'facebook_login')
  })

  it('lets an explicit loginMethod override the default', async () => {
    await POST(req({ platform: 'INSTAGRAM', loginMethod: 'instagram_login' }), ctx())

    expect(zernioClient.createPlatformInvite).toHaveBeenCalledWith('instagram', 'zprof-1', 'instagram_login')
  })

  it('sends no login method for a platform where it does not apply', async () => {
    await POST(req({ platform: 'FACEBOOK' }), ctx())

    expect(zernioClient.createPlatformInvite).toHaveBeenCalledWith('facebook', 'zprof-1', undefined)
  })

  // Connecting an account is OWNER_ROLES everywhere else; handing out a link
  // that connects one is the same authority at one remove.
  it('gates on OWNER_ROLES', async () => {
    await POST(req({ platform: 'INSTAGRAM' }), ctx())

    expect(prisma.workspaceAccess.findFirst).toHaveBeenCalledWith({
      where:  { workspaceId: 'ws-1', userId: 'owner-1', role: { in: ['AGENCY_ADMIN', 'SMB_OWNER'] } },
      select: { id: true },
    })
  })

  it('returns 403 and calls Zernio not at all for a non-owner', async () => {
    vi.mocked(prisma.workspaceAccess.findFirst).mockResolvedValue(null as never)

    const res = await POST(req({ platform: 'INSTAGRAM' }), ctx())

    expect(res.status).toBe(403)
    expect(zernioClient.createPlatformInvite).not.toHaveBeenCalled()
  })

  it('rejects a platform outside the Platform enum', async () => {
    const res = await POST(req({ platform: 'MYSPACE' }), ctx())

    expect(res.status).toBe(400)
    expect(zernioClient.createPlatformInvite).not.toHaveBeenCalled()
  })

  it('creates the Zernio profile first for a workspace that has never connected anything', async () => {
    await POST(req({ platform: 'INSTAGRAM' }), ctx())

    expect(ensureZernioProfile).toHaveBeenCalledWith('ws-1', 'Gold Dexa')
  })

  it('returns 429 without calling Zernio when rate limited', async () => {
    vi.mocked(checkRateLimit).mockResolvedValue({ allowed: false, remaining: 0 })

    const res = await POST(req({ platform: 'INSTAGRAM' }), ctx())

    expect(res.status).toBe(429)
    expect(zernioClient.createPlatformInvite).not.toHaveBeenCalled()
  })
})
