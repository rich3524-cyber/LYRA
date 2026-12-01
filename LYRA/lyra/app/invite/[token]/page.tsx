export const dynamic = 'force-dynamic'

import { redirect } from 'next/navigation'
import Link from 'next/link'
import { getCurrentUser } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { ROLE_LABELS } from '@/lib/role-labels'
import { AcceptInviteButton } from '@/components/lyra/invite/accept-invite-button'

type Props = { params: Promise<{ token: string }> }

export default async function InvitePage({ params }: Props) {
  const { token } = await params
  const user = await getCurrentUser()

  // Not signed in: send them through Auth0 and come straight back here. This
  // is the whole point of the flow -- the invitee usually has no account yet,
  // and Auth0's hosted page offers sign-up alongside login. lib/auth.ts
  // upserts their User row on the first authenticated request, so by the time
  // they land back here there is a row for the grant to attach to.
  if (!user) {
    redirect(`/auth/login?returnTo=${encodeURIComponent(`/invite/${token}`)}`)
  }

  const invite = await prisma.workspaceInvite.findUnique({
    where:   { token },
    include: { workspace: { select: { id: true, name: true } } },
  })

  const invalid = !invite || !!invite.revokedAt || invite.expiresAt < new Date()
  // Deliberately NOT told apart in the UI, matching the accept route: showing
  // "this was for someone else" to whoever holds the link would leak the
  // invited address.
  const wrongAccount =
    !invalid && (user.email ?? '').trim().toLowerCase() !== invite!.email

  if (invalid || wrongAccount) {
    return (
      <Shell title="This invite isn't available">
        <p className="font-sans text-sm text-text-secondary leading-relaxed">
          It may have expired, been withdrawn, or been issued for a different email address.
          You&apos;re signed in as{' '}
          <span className="font-mono text-xs text-text-primary">{user.email}</span>.
        </p>
        <p className="font-sans text-sm text-text-secondary leading-relaxed mt-4">
          Ask whoever invited you to send a new link.
        </p>
      </Shell>
    )
  }

  if (invite!.acceptedAt) {
    return (
      <Shell title="Already accepted">
        <p className="font-sans text-sm text-text-secondary leading-relaxed">
          You already have access to{' '}
          <span className="text-text-primary">{invite!.workspace.name}</span>.
        </p>
        <Link
          href={`/workspace/${invite!.workspace.id}`}
          className="inline-block mt-6 px-4 py-2 rounded-lg bg-accent-platinum text-background-primary font-sans text-sm font-medium hover:bg-accent-white transition-colors"
        >
          Open workspace
        </Link>
      </Shell>
    )
  }

  return (
    <Shell title={`Join ${invite!.workspace.name}`}>
      <p className="font-sans text-sm text-text-secondary leading-relaxed">
        You&apos;ve been invited to {invite!.workspace.name} on LYRA as{' '}
        <span className="text-text-primary">{ROLE_LABELS[invite!.role]}</span>.
      </p>
      <p className="font-sans text-xs text-text-tertiary mt-3">
        Signed in as <span className="font-mono">{user.email}</span>
      </p>
      <AcceptInviteButton token={token} workspaceId={invite!.workspace.id} />
    </Shell>
  )
}

function Shell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-background-primary flex items-center justify-center px-6">
      <div className="w-full max-w-md rounded-2xl border border-background-border bg-background-secondary p-8">
        <h1 className="font-display text-3xl text-text-primary mb-5 leading-tight">{title}</h1>
        {children}
      </div>
    </div>
  )
}
