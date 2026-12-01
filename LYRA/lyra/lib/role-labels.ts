import type { UserRole } from '@prisma/client'

// Human-readable role names for the UI. Kept here rather than inline so the
// invite page and the team settings list cannot drift into describing the same
// role two different ways -- which is how someone grants more access than they
// meant to.
//
// The descriptions state what the role can actually do, verified against
// LYRA-Permissions-Matrix.md rather than against the role's name. CLIENT_VIEW
// in particular is the only role canWrite denies, so "read-only" is literal.
export const ROLE_LABELS: Record<UserRole, string> = {
  PLATFORM_OWNER: 'Platform owner',
  AGENCY_ADMIN:   'Agency admin',
  AGENCY_MEMBER:  'Agency member',
  CLIENT_APPROVE: 'Client — can approve',
  CLIENT_VIEW:    'Client — view only',
  SMB_OWNER:      'Owner',
}

export const ROLE_DESCRIPTIONS: Record<UserRole, string> = {
  PLATFORM_OWNER: 'Reserved. Carries no authority beyond Agency member.',
  AGENCY_ADMIN:   'Everything, including workspace settings, integrations and deletion.',
  AGENCY_MEMBER:  'Create, publish and approve content. Cannot change workspace settings.',
  CLIENT_APPROVE: 'View everything, approve or reject posts, and reply to comments.',
  CLIENT_VIEW:    'View only. Cannot post, reply, or change anything.',
  SMB_OWNER:      'Everything, including workspace settings, integrations and deletion.',
}
