-- Extending an offer costs stars, and that charge needs its own reason in the append-only star ledger.
-- Additive only: existing ledger rows keep their reason, nothing is rewritten.
-- Rollback (if ever needed): PostgreSQL cannot drop a single enum value; recreate the type without it
-- only after confirming no "StarLedgerEntry" row uses 'OFFER_EXTENSION'.
ALTER TYPE "StarReason" ADD VALUE IF NOT EXISTS 'OFFER_EXTENSION';
