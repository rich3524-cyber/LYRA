import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/prisma', () => ({
  prisma: {
    workspaceAccess: { findFirst: vi.fn() },
    workspaceInvite: { findMany: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
  },
}))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit:    vi.fn(),
  rateLimitResponse: vi.fn(() => new Response(JSON.stringify({ error: 'Too many requests' }), { status: 429 })),
}))

import { requireAuth } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { checkRateLimit } from '@/lib/rate-limit'
import { GET, POST } from './route'

function ctx(id = 'ws-1') {
  return { params: Promise.resolve({ id }) }
}

function postReq(body: unknown) {
  return new Request('http://localhost/api/workspaces/ws-1/invites', {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify(body),
  })
}

describe('POST /api/workspaces/[id]/invites', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.APP_BASE_URL = 'https://lyraonline.ai'
    vi.mocked(requireAuth).mockResolvedValue({ id: 'owner-1' } as never)
    vi.mocked(checkRateLimit).mockResolvedValue({ allowed: true, remaining: 10 })
    // First call = the owner check; second = the "already a member" check.
    vi.mocked(prisma.workspaceAccess.findFirst)
      .mockResolvedValueOnce({ id: 'wa-owner' } as never)
      .mockResolvedValue(null as never)
    vi.mocked(prisma.workspaceInvite.updateMany).mockResolvedValue({ count: 0 } as never)
    vi.mocked(prisma.workspaceInvite.create).mockResolvedValue({
      id: 'inv-1', email: 'client@golddexa.com', role: 'CLIENT_APPROVE',
      token: 'tok-xyz', expiresAt: new Date(),
    } as never)
  })

  // Granting standing access is a settings-level action, not a content one --
  // an AGENCY_MEMBER who can publish must not be able to hand out logins.
  it('gates on OWNER_ROLES, not mere membership', async () => {
    await POST(postReq({ email: 'client@golddexa.com', role: 'CLIENT_APPROVE' }), ctx())

    expect(prisma.workspaceAccess.findFirst).toHaveBeenNthCalledWith(1, {
      where:  { workspaceId: 'ws-1', userId: 'owner-1', role: { in: ['AGENCY_ADMIN', 'SMB_OWNER'] } },
      select: { id: true },
    })
  })

  it('returns 403 and creates nothing when the caller is not an owner', async () => {
    vi.mocked(prisma.workspaceAccess.findFirst).mockReset()
    vi.mocked(prisma.workspaceAccess.findFirst).mockResolvedValue(null as never)

    const res = await POST(postReq({ email: 'client@golddexa.com', role: 'CLIENT_APPROVE' }), ctx())

    expect(res.status).toBe(403)
    expect(prisma.workspaceInvite.create).not.toHaveBeenCalled()
  })

  it('returns the invite link exactly once, on creation', async () => {
    const res = await POST(postReq({ email: 'client@golddexa.com', role: 'CLIENT_APPROVE' }), ctx())
    const body = await res.json() as { url: string }

    expect(res.status).toBe(201)
    expect(body.url).toBe('https://lyraonline.ai/invite/tok-xyz')
  })

  it('normalises the email to lowercase so the accept-time comparison is a plain equality', async () => {
    await POST(postReq({ email: '  Client@GoldDexa.com ', role: 'CLIENT_APPROVE' }), ctx())

    expect(prisma.workspaceInvite.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ email: 'client@golddexa.com' }) })
    )
  })

  // PLATFORM_OWNER carries no defined authority; granting it would hand out a
  // role whose meaning nobody has decided.
  it('rejects PLATFORM_OWNER', async () => {
    const res = await POST(postReq({ email: 'a@b.com', role: 'PLATFORM_OWNER' }), ctx())

    expect(res.status).toBe(400)
    expect(prisma.workspaceInvite.create).not.toHaveBeenCalled()
  })

  it('rejects a role that is not a UserRole at all', async () => {
    const res = await POST(postReq({ email: 'a@b.com', role: 'SUPERUSER' }), ctx())

    expect(res.status).toBe(400)
    expect(prisma.workspaceInvite.create).not.toHaveBeenCalled()
  })

  it('rejects a malformed email before any write', async () => {
    const res = await POST(postReq({ email: 'not-an-email', role: 'CLIENT_VIEW' }), ctx())

    expect(res.status).toBe(400)
    expect(prisma.workspaceInvite.create).not.toHaveBeenCalled()
  })

  it('refuses to invite someone who already has access', async () => {
    vi.mocked(prisma.workspaceAccess.findFirst).mockReset()
    vi.mocked(prisma.workspaceAccess.findFirst)
      .mockResolvedValueOnce({ id: 'wa-owner' } as never)
      .mockResolvedValueOnce({ id: 'wa-existing' } as never)

    const res = await POST(postReq({ email: 'client@golddexa.com', role: 'CLIENT_VIEW' }), ctx())

    expect(res.status).toBe(409)
    expect(prisma.workspaceInvite.create).not.toHaveBeenCalled()
  })

  // Several live tokens for one person would each be independently redeemable.
  it('revokes any outstanding invite for the same email before issuing a new one', async () => {
    await POST(postReq({ email: 'client@golddexa.com', role: 'CLIENT_VIEW' }), ctx())

    expect(prisma.workspaceInvite.updateMany).toHaveBeenCalledWith({
      where: { workspaceId: 'ws-1', email: 'client@golddexa.com', acceptedAt: null, revokedAt: null },
      data:  { revokedAt: expect.any(Date) },
    })
  })

  it('returns 429 without creating anything when rate limited', async () => {
    vi.mocked(checkRateLimit).mockResolvedValue({ allowed: false, remaining: 0 })

    const res = await POST(postReq({ email: 'a@b.com', role: 'CLIENT_VIEW' }), ctx())

    expect(res.status).toBe(429)
    expect(prisma.workspaceInvite.create).not.toHaveBeenCalled()
  })
})

describe('GET /api/workspaces/[id]/invites', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(requireAuth).mockResolvedValue({ id: 'owner-1' } as never)
    vi.mocked(prisma.workspaceAccess.findFirst).mockResolvedValue({ id: 'wa-owner' } as never)
    vi.mocked(prisma.workspaceInvite.findMany).mockResolvedValue([] as never)
  })

  // The token is a bearer credential for the invitee. Listing it to the agency
  // UI would put a working access grant into any logged response or screenshot.
  it('never selects the token', async () => {
    await GET(new Request('http://localhost'), ctx())

    const args = vi.mocked(prisma.workspaceInvite.findMany).mock.calls[0]![0]!
    expect(args.select).toBeDefined()
    expect(args.select).not.toHaveProperty('token')
  })

  it('lists only invites that are still outstanding', async () => {
    await GET(new Request('http://localhost'), ctx())

    const args = vi.mocked(prisma.workspaceInvite.findMany).mock.calls[0]![0]!
    expect(args.where).toEqual({ workspaceId: 'ws-1', acceptedAt: null, revokedAt: null })
  })

  it('returns 403 for a non-owner', async () => {
    vi.mocked(prisma.workspaceAccess.findFirst).mockResolvedValue(null as never)

    const res = await GET(new Request('http://localhost'), ctx())

    expect(res.status).toBe(403)
    expect(prisma.workspaceInvite.findMany).not.toHaveBeenCalled()
  })
})
