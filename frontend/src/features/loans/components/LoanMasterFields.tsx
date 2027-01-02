import { Card } from "../../../components/ui/Card";
import { SelectField, TextField, TextAreaField } from "../../../components/ui/Field";
import { RosterEditor } from "../../loan-borrowers/components/RosterEditor";
import { INCLUDE_OPENING_CLOSING_DAYS_OPTIONS, INTEREST_BASIS_OPTIONS } from "../interestConfig";
import {
  CIBIL_COLLATERAL_TYPES,
  CREDIT_TYPES,
  LOAN_TYPES,
  PAYMENT_FREQUENCIES,
  REPAYMENT_TYPES,
  SECURITY_TYPES,
  formatTenure,
} from "../types";
import type { CodedOption, LoanFormState } from "../types";

const MORATORIUM_TOOLTIP =
  "Moratorium Period means the period during which no payments are collected from the borrower. However, interest continues to accrue during this period.";

const TDS_RATE_TOOLTIP =
  "Tax deducted at source, as a percentage of the interest accrued. The Ledger uses this rate when it generates each month's TDS entry.";

const EFFECTIVE_FROM_TOOLTIP =
  "The date this interest configuration takes effect. Periods already calculated under an earlier configuration keep it — set a later date here to change the rates from that point on without disturbing what came before.";

function SectionTitle({ children }: { children: string }) {
  return <h2 className="mb-3 text-sm font-semibold text-slate-500">{children}</h2>;
}

/** A coded CIBIL dropdown, blank until the user picks a value. */
function CodedSelect({
  label,
  options,
  value,
  onChange,
  required,
}: {
  label: string;
  options: CodedOption[];
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
}) {
  return (
    <SelectField label={label} value={value} onChange={(e) => onChange(e.target.value)} required={required}>
      <option value="">— Select {label} —</option>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </SelectField>
  );
}

export type LoanFormSection = "basic" | "interest" | "dates" | "cibil" | "notes";

