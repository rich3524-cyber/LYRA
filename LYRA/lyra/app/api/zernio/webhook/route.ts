import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { verifyZernioSignature } from '@/services/social/webhook-verify'
import { toNormalizedComment } from '@/services/social/provider/mappers'
import { isSelfComment } from '@/lib/self-comment'
import { aiRespondQueue } from '@/lib/queues'
import { checkAndTriggerCrisis } from '@/services/ai/crisis-detector'
import { fromZernioPlatform } from '@/services/social/provider/platform-map'

export const dynamic = 'force-dynamic'

interface ZernioWebhookEvent {
  id: string
  event: string
  comment?: {
    id: string
    platformPostId?: string
    author?: { id?: string; name?: string; username?: string; isOwner?: boolean }
    text?: string
    createdAt?: string
  }
  account?: {
    id?: string
    accountId?: string
    // Present on account.connected. Documented by Zernio alongside the
    // account.connected example; only accountId is relied on for the lookup,
    // the rest is display data.
    profileId?: string
    platform?: string
    username?: string
  }
}

export async function POST(req: Request) {
  const rawBody = await req.text()
  const signature = req.headers.get('X-Zernio-Signature') ?? req.headers.get('X-Late-Signature')
  const secret = process.env.ZERNIO_WEBHOOK_SECRET

  if (!secret) {
    console.error('ZERNIO_WEBHOOK_SECRET is not set — rejecting webhook')
    return NextResponse.json({ error: 'Webhook not configured' }, { status: 500 })
  }
  if (!verifyZernioSignature(rawBody, signature, secret)) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  let payload: ZernioWebhookEvent
  try {
    payload = JSON.parse(rawBody) as ZernioWebhookEvent
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  try {
    switch (payload.event) {
      case 'comment.received': {
        if (!payload.comment) break
        // Confirmed 17 Jul 2026 against a real delivery: comments are an "inbox
        // event" per Zernio's docs, which carry the tenant key as a top-level
        // `account` object -- never nested inside `comment`. The original
        // speculative `comment.accountId` read (written before any live delivery
        // was seen) was always undefined, so every comment silently failed to
        // route and got ack'd without ever being saved. Docs show two slightly
        // different field names across examples (`account.id` on the
        // message.received sample, `account.accountId` elsewhere) -- accept either.
        const zernioAccountId = payload.account?.id ?? payload.account?.accountId
        if (!zernioAccountId) {
          console.error(`comment.received event ${payload.id} has no account.id/accountId — cannot route`)
          break
        }

        const account = await prisma.socialAccount.findFirst({
          where: { zernioAccountId },
          include: { workspace: true },
        })
        if (!account) {
          console.error(`comment.received event ${payload.id}: no SocialAccount for zernioAccountId ${zernioAccountId}`)
          break
        }

        // Skip our own AI-posted replies coming back as "new" comments -- the
        // platform's webhook fires for any comment on a tracked post, including
        // ones we posted ourselves via replyToComment. Confirmed live 17 Jul 2026:
        // every auto-reply re-appeared as a fresh incoming comment moments later,
        // which Claude then (inconsistently) either escalated or could have
        // replied to again, risking a genuine reply-to-self loop. Prefer Zernio's
        // own isOwner flag when present (confirmed to exist on their REST
        // comment-list responses); fall back to matching the author's platform id
        // or handle against our own connected account, which works even if a
        // given webhook delivery omits isOwner.
        const author = payload.comment.author
        // account.platformId stores Zernio's own internal account id for
        // ZERNIO-provider accounts (see zernio/connect/callback/route.ts), not the
        // native platform id -- author.id from a live delivery is the native
        // Facebook author id, so that branch can never match a Zernio-connected
        // account's own comments. And Facebook Pages generally have no
        // "username" the way personal profiles do, so that branch is also
        // structurally unreliable here. Confirmed live 23 Jul 2026: a manual
        // reply from this exact Page came back through this webhook as a "new"
        // comment, isOwner wasn't set, and neither fallback caught it -- it went
        // on to get AI-drafted a reply to itself. Add the same name-match
        // fallback the sync route and comment-monitor cron already use.
        // Checked against every connected account in the workspace, not just
        // the one this event is for. A sibling brand commenting on another's
        // post is genuinely a different account, so isOwner is false and the
        // id/handle/name comparisons against this account alone all pass it
        // through -- which on 2026-11-07 had the AI publicly reply to the
        // operator's own other brand. Shared with the cron and sync paths so
        // the three cannot drift apart again.
        const workspaceAccounts = await prisma.socialAccount.findMany({
          where:  { workspaceId: account.workspaceId },
          select: { platformId: true, handle: true, name: true },
        })
        if (isSelfComment(author, workspaceAccounts)) break

        // Guard this the same way as the accountId check above: platformPostId is
        // documented as required on this event, but if a real delivery ever omits
        // it, skip-and-ack now rather than persisting a comment with no post
        // reference -- one that would fail loudly (but confusingly, hours later)
        // the first time someone tries to reply to it.
        if (!payload.comment.platformPostId) {
          console.error(`comment.received event ${payload.id} has no platformPostId — cannot route`)
          break
        }

        // The comment.received webhook payload and Zernio's getPostComments
        // response are different shapes -- this one does use author/text/
        // createdAt -- so the fields are translated into the response shape
        // toNormalizedComment now expects. Keeping both paths on one
        // normalizer is deliberate: it is what guarantees a webhook-ingested
        // comment and a polled one land in the database identically.
        const normalized = toNormalizedComment(
          {
            id: payload.comment.id,
            message: payload.comment.text,
            createdTime: payload.comment.createdAt ?? new Date().toISOString(),
            from: payload.comment.author,
          },
          payload.comment.platformPostId
        )

        // Only reachable if Zernio sends a createdAt it cannot parse, since
        // the line above substitutes now when the field is absent entirely.
        if (!normalized) {
          console.error(`comment.received event ${payload.id} has an unparseable createdAt — skipping`)
          break
        }

        // Idempotent by construction: @@unique([socialAccountId, platformCommentId])
        // means a retried delivery for the same comment updates the same row rather
        // than creating a duplicate. Duplicate auto-replies on a redelivered event
        // are prevented not by BullMQ's jobId (which only dedupes while the prior
        // job is still retained in Redis) but by ai-responder.worker.ts's own
        // early-exit on comment.status === 'RESPONDED'/'ESCALATED' -- that guard is
        // the real safety net for "don't double-post," not the jobId.
        const comment = await prisma.comment.upsert({
          where: {
            socialAccountId_platformCommentId: {
              socialAccountId: account.id,
              platformCommentId: normalized.externalId,
            },
          },
          create: {
            workspaceId: account.workspaceId,
            socialAccountId: account.id,
            platformCommentId: normalized.externalId,
            platformPostId: normalized.postExternalId,
            authorName: normalized.authorName || 'Unknown',
            authorHandle: normalized.authorHandle,
            content: normalized.text,
            platformCreatedAt: normalized.createdAt,
            status: 'PENDING',
          },
          update: {
            content: normalized.text,
          },
        })

        const mode = account.workspace.aiResponseMode
        if (mode === 'FULL' || mode === 'DRAFT_APPROVE') {
          await aiRespondQueue.add(
            'generate-response',
            { commentId: comment.id, autoPost: mode === 'FULL' },
            { jobId: `respond-${comment.id}` }
          )
        }

        // Only KEYWORD_MATCH is reachable here (one comment per webhook call) --
        // see checkAndTriggerCrisis's own comment for why sentiment-spike still
        // needs the polling path. Safe to call unconditionally on every delivery,
        // including redeliveries of an already-seen comment: crisisActive is
        // checked inside and short-circuits once a crisis is already open.
        await checkAndTriggerCrisis(account.workspaceId, [{ id: comment.id, content: comment.content }])
        break
      }

      // Without this, an account connected through a platform-invite link --
      // the flow where the CLIENT connects their own account, rather than an
      // operator doing it in a browser -- exists in Zernio and never appears
      // in LYRA at all. The interactive connect flow writes its SocialAccount
      // row in its own OAuth callback (app/api/zernio/connect/callback), which
      // an invite link never passes through.
      case 'account.connected': {
        const connected = payload.account
        if (!connected?.accountId || !connected.profileId || !connected.platform) break

        // The workspace is identified by the Zernio profile the account landed
        // in. ZERNIO_API_KEY spans every tenant, so an unrecognised profile is
        // another customer's and must be ignored rather than guessed at.
        const workspace = await prisma.workspace.findFirst({
          where:  { zernioProfileId: connected.profileId },
          select: { id: true },
        })
        if (!workspace) {
          console.warn(`Zernio account.connected for unknown profile ${connected.profileId} -- ignoring`)
          break
        }

        const platform = fromZernioPlatform(connected.platform)
        if (!platform) {
          console.warn(`Zernio account.connected for unmapped platform "${connected.platform}" -- ignoring`)
          break
        }

        const username = connected.username ?? connected.accountId

        // platformId is the Zernio accountId, matching what the interactive
        // callback stores -- the two paths must agree or the same account
        // connected twice would produce two rows.
        await prisma.socialAccount.upsert({
          where: {
            workspaceId_platform_platformId: {
              workspaceId: workspace.id,
              platform,
              platformId:  connected.accountId,
            },
          },
          create: {
            workspaceId:     workspace.id,
            platform,
            platformId:      connected.accountId,
            handle:          username,
            name:            username,
            accessToken:     null,
            provider:        'ZERNIO',
            zernioAccountId: connected.accountId,
          },
          // Reconnecting an account that was previously disconnected must
          // flip isActive back, or the sync keeps skipping it.
          update: {
            handle:          username,
            name:            username,
            provider:        'ZERNIO',
            zernioAccountId: connected.accountId,
            isActive:        true,
          },
        })
        break
      }

      case 'account.disconnected': {
        if (!payload.account?.accountId) break
        await prisma.socialAccount.updateMany({
          where: { zernioAccountId: payload.account.accountId },
          data: { isActive: false },
        })
        break
      }

      default:
        // Unhandled event type — ack it anyway so Zernio doesn't retry forever.
        break
    }
  } catch (error) {
    // A genuinely unexpected failure (DB/Redis blip, malformed data that throws
    // on write, etc.) -- NOT one of the deliberate skip-and-ack cases above,
    // which all `break` out of the switch without throwing. Return 500 so
    // Zernio's retry policy actually re-delivers (the upsert above is idempotent,
    // so a retry is safe) and so a persistent failure surfaces in Zernio's own
    // webhook-delivery-failure monitoring instead of silently vanishing behind
    // an ack'd 200.
    console.error(`Zernio webhook processing error (event ${payload.id}, type ${payload.event}):`, error)
    return NextResponse.json({ error: 'Internal error processing webhook' }, { status: 500 })
  }

  return NextResponse.json({ ok: true })
}
