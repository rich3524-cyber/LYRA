import { NextResponse } from 'next/server'
import { requireAuth } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { scrapeMultiplePages } from '@/services/brand-intelligence/scraper'
import { buildBrandProfile } from '@/services/brand-intelligence/profile-builder'
import { analyzeSocialPosts } from '@/services/brand-intelligence/social-analyzer'
import {
  suggestCrisisKeywords,
  mergeCrisisKeywordSuggestions,
  type CrisisKeywordSuggestionState,
} from '@/services/brand-intelligence/crisis-keyword-suggester'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'

export const dynamic = 'force-dynamic'


export async function POST(req: Request) {
  try {
    const user = await requireAuth()

    // Multi-page scrape + two LLM calls per run -- one of the most expensive
    // routes in the app, so this gets a much lower ceiling than a
    // single-LLM-call route.
    const { allowed } = await checkRateLimit(`brand-intelligence-build:${user.id}`, 5, 300)
    if (!allowed) return rateLimitResponse()

    const { workspaceId, manualGuidelines } = await req.json()

    const workspace = await prisma.workspace.findFirst({
      where: { id: workspaceId, access: { some: { userId: user.id, role: { not: 'CLIENT_VIEW' } } } },
      include: { brandProfile: true, socialAccounts: { select: { platform: true, isActive: true } } },
    })
    if (!workspace) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    // Scrape website (homepage + /about + /services)
    let websiteData = { title: '', description: '', bodyText: '', headings: [] as string[], metaKeywords: [] as string[] }
    if (workspace.websiteUrl) {
      try {
        websiteData = await scrapeMultiplePages(workspace.websiteUrl)
      } catch {
        console.warn(`Failed to scrape ${workspace.websiteUrl}`)
      }
    }

    // Guidelines: from this request, or previously saved text.
    //
    // The third source used to be documents uploaded to S3. That upload had no
    // UI and never had one -- the help docs said so in as many words ("there is
    // no document upload -- guidelines are plain pasted text only") while the
    // routes, the S3 presigning and the parser all existed and were reachable.
    // No workspace had ever stored a document. Removed 2026-12-01.
    const savedUserGuidelines = (workspace.brandProfile?.postingPatterns as Record<string, unknown> | null)?.userGuidelines as string | undefined
    const guidelinesText = (manualGuidelines as string | undefined)?.trim() || savedUserGuidelines || ''

    // Use published/scheduled posts from DB as social content signal
    const recentPosts = await prisma.post.findMany({
      where: {
        workspaceId,
        status: { in: ['PUBLISHED', 'SCHEDULED', 'APPROVED'] },
      },
      orderBy: { createdAt: 'desc' },
      take: 40,
      select: { content: true },
    })
    const socialPosts = recentPosts.map((p) => p.content)
    const insights    = analyzeSocialPosts(socialPosts)

    const profileData = await buildBrandProfile(websiteData, guidelinesText, socialPosts)

    let suggestedCrisisKeywords: CrisisKeywordSuggestionState[] =
      (workspace.brandProfile?.suggestedCrisisKeywords as CrisisKeywordSuggestionState[] | null) ?? []

    if (workspace.crisisAware) {
      try {
        const [newSuggestions, activeGuardrails] = await Promise.all([
          suggestCrisisKeywords(websiteData, profileData.contentThemes, profileData.audienceProfile),
          prisma.guardrail.findMany({ where: { workspaceId, type: 'ALWAYS_ESCALATE' }, select: { value: true } }),
        ])
        suggestedCrisisKeywords = mergeCrisisKeywordSuggestions(
          suggestedCrisisKeywords,
          newSuggestions,
          activeGuardrails.map((g) => g.value)
        )
      } catch (err) {
        // Fail open -- a broken crisis-keyword suggestion call must never break
        // the core Brand AI build. Existing suggestions/active keywords are
        // untouched either way.
        console.error('Crisis keyword suggestion failed -- continuing without new suggestions:', err)
      }
    }

    await prisma.brandProfile.upsert({
      where:  { workspaceId },
      create: {
        workspaceId,
        voiceSummary:    profileData.voiceSummary,
        toneAttributes:  profileData.toneAttributes,
        contentThemes:   profileData.contentThemes,
        audienceProfile: profileData.audienceProfile,
        postingPatterns: JSON.parse(JSON.stringify({ guidelines: profileData.postingGuidelines, socialInsights: insights, userGuidelines: guidelinesText || undefined })),
        websiteData:     JSON.parse(JSON.stringify(websiteData)),
        suggestedCrisisKeywords: JSON.parse(JSON.stringify(suggestedCrisisKeywords)),
        lastScrapedAt:   new Date(),
        lastUpdatedAt:   new Date(),
      },
      update: {
        voiceSummary:    profileData.voiceSummary,
        toneAttributes:  profileData.toneAttributes,
        contentThemes:   profileData.contentThemes,
        audienceProfile: profileData.audienceProfile,
        postingPatterns: JSON.parse(JSON.stringify({ guidelines: profileData.postingGuidelines, socialInsights: insights, userGuidelines: guidelinesText || undefined })),
        websiteData:     JSON.parse(JSON.stringify(websiteData)),
        suggestedCrisisKeywords: JSON.parse(JSON.stringify(suggestedCrisisKeywords)),
        lastScrapedAt:   new Date(),
        lastUpdatedAt:   new Date(),
      },
    })

    return NextResponse.json({ success: true })
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    console.error('POST /api/brand-intelligence/build error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
