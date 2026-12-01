import type { UserRole } from '@prisma/client'

// CLIENT_VIEW is the product's read-only tier (clients get calendar/analytics visibility,
// nothing else) -- but role checks were only ever applied to 4 of 66 mutating routes, so a
// CLIENT_VIEW user could call any of the other 62 directly and publish posts, spend ad
// budget, delete crisis keywords, or reply publicly as the brand. This is the one shared
// rule every mutating workspace-scoped route should apply: block CLIENT_VIEW, allow
// everything else exactly as before. Routes with a genuinely narrower policy (workspace
// settings/deletion -> OWNER_ROLES, post approval -> APPROVER_ROLES) already define their
// own stricter role lists and don't need this.
export function canWrite(role: UserRole): boolean {
  return role !== 'CLIENT_VIEW'
}

// Kept as its own explicit allowlist rather than derived from canWrite, even
// though the two currently agree (both exclude only CLIENT_VIEW). They have
// different failure modes: canWrite is deny-one (a new role gets write access
// automatically unless it's CLIENT_VIEW), while this is allow-listed (a new
// role gets nothing until explicitly added here). For an approval gate,
// fail-closed-by-default is the property that matters -- collapsing this into
// canWrite would silently flip it to fail-open the next time UserRole grows.
export const APPROVER_ROLES: readonly UserRole[] = ['PLATFORM_OWNER', 'AGENCY_ADMIN', 'AGENCY_MEMBER', 'SMB_OWNER', 'CLIENT_APPROVE'] as const

// Workspace ownership: changing workspace settings, deleting a workspace, and
// connecting or removing workspace-level integrations (notification channels).
// Strictly narrower than canWrite -- AGENCY_MEMBER creates and publishes
// content but does not reconfigure the workspace itself.
//
// Centralised here after this exact list was hand-declared, identically, as a
// local const in six separate route files. lib/self-comment.ts exists for the
// same reason: three divergent copies of one filter, one of which had already
// drifted, caused a production incident. New owner-gated routes import this --
// they do not declare a seventh copy.
//
// Allow-listed rather than derived from canWrite, matching APPROVER_ROLES
// above: a role added to UserRole later gets no owner authority until someone
// puts it here deliberately.
//
// PLATFORM_OWNER is absent, which preserves today's behaviour exactly -- it
// holds no workspace-scoped authority anywhere in the codebase except
// APPROVER_ROLES above. See LYRA-Permissions-Matrix.md.
export const OWNER_ROLES: readonly UserRole[] = ['AGENCY_ADMIN', 'SMB_OWNER'] as const

// Roles an existing owner may grant through a workspace invite.
//
// PLATFORM_OWNER is excluded deliberately. It carries no distinct authority
// anywhere in the codebase -- it appears only in APPROVER_ROLES above, so its
// effective privileges equal AGENCY_MEMBER (see LYRA-Permissions-Matrix.md
// section 6.1). Offering it in an invite would hand out a role whose meaning
// nobody has defined, and any future decision to give it meaning would
// retroactively escalate everyone who had already been granted it.
//
// Everything else is offered. An inviter must already hold OWNER_ROLES, so
// allowing them to grant AGENCY_ADMIN or SMB_OWNER is not an escalation --
// they could create a workspace and take that role anyway.
export const INVITABLE_ROLES: readonly UserRole[] = [
  'AGENCY_ADMIN',
  'AGENCY_MEMBER',
  'SMB_OWNER',
  'CLIENT_APPROVE',
  'CLIENT_VIEW',
] as const

export function isInvitableRole(role: string): role is UserRole {
  return (INVITABLE_ROLES as readonly string[]).includes(role)
}
