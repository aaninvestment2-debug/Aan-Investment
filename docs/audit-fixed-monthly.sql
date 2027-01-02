-- Audit: which loans use Fixed Monthly Interest, and what rate is stored.
-- SELECT only; run it in the Supabase SQL editor.
--
-- How the app reads it: annual_rate has no unit of its own. For FIXED_MONTHLY
-- the daily rate is annual_rate / 100 / 30, i.e. the number is a MONTHLY rate
-- (3 = 3% a month). For the other bases it is a YEARLY rate. The loan form
-- labels the field "% p.a." whichever basis is chosen.

-- 1. Interest settings that are, or once were, Fixed Monthly.
select l.loan_account_number, b.name as borrower, l.status, l.deleted_at is not null as deleted,
       c.annual_rate as stored_rate, c.annual_rate as read_as_percent_per_month,
       c.annual_rate * 12 as which_is_percent_per_year,
       c.effective_from, c.effective_to, c.is_current
from interest_configs c
join loans l on l.id = c.loan_id
join borrowers b on b.id = l.borrower_id
where c.interest_basis = 'FIXED_MONTHLY'
order by l.loan_account_number, c.effective_from;

-- 2. Interest already posted to a ledger under Fixed Monthly.
select l.loan_account_number, e.source, count(*) as entries, min(e.accrual_month) as first_month,
       max(e.accrual_month) as last_month, min(e.rate_percent) as min_rate, max(e.rate_percent) as max_rate,
       sum(e.debit) as interest_posted
from ledger_entries e
join loans l on l.id = e.loan_id
where e.interest_basis = 'FIXED_MONTHLY' and e.vch_type = 'JOURNAL_INTEREST'
group by l.loan_account_number, e.source
order by l.loan_account_number;

-- 3. All bases and rates in use, to spot a rate that looks like the wrong unit.
select c.interest_basis, c.annual_rate, count(distinct c.loan_id) as loans
from interest_configs c
where c.is_current
group by c.interest_basis, c.annual_rate
order by c.interest_basis, c.annual_rate;
