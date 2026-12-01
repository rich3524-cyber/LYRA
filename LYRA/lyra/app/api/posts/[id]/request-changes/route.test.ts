import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/prisma', () => ({
  prisma: {
    post:            { findFirst: vi.fn(), update: vi.fn() },
    workspaceAccess: { findFirst: vi.fn() },
    postApproval:    { upsert: vi.fn() },
    $transaction:    vi.fn(async (ops: unknown[]) => ops),
  },
}))
vi.mock('@/services/notifications/channel-notifier', () => ({ notifyChannel: vi.fn() }))

import { requireAuth } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { notifyChannel } from '@/services/notifications/channel-notifier'
import { POST } from './route'

function ctx(id = 'post-1') {
  return { params: Promise.resolve({ id }) }
}

function req(body: unknown) {
  return new Request('http://localhost/api/posts/post-1/request-changes', {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify(body),
  })
}

function post(overrides: Record<string, unknown> = {}) {
  return {
    id: 'post-1', status: 'PENDING_APPROVAL', content: 'Launch copy', workspaceId: 'ws-1',
    workspace:     { name: 'Gold Dexa' },
    socialAccount: { platform: 'INSTAGRAM' },
    ...overrides,
  }
}

describe('POST /api/posts/[id]/request-changes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(requireAuth).mockResolvedValue({ id: 'user-1', name: 'Reviewer' } as never)
    vi.mocked(prisma.post.findFirst).mockResolvedValue(post() as never)
    vi.mocked(prisma.workspaceAccess.findFirst).mockResolvedValue({ role: 'CLIENT_APPROVE' } as never)
  })

  it('sends the post back to DRAFT and records the feedback', async () => {
    const res = await POST(req({ notes: 'Change the second line.' }), ctx())

    expect(res.status).toBe(200)
    expect(prisma.post.update).toHaveBeenCalledWith({ where: { id: 'post-1' }, data: { status: 'DRAFT' } })
    expect(prisma.postApproval.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where:  { postId: 'post-1' },
      create: expect.objectContaining({
        status: 'CHANGES_REQUESTED', notes: 'Change the second line.', reviewerId: 'user-1',
      }),
    }))
  })

  // Both writes or neither: a post sitting in DRAFT with no record of why is
  // the state this whole flow exists to prevent.
  it('writes the status and the decision in one transaction', async () => {
    await POST(req({ notes: 'Needs work' }), ctx())

    expect(prisma.$transaction).toHaveBeenCalledTimes(1)
  })

  // Resubmission must be able to alert again.
  it('clears slaAlertedAt so a resubmitted post can alert again', async () => {
    await POST(req({ notes: 'Needs work' }), ctx())

    const [args] = vi.mocked(prisma.postApproval.upsert).mock.calls[0]!
    expect(args.update).toEqual(expect.objectContaining({ slaAlertedAt: null }))
  })

  // The note IS the feature. A bare "changes requested" is the blunt rejection
  // this replaces.
  it('rejects an empty note', async () => {
    const res = await POST(req({ notes: '   ' }), ctx())

    expect(res.status).toBe(400)
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it('rejects a missing note', async () => {
    const res = await POST(req({}), ctx())

    expect(res.status).toBe(400)
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  // Same authority as approving -- APPROVER_ROLES is allow-listed, so
  // CLIENT_VIEW cannot send a post back any more than it can approve one.
  it('refuses a CLIENT_VIEW reviewer', async () => {
    vi.mocked(prisma.workspaceAccess.findFirst).mockResolvedValue({ role: 'CLIENT_VIEW' } as never)

    const res = await POST(req({ notes: 'No' }), ctx())

    expect(res.status).toBe(403)
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it('refuses someone with no access to the workspace', async () => {
    vi.mocked(prisma.post.findFirst).mockResolvedValue(null as never)

    const res = await POST(req({ notes: 'No' }), ctx())

    expect(res.status).toBe(404)
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  // Without this a published post could be "sent back" and flipped to DRAFT
  // while still live on the platform.
  it('refuses a post that is not awaiting approval', async () => {
    vi.mocked(prisma.post.findFirst).mockResolvedValue(post({ status: 'PUBLISHED' }) as never)

    const res = await POST(req({ notes: 'Too late' }), ctx())

    expect(res.status).toBe(409)
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it('notifies the workspace channel with the feedback', async () => {
    await POST(req({ notes: 'Change the second line.' }), ctx())

    expect(notifyChannel).toHaveBeenCalledWith(
      'ws-1',
      expect.objectContaining({ event: 'POST_CHANGES_REQUESTED', notes: 'Change the second line.' }),
      expect.objectContaining({ dedupeKey: expect.stringMatching(/^changes-post-1-\d+$/) })
    )
  })

  it('returns 401 when unauthenticated', async () => {
    vi.mocked(requireAuth).mockRejectedValue(new Error('Unauthorized'))

    const res = await POST(req({ notes: 'x' }), ctx())

    expect(res.status).toBe(401)
  })
})
