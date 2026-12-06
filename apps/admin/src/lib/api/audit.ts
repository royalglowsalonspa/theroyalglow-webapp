/************************************************************
 * Author       : KATABATHUNI BOSE
 * Date         : Created - 21-06-2026 & Updated - 21-06-2026
 *
 * Project      : theroyalglow-webapp (apps/admin)
 * Module Name  : api/audit
 * Scope        : API Infrastructure — audit trail
 *
 * Description  : Best-effort helper that records an admin mutation into the
 *                audit_log. Extracts the actor from the session and the viewer
 *                IP CloudFront verified (null for a request without the edge
 *                secret), then writes via @rgss/db. Never throws — a failed
 *                audit must not break the primary operation.
 *
 * Responsibilities :
 * - Resolve actor id from the verified session
 * - Record the CloudFront-verified viewer IP, never a forwarded header
 * - Delegate the insert to recordAudit (swallow + log any failure)
 *
 * Tech Stack   : TypeScript, Next.js 16
 * Layer        : API Infrastructure
 *
 * Dependencies : @rgss/business (trustedClientIp), @rgss/db/queries
 *                (recordAudit), @rgss/types (AuditAction)
 *
 * Notes        : Call AFTER the mutation succeeds. Pass old/new snapshots for
 *                a full change history in the Logs viewer.
 ************************************************************/

import { trustedClientIp } from '@rgss/business'
import { recordAudit } from '@rgss/db/queries'
import type { AuditAction } from '@rgss/types'

type AuditActor = { user: { id: string } }

// CloudFront overwrites a dedicated address header together with an edge
// secret (@rgss/business security/client-ip). X-Forwarded-For stays untrusted:
// CloudFront appends to the viewer's value. Without the secret this is null.
function clientIp(req: Request): string | null {
  return trustedClientIp(req.headers, process.env.RGSS_EDGE_SECRET)
}

/**
 * Record an audit entry for an admin mutation. Best-effort: any failure is
 * logged and swallowed so the caller's response is unaffected.
 */
export async function audit(
  req: Request,
  session: AuditActor,
  entry: {
    action: AuditAction
    entityType: string
    entityId: string
    /** The branch the action belongs to (multi-branch); omit when it has none. */
    branchId?: string | null
    oldValues?: unknown
    newValues?: unknown
  },
): Promise<void> {
  try {
    await recordAudit({
      actorId: session.user.id,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      branchId: entry.branchId ?? null,
      oldValues: entry.oldValues,
      newValues: entry.newValues,
      ipAddress: clientIp(req),
    })
  } catch (err) {
    console.error('[audit] failed to record entry', err)
  }
}
