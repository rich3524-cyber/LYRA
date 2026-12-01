'use client'

import { useState, useEffect } from 'react'
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion'
import { X, Trash2, ExternalLink, CalendarIcon, Loader2, Zap } from 'lucide-react'
import { format, differenceInDays } from 'date-fns'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { APPROVER_ROLES } from '@/lib/authz'
import type { Platform, ClientAccess } from '@prisma/client'
import { getPlatformShortLabel, getPlatformColor } from '@/lib/platform-labels'
import { canSelfApprove, resolveApprovalTransition } from '@/services/posts/post-lifecycle'
import {
  CalendarPost,
  PostBoost,
  STATUS_COLORS,
} from './post-preview-card'

const STATUS_LABEL: Record<string, string> = {
  DRAFT:            'Draft',
  PENDING_APPROVAL: 'Pending approval',
  APPROVED:         'Approved',
  SCHEDULED:        'Scheduled',
  PUBLISHING:       'Publishing',
  PUBLISHED:        'Published',
  FAILED:           'Failed',
  CANCELLED:        'Cancelled',
}

// Exported for testability -- same reasoning as mcp-server.ts's
// createToolCallback extraction: this decides which actions a user can even
// see, so it needs a test that invokes it directly rather than only ever
// running inline as a render-time closure.
export function getNextStatuses(
  status: string,
  userRole: string,
  clientAccessLevel: string,
  isAwaitingMedia: boolean,
  isAuthor = false,
  hasOtherApprover = false,
): { value: string; label: string; variant?: 'approve' | 'reject' }[] {
  // Matches the backend's own APPROVER_ROLES (app/api/posts/[id]/route.ts) --
  // previously this only checked for the CLIENT_APPROVE role specifically, so
  // PLATFORM_OWNER/AGENCY_ADMIN/AGENCY_MEMBER/SMB_OWNER accounts (everyone the
  // backend actually authorizes to approve) had no Approve option in the UI at
  // all for a PENDING_APPROVAL post, only "Recall for editing".
  const canApprove      = (APPROVER_ROLES as readonly string[]).includes(userRole)
  const hasApprovalFlow = clientAccessLevel === 'APPROVE'

  const options = (() => {
    // Mirrors the shared post-lifecycle module's self-approval rule
    // (services/posts/post-lifecycle.ts, also used by
    // app/api/posts/[id]/route.ts): the author can't approve their own post
    // when someone else on the workspace genuinely could, so that case only
    // offers the non-approval action -- no button is shown that's known to
    // fail with 403. When no other approver exists anywhere on the
    // workspace, self-approval is allowed but the label makes explicit that
    // no real second-party review is happening.
    if (status === 'PENDING_APPROVAL' && canApprove && isAuthor) {
      if (!canSelfApprove({ isAuthor, hasOtherApprover })) {
        return [
          { value: 'DRAFT', label: 'Recall for editing' },
        ]
      }
      return [
        { value: 'APPROVED',        label: 'Approve (no other reviewer available)', variant: 'approve' as const },
        // REQUEST_CHANGES, not DRAFT. Sending the post to DRAFT via PATCH is
        // what this button used to do, and the bookkeeping recorded it as a
        // bare REJECTED with no reason -- a label that promised feedback and a
        // backend that discarded it.
        { value: 'REQUEST_CHANGES', label: 'Request changes',                      variant: 'reject'  as const },
      ]
    }
    if (status === 'PENDING_APPROVAL' && canApprove) {
      return [
        { value: 'APPROVED',        label: 'Approve',         variant: 'approve' as const },
        { value: 'REQUEST_CHANGES', label: 'Request changes', variant: 'reject'  as const },
      ]
    }

    // CLIENT_APPROVE acts only on the approval decision, never on scheduling
    // -- without this, flattening the status/role check above (see the
    // comment on canApprove) would let a client reviewer fall through to the
    // staff-facing switch below and see "Mark as scheduled", "Cancel post",
    // etc. on the agency's own posts, which isn't what that role is for.
    if (userRole === 'CLIENT_APPROVE') return []

    switch (status) {
      case 'DRAFT': {
        // "Mark as scheduled" would silently be redirected server-side to
        // PENDING_APPROVAL whenever the workspace requires client approval
        // (see resolveApprovalTransition in services/posts/post-lifecycle.ts)
        // -- showing it alongside "Submit for approval" as if it were a
        // distinct, faster action was misleading. Calling the shared
        // function here (rather than hardcoding hasApprovalFlow directly)
        // means a future change to that rule is inherited automatically
        // instead of silently drifting again.
        //
        // requiresMedia/hasMedia are derived from isAwaitingMedia (this
        // post's real media state) even though -- like contentChanged and
        // hasScheduledAt below -- they're inert for this specific call:
        // resolveApprovalTransition's isApprovingReadyPost shortcut only
        // fires for requestedStatus 'APPROVED', never true here (this call
        // always asks about 'SCHEDULED'), so requiresMedia/hasMedia/
        // hasScheduledAt are never consulted; and the content-changed
        // exemption clause only applies when existingStatus is 'APPROVED',
        // never true here either (existingStatus is hardcoded 'DRAFT'), so
        // contentChanged is never consulted. None of these four values
        // change the outcome of this call -- see the spec-review trace on
        // this commit for the full proof, or
        // docs/superpowers/specs/2026-08-14-post-lifecycle-extraction-design.md.
        const wouldNeedApproval = resolveApprovalTransition({
          requestedStatus:    'SCHEDULED',
          existingStatus:     'DRAFT',
          clientAccessLevel:  clientAccessLevel as ClientAccess,
          contentChanged:     false,
          requiresMedia:      isAwaitingMedia,
          hasMedia:           !isAwaitingMedia,
          hasScheduledAt:     true,
        }) === 'PENDING_APPROVAL'

        return [
          ...(hasApprovalFlow ? [{ value: 'PENDING_APPROVAL', label: 'Submit for approval' }] : []),
          ...(wouldNeedApproval ? [] : [{ value: 'SCHEDULED', label: 'Mark as scheduled' }]),
        ]
      }
      case 'PENDING_APPROVAL':
        // Reached only when canApprove is false -- i.e. CLIENT_VIEW, the
        // read-only role, which shouldn't be able to act on posts at all.
        return []
      case 'APPROVED':
        return [
          { value: 'SCHEDULED', label: 'Schedule post' },
          { value: 'DRAFT',     label: 'Move back to draft' },
        ]
      case 'SCHEDULED':
        return [
          { value: 'DRAFT',     label: 'Move back to draft' },
          { value: 'CANCELLED', label: 'Cancel post' },
        ]
      case 'FAILED':
      case 'CANCELLED':
        return [{ value: 'DRAFT', label: 'Move back to draft' }]
      default:
        return []
    }
  })()

  // Schedule Generator posts without media can still move through approval --
  // only the transition into SCHEDULED (what the publish worker queues on) is
  // blocked, per the design decision to keep "not sent to publication" accurate
  // without blocking the approval conversation.
  return isAwaitingMedia ? options.filter((o) => o.value !== 'SCHEDULED') : options
}

