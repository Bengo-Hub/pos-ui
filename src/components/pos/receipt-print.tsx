'use client';

import '@/styles/receipt.css';
import type { ReceiptData } from './receipt-preview';
import { RetailReceiptPrint } from './receipt-retail-print';
import { buildReceiptRows, receiptCopyBanner, RECEIPT_COPY_WATERMARK, RECEIPT_COPY_WATERMARK_COLOR } from '@/lib/pos/receipt-rows';
import { resolveReceiptFormat } from '@/lib/pos/receipt-format';
import { resolveReceiptDisplayName, resolveReceiptOutletLine } from '@/lib/pos/receipt-branding';
import { getActiveTimeZone } from '@/lib/user-timezone';

/** The boxed "RECEIPT COPY" title, inline-styled so it survives every print path (print window,
 *  QZ/print-agent HTML) without depending on a stylesheet. Mirrors pos-api thermal_html .copy. */
const COPY_BANNER_STYLE = {
  textAlign: 'center',
  fontWeight: 700,
  fontSize: 16,
  letterSpacing: 2,
  border: '2px solid #000',
  padding: '2px 0',
  margin: '3px 0',
} as const;

/** The COPY mark repeated down the roll behind a copy (pos-api thermal_html .copy-roll), clipped
 *  to the receipt's own height. Inline-styled for the same reason as the title. */
const COPY_ROLL_STYLE = {
  position: 'absolute',
  inset: 0,
  overflow: 'hidden',
  pointerEvents: 'none',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
} as const;
const COPY_ROLL_WORD_STYLE = {
  display: 'block',
  flexShrink: 0,
  transform: 'rotate(-43deg)',
  font: '700 26mm Helvetica, Arial, sans-serif',
  lineHeight: 1,
  margin: '24mm 0',
  whiteSpace: 'nowrap',
  color: RECEIPT_COPY_WATERMARK_COLOR,
} as const;

interface ReceiptPrintProps {
  receipt: ReceiptData;
  outletName?: string;
  tenantName?: string;
  tenantAddress?: string;
  tenantPhone?: string;
  tenantPin?: string; // KRA PIN for eTIMS
  /** Tenant logo shown at the top of the receipt. Brand COLOURS are deliberately not used (faint on
   *  thermal printers); the logo is grayscaled via .receipt-logo so it prints crisp. */
  logoUrl?: string;
  paymentMethods?: ReceiptData['payment_methods'];
}

/**
 * Standalone thermal receipt component.
 *
 * Mount it invisible at root level; window.print() will isolate it via
 * #receipt-print-root in receipt.css (@media print).
 *
 * Usage:
 *   <div id="receipt-print-root" style={{ display: 'none' }}>
 *     <ReceiptPrint receipt={receiptData} tenantName="Urban Loft" />
 *   </div>
 */
