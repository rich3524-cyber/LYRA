import { NextResponse } from 'next/server'
import { z } from 'zod'
import { addDays } from 'date-fns'
import { requireAuth } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { OWNER_ROLES, isInvitableRole, INVITABLE_ROLES } from '@/lib/authz'
import { parseBody, ValidationError } from '@/lib/validate'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'

export const dynamic = 'force-dynamic'

// Matches OnboardingToken's window. Long enough for a client to get round to
// it, short enough that a link forwarded or left in an inbox stops working.
const INVITE_TTL_DAYS = 7

const createInviteSchema = z.object({
  // trim() and toLowerCase() sit INSIDE the schema, before .email(), so a
  // pasted address with a trailing space validates instead of being rejected
  // as malformed -- Zod runs checks after string transforms, not before.
  // Normalising here also gives one place where it happens, so the stored
  // value is always directly comparable to the Auth0 profile email at accept
  // time rather than relying on every caller to lowercase first.
  email: z.string().trim().toLowerCase().email().max(320),
  role:  z.string(),
})

// Inviting is an OWNER_ROLES action, not a canWrite one. Granting someone
// standing access to a workspace is a settings-level change in the same class
// as changing the autonomy mode or deleting the workspace -- an AGENCY_MEMBER
// who can publish content should not be able to hand a stranger a login.
async function requireOwner(workspaceId: string, userId: string) {
  return prisma.workspaceAccess.findFirst({
    where:  { workspaceId, userId, role: { in: [...OWNER_ROLES] } },
    select: { id: true },
  })
}

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireAuth()
    const { id: workspaceId } = await params

    if (!(await requireOwner(workspaceId, user.id))) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }

    const invites = await prisma.workspaceInvite.findMany({
      where:   { workspaceId, acceptedAt: null, revokedAt: null },
      // The token is deliberately NOT selected. It is a bearer credential for
      // the invitee; this list renders in the agency UI and only needs to show
      // who is outstanding. The link is returned once, by POST, to the person
      // who created it.
      select:  { id: true, email: true, role: true, expiresAt: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    })

    return NextResponse.json({ invites })
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    console.error('GET /api/workspaces/[id]/invites error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireAuth()
    const { id: workspaceId } = await params

    // Each invite is an email address a stranger could be pointed at, so cap
    // how fast they can be minted even for a legitimate owner.
    const { allowed } = await checkRateLimit(`workspace-invite:${user.id}`, 20, 3600)
    if (!allowed) return rateLimitResponse()

    if (!(await requireOwner(workspaceId, user.id))) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }

    const { email, role } = await parseBody(req, createInviteSchema)

    if (!isInvitableRole(role)) {
      return NextResponse.json(
        { error: `role must be one of: ${INVITABLE_ROLES.join(', ')}` },
        { status: 400 }
      )
    }

    // Already a member? Say so rather than minting an invite that would be a
    // no-op when accepted.
    const existingAccess = await prisma.workspaceAccess.findFirst({
      where:  { workspaceId, user: { email } },
      select: { id: true },
    })
    if (existingAccess) {
      return NextResponse.json({ error: 'That person already has access to this workspace.' }, { status: 409 })
    }

    // One outstanding invite per email per workspace. Re-inviting replaces the
    // pending one rather than leaving several live tokens for the same person,
    // each of which would be independently redeemable.
    await prisma.workspaceInvite.updateMany({
      where: { workspaceId, email, acceptedAt: null, revokedAt: null },
      data:  { revokedAt: new Date() },
    })

    const invite = await prisma.workspaceInvite.create({
      data: {
        workspaceId,
        email,
        role,
        invitedById: user.id,
        expiresAt:   addDays(new Date(), INVITE_TTL_DAYS),
      },
      select: { id: true, email: true, role: true, token: true, expiresAt: true },
    })

    // The only time the token is ever returned. There is no email delivery for
    // invites yet, so the agency copies this link and sends it -- the same
    // hand-off the onboarding link already uses.
    return NextResponse.json(
      {
        invite: { id: invite.id, email: invite.email, role: invite.role, expiresAt: invite.expiresAt },
        url:    `${process.env.APP_BASE_URL}/invite/${invite.token}`,
      },
      { status: 201 }
    )
  } catch (error) {
    if (error instanceof ValidationError) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    console.error('POST /api/workspaces/[id]/invites error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
