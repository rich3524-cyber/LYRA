import { NextResponse } from 'next/server'
import { requireAuth } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { OWNER_ROLES } from '@/lib/authz'

export const dynamic = 'force-dynamic'

type RouteContext = { params: Promise<{ id: string; inviteId: string }> }

export async function DELETE(_req: Request, { params }: RouteContext) {
  try {
    const user = await requireAuth()
    const { id: workspaceId, inviteId } = await params

    // Fetch and authorize in one scoped query, so an invite belonging to
    // another workspace is never in scope to be revoked -- the inviteId comes
    // straight off the URL and is not a secret.
    const invite = await prisma.workspaceInvite.findFirst({
      where: {
        id:        inviteId,
        workspaceId,
        workspace: { access: { some: { userId: user.id, role: { in: [...OWNER_ROLES] } } } },
      },
      select: { id: true, acceptedAt: true },
    })
    if (!invite) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 })
    }

    // An accepted invite is history, not a live grant: revoking it would imply
    // the access went away, and it did not. Removing someone's access is a
    // different action against WorkspaceAccess, which this route does not do.
    if (invite.acceptedAt) {
      return NextResponse.json(
        { error: 'That invite has already been accepted. Remove the member instead.' },
        { status: 409 }
      )
    }

    // Marked revoked rather than deleted, so "who invited whom, and was it
    // withdrawn" survives -- the audit question an access grant should be able
    // to answer later.
    await prisma.workspaceInvite.update({
      where: { id: inviteId },
      data:  { revokedAt: new Date() },
    })

    return NextResponse.json({ ok: true })
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    console.error('DELETE /api/workspaces/[id]/invites/[inviteId] error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
