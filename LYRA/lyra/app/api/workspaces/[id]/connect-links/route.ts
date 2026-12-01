import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAuth } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { OWNER_ROLES } from '@/lib/authz'
import { parseBody, ValidationError } from '@/lib/validate'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { zernioClient, ZernioApiError } from '@/services/social/zernio-client'
import { ensureZernioProfile } from '@/services/social/zernio-connect'
import { platformEnumToZernioSlug } from '@/services/social/provider/platform-map'
import { Platform } from '@prisma/client'

export const dynamic = 'force-dynamic'

const createConnectLinkSchema = z.object({
  platform: z.nativeEnum(Platform),
  // Instagram only. 'facebook_login' makes the owner sign in with Facebook and
  // pick the Page linked to their Instagram account -- an explicit selection
  // step. 'instagram_login' signs them in at instagram.com, which attaches
  // whichever account is already signed in there.
  loginMethod: z.enum(['instagram_login', 'facebook_login']).optional(),
})

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireAuth()
    const { id: workspaceId } = await params

    const { allowed } = await checkRateLimit(`connect-link:${user.id}`, 20, 3600)
    if (!allowed) return rateLimitResponse()

    // Connecting a social account is an OWNER_ROLES action everywhere else in
    // the app, and handing someone a link that connects one is the same
    // authority at one remove.
    const access = await prisma.workspaceAccess.findFirst({
      where:  { workspaceId, userId: user.id, role: { in: [...OWNER_ROLES] } },
      select: { id: true },
    })
    if (!access) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

    const { platform, loginMethod } = await parseBody(req, createConnectLinkSchema)

    const workspace = await prisma.workspace.findUnique({
      where:  { id: workspaceId },
      select: { id: true, name: true, zernioProfileId: true },
    })
    if (!workspace) return NextResponse.json({ error: 'Workspace not found' }, { status: 404 })

    // Creates the Zernio profile on first use, exactly as the interactive
    // connect flow does -- a workspace that has never connected anything has
    // no profile yet, and this is a perfectly ordinary first action.
    const profileId = await ensureZernioProfile(workspace.id, workspace.name)

    const { invite } = await zernioClient.createPlatformInvite(
      platformEnumToZernioSlug(platform),
      profileId,
      // Default Instagram to the Facebook path, since that is the one with a
      // Page picker. Explicitly passed loginMethod still wins.
      loginMethod ?? (platform === 'INSTAGRAM' ? 'facebook_login' : undefined)
    )

    // Only the URL and its expiry go back. The raw token is part of that URL,
    // so there is nothing gained by returning it separately, and the response
    // deliberately drops inviterEmail, which Zernio includes and which has no
    // business being rendered to anyone.
    return NextResponse.json(
      { url: invite.inviteUrl, expiresAt: invite.expiresAt, platform },
      { status: 201 }
    )
  } catch (error) {
    if (error instanceof ValidationError) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (error instanceof ZernioApiError) {
      console.error('POST /api/workspaces/[id]/connect-links Zernio error:', error.status, error.message)
      return NextResponse.json({ error: 'Could not create a connect link. Try again shortly.' }, { status: 502 })
    }
    console.error('POST /api/workspaces/[id]/connect-links error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