/** Loan master-data fields shared by the create and edit pages. */
export function LoanMasterFields({
  form,
  onChange,
  lockedBorrowerLabel,
  section,
}: {
  form: LoanFormState;
  onChange: (patch: Partial<LoanFormState>) => void;
  /** On edit, the borrower a loan belongs to isn't changeable — pass a display label to show it read-only instead of the picker. */
  lockedBorrowerLabel?: string;
  /** Render only this part of the form (one step of a stepped form). Omitted: every part. */
  section?: LoanFormSection;
}) {
  const show = (part: LoanFormSection) => !section || section === part;
  const tenure = formatTenure(form.sanctionDate, form.maturityDate);
  /** Drives both the disabled state and the required flag on Value of Collateral. */
  const noCollateral = form.collateralType === "NO_COLLATERAL";

  return (
    <>
      {show("basic") && (
      <Card className="p-4">
        {!section && <SectionTitle>Basic Details</SectionTitle>}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <TextField
            label="Loan Account Number"
            value={form.loanAccountNumber}
            onChange={(e) => onChange({ loanAccountNumber: e.target.value })}
            required
          />
          <div className="lg:col-span-2">
            {lockedBorrowerLabel !== undefined && (
              <TextField
                label="Primary borrower"
                value={lockedBorrowerLabel}
                disabled
                title="A loan's primary borrower can't be changed after creation. Manage the loan's borrowers on its Borrowers tab."
              />
            )}
          </div>
          <SelectField
            label="Loan Type"
            value={form.loanType}
            onChange={(e) => {
              const loanType = e.target.value;
              onChange(
                loanType === "UNSECURED"
                  ? { loanType, securityType: "NONE", otherSecurityType: "" }
                  : { loanType },
              );
            }}
            required
          >
            {LOAN_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </SelectField>
          {form.loanType !== "UNSECURED" && (
            <SelectField
              label="Security Type"
              value={form.securityType}
              onChange={(e) => onChange({ securityType: e.target.value, otherSecurityType: "" })}
            >
              {SECURITY_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t.replace(/_/g, " ")}
                </option>
              ))}
            </SelectField>
          )}
          {form.loanType !== "UNSECURED" && form.securityType === "OTHERS" && (
            <TextField
              label="Specify Security Type"
              value={form.otherSecurityType}
              onChange={(e) => onChange({ otherSecurityType: e.target.value })}
              required
            />
          )}
          <SelectField
            label="Repayment Type"
            value={form.repaymentType}
            onChange={(e) => onChange({ repaymentType: e.target.value })}
            required
          >
            {REPAYMENT_TYPES.map((t) => (
              <option key={t} value={t}>
                {t.replace(/_/g, " ")}
              </option>
            ))}
          </SelectField>
          {/* <SelectField label="Status" value={form.status} onChange={(e) => onChange({ status: e.target.value })}>
            {LOAN_STATUSES.map((s) => (
              <option key={s} value={s}>
                {s.replace(/_/g, " ")}
              </option>
            ))}
          </SelectField> */}
          {/* intentionally removed since the default loan status has to active and the user should not be able to create it in the first place  */}
        </div>

        {/* Whether a loan is carried by one borrower or several is decided here,
            as the loan is created — a borrower is simply a borrower, and the
            same one can be primary on this loan and joint on the next. After
            creation the roster is managed on the loan's Borrowers tab, so the
            editor is not offered when the borrower is locked. */}
        {lockedBorrowerLabel === undefined && (
          <div className="mt-4 border-t border-slate-200 pt-4">
            <RosterEditor
              rows={form.borrowers}
              onChange={(borrowers) => {
                const primary = borrowers.find((b) => b.role === "PRIMARY") ?? borrowers[0];
                onChange({ borrowers, borrowerId: primary?.borrowerId ?? "" });
              }}
              sanctionedAmount={form.sanctionedAmount}
            />
          </div>
        )}
      </Card>
      )}

      {show("interest") && (
      <Card className="p-4">
        {!section && <SectionTitle>Amounts &amp; Interest</SectionTitle>}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <TextField
            label="Sanctioned Amount (INR)"
            type="number"
            min="0"
            step="0.01"
            value={form.sanctionedAmount}
            onChange={(e) => onChange({ sanctionedAmount: e.target.value })}
            required
          />
          <TextField
            label="Interest Rate (% p.a.)"
            type="number"
            min="0"
            step="0.01"
            value={form.interestRate}
            onChange={(e) => onChange({ interestRate: e.target.value })}
            required
          />
          <TextField
            label="TDS Rate (%)"
            type="number"
            min="0"
            max="100"
            step="0.01"
            value={form.tdsRatePercent}
            onChange={(e) => onChange({ tdsRatePercent: e.target.value })}
            tooltip={TDS_RATE_TOOLTIP}
          />
          <TextField
            label="Moratorium (months)"
            type="number"
            min="0"
            step="1"
            value={form.moratoriumMonths}
            onChange={(e) => onChange({ moratoriumMonths: e.target.value })}
            tooltip={MORATORIUM_TOOLTIP}
          />
          <SelectField
            label="Interest Basis (Day Count)"
            value={form.interestBasis}
            onChange={(e) => onChange({ interestBasis: e.target.value })}
            required
          >
            {/* Fixed Monthly reads the rate as per month, so it is not offered for new settings.
                A loan already on it still shows it, until changed. */}
            {INTEREST_BASIS_OPTIONS.filter((o) => o.value !== "FIXED_MONTHLY" || form.interestBasis === o.value).map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </SelectField>
          <SelectField
            label="Include Opening & Closing Days"
            value={form.includeOpeningClosingDays}
            onChange={(e) => onChange({ includeOpeningClosingDays: e.target.value })}
          >
            {INCLUDE_OPENING_CLOSING_DAYS_OPTIONS.map((o) => (
              <option key={String(o.value)} value={o.value ? "yes" : "no"}>
                {o.label}
              </option>
            ))}
          </SelectField>
          <TextField
            label="Interest Effective From"
            type="date"
            value={form.interestEffectiveFrom}
            onChange={(e) => onChange({ interestEffectiveFrom: e.target.value })}
            tooltip={EFFECTIVE_FROM_TOOLTIP}
          />
        </div>
        <p className="mt-2 text-xs text-slate-400">
          These are the loan&apos;s interest settings. Saving them makes them the current configuration for this loan
          &mdash; the Ledger accrues each month&apos;s interest and TDS from them. Already-posted Ledger entries keep the
          configuration they were calculated under. Disbursements and receipts are entered on the Ledger, not here.
        </p>
      </Card>
      )}

      {show("dates") && (
      <Card className="p-4">
        {!section && <SectionTitle>Key Dates</SectionTitle>}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <TextField
            label="Sanction Date"
            type="date"
            value={form.sanctionDate}
            onChange={(e) => onChange({ sanctionDate: e.target.value })}
            required
          />
          <TextField
            label="Maturity Date"
            type="date"
            value={form.maturityDate}
            onChange={(e) => onChange({ maturityDate: e.target.value })}
            required
          />
          <div>
            <div className="mb-1 text-xs font-medium text-slate-600">Tenure (auto-calculated)</div>
            <div className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-sm text-slate-700">
              {tenure ?? "Maturity Date - Sanction Date"}
            </div>
          </div>
        </div>
      </Card>
      )}

      {show("cibil") && (
      <Card className="p-4">
        {!section && <SectionTitle>CIBIL Reporting</SectionTitle>}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <CodedSelect
            label="Credit Type / Account Type"
            options={CREDIT_TYPES}
            value={form.creditType}
            onChange={(v) => onChange({ creditType: v })}
            required
          />
          <CodedSelect
            label="Payment Frequency"
            options={PAYMENT_FREQUENCIES}
            value={form.paymentFrequency}
            onChange={(v) => onChange({ paymentFrequency: v })}
            required
          />
          <TextField
            label="EMI Amount"
            type="number"
            min="0"
            step="0.01"
            value={form.emiAmount}
            onChange={(e) => onChange({ emiAmount: e.target.value })}
            required
          />
          <CodedSelect
            label="Type of Collateral"
            options={CIBIL_COLLATERAL_TYPES}
            value={form.collateralType}
            onChange={(v) => onChange({ collateralType: v })}
            required
          />
          <TextField
            label="Value of Collateral"
            type="number"
            min="0"
            step="0.01"
            value={form.collateralValue}
            onChange={(e) => onChange({ collateralValue: e.target.value })}
            disabled={noCollateral}
            /* A loan with no collateral has no value to state, so the field is
               disabled and cannot be required - requiring it would make such a
               loan impossible to save. */
            required={!noCollateral}
          />
        </div>
        <p className="mt-2 text-xs text-slate-400">
          Reported to CIBIL. Separate from Loan Type, Status and Repayment Type above, which drive the app's own workflow.
        </p>
      </Card>
      )}

      {show("notes") && (
      <Card className="p-4">
        {!section && <SectionTitle>Purpose &amp; Notes</SectionTitle>}
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
          <TextAreaField label="Purpose" value={form.purpose} onChange={(e) => onChange({ purpose: e.target.value })} />
          <TextAreaField label="Approval Notes" value={form.approvalNotes} onChange={(e) => onChange({ approvalNotes: e.target.value })} />
          <TextAreaField label="Remarks" value={form.remarks} onChange={(e) => onChange({ remarks: e.target.value })} />
        </div>
      </Card>
      )}
    </>
  );
}
