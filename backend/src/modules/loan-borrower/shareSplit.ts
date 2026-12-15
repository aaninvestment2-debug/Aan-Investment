/**
 * Splitting a loan-level amount across the borrowers who hold the loan.
 *
 * Pure — no database, no rounding policy borrowed from anywhere else — and
 * the only place a percentage is ever turned into money. One rule governs it:
 *
 *     the parts add up to the whole, to the paisa, always.
 *
 * Percentages do not divide rupees evenly. ₹1,00,000 across three equal
 * borrowers is ₹33,333.333… each; rounding each to the nearest paisa and
 * adding them back gives ₹99,999.99 or ₹1,00,000.01, and a ledger that is a
 * paisa out is a ledger that does not tie out. So the split is done in whole
 * paise by the largest-remainder method: every borrower gets the floor of
 * their exact share, and the paise left over go one each to the borrowers
 * with the largest discarded fraction. Nothing is invented and nothing is
 * lost — the remainder is distributed, never rounded away.
 *
 * Ties are broken by the larger share, then by borrower id, so the same input
 * always produces the same split. A split is a financial record; it must not
 * depend on map ordering.
 */

/** One borrower's stake in a loan, as the roster holds it. */
export interface ShareHolder {
    borrowerId: string;
    /** Percentage of the loan, 0–100. */
    sharePercent: number;
}

/** What one borrower gets out of a split amount. */
export interface ShareAllocation {
    borrowerId: string;
    /** Rupees, to two decimals, as a number. */
    amount: number;
}

/** Thrown when a split could not be made at all — a defect, not a user error. */
export class ShareSplitError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ShareSplitError";
    }
}

/** The shares must describe the whole loan; anything else is not a split of it. */
const SHARE_TOTAL_TOLERANCE = 0.0001;

/**
 * Splits `total` rupees across `holders` by their share percentages.
 *
 * `total` is taken to the paisa as given; the result is in rupees to two
 * decimals. Every holder appears in the result, including one whose share
 * rounds to nothing, so a caller writing one ledger row per holder gets a
 * complete and predictable set rather than a silently shortened one.
 */
export function splitByShares(total: number, holders: ShareHolder[]): ShareAllocation[] {
    if (holders.length === 0) {
        throw new ShareSplitError("Cannot split an amount across no borrowers.");
    }

    const shareTotal = holders.reduce((sum, h) => sum + h.sharePercent, 0);
    if (Math.abs(shareTotal - 100) > SHARE_TOTAL_TOLERANCE) {
        throw new ShareSplitError(
            `Borrower shares total ${shareTotal}%, so they do not describe the whole loan; they must total 100%.`,
        );
    }

    const totalPaise = Math.round(total * 100);

    /* Each holder's exact entitlement in paise, split into the whole paise
       they are certainly owed and the fraction that has to be allocated. */
    const parts = holders.map((holder) => {
        const exact = (totalPaise * holder.sharePercent) / 100;
        const whole = Math.floor(exact);
        return {
            borrowerId: holder.borrowerId,
            sharePercent: holder.sharePercent,
            paise: whole,
            remainder: exact - whole,
        };
    });

    /* The paise unallocated after flooring — at most one per holder, by
       construction, so this loop runs at most `holders.length` times. */
    let left = totalPaise - parts.reduce((sum, p) => sum + p.paise, 0);

    const byClaim = [...parts].sort(
        (a, b) =>
            b.remainder - a.remainder ||
            b.sharePercent - a.sharePercent ||
            (a.borrowerId < b.borrowerId ? -1 : a.borrowerId > b.borrowerId ? 1 : 0),
    );

    for (let i = 0; left > 0; i = (i + 1) % byClaim.length) {
        byClaim[i]!.paise += 1;
        left -= 1;
    }

    return parts.map((p) => ({ borrowerId: p.borrowerId, amount: p.paise / 100 }));
}

/**
 * True when a set of split amounts adds up to the total exactly, in paise.
 * The assertion a split is checked against before anything is written.
 */
export function splitTiesOut(total: number, allocations: ShareAllocation[]): boolean {
    const totalPaise = Math.round(total * 100);
    const partsPaise = allocations.reduce((sum, a) => sum + Math.round(a.amount * 100), 0);
    return totalPaise === partsPaise;
}

/**
 * Scales a set of shares so they total exactly 100% again, keeping their
 * proportions to one another.
 *
 * Used when a borrower leaves a loan: the share they held has to go back
 * somewhere, and the only answer that invents nothing is "to the others, in
 * the ratio they already stood in". A roster of 55 / 35 losing a 10 becomes
 * 61.1111 / 38.8889, not 65 / 35 — nobody's relative position changes.
 *
 * Works in whole basis points by the same largest-remainder method the money
 * split uses, so the result totals 100.0000 exactly rather than 99.9999.
 * Holders at zero stay at zero: a deactivated borrower takes no new share.
 * When nothing is left to scale — every remaining holder at zero — the shares
 * are spread evenly instead, since proportions cannot be preserved from a
 * total of nothing.
 */
export function rebalanceToFull(holders: ShareHolder[]): ShareHolder[] {
    if (holders.length === 0) {
        throw new ShareSplitError("Cannot rebalance a roster with no borrowers.");
    }

    const TOTAL = 1_000_000; // 100.0000% in basis points
    const points = holders.map((h) => Math.round(h.sharePercent * 10_000));
    const currentTotal = points.reduce((sum, p) => sum + p, 0);

    const exact =
        currentTotal === 0
            ? holders.map(() => TOTAL / holders.length)
            : points.map((p) => (p * TOTAL) / currentTotal);

    const whole = exact.map((e) => Math.floor(e));
    let left = TOTAL - whole.reduce((sum, w) => sum + w, 0);

    const order = exact
        .map((e, i) => ({ i, remainder: e - Math.floor(e), size: e }))
        .sort((a, b) => b.remainder - a.remainder || b.size - a.size || a.i - b.i);

    for (let k = 0; left > 0; k = (k + 1) % order.length) {
        whole[order[k]!.i]! += 1;
        left -= 1;
    }

    return holders.map((h, i) => ({ borrowerId: h.borrowerId, sharePercent: whole[i]! / 10_000 }));
}
