import { describe, expect, it } from "vitest";

import { ShareSplitError, splitByShares, splitTiesOut, type ShareHolder } from "./shareSplit";

/**
 * The split is the only place a percentage becomes money, so the property that
 * matters is not any particular figure but that the parts always add back to
 * the whole, to the paisa.
 */

const holders = (...shares: number[]): ShareHolder[] =>
    shares.map((sharePercent, i) => ({ borrowerId: `b${i + 1}`, sharePercent }));

const amounts = (allocations: { amount: number }[]): number[] => allocations.map((a) => a.amount);

describe("splitByShares", () => {
    it("splits the brief's own example exactly", () => {
        const split = splitByShares(10_000_000, holders(50, 30, 20));
        expect(amounts(split)).toEqual([5_000_000, 3_000_000, 2_000_000]);
        expect(splitTiesOut(10_000_000, split)).toBe(true);
    });

    it("gives the whole amount to a sole borrower at 100%", () => {
        expect(amounts(splitByShares(1_234_567.89, holders(100)))).toEqual([1_234_567.89]);
    });

    it("distributes the leftover paise rather than rounding them away", () => {
        // 1,00,000 / 3 is 33,333.333… — flooring loses a paisa, which must go somewhere.
        const split = splitByShares(100_000, holders(33.3333, 33.3333, 33.3334));
        expect(splitTiesOut(100_000, split)).toBe(true);
        expect(amounts(split)).toEqual([33_333.3, 33_333.3, 33_333.4]);
    });

    it("ties out for an amount that divides into no share cleanly", () => {
        const split = splitByShares(0.01, holders(50, 30, 20));
        expect(splitTiesOut(0.01, split)).toBe(true);
        // The single paisa goes to the largest claim, not to nobody.
        expect(amounts(split).reduce((a, b) => a + b, 0)).toBeCloseTo(0.01, 10);
    });

    it("ties out across a wide sweep of amounts and share patterns", () => {
        const patterns = [holders(50, 30, 20), holders(33.3333, 33.3333, 33.3334), holders(1, 99), holders(25, 25, 25, 25), holders(12.5, 12.5, 75)];
        for (const pattern of patterns) {
            for (let paise = 1; paise <= 2000; paise++) {
                const total = paise / 100;
                const split = splitByShares(total, pattern);
                expect(splitTiesOut(total, split), `${total} across ${pattern.length} holders`).toBe(true);
                expect(split).toHaveLength(pattern.length);
            }
        }
    });

    it("keeps every holder in the result, even one whose share rounds to nothing", () => {
        const split = splitByShares(0.01, holders(99.99, 0.01));
        expect(split).toHaveLength(2);
        expect(splitTiesOut(0.01, split)).toBe(true);
    });

    it("returns allocations in the order the holders were given", () => {
        const split = splitByShares(1000, holders(20, 50, 30));
        expect(split.map((s) => s.borrowerId)).toEqual(["b1", "b2", "b3"]);
    });

    it("is deterministic for identical shares", () => {
        const first = amounts(splitByShares(100, holders(33.3333, 33.3333, 33.3334)));
        const second = amounts(splitByShares(100, holders(33.3333, 33.3333, 33.3334)));
        expect(first).toEqual(second);
    });

    it("refuses shares that do not describe the whole loan", () => {
        expect(() => splitByShares(1000, holders(50, 30))).toThrow(ShareSplitError);
        expect(() => splitByShares(1000, holders(50, 30, 30))).toThrow(/must total 100/);
    });

    it("refuses to split across nobody", () => {
        expect(() => splitByShares(1000, [])).toThrow(ShareSplitError);
    });
});
