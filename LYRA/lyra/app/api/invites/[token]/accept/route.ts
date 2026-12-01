import { NextResponse } from 'next/server'
import { requireAuth } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { checkRateLimit, rateLimitResponse, getClientIp } from '@/lib/rate-limit'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ token: string }> }

export async function POST(req: Request, { params }: RouteContext) {
  try {
    // Authenticated: accepting an invite needs a User row to attach the grant
    // to, and lib/auth.ts upserts one from the Auth0 session on first request.
    // So a brand-new invitee signs up, lands here, and the row already exists.
    const user = await requireAuth()
    const { token } = await params

    // Two limits, as on the onboarding token. Per-IP slows a scan of the token
    // space; per-token means a distributed attempt against one known-interesting
    // invite does not get unlimited tries either.
    const { allowed } = await checkRateLimit(`invite-accept-ip:${getClientIp(req)}`, 20, 300)
    if (!allowed) return rateLimitResponse()
    const { allowed: tokenAllowed } = await checkRateLimit(`invite-accept-token:${token}`, 10, 3600)
    if (!tokenAllowed) return rateLimitResponse()

    const invite = await prisma.workspaceInvite.findUnique({
      where:   { token },
      include: { workspace: { select: { id: true, name: true } } },
    })

    // One shape of refusal for every failure below. Distinguishing "no such
    // invite" from "wrong account" would let someone holding a link learn
    // whose address it was issued to.
    const refuse = () =>
      NextResponse.json({ error: 'This invite is not valid for your account.' }, { status: 403 })

    if (!invite) return refuse()
    if (invite.revokedAt) return refuse()
    if (invite.expiresAt < new Date()) return refuse()

    // The binding that matters. The token makes the link unguessable; this is
    // what stops a forwarded link granting a stranger standing access to a
    // client's workspace. Compared lowercased because the invite is stored
    // normalised while the Auth0 profile email is stored verbatim.
    if ((user.email ?? '').trim().toLowerCase() !== invite.email) return refuse()

    if (invite.acceptedAt) {
      // Already redeemed. If it was redeemed by this same person, treat it as
      // success so a double-click or a refresh is not an error; the access
      // check below is what actually decides.
      const existing = await prisma.workspaceAccess.findFirst({
        where:  { workspaceId: invite.workspaceId, userId: user.id },
        select: { id: true },
      })
      if (existing) return NextResponse.json({ ok: true, workspace: invite.workspace })
      return refuse()
    }

    // Idempotent against the race of two tabs accepting at once, and against
    // an invite sent to someone who already had access by another route.
    // WorkspaceAccess is unique on (userId, workspaceId), so a plain create
    // would throw on the second.
    await prisma.$transaction(async (tx) => {
      const already = await tx.workspaceAccess.findFirst({
        where:  { workspaceId: invite.workspaceId, userId: user.id },
        select: { id: true },
      })
      if (!already) {
        await tx.workspaceAccess.create({
          data: { workspaceId: invite.workspaceId, userId: user.id, role: invite.role },
        })
      }
      // Scoped to the still-unaccepted row so a concurrent accept marks it
      // once rather than both claiming to have been the one.
      await tx.workspaceInvite.updateMany({
        where: { id: invite.id, acceptedAt: null },
        data:  { acceptedAt: new Date() },
      })
    })

    return NextResponse.json({ ok: true, workspace: invite.workspace })
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    console.error('POST /api/invites/[token]/accept error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