export function ReceiptPrint({
  receipt,
  outletName,
  tenantName,
  tenantAddress,
  tenantPhone,
  tenantPin,
  logoUrl,
  paymentMethods,
}: ReceiptPrintProps) {
  // Layout comes from the outlet's receipt_format setting (server-resolved `layout`,
  // thermal fallback for old cached payloads) — one branch here covers every client print
  // path (preview root, print window, OrderPlacedDialog, splits). The boxed A4 invoice
  // template is strictly opt-in; the three thermal variants share the row-driven layout
  // below (font: classic monospace vs modern/grid bold sans via .receipt-modern; grid
  // additionally boxes the customer/date meta + item list in bordered tables — the
  // clearest layout for less-tech-savvy customers, opt-in per tenant).
  const layout = resolveReceiptFormat(receipt);
  if (layout === 'a4_invoice') {
    return (
      <RetailReceiptPrint
        receipt={{ ...receipt, payment_methods: paymentMethods ?? receipt.payment_methods }}
        tenantName={tenantName}
        outletName={outletName}
        logoUrl={logoUrl}
      />
    );
  }
  const isGrid = layout === 'thermal_grid';
  const rootClass = layout === 'thermal_modern' || isGrid ? 'receipt-root receipt-modern' : 'receipt-root';
  const currency = receipt.currency || 'KES';
  const fmt = (n: number) => `${currency} ${n.toFixed(2)}`;
  const norm = (s?: string) => (s ?? '').trim().toLowerCase();
  // headerName is pos-api's resolved business name (BuildReceiptView.DisplayName) — tenant name
  // by default, or this outlet's own name when "Show Business Name on Receipt" is off for a
  // non-HQ outlet. THE single source; tenantName is only the legacy fallback for offline-cached
  // receipts predating this field. See lib/pos/receipt-branding.ts.
  const headerName = resolveReceiptDisplayName(receipt, tenantName);
  const resolvedOutletRaw = outletName || receipt.outlet_name;
  // De-duplicate the branding block: hide the outlet line when it repeats the header, and the
  // address when it repeats either (fixes the same name printing 2-3 times).
  const resolvedOutlet = resolveReceiptOutletLine(resolvedOutletRaw, headerName);
  const resolvedAddressRaw = tenantAddress || receipt.outlet_address;
  const resolvedAddress =
    norm(resolvedAddressRaw) === norm(resolvedOutletRaw) || norm(resolvedAddressRaw) === norm(headerName)
      ? undefined
      : resolvedAddressRaw;
  // "Return against Order #1234" — a refund document carries no order number of its own, so the
  // meta block names the sale it reverses instead (mirrors pos-api layouts.returnAgainstLine).
  const returnAgainstLine =
    receipt.is_return && receipt.original_order_number
      ? `Return against Order #${receipt.original_order_number}`
      : '';
  const fmtDate = (s: string) =>
    new Date(s).toLocaleString('en-KE', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: getActiveTimeZone(),
    });

  const headerBlock = (
    <>
      {/* Header / branding — logo only (and only when the receipt "show logo" setting allows) */}
      {logoUrl && receipt.show_logo !== false && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={logoUrl} alt="logo" className="receipt-logo" />
      )}
      {headerName && (
        <p className="receipt-center receipt-bold" style={{ fontSize: 13, marginBottom: 2 }}>
          {headerName}
        </p>
      )}
      {resolvedOutlet && (
        <p className="receipt-center" style={{ marginBottom: 1 }}>
          {resolvedOutlet}
        </p>
      )}
      {resolvedAddress && (
        <p className="receipt-center receipt-small">{resolvedAddress}</p>
      )}
      {receipt.outlet_phones && (
        <p className="receipt-center receipt-small"><b>Mobile:</b> {receipt.outlet_phones}</p>
      )}
      {!receipt.outlet_phones && tenantPhone && (
        <p className="receipt-center receipt-small">Tel: {tenantPhone}</p>
      )}
      {receipt.outlet_email && (
        <p className="receipt-center receipt-small">Email: {receipt.outlet_email}</p>
      )}
      {/* KRA PIN — always in the header (top), mirroring the KRA-issued paper ETR receipt;
          the receipt's own fiscal PIN wins over the legacy tenantPin prop. */}
      {(receipt.etims_kra_pin || tenantPin) && (
        <p className="receipt-center receipt-small">KRA PIN: {receipt.etims_kra_pin || tenantPin}</p>
      )}
      {/* Configurable header text from POS settings (slogan, extra address lines…) */}
      {receipt.receipt_header && (
        <p className="receipt-center receipt-small" style={{ whiteSpace: 'pre-wrap', marginTop: 2 }}>
          {receipt.receipt_header}
        </p>
      )}
    </>
  );

  // KRA copy marking: a reprint prints the COPY banner above the header (the bottom one is the
  // last row of buildReceiptRows).
  const copyBanner = receiptCopyBanner(receipt);

  return (
    <div className={rootClass} style={copyBanner ? { position: 'relative' } : undefined}>
      {copyBanner && (
        <div style={COPY_ROLL_STYLE} aria-hidden="true">
          {Array.from({ length: 20 }, (_, i) => (
            <span key={i} style={COPY_ROLL_WORD_STYLE}>{RECEIPT_COPY_WATERMARK}</span>
          ))}
        </div>
      )}
      {copyBanner && <p style={COPY_BANNER_STYLE}>{copyBanner}</p>}
      {isGrid ? <div className="grid-box">{headerBlock}</div> : headerBlock}

      {isGrid ? (
        <>
          {/* Bordered Customer | Receipt No mini-table — mirrors the server thermal_grid
              layout (thermal_html.go), narrowed from the A4 Customer|INVOICE.NO|DATE grid. */}
          <table className="grid-table">
            <thead>
              <tr>
                <th>{receipt.bill_to_label || 'Customer'}</th>
                <th className="c">Receipt No</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>{receipt.bill_to || 'Walk-in customer'}</td>
                <td className="c">{receipt.receipt_number}</td>
              </tr>
            </tbody>
          </table>
          <p className="receipt-center receipt-small">{fmtDate(receipt.issued_at)}</p>
          {returnAgainstLine && <p className="receipt-center receipt-small">{returnAgainstLine}</p>}
          {receipt.served_by && (
            <div className="grid-served"><b>SERVED BY</b><span>{receipt.served_by}</span></div>
          )}
          {/* Bordered Item | Qty | Price | Total table — Qty/Price are already their own
              columns, so (unlike the flex layouts) no separate qty-subline is rendered. */}
          <table className="grid-table">
            <thead>
              <tr>
                <th>Item</th>
                <th className="c">Qty</th>
                <th className="r">Price</th>
                <th className="r">Total</th>
              </tr>
            </thead>
            <tbody>
              {receipt.lines.map((l, i) => (
                <tr key={i}>
                  <td>
                    {l.name}
                    {l.choices?.map((choice, n) => <div key={n} className="receipt-small">{choice}</div>)}
                  </td>
                  <td className="c">{l.quantity}</td>
                  <td className="r">{l.total_price === 0 ? 'FREE' : fmt(l.unit_price)}</td>
                  <td className="r">{l.total_price === 0 ? 'FREE' : fmt(l.total_price)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : (
        <>
          <hr className="receipt-divider" style={{ marginTop: 6 }} />
          <p className="receipt-center" style={{ marginBottom: 1 }}>
            <span className="receipt-bold">Receipt #{receipt.receipt_number}</span>
          </p>
          <p className="receipt-center receipt-small">{fmtDate(receipt.issued_at)}</p>
          {returnAgainstLine && <p className="receipt-center receipt-small">{returnAgainstLine}</p>}
          <hr className="receipt-divider" />
        </>
      )}

      {/* Totals + payment + eTIMS + HOW TO PAY + served-by + footer — one shared row list
          (buildReceiptRows) so this print output can never drift from the on-screen preview.
          Grid mode already rendered 'customer' and 'line' above as bordered tables, so those
          two row kinds are skipped here to avoid double-printing them. */}
      {buildReceiptRows({ ...receipt, payment_methods: paymentMethods ?? receipt.payment_methods })
        .filter((row) => !isGrid || (row.kind !== 'customer' && row.kind !== 'line'))
        .map((row, i) => {
        switch (row.kind) {
          case 'line':
            return (
              <div key={i}>
                <div className="receipt-row">
                  <span className="receipt-row-name">{row.name}</span>
                  <span className="receipt-row-value">{row.free ? 'FREE' : fmt(row.total)}</span>
                </div>
                {row.choices.map((choice, n) => (
                  <div key={n} className="receipt-small" style={{ paddingLeft: 8 }}>{choice}</div>
                ))}
                {/* Qty × unit-price sub-line on EVERY item (always visible, not just multi-qty) —
                    matches the server thermal/ESC-POS renderers. */}
                <div className="receipt-small" style={{ paddingLeft: 8 }}>
                  {row.quantity} × {fmt(row.unitPrice)}
                </div>
              </div>
            );
          case 'divider':
            return <hr key={i} className="receipt-divider" />;
          case 'money':
            return (
              <div key={i} className="receipt-row">
                <span className="receipt-row-name">{row.label}</span>
                <span className="receipt-row-value">{row.negative ? '-' : ''}{fmt(row.amount)}</span>
              </div>
            );
          case 'count':
            return (
              <div key={i} className="receipt-row">
                <span className="receipt-row-name">{row.label}</span>
                <span className="receipt-row-value">{row.value}</span>
              </div>
            );
          case 'total':
            return (
              <div key={i} className="receipt-row receipt-total-row">
                <span className="receipt-row-name">{row.label}</span>
                <span className="receipt-row-value">{fmt(row.amount)}</span>
              </div>
            );
          case 'payment':
            return (
              <div key={i} className="receipt-row">
                <span className="receipt-row-name" style={{ textTransform: 'capitalize' }}>{row.label}</span>
                <span className="receipt-row-value">{fmt(row.amount)}</span>
              </div>
            );
          case 'change':
            return (
              <div key={i} className="receipt-row">
                <span className="receipt-row-name">Change</span>
                <span className="receipt-row-value">{fmt(row.amount)}</span>
              </div>
            );
          case 'etims':
            // KRA TIMS Details — adapted from the KRA-issued paper ETR receipt (SCU ID + CU
            // Inv No, then the verification QR). The KRA PIN lives in the header (top); the
            // receipt signature is never shown in plain text (already encoded in the QR).
            return (
              <div key={i}>
                <p className="receipt-center receipt-bold" style={{ fontSize: 10, marginBottom: 3 }}>KRA TIMS Details</p>
                <div className="receipt-row">
                  <span className="receipt-row-name">Receipt Type:</span>
                  <span className="receipt-row-value">{row.receiptLabel}</span>
                </div>
                <div className="receipt-row">
                  <span className="receipt-row-name">SCU ID:</span>
                  <span className="receipt-row-value">{row.scuId}</span>
                </div>
                <div className="receipt-row">
                  <span className="receipt-row-name">CU Inv No.:</span>
                  <span className="receipt-row-value">{row.cuInvNo || row.invoiceNumber}</span>
                </div>
                {row.qrUrl && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={row.qrUrl} alt="eTIMS QR Code" className="receipt-qr" />
                )}
              </div>
            );
          case 'how-to-pay-title':
            return (
              <p key={i} className="receipt-center receipt-bold" style={{ fontSize: 10, marginBottom: 3 }}>
                HOW TO PAY
              </p>
            );
          case 'payment-method':
            return (
              <div key={i} className="receipt-row" style={{ fontSize: 10 }}>
                <span className="receipt-row-name">{row.label}</span>
                <span className="receipt-row-value receipt-bold">{row.value}</span>
              </div>
            );
          case 'payment-account-name':
            return <p key={i} className="receipt-center receipt-small">{row.text}</p>;
          case 'served-by':
            return <p key={i} className="receipt-center receipt-small">Served by: {row.name}</p>;
          case 'customer':
            return (
              <div key={i} className="receipt-row">
                <span className="receipt-row-name">{row.label}</span>
                <span className="receipt-row-value">{row.name}</span>
              </div>
            );
          case 'barcode':
            return (
              <div key={i} className="receipt-center" style={{ marginTop: 4 }}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={row.src} alt="barcode" style={{ display: 'block', margin: '0 auto', height: '10mm', maxWidth: '90%' }} />
                <p className="receipt-small" style={{ letterSpacing: 2 }}>{row.text}</p>
              </div>
            );
          case 'footer':
            return (
              <p key={i} className="receipt-center" style={{ marginTop: 4, marginBottom: 2, fontSize: 10, whiteSpace: 'pre-wrap' }}>
                {row.text}
              </p>
            );
          case 'provider':
            return (
              <div key={i} style={{ marginTop: 2 }}>
                <hr className="receipt-divider" />
                <p
                  className="receipt-center receipt-bold"
                  style={{ fontSize: 10.5, letterSpacing: 0.3, marginTop: 2, marginBottom: 1, whiteSpace: 'pre-wrap' }}
                >
                  ★ {row.lead} ★
                </p>
                <p className="receipt-center receipt-small" style={{ fontSize: 8.5, whiteSpace: 'pre-wrap' }}>{row.contact}</p>
                <hr className="receipt-divider" style={{ marginTop: 4 }} />
              </div>
            );
          case 'copy-banner':
            return <p key={i} style={COPY_BANNER_STYLE}>{row.text}</p>;
          default:
            return null;
        }
      })}
    </div>
  );
}
