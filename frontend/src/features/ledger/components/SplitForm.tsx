import { useState } from "react";
import { Card } from "../../../components/ui/Card";
import { Button } from "../../../components/ui/Button";
import { TextField } from "../../../components/ui/Field";
import { ErrorState } from "../../../components/ui/States";
import { formatCurrency } from "../../../lib/format";
import { approveSplit } from "../api";

type Choice = "PRINCIPAL" | "ADVANCE" | "SPLIT";

const CHOICES: Array<[Choice, string]> = [
  ["PRINCIPAL", "Principal repayment"],
  ["ADVANCE", "Advance interest received"],
  ["SPLIT", "Part principal, part advance interest"],
];

/**
 * Asks what the money left over after the interest due was: principal
 * repayment, advance interest, or some of each. Nothing is pre-chosen.
 */
export function SplitForm({
  loanId,
  entryId,
  title,
  amount,
  onSaved,
  onCancel,
}: {
  loanId: string;
  entryId: string;
  title: string;
  /** The money left over, which the two parts must add up to. */
  amount: number;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const [choice, setChoice] = useState<Choice | null>(null);
  const [principal, setPrincipal] = useState("");
  const [advance, setAdvance] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!choice) {
      setError("Choose what this money is.");
      return;
    }
    const principalAmount = choice === "PRINCIPAL" ? amount : choice === "ADVANCE" ? 0 : Number(principal);
    const advanceAmount = choice === "PRINCIPAL" ? 0 : choice === "ADVANCE" ? amount : Number(advance);
    if (Math.round((principalAmount + advanceAmount) * 100) !== Math.round(amount * 100)) {
      setError(`The two parts must add up to ${formatCurrency(amount, 2)}.`);
      return;
    }

    setIsSaving(true);
    try {
      await approveSplit(loanId, entryId, { principalAmount, advanceAmount });
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the approval.");
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <Card className="p-4">
      <h2 className="text-base font-semibold text-slate-900">{title}</h2>
      <p className="mb-3 text-sm text-slate-600">
        {formatCurrency(amount, 2)} is more than the interest due. What is it?
      </p>
      <form onSubmit={handleSubmit} className="flex flex-col gap-3">
        {CHOICES.map(([value, label]) => (
          <label key={value} className="flex items-center gap-2 text-sm text-slate-700">
            <input type="radio" name={`split-${entryId}`} checked={choice === value} onChange={() => setChoice(value)} />
            {label}
          </label>
        ))}
        {choice === "SPLIT" && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <TextField label="Principal repayment (₹)" type="number" min="0" step="0.01" value={principal} onChange={(e) => setPrincipal(e.target.value)} />
            <TextField label="Advance interest (₹)" type="number" min="0" step="0.01" value={advance} onChange={(e) => setAdvance(e.target.value)} />
          </div>
        )}
        <div className="flex gap-2">
          <Button type="submit" disabled={isSaving}>
            {isSaving ? "Saving…" : "Approve"}
          </Button>
          <Button type="button" variant="secondary" onClick={onCancel} disabled={isSaving}>
            Cancel
          </Button>
        </div>
      </form>
      {error && (
        <div className="mt-3">
          <ErrorState message={error} />
        </div>
      )}
    </Card>
  );
}
