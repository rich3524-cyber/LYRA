import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAuth } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { APPROVER_ROLES } from '@/lib/authz'
import { parseBody, ValidationError } from '@/lib/validate'
import { notifyChannel } from '@/services/notifications/channel-notifier'
import { getPlatformLabel } from '@/lib/platform-labels'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ id: string }> }

// Bounded because it is interpolated into a Slack message and stored
// indefinitely. Generous enough for real feedback, short of an essay.
const MAX_NOTES = 2000

const requestChangesSchema = z.object({
  notes: z.string().trim().min(1, 'Say what needs changing.').max(MAX_NOTES),
})

// The third approval outcome. Before this, a reviewer could only approve a
// post or push it back to DRAFT, which the bookkeeping recorded as REJECTED
// with no reason attached -- PostApproval.notes and ApprovalStatus
// CHANGES_REQUESTED both existed in the schema and nothing could ever write
// either. In agency work "almost -- change the second line" is the most common
// response to a draft, and a bare rejection is a poor substitute for it.
//
// Its own route rather than another branch of PATCH /api/posts/[id]. That
// handler already carries resolveApprovalTransition's subtle rules about
// re-review, content changes and the approved-post exemption; a reviewer
// decision that always lands on DRAFT does not need any of it, and threading
// it through would mean distinguishing "request changes" from "reject" by
// inspecting a notes field, which is exactly the kind of implicit signal that
// gets misread later.
export async function POST(req: Request, { params }: RouteContext) {
  try {
    const user = await requireAuth()
    const { id } = await params

    // Fetch and authorize in one scoped query, so a post from another
    // workspace is never in scope for the update below.
    const post = await prisma.post.findFirst({
      where: {
        id,
        workspace: { access: { some: { userId: user.id } } },
      },
      select: {
        id: true, status: true, content: true, workspaceId: true,
        workspace:     { select: { name: true } },
        socialAccount: { select: { platform: true } },
      },
    })
    if (!post) {
      return NextResponse.json({ error: 'Post not found' }, { status: 404 })
    }

    // Same gate as approving. Requesting changes is a reviewer decision, so it
    // carries the same authority -- notably CLIENT_VIEW cannot, since
    // APPROVER_ROLES is allow-listed and excludes it.
    const access = await prisma.workspaceAccess.findFirst({
      where:  { workspaceId: post.workspaceId, userId: user.id },
      select: { role: true },
    })
    if (!access || !APPROVER_ROLES.includes(access.role)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }

    // Only a post actually under review can be sent back. Without this, a
    // published post could be "sent back for changes" and silently flipped to
    // DRAFT while still live on the platform.
    if (post.status !== 'PENDING_APPROVAL') {
      return NextResponse.json(
        { error: 'Only a post awaiting approval can be sent back for changes.' },
        { status: 409 }
      )
    }

    const { notes } = await parseBody(req, requestChangesSchema)

    const reviewedAt = new Date()

    // One transaction: the post must not sit in DRAFT with no record of why,
    // nor carry a CHANGES_REQUESTED note while still showing as pending.
    await prisma.$transaction([
      prisma.post.update({ where: { id }, data: { status: 'DRAFT' } }),
      prisma.postApproval.upsert({
        where:  { postId: id },
        create: { postId: id, status: 'CHANGES_REQUESTED', notes, reviewerId: user.id, reviewedAt },
        // slaAlertedAt is cleared along with the rest: the post is no longer
        // waiting on a reviewer, so its old SLA alert must not suppress a new
        // one when it is resubmitted.
        update: { status: 'CHANGES_REQUESTED', notes, reviewerId: user.id, reviewedAt, slaAlertedAt: null },
      }),
    ])

    // After the write, and fail-open by contract -- notifyChannel never
    // throws, and an alerting problem must not fail a real review decision.
    await notifyChannel(
      post.workspaceId,
      {
        event:         'POST_CHANGES_REQUESTED',
        workspaceName: post.workspace.name,
        platform:      getPlatformLabel(post.socialAccount.platform),
        excerpt:       post.content,
        notes,
        reviewerName:  user.name ?? null,
      },
      { dedupeKey: `changes-${id}-${reviewedAt.getTime()}` }
    )

    return NextResponse.json({ ok: true, status: 'DRAFT', notes })
  } catch (error) {
    if (error instanceof ValidationError) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    console.error('POST /api/posts/[id]/request-changes error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
