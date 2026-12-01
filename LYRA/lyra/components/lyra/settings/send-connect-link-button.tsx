'use client'

import { useState } from 'react'
import { Send, Copy, Check, Loader2 } from 'lucide-react'
import type { Platform } from '@prisma/client'

interface Props {
  workspaceId: string
  // The LYRA Platform enum for this row. The route maps it to Zernio's slug.
  platform: Platform
  platformName: string
}

// Lets the ACCOUNT OWNER connect their own account from their own browser,
// rather than the operator connecting it from theirs.
//
// The ordinary Connect button runs the OAuth flow in whoever's browser clicks
// it, which is right when someone connects their own accounts and wrong when
// an agency connects for a client: Instagram Login attaches whichever account
// is signed in at instagram.com. That is how a personal account once ended up
// on a client workspace, and "use an incognito window" is not an instruction
// real clients will follow.
export function SendConnectLinkButton({ workspaceId, platform, platformName }: Props) {
  const [loading, setLoading] = useState(false)
  const [link, setLink] = useState<string | null>(null)
  const [expiresAt, setExpiresAt] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  async function handleCreate() {
    setLoading(true)
    setError(null)
    setLink(null)
    try {
      const res = await fetch(`/api/workspaces/${workspaceId}/connect-links`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ platform }),
      })
      const body = await res.json().catch(() => ({})) as { url?: string; expiresAt?: string; error?: string }
      if (!res.ok) {
        setError(body.error ?? 'Could not create a connect link.')
        return
      }
      setLink(body.url ?? null)
      setExpiresAt(body.expiresAt ?? null)
    } catch {
      setError('Could not reach LYRA. Try again.')
    } finally {
      setLoading(false)
    }
  }

  async function copy() {
    if (!link) return
    try {
      await navigator.clipboard.writeText(link)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // Clipboard can be blocked; the link stays selectable.
    }
  }

  return (
    <div className="w-full">
      <button
        onClick={handleCreate}
        disabled={loading}
        className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-sans font-medium transition-all duration-150 bg-background-tertiary border border-background-border-mid text-text-secondary hover:text-text-primary hover:border-accent-silver disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {loading
          ? <Loader2 size={12} strokeWidth={1.5} className="animate-spin" aria-hidden="true" />
          : <Send size={12} strokeWidth={1.5} aria-hidden="true" />}
        Send link
      </button>

      {error && <p role="alert" className="font-sans text-xs text-status-error mt-2">{error}</p>}

      {link && (
        <div className="mt-3 rounded-lg border border-background-border bg-background-tertiary p-3">
          <p className="font-sans text-xs text-text-secondary mb-2">
            Send this to whoever runs {platformName}. They sign in themselves — you never see their password.
            {expiresAt && ` Expires ${new Date(expiresAt).toLocaleDateString()}.`}
          </p>
          <div className="flex items-center gap-2">
            <code className="flex-1 font-mono text-xs text-text-primary truncate">{link}</code>
            <button
              onClick={copy}
              aria-label={`Copy ${platformName} connect link`}
              className="shrink-0 text-text-tertiary hover:text-text-primary transition-colors"
            >
              {copied
                ? <Check size={14} strokeWidth={1.5} className="text-status-success" />
                : <Copy size={14} strokeWidth={1.5} />}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