const BUDGET_OPTIONS = [1000, 2500, 5000, 10000] // cents
const DURATION_OPTIONS = [3, 7, 14, 30]
const AUDIENCE_OPTIONS: { value: 'followers' | 'followers_lookalike' | 'broad'; label: string }[] = [
  { value: 'followers',           label: 'Page followers' },
  { value: 'followers_lookalike', label: 'Followers + similar' },
  { value: 'broad',               label: 'Broad reach' },
]

function formatBudget(cents: number) {
  return `$${cents / 100}`
}

function daysLeft(endsAt: string) {
  return Math.max(0, differenceInDays(new Date(endsAt), new Date()))
}

interface Props {
  post: CalendarPost | null
  workspaceId: string
  plan: 'STARTER' | 'PRO' | 'AGENCY'
  userRole: string
  clientAccessLevel: string
  hasOtherApprover: boolean
  currentUserId: string
  onClose: () => void
  onDeleted: (id: string) => void
  onUpdated: (updated: CalendarPost) => void
}

export function PostDetailPanel({ post, workspaceId, plan, userRole, clientAccessLevel, hasOtherApprover, currentUserId, onClose, onDeleted, onUpdated }: Props) {
  const [deleting, setDeleting]             = useState(false)
  const [updatingStatus, setUpdatingStatus] = useState(false)
  const [showChangeNotes, setShowChangeNotes] = useState(false)
  const [changeNotes, setChangeNotes] = useState('')
  const [boosting, setBoosting]             = useState(false)
  const [cancelling, setCancelling]         = useState(false)
  const [selectedBudget, setSelectedBudget]     = useState(2500)
  const [selectedDuration, setSelectedDuration] = useState(7)
  const [selectedAudience, setSelectedAudience] = useState<'followers' | 'followers_lookalike' | 'broad'>('followers')
  const [boostError, setBoostError]         = useState<string | null>(null)
  const [reach, setReach]                   = useState<number | null>(null)
  const shouldReduceMotion                  = useReducedMotion()

  // Resets the boost form when the panel switches to a different post. Done
  // during render via the previous-prop comparison React documents for
  // "adjusting some state when a prop changes", rather than in an effect.
  // Two reasons: the effect version tripped
  // react-hooks/set-state-in-effect, and because an effect runs after paint,
  // clicking from one post to another rendered one frame carrying the
  // previous post's budget, duration, audience and reach estimate before
  // snapping back to the defaults. Resetting here means the new post's panel
  // is never painted with the old post's numbers.
  const [prevPostId, setPrevPostId] = useState(post?.id)
  if (post?.id !== prevPostId) {
    setPrevPostId(post?.id)
    setBoostError(null)
    setSelectedBudget(2500)
    setSelectedDuration(7)
    setSelectedAudience('followers')
    setReach(null)
  }

  useEffect(() => {
    if (!post?.boost || post.boost.status !== 'ACTIVE') return
    const ctrl = new AbortController()
    fetch(`/api/posts/${post.id}/boost/reach`, { signal: ctrl.signal })
      .then((r) => r.json())
      .then((d: { reached?: number; error?: string }) => {
        if (d.error) return
        setReach(d.reached ?? null)
      })
      .catch(() => {})
    return () => ctrl.abort()
  }, [post?.id, post?.boost?.status])

  async function handleDelete() {
    if (!post) return
    setDeleting(true)
    try {
      const res = await fetch(`/api/posts/${post.id}`, { method: 'DELETE' })
      if (!res.ok) throw new Error('Delete failed')
      toast.success('Post deleted')
      onDeleted(post.id)
      onClose()
    } catch {
      toast.error('Failed to delete post')
    } finally {
      setDeleting(false)
    }
  }

  async function handleRequestChanges() {
    if (!post) return
    const notes = changeNotes.trim()
    if (!notes) return
    setUpdatingStatus(true)
    try {
      const res = await fetch(`/api/posts/${post.id}/request-changes`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ notes }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: string } | null
        throw new Error(body?.error ?? 'Could not send this back')
      }
      toast.success('Sent back with your feedback')
      setShowChangeNotes(false)
      setChangeNotes('')
      // Merged, not replaced -- the endpoint returns a decision receipt, not a
      // CalendarPost, and the panel's other fields must survive.
      onUpdated({ ...post, status: 'DRAFT', changesRequested: { notes, reviewedAt: new Date().toISOString() } })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not send this back')
    } finally {
      setUpdatingStatus(false)
    }
  }

  async function handleStatusChange(newStatus: string) {
    if (!post) return
    // Not a status write at all -- it needs the reviewer's reason first, so
    // the button opens the note field rather than acting immediately.
    if (newStatus === 'REQUEST_CHANGES') {
      setShowChangeNotes(true)
      return
    }
    setUpdatingStatus(true)
    try {
      const res = await fetch(`/api/posts/${post.id}`, {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ status: newStatus }),
      })
      if (!res.ok) {
        // Surface the backend's real reason (e.g. "Cannot approve your own
        // post", now reachable in the UI for more roles than before) rather
        // than a generic message that leaves the user guessing why Approve
        // didn't work.
        const body = await res.json().catch(() => null) as { error?: string } | null
        throw new Error(body?.error ?? 'Update failed')
      }
      // Merge rather than trust the response as a complete CalendarPost --
      // same reasoning as the boost handlers below. The API route is meant
      // to return every field the calendar needs, but a merge means a future
      // gap there degrades to stale relation data instead of a render crash
      // on the very next card render (post.socialAccount.platform on
      // undefined, previously surfacing as a full page error).
      const updated = await res.json() as Partial<CalendarPost>
      toast.success('Status updated')
      onUpdated({ ...post, ...updated })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update status')
    } finally {
      setUpdatingStatus(false)
    }
  }

  async function handleBoost() {
    if (!post) return
    setBoostError(null)
    setBoosting(true)
    try {
      const res = await fetch(`/api/posts/${post.id}/boost`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          budget:      selectedBudget,
          durationDays: selectedDuration,
          audience:    selectedAudience,
        }),
      })
      const data = await res.json() as PostBoost & { error?: string }
      if (!res.ok) {
        setBoostError(data.error ?? 'Boost failed')
        return
      }
      toast.success('Boost started')
      onUpdated({ ...post, boost: data })
    } catch {
      setBoostError('Boost failed. Check your connection and try again.')
    } finally {
      setBoosting(false)
    }
  }

  async function handleCancelBoost() {
    if (!post) return
    setCancelling(true)
    try {
      const res = await fetch(`/api/posts/${post.id}/boost`, { method: 'DELETE' })
      const data = await res.json() as PostBoost & { error?: string }
      if (!res.ok) {
        toast.error(data.error ?? 'Failed to cancel boost')
        return
      }
      toast.success('Boost cancelled')
      onUpdated({ ...post, boost: data })
    } catch {
      toast.error('Failed to cancel boost')
    } finally {
      setCancelling(false)
    }
  }

  const date           = post?.scheduledAt
  const platformColor  = getPlatformColor((post?.socialAccount.platform ?? 'TWITTER') as Platform)
  const isAwaitingMedia = post ? post.requiresMedia && post.mediaUrls.length === 0 : false
  // Derived server-side in GET /api/posts from the same rule the SLA cron uses.
  const isApprovalOverdue = post?.approvalOverdue === true
  const isAuthor       = post ? post.authorId === currentUserId : false
  const nextStatuses   = post ? getNextStatuses(post.status, userRole, clientAccessLevel, isAwaitingMedia, isAuthor, hasOtherApprover) : []

  const canBoost = post &&
    post.status === 'PUBLISHED' &&
    post.platformPostId &&
    (post.socialAccount.platform === 'FACEBOOK' || post.socialAccount.platform === 'INSTAGRAM') &&
    plan !== 'STARTER'

  const boost = post?.boost ?? null
  const boostState: 'none' | 'active' | 'ended' = !boost
    ? 'none'
    : boost.status === 'ACTIVE'
      ? 'active'
      : 'ended'

  return (
    <AnimatePresence>
      {post && (
        <>
          {/* Backdrop */}
          <motion.div
            key="backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={shouldReduceMotion ? { duration: 0 } : { duration: 0.15, ease: [0.16, 1, 0.3, 1] }}
            className="fixed inset-0 z-40 bg-background-primary/70 backdrop-blur-sm"
            onClick={onClose}
          />

          {/* Slide-in panel */}
          <motion.div
            key="panel"
            initial={shouldReduceMotion ? { opacity: 0 } : { x: '100%' }}
            animate={shouldReduceMotion ? { opacity: 1 } : { x: 0 }}
            exit={shouldReduceMotion ? { opacity: 0 } : { x: '100%' }}
            transition={shouldReduceMotion ? { duration: 0.15 } : { duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
            className="fixed right-0 top-0 h-full w-full max-w-sm z-50 bg-background-secondary border-l border-background-border flex flex-col"
            role="dialog"
            aria-modal="true"
            aria-label="Post details"
          >
            {/* Header */}
            <div className="flex items-center justify-between px-5 py-4 border-b border-background-border">
              <div className="flex items-center gap-2 min-w-0">
                <span
                  className="rounded-full shrink-0"
                  style={{ width: 8, height: 8, backgroundColor: platformColor }}
                  aria-hidden="true"
                />
                <span className="font-sans text-xs text-text-secondary truncate">
                  {getPlatformShortLabel(post.socialAccount.platform as Platform)}
                  {' · '}
                  {post.socialAccount.name}
                </span>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close panel"
                className="flex items-center justify-center min-h-[44px] min-w-[44px] text-text-tertiary hover:text-text-secondary transition-colors shrink-0 ml-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-text-secondary focus-visible:ring-offset-2 focus-visible:ring-offset-background-secondary rounded-md"
              >
                <X size={14} strokeWidth={1.5} />
              </button>
            </div>

            {/* Scrollable body */}
            <div className="flex-1 overflow-y-auto p-5 space-y-6">

              {/* Status row */}
              <div className="flex items-center gap-2 flex-wrap">
                <span
                  className={cn(
                    'font-sans text-xs px-2 py-0.5 rounded-md font-medium',
                    (isAwaitingMedia && (post.status === 'DRAFT' || post.status === 'APPROVED')) || isApprovalOverdue
                      ? 'bg-status-warning/20 text-status-warning'
                      : STATUS_COLORS[post.status] ?? 'bg-background-hover text-text-tertiary'
                  )}
                >
                  {isAwaitingMedia && (post.status === 'DRAFT' || post.status === 'APPROVED')
                    ? 'Awaiting media'
                    : isApprovalOverdue
                      ? 'Approval overdue'
                      : (STATUS_LABEL[post.status] ?? post.status)}
                </span>
                {post.aiGenerated && (
                  <span className="font-sans text-[10px] text-text-tertiary px-2 py-0.5 rounded-md bg-background-hover border border-background-border uppercase tracking-wide">
                    AI
                  </span>
                )}
              </div>

              {post.status === 'FAILED' && post.failureReason && (
                <div className="rounded-lg border border-status-error/30 bg-status-error/10 px-3 py-2">
                  <p className="font-sans text-xs text-status-error leading-relaxed">
                    {post.failureReason}
                  </p>
                </div>
              )}

              {/* Full content */}
              <div className="space-y-1.5">
                <p className="font-sans text-[11px] font-medium text-text-tertiary uppercase tracking-[0.1em]">
                  Content
                </p>
                <p className="font-sans text-sm text-text-primary leading-relaxed whitespace-pre-wrap">
                  {post.content || <span className="text-text-tertiary italic">No content</span>}
                </p>
              </div>

              {/* Date */}
              {date && (
                <div className="flex items-center gap-2">
                  <CalendarIcon size={12} strokeWidth={1.5} className="text-text-tertiary shrink-0" />
                  <span className="font-mono text-xs text-text-secondary">
                    {format(new Date(date), "MMM d, yyyy '·' h:mm a")}
                  </span>
                </div>
              )}

              {/* Media count */}
              {post.mediaUrls.length > 0 && (
                <p className="font-sans text-xs text-text-tertiary">
                  {post.mediaUrls.length} media {post.mediaUrls.length === 1 ? 'file' : 'files'} attached
                </p>
              )}

              {isAwaitingMedia && (
                <p className="font-sans text-xs text-status-warning leading-relaxed">
                  This post was generated by the AI Schedule Generator without artwork and can&apos;t be scheduled until media is attached.
                </p>
              )}

              {isApprovalOverdue && (
                <p className="font-sans text-xs text-status-warning leading-relaxed">
                  This post has been waiting for approval past its deadline. Adjust the approval deadline in workspace
                  settings.
                </p>
              )}

              {/* Reviewer feedback. Shown to whoever opens the post, which is
                  the point -- previously the reason a post came back existed
                  only in the database. */}
              {post.changesRequested && (
                <div className="rounded-lg border border-status-warning/30 bg-status-warning/5 p-3 space-y-1.5">
                  <p className="font-sans text-[11px] font-medium text-status-warning uppercase tracking-[0.1em]">
                    Changes requested
                  </p>
                  <p className="font-sans text-xs text-text-primary leading-relaxed whitespace-pre-wrap">
                    {post.changesRequested.notes}
                  </p>
                </div>
              )}

              {/* Status transition actions */}
              {nextStatuses.length > 0 && (
                <div className="space-y-2 pt-1">
                  <p className="font-sans text-[11px] font-medium text-text-tertiary uppercase tracking-[0.1em]">
                    Actions
                  </p>
                  {nextStatuses.map(({ value, label, variant }) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => handleStatusChange(value)}
                      disabled={updatingStatus}
                      className={cn(
                        'inline-flex items-center gap-2 w-full text-left px-3 py-2.5 rounded-lg border font-sans text-xs transition-colors disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-text-secondary focus-visible:ring-offset-2 focus-visible:ring-offset-background-secondary',
                        variant === 'approve'
                          ? 'border-status-success/30 text-status-success hover:border-status-success/60 hover:bg-status-success/5'
                          : 'border-background-border text-text-secondary hover:border-background-border-mid hover:text-text-primary',
                      )}
                    >
                      {updatingStatus && <Loader2 size={10} strokeWidth={1.5} className="animate-spin shrink-0" />}
                      {label}
                    </button>
                  ))}

                  {showChangeNotes && (
                    <div className="space-y-2 pt-1">
                      <label htmlFor="change-notes" className="sr-only">What needs changing?</label>
                      <textarea
                        id="change-notes"
                        value={changeNotes}
                        onChange={(e) => setChangeNotes(e.target.value)}
                        placeholder="What needs changing?"
                        rows={3}
                        maxLength={2000}
                        autoFocus
                        className="w-full px-3 py-2 rounded-lg bg-background-tertiary border border-background-border text-text-primary font-sans text-xs placeholder:text-text-tertiary focus:outline-none focus:border-background-border-mid transition-colors resize-none"
                      />
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={handleRequestChanges}
                          disabled={updatingStatus || !changeNotes.trim()}
                          className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-accent-platinum text-background-primary font-sans text-xs font-medium hover:bg-accent-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          {updatingStatus && <Loader2 size={10} strokeWidth={1.5} className="animate-spin shrink-0" />}
                          Send back
                        </button>
                        <button
                          type="button"
                          onClick={() => { setShowChangeNotes(false); setChangeNotes('') }}
                          disabled={updatingStatus}
                          className="px-3 py-2 rounded-lg font-sans text-xs text-text-tertiary hover:text-text-primary transition-colors"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* ── Boost section ── */}
              {canBoost && (
                <div className="pt-1">
                  <div className="bg-background-tertiary border border-background-border rounded-xl p-4 space-y-3">

                    {/* State 1: No boost yet */}
                    {boostState === 'none' && (
                      <>
                        <p className="font-sans text-[11px] font-medium text-text-secondary uppercase tracking-[0.1em]">
                          Boost this post
                        </p>

                        {/* No ad account */}
                        {!post.socialAccount.adAccountId ? (
                          <p className="font-sans text-xs text-text-tertiary">
                            Connect a Facebook Ad Account to enable boosting.{' '}
                            <a
                              href="https://business.facebook.com"
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-text-secondary underline underline-offset-2 hover:text-text-primary transition-colors"
                            >
                              Open Facebook Business Manager
                            </a>
                          </p>
                        ) : (
                          <>
                            {/* Budget chips */}
                            <div className="space-y-1.5">
                              <p className="font-sans text-[10px] font-medium text-text-tertiary uppercase tracking-[0.1em]">Budget</p>
                              <div className="flex gap-1.5 flex-wrap">
                                {BUDGET_OPTIONS.map((b) => (
                                  <button
                                    key={b}
                                    type="button"
                                    onClick={() => setSelectedBudget(b)}
                                    className={cn(
                                      'font-sans text-[11px] px-2 py-1 rounded-md border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-text-secondary',
                                      selectedBudget === b
                                        ? 'bg-background-hover border-accent-silver text-text-primary'
                                        : 'bg-background-secondary border-background-border text-text-secondary hover:border-background-border-mid'
                                    )}
                                  >
                                    {formatBudget(b)}
                                  </button>
                                ))}
                              </div>
                            </div>

                            {/* Duration chips */}
                            <div className="space-y-1.5">
                              <p className="font-sans text-[10px] font-medium text-text-tertiary uppercase tracking-[0.1em]">Duration</p>
                              <div className="flex gap-1.5 flex-wrap">
                                {DURATION_OPTIONS.map((d) => (
                                  <button
                                    key={d}
                                    type="button"
                                    onClick={() => setSelectedDuration(d)}
                                    className={cn(
                                      'font-sans text-[11px] px-2 py-1 rounded-md border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-text-secondary',
                                      selectedDuration === d
                                        ? 'bg-background-hover border-accent-silver text-text-primary'
                                        : 'bg-background-secondary border-background-border text-text-secondary hover:border-background-border-mid'
                                    )}
                                  >
                                    {d} days
                                  </button>
                                ))}
                              </div>
                            </div>

                            {/* Audience chips */}
                            <div className="space-y-1.5">
                              <p className="font-sans text-[10px] font-medium text-text-tertiary uppercase tracking-[0.1em]">Audience</p>
                              <div className="flex gap-1.5 flex-wrap">
                                {AUDIENCE_OPTIONS.map(({ value, label }) => (
                                  <button
                                    key={value}
                                    type="button"
                                    onClick={() => setSelectedAudience(value)}
                                    className={cn(
                                      'font-sans text-[11px] px-2 py-1 rounded-md border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-text-secondary',
                                      selectedAudience === value
                                        ? 'bg-background-hover border-accent-silver text-text-primary'
                                        : 'bg-background-secondary border-background-border text-text-secondary hover:border-background-border-mid'
                                    )}
                                  >
                                    {label}
                                  </button>
                                ))}
                              </div>
                            </div>

                            {boostError && (
                              <p className="font-sans text-xs text-status-error">{boostError}</p>
                            )}

                            <button
                              type="button"
                              onClick={handleBoost}
                              disabled={boosting}
                              className="inline-flex items-center justify-center gap-2 w-full py-2 rounded-lg bg-accent-platinum text-background-primary font-sans text-xs font-medium transition-opacity hover:opacity-90 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-text-secondary focus-visible:ring-offset-2 focus-visible:ring-offset-background-tertiary"
                            >
                              {boosting
                                ? <Loader2 size={12} strokeWidth={1.5} className="animate-spin" />
                                : <Zap size={12} strokeWidth={1.5} />
                              }
                              {boosting ? 'Starting boost…' : `Boost for ${formatBudget(selectedBudget)} · ${selectedDuration} days`}
                            </button>
                          </>
                        )}
                      </>
                    )}

                    {/* State 2: Active boost */}
                    {boostState === 'active' && boost && (
                      <>
                        <div className="flex items-center justify-between">
                          <p className="font-sans text-[11px] font-medium text-text-secondary uppercase tracking-[0.1em]">Boost active</p>
                          <span className="font-sans text-[10px] text-status-success bg-status-success/10 border border-status-success/20 rounded-full px-2 py-0.5">
                            Live
                          </span>
                        </div>

                        <div className="grid grid-cols-3 gap-2">
                          {[
                            { value: formatBudget(boost.budget), label: 'Budget' },
                            { value: String(daysLeft(boost.endsAt)), label: 'Days left' },
                            { value: reach !== null ? String(reach) : '—', label: 'Reached' },
                          ].map(({ value, label }) => (
                            <div key={label} className="bg-background-secondary border border-background-border rounded-lg p-2 text-center">
                              <p className="font-mono text-sm text-text-primary">{value}</p>
                              <p className="font-sans text-[10px] text-text-tertiary mt-0.5">{label}</p>
                            </div>
                          ))}
                        </div>

                        <p className="font-sans text-[10px] text-text-tertiary">
                          {AUDIENCE_OPTIONS.find((a) => a.value === boost.audience)?.label ?? boost.audience}
                          {' · ends '}
                          {format(new Date(boost.endsAt), 'MMM d, yyyy')}
                        </p>

                        <button
                          type="button"
                          onClick={handleCancelBoost}
                          disabled={cancelling}
                          className="inline-flex items-center justify-center gap-2 w-full py-2 rounded-lg border border-background-border-mid text-text-secondary font-sans text-xs transition-colors hover:border-status-error hover:text-status-error disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-text-secondary focus-visible:ring-offset-2 focus-visible:ring-offset-background-tertiary"
                        >
                          {cancelling && <Loader2 size={12} strokeWidth={1.5} className="animate-spin" />}
                          {cancelling ? 'Cancelling…' : 'Cancel boost'}
                        </button>
                      </>
                    )}

                    {/* State 3: Ended/Cancelled boost */}
                    {boostState === 'ended' && boost && (
                      <>
                        <div className="flex items-center justify-between">
                          <p className="font-sans text-[11px] font-medium text-text-tertiary uppercase tracking-[0.1em]">Previous boost</p>
                          <span className="font-sans text-[10px] text-text-tertiary bg-background-hover border border-background-border rounded-full px-2 py-0.5">
                            {boost.status === 'CANCELLED' ? 'Cancelled' : 'Ended'}
                          </span>
                        </div>

                        <div className="grid grid-cols-3 gap-2">
                          {[
                            { value: formatBudget(boost.budget), label: 'Spent' },
                            { value: String(boost.durationDays), label: 'Days ran' },
                            { value: '—', label: 'Reached' },
                          ].map(({ value, label }) => (
                            <div key={label} className="bg-background-secondary border border-background-border rounded-lg p-2 text-center">
                              <p className="font-mono text-sm text-text-secondary">{value}</p>
                              <p className="font-sans text-[10px] text-text-tertiary mt-0.5">{label}</p>
                            </div>
                          ))}
                        </div>

                        {boostError && (
                          <p className="font-sans text-xs text-status-error">{boostError}</p>
                        )}

                        <button
                          type="button"
                          onClick={() => {
                            setBoostError(null)
                            onUpdated({ ...post, boost: null })
                          }}
                          className="inline-flex items-center justify-center gap-2 w-full py-2 rounded-lg bg-accent-platinum text-background-primary font-sans text-xs font-medium transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-text-secondary focus-visible:ring-offset-2 focus-visible:ring-offset-background-tertiary"
                        >
                          <Zap size={12} strokeWidth={1.5} />
                          Boost again
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="px-5 py-4 border-t border-background-border flex items-center justify-between">
              <a
                href={`/workspace/${workspaceId}/compose?postId=${post.id}`}
                className="inline-flex items-center gap-1.5 min-h-[44px] font-sans text-xs text-text-tertiary hover:text-text-primary transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-text-secondary focus-visible:ring-offset-2 focus-visible:ring-offset-background-secondary rounded-md px-1"
              >
                <ExternalLink size={12} strokeWidth={1.5} />
                Edit in Composer
              </a>
              <button
                type="button"
                onClick={handleDelete}
                disabled={deleting}
                className="inline-flex items-center gap-1.5 min-h-[44px] font-sans text-xs text-status-error hover:opacity-80 transition-opacity disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-text-secondary focus-visible:ring-offset-2 focus-visible:ring-offset-background-secondary rounded-md px-1"
              >
                {deleting ? <Loader2 size={12} strokeWidth={1.5} className="animate-spin" /> : <Trash2 size={12} strokeWidth={1.5} />}
                {deleting ? 'Deleting…' : 'Delete post'}
              </button>
            </div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  )
}
