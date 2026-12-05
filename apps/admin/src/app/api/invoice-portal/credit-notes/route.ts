import { badRequest, forbidden } from '@rgss/errors'
import { CREDIT_NOTE_COMMAND_MAX_BYTES, creditNoteCommandSchema } from '@rgss/types'
import { withErrorHandler } from '@/lib/api/error-handler'
import { issuePortalCreditNote } from '@/lib/invoices/credit-notes'
import { readPortalCommandsConfig, verifyPortalCommand } from '@/lib/invoices/portal-commands'

export const dynamic = 'force-dynamic'

/**
 * POST: the invoice portal asks for a credit note after a branch Owner
 * approved a refund (finance-platform design SM-5). The portal signs the raw
 * body; this answers its protocol body, which only the portal reads: 201 with
 * the issued credit note (also for a retried request), 409 with a refusal.
 */
export const POST = withErrorHandler(async (request: Request) => {
  const config = readPortalCommandsConfig()
  const body = await verifyPortalCommand(request, config, CREDIT_NOTE_COMMAND_MAX_BYTES)
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch {
    throw badRequest('The credit note request is not JSON.')
  }
  const parsed = creditNoteCommandSchema.safeParse(json)
  if (!parsed.success) {
    throw badRequest('The credit note request is invalid.', parsed.error.flatten().fieldErrors)
  }
  if (parsed.data.source !== config?.source) {
    throw forbidden('Credit notes are not accepted from this invoice portal.')
  }
  const result = await issuePortalCreditNote(parsed.data)
  return Response.json(result, { status: result.type === 'credit_note.issued' ? 201 : 409 })
})
