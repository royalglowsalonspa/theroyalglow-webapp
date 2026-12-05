// Adapted from pdfcn's Takumi Invoice Classic, like pdfcn-invoice.ts. See PDFCN-LICENSE.md.
import { formatDateIN, formatINR } from '@rgss/business'
import { CREDIT_NOTE_REASON_LABELS, type CreditNoteDocument } from '@rgss/types'
import { html } from 'hono/html'

/**
 * A credit note as CGST Rules r.53(1A) asks: the supplier and its GSTIN, the
 * document's own number and date, the recipient, the original invoice's number
 * and date, and per line the taxable value, rate and tax credited.
 */
export function renderPdfcnCreditNote(note: CreditNoteDocument) {
  const { seller, customer, lines, totals } = note
  const rows = lines.map(
    (line, index) => html`
      <div class="table-row ${index % 2 === 1 ? 'striped' : ''}">
        <div class="service wrap">
          <p class="item-name">${line.lineNumber}. ${line.name}</p>
          <p class="subtle">${[line.sacCode && `SAC ${line.sacCode}`, `GST ${line.rateBps / 100}%`].filter(Boolean).join(' · ')}</p>
        </div>
        <p class="amount">${formatINR(line.taxableValuePaise)}</p>
        <p class="amount">${formatINR(line.cgstPaise + line.sgstPaise)}</p>
        <p class="amount">${formatINR(line.amountPaise)}</p>
      </div>`,
  )
  const summary = [
    ['Taxable value credited', totals.taxableValuePaise],
    ['CGST credited', totals.cgstPaise],
    ['SGST credited', totals.sgstPaise],
    ['GST credited', totals.gstPaise],
  ] as const
  return html`
    <style>
      body { color: #2e241d; font-size: 14px; line-height: 1.35; }
      h1, p { margin: 0; }
      h1 { font-size: 32px; line-height: 1.15; }
      .masthead, .parties, .table-row, .summary-row { display: flex; }
      .masthead { justify-content: space-between; align-items: center; gap: 24px;
        background: #f7efe5; padding: 20px; break-inside: avoid; }
      .brand { display: flex; align-items: center; gap: 12px; width: 48%; }
      .brand p { font-size: 17px; font-weight: 700; }
      .meta { width: 48%; text-align: right; }
      .label { color: #674a39; font-size: 11px; font-weight: 700; letter-spacing: 0.7px; }
      .subtle { color: #624c3f; font-size: 12px; }
      .number { font-size: 16px; font-weight: 700; margin-top: 5px; }
      .notice { padding: 10px 14px; margin-top: 14px; background: #fff4db; color: #55330d;
        border-left: 3px solid #a16417; break-inside: avoid; }
      .parties { gap: 22px; margin: 18px 0; break-inside: avoid; }
      .party { width: 48%; min-width: 0; }
      .party .label { margin-bottom: 5px; }
      .party-name { font-weight: 700; }
      .reference { padding-top: 9px; border-top: 1px solid #dacbbd; margin-bottom: 16px; }
      .wrap { overflow-wrap: anywhere; }
      .table-row { align-items: flex-start; padding: 7px 10px; border-bottom: 1px solid #e7ded5;
        break-inside: avoid; }
      .table-heading { color: #fff; background: #503528; font-size: 12px; font-weight: 700; }
      .striped { background: #faf6f1; }
      .service { width: 49%; padding-right: 10px; }
      .amount { width: 17%; text-align: right; }
      .item-name { font-weight: 700; }
      .closing { break-inside: avoid; }
      .summary { margin-top: 18px; margin-left: 50%; }
      .summary-row { justify-content: space-between; padding: 4px 10px; gap: 12px; }
      .total { background: #503528; color: #fff; font-size: 17px; font-weight: 700;
        margin-top: 4px; padding: 10px; }
      .notes { margin-top: 14px; padding-top: 9px; border-top: 1px solid #dacbbd; }
      .signature { margin-top: 28px; text-align: right; }
    </style>
    <div class="masthead">
      <div class="brand">
        <img src="rgss-logo.png" alt="Royal Glow" width="53" height="53">
        <p class="wrap">${seller.name}</p>
      </div>
      <div class="meta">
        <h1>Credit note</h1>
        <p class="number wrap">${note.number}</p>
        <p class="subtle">Issued ${formatDateIN(new Date(note.issuedAt))}</p>
      </div>
    </div>
    ${note.taxReviewStatus === 'provisional' ? html`<p class="notice">Test credit note · provisional tax rates</p>` : ''}
    <div class="parties">
      <div class="party wrap">
        <p class="label">ISSUED BY</p>
        <p class="party-name">${seller.legalName ?? seller.name}</p>
        ${seller.addressLines.map((line) => html`<p>${line}</p>`)}
        ${seller.state ? html`<p>State: ${seller.state}</p>` : ''}
        ${seller.gstin ? html`<p>GSTIN ${seller.gstin}</p>` : ''}
      </div>
      <div class="party wrap">
        <p class="label">ISSUED TO</p>
        <p class="party-name">${customer.name}</p>
        ${customer.email ? html`<p>${customer.email}</p>` : ''}
      </div>
    </div>
    <p class="reference wrap">Against tax invoice ${note.invoiceNumber} dated ${formatDateIN(new Date(note.invoiceIssuedAt))}
      · ${CREDIT_NOTE_REASON_LABELS[note.reason]}</p>
    <div class="table-row table-heading"><span class="service">Description</span>
      <span class="amount">Taxable value</span><span class="amount">GST</span>
      <span class="amount">Amount</span></div>
    ${rows.slice(0, -1)}
    <div class="closing">
      ${rows.at(-1) ?? ''}
      <div class="summary">
        ${summary.map(([label, amount]) => html`<div class="summary-row"><span>${label}</span><span>${formatINR(amount)}</span></div>`)}
        <div class="summary-row total"><span>Total credited</span><span>${formatINR(totals.amountPaise)}</span></div>
      </div>
      <p class="notes wrap">${note.note}</p>
      <p class="signature">For ${seller.legalName ?? seller.name}<br>Authorised signatory</p>
    </div>
  `
}
