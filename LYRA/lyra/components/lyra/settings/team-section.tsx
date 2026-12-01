'use client'

import { useState } from 'react'
import { UserPlus, X, Copy, Check, Loader2 } from 'lucide-react'
import { INVITABLE_ROLES } from '@/lib/authz'
import { ROLE_LABELS, ROLE_DESCRIPTIONS } from '@/lib/role-labels'
import type { UserRole } from '@prisma/client'

interface Member {
  id: string
  email: string
  name: string | null
  role: UserRole
}

interface Invite {
  id: string
  email: string
  role: UserRole
  expiresAt: string
}

interface Props {
  workspaceId: string
  members: Member[]
  // Loaded server-side by the settings page rather than fetched on mount. An
  // effect that setStates immediately is a cascading render (and a lint error),
  // and the page is already making owner-scoped queries for members -- one more
  // there costs nothing and removes the empty-then-populated flash.
  initialInvites: Invite[]
}

export function TeamSection({ workspaceId, members, initialInvites }: Props) {
  const [invites, setInvites] = useState<Invite[]>(initialInvites)
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<UserRole>('CLIENT_APPROVE')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Shown once, after creating an invite. There is no email delivery yet, so
  // this link IS the invite -- if it is not copied here it cannot be recovered,
  // since the token is never returned again by the list endpoint.
  const [newLink, setNewLink] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  // Called after a create or revoke, never on mount.
  async function loadInvites() {
    try {
      const res = await fetch(`/api/workspaces/${workspaceId}/invites`)
      if (!res.ok) return
      const body = await res.json() as { invites: Invite[] }
      setInvites(body.invites)
    } catch {
      // Non-fatal: the list just stays as it was until the next action.
    }
  }

  async function handleInvite() {
    setBusy(true)
    setError(null)
    setNewLink(null)
    try {
      const res = await fetch(`/api/workspaces/${workspaceId}/invites`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ email, role }),
      })
      const body = await res.json().catch(() => ({})) as { url?: string; error?: string }
      if (!res.ok) {
        setError(body.error ?? 'Could not create that invite.')
        return
      }
      setNewLink(body.url ?? null)
      setEmail('')
      await loadInvites()
    } catch {
      setError('Could not reach LYRA. Try again.')
    } finally {
      setBusy(false)
    }
  }

  async function handleRevoke(inviteId: string) {
    try {
      const res = await fetch(`/api/workspaces/${workspaceId}/invites/${inviteId}`, { method: 'DELETE' })
      if (res.ok) await loadInvites()
    } catch {
      // Left in place; the next load reconciles.
    }
  }

  async function copyLink() {
    if (!newLink) return
    try {
      await navigator.clipboard.writeText(newLink)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // Clipboard can be blocked; the link stays visible to select manually.
    }
  }

  return (
    <section className="rounded-xl border border-background-border bg-background-secondary p-5">
      <h2 className="font-sans text-lg font-medium text-text-primary mb-1">Team &amp; client access</h2>
      <p className="font-sans text-xs text-text-tertiary mb-5">
        Invite someone to this workspace. They sign in with their own account and see only this workspace.
      </p>

      {members.length > 0 && (
        <ul className="space-y-2 mb-5">
          {members.map((m) => (
            <li key={m.id} className="flex items-center justify-between gap-3 rounded-lg bg-background-tertiary px-3 py-2">
              <span className="font-sans text-sm text-text-primary truncate">{m.name ?? m.email}</span>
              <span className="font-sans text-xs text-text-secondary shrink-0">{ROLE_LABELS[m.role]}</span>
            </li>
          ))}
        </ul>
      )}

      {invites.length > 0 && (
        <ul className="space-y-2 mb-5">
          {invites.map((i) => (
            <li key={i.id} className="flex items-center justify-between gap-3 rounded-lg border border-dashed border-background-border-mid px-3 py-2">
              <span className="font-sans text-sm text-text-secondary truncate">{i.email}</span>
              <span className="flex items-center gap-3 shrink-0">
                <span className="font-sans text-xs text-text-tertiary">Pending · {ROLE_LABELS[i.role]}</span>
                <button
                  onClick={() => handleRevoke(i.id)}
                  aria-label={`Withdraw invite for ${i.email}`}
                  className="text-text-tertiary hover:text-status-error transition-colors"
                >
                  <X className="h-4 w-4" strokeWidth={1.5} />
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="name@company.com"
          aria-label="Email address to invite"
          className="flex-1 h-9 px-3 rounded-lg bg-background-tertiary border border-background-border text-text-primary font-sans text-sm placeholder:text-text-tertiary focus:outline-none focus:border-background-border-mid transition-colors"
        />
        <select
          value={role}
          onChange={(e) => setRole(e.target.value as UserRole)}
          aria-label="Role for the invited person"
          className="h-9 px-3 rounded-lg bg-background-tertiary border border-background-border text-text-primary font-sans text-sm focus:outline-none focus:border-background-border-mid transition-colors"
        >
          {INVITABLE_ROLES.map((r) => (
            <option key={r} value={r}>{ROLE_LABELS[r]}</option>
          ))}
        </select>
        <button
          onClick={handleInvite}
          disabled={busy || !email.trim()}
          className="inline-flex items-center justify-center gap-2 h-9 px-4 rounded-lg bg-accent-platinum text-background-primary font-sans text-sm font-medium hover:bg-accent-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {busy
            ? <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.5} aria-hidden="true" />
            : <UserPlus className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />}
          Invite
        </button>
      </div>

      <p className="font-sans text-xs text-text-tertiary mt-2">{ROLE_DESCRIPTIONS[role]}</p>

      {error && <p role="alert" className="font-sans text-sm text-status-error mt-3">{error}</p>}

      {newLink && (
        <div className="mt-4 rounded-lg border border-background-border bg-background-tertiary p-3">
          <p className="font-sans text-xs text-text-secondary mb-2">
            Send this link to them. It expires in 7 days and only works for the address you invited.
            It is not shown again.
          </p>
          <div className="flex items-center gap-2">
            <code className="flex-1 font-mono text-xs text-text-primary truncate">{newLink}</code>
            <button
              onClick={copyLink}
              aria-label="Copy invite link"
              className="shrink-0 text-text-tertiary hover:text-text-primary transition-colors"
            >
              {copied
                ? <Check className="h-4 w-4 text-status-success" strokeWidth={1.5} />
                : <Copy className="h-4 w-4" strokeWidth={1.5} />}
            </button>
          </div>
        </div>
      )}
    </section>
  )
}
