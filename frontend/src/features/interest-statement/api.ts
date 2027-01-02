import { apiRequest, toQueryString } from "../../lib/api";

export interface Segment {
  from: string;
  to: string;
  days: number;
  principal: number;
  annualRate: number;
  interest: number;
  formula: string;
}

export interface Period {
  label: string;
  start: string;
  end: string;
  status: "PAST" | "CURRENT" | "NEXT";
  calculated: number;
  tds: number;
  segments: Segment[];
  booked: number;
  bookedByApp: number;
  difference: number | null;
  fullPeriod: number | null;
}

export interface Receipt {
  id: string;
  date: string;
  amount: number;
  narration: string | null;
  principalPart: number;
}

export interface StatementResponse {
  loanAccountNumber: string;
  maturityDate: string | null;
  borrowerId: string | null;
  borrowerName: string | null;
  borrowers: { id: string; name: string }[];
  blocked: string | null;
  statement: {
    asOf: string;
    principal: number;
    receipts: Receipt[];
    periods: Period[];
    totals: {
      calculatedToDate: number;
      tdsPerTerms: number;
      tdsBooked: number;
      received: number;
      principalRepaid: number;
      interestReceived: number;
      outstanding: number;
    };
  } | null;
}

export async function getInterestStatement(
  loanId: string,
  params: { borrowerId?: string; asOf?: string; frequency: string; method: string; principal?: string },
): Promise<StatementResponse> {
  const res = await apiRequest<{ data: StatementResponse }>(`/interest-statement/${loanId}${toQueryString(params)}`);
  return res.data;
}
