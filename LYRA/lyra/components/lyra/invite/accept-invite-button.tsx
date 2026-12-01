'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { Loader2 } from 'lucide-react'

interface Props {
  token: string
  workspaceId: string
}

export function AcceptInviteButton({ token, workspaceId }: Props) {
  const router = useRouter()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleAccept() {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(`/api/invites/${encodeURIComponent(token)}/accept`, { method: 'POST' })
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: string }
        setError(body.error ?? 'Could not accept this invite.')
        // Deliberately left on the page rather than redirected: the message is
        // the only thing that tells them what to do next.
        setLoading(false)
        return
      }
      router.push(`/workspace/${workspaceId}`)
    } catch {
      setError('Could not reach LYRA. Check your connection and try again.')
      setLoading(false)
    }
  }

  return (
    <div className="mt-6">
      <button
        onClick={handleAccept}
        disabled={loading}
        className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-accent-platinum text-background-primary font-sans text-sm font-medium hover:bg-accent-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {loading && <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.5} aria-hidden="true" />}
        {loading ? 'Joining…' : 'Accept invite'}
      </button>
      {error && (
        <p role="alert" className="font-sans text-sm text-status-error mt-3">
          {error}
        </p>
      )}
    </div>
  )
}
