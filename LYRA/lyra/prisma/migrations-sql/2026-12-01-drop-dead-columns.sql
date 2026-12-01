-- Drops eight columns that no code path ever read or wrote.
--
-- RUN THIS *AFTER* THE CODE DEPLOYS, like the guideline-URL drop and unlike
-- every migration that adds something. These columns are being removed, so the
-- currently-deployed Prisma client still selects them and would break the
-- moment they disappear. Once the deploy that stops referencing them is live,
-- nothing reads them and dropping them is inert.
--
-- No hurry either. Unused columns cost nothing; dropped ones cannot be
-- un-dropped. Leaving this un-run indefinitely is a fine outcome.
--
-- Checked against production on 2026-12-01 before removing any of them: every
-- one held zero rows of data. Not "mostly null" -- zero.
--
-- The one that mattered is Agency.maxWorkspaces. It looks exactly like a plan
-- limit and enforces nothing: POST /api/workspaces reads
-- PLANS[agency.plan].workspaces from lib/stripe.ts instead, so setting this
-- column to 3 would have capped nobody while reading as though it had. A field
-- that looks like a control and silently is not is worse than no field. The
-- rest are inert leftovers of work that was planned and never built.
--
-- Safe to re-run.

-- Duplicate of PLANS[plan].workspaces, which is the real enforcement.
ALTER TABLE "Agency"        DROP COLUMN IF EXISTS "maxWorkspaces";

-- Ownership is WorkspaceAccess.role (OWNER_ROLES), never this.
ALTER TABLE "Workspace"     DROP COLUMN IF EXISTS "ownerId";

-- Per-account webhook registration was never built; Zernio webhooks are
-- configured once at the dashboard level, not per connected account.
ALTER TABLE "SocialAccount" DROP COLUMN IF EXISTS "webhookId";

-- Inbox triage flag. Nothing ever set it, and nothing ever read it -- the
-- only mention anywhere was a mock object in one worker test, which is not
-- the same as being used.
ALTER TABLE "Comment"       DROP COLUMN IF EXISTS "requiresResponse";

-- Brand intelligence social analysis DOES run (analyzeSocialPosts, called from
-- the build route), it was simply never persisted to these three. The feature
-- is unaffected by dropping them. vectorEmbedding was for a semantic search
-- that was never built.
ALTER TABLE "BrandProfile"  DROP COLUMN IF EXISTS "socialData";
ALTER TABLE "BrandProfile"  DROP COLUMN IF EXISTS "lastSocialSyncAt";
ALTER TABLE "BrandProfile"  DROP COLUMN IF EXISTS "vectorEmbedding";

-- SEO content approval was never wired up.
ALTER TABLE "SeoContent"    DROP COLUMN IF EXISTS "approvedAt";
