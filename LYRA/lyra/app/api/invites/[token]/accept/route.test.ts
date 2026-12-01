import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/prisma', () => ({
  prisma: {
    workspaceInvite: { findUnique: vi.fn(), updateMany: vi.fn() },
    workspaceAccess: { findFirst: vi.fn(), create: vi.fn() },
    $transaction:    vi.fn(),
  },
}))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit:    vi.fn(),
  rateLimitResponse: vi.fn(() => new Response(JSON.stringify({ error: 'Too many requests' }), { status: 429 })),
  getClientIp:       vi.fn(() => '1.2.3.4'),
}))

import { requireAuth } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { checkRateLimit } from '@/lib/rate-limit'
import { POST } from './route'

const FUTURE = new Date(Date.now() + 86_400_000)
const PAST   = new Date(Date.now() - 86_400_000)

function ctx(token = 'tok-abc') {
  return { params: Promise.resolve({ token }) }
}
const req = () => new Request('http://localhost/api/invites/tok-abc/accept', { method: 'POST' })

function invite(overrides: Record<string, unknown> = {}) {
  return {
    id:          'inv-1',
    workspaceId: 'ws-1',
    email:       'client@golddexa.com',
    role:        'CLIENT_APPROVE',
    expiresAt:   FUTURE,
    acceptedAt:  null,
    revokedAt:   null,
    workspace:   { id: 'ws-1', name: 'Gold Dexa' },
    ...overrides,
  }
}

describe('POST /api/invites/[token]/accept', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(requireAuth).mockResolvedValue({ id: 'user-1', email: 'client@golddexa.com' } as never)
    vi.mocked(checkRateLimit).mockResolvedValue({ allowed: true, remaining: 10 })
    vi.mocked(prisma.workspaceInvite.findUnique).mockResolvedValue(invite() as never)
    vi.mocked(prisma.workspaceAccess.findFirst).mockResolvedValue(null as never)
    vi.mocked(prisma.$transaction).mockImplementation(
      (async (fn: (tx: unknown) => Promise<unknown>) => fn({
        workspaceAccess: { findFirst: vi.fn().mockResolvedValue(null), create: vi.fn() },
        workspaceInvite: { updateMany: vi.fn() },
      })) as never
    )
  })

  it('grants the invited role when the signed-in email matches', async () => {
    const res = await POST(req(), ctx())

    expect(res.status).toBe(200)
    expect(prisma.$transaction).toHaveBeenCalled()
  })

  // The binding that makes a forwarded link useless. Without it, anyone who
  // received the URL would get standing access to a client's workspace.
  it('refuses when the signed-in email is not the invited address', async () => {
    vi.mocked(requireAuth).mockResolvedValue({ id: 'user-2', email: 'someone.else@example.com' } as never)

    const res = await POST(req(), ctx())

    expect(res.status).toBe(403)
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it('matches the email case-insensitively', async () => {
    vi.mocked(requireAuth).mockResolvedValue({ id: 'user-1', email: 'Client@GoldDexa.com ' } as never)

    const res = await POST(req(), ctx())

    expect(res.status).toBe(200)
  })

  it('refuses an expired invite', async () => {
    vi.mocked(prisma.workspaceInvite.findUnique).mockResolvedValue(invite({ expiresAt: PAST }) as never)

    const res = await POST(req(), ctx())

    expect(res.status).toBe(403)
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it('refuses a revoked invite', async () => {
    vi.mocked(prisma.workspaceInvite.findUnique).mockResolvedValue(invite({ revokedAt: new Date() }) as never)

    const res = await POST(req(), ctx())

    expect(res.status).toBe(403)
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it('refuses an unknown token', async () => {
    vi.mocked(prisma.workspaceInvite.findUnique).mockResolvedValue(null as never)

    const res = await POST(req(), ctx())

    expect(res.status).toBe(403)
  })

  // Every refusal must look identical, or whoever holds a link can learn
  // whether it was real and whose address it was issued to.
  it('gives the same message for unknown, expired, revoked and wrong-account', async () => {
    const bodies: string[] = []

    vi.mocked(prisma.workspaceInvite.findUnique).mockResolvedValue(null as never)
    bodies.push(await (await POST(req(), ctx())).text())

    vi.mocked(prisma.workspaceInvite.findUnique).mockResolvedValue(invite({ expiresAt: PAST }) as never)
    bodies.push(await (await POST(req(), ctx())).text())

    vi.mocked(prisma.workspaceInvite.findUnique).mockResolvedValue(invite({ revokedAt: new Date() }) as never)
    bodies.push(await (await POST(req(), ctx())).text())

    vi.mocked(prisma.workspaceInvite.findUnique).mockResolvedValue(invite() as never)
    vi.mocked(requireAuth).mockResolvedValue({ id: 'u', email: 'other@example.com' } as never)
    bodies.push(await (await POST(req(), ctx())).text())

    expect(new Set(bodies).size).toBe(1)
  })

  // A refresh or a double-click must not read as a failure.
  it('succeeds for an already-accepted invite when the caller already has access', async () => {
    vi.mocked(prisma.workspaceInvite.findUnique).mockResolvedValue(invite({ acceptedAt: new Date() }) as never)
    vi.mocked(prisma.workspaceAccess.findFirst).mockResolvedValue({ id: 'wa-1' } as never)

    const res = await POST(req(), ctx())

    expect(res.status).toBe(200)
  })

  it('refuses an already-accepted invite when the caller has no access', async () => {
    vi.mocked(prisma.workspaceInvite.findUnique).mockResolvedValue(invite({ acceptedAt: new Date() }) as never)
    vi.mocked(prisma.workspaceAccess.findFirst).mockResolvedValue(null as never)

    const res = await POST(req(), ctx())

    expect(res.status).toBe(403)
  })

  it('returns 429 without touching the invite when rate limited', async () => {
    vi.mocked(checkRateLimit).mockResolvedValue({ allowed: false, remaining: 0 })

    const res = await POST(req(), ctx())

    expect(res.status).toBe(429)
    expect(prisma.workspaceInvite.findUnique).not.toHaveBeenCalled()
  })

  it('returns 401 when not signed in', async () => {
    vi.mocked(requireAuth).mockRejectedValue(new Error('Unauthorized'))

    const res = await POST(req(), ctx())

    expect(res.status).toBe(401)
  })
})
