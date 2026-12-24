-- Constraints that only existed in the Prisma migration history, never in the manual layer.
--
-- CI builds the database with `prisma db push`, which creates tables from schema.prisma and cannot express
-- CHECK constraints, functions or triggers. Everything below is copied verbatim from the migration that
-- defines it, so the database CI tests against is the same database the app expects:
--   * PaymentMethodConfig_receiver_format - prisma/migrations/20261030100000_payment_receiver
--   * saqr_order_money_guard / order_money_guard - prisma/migrations/20261102150000_order_money_frozen
-- Additive only: no column, table or row is touched.

-- A receiver number is either absent or a plausible wallet/IBAN number (digits and +, 8 to 20 of them).
ALTER TABLE "PaymentMethodConfig" ADD CONSTRAINT "PaymentMethodConfig_receiver_format" CHECK ("receiverNumber" IS NULL OR "receiverNumber" ~ '^[0-9+]{8,20}$');

-- Money and ownership of an order are frozen once it exists: commission, totals, owner and shop can never be
-- rewritten, not by a bug and not by raw SQL. Status columns stay editable; refunds are separate records.
CREATE OR REPLACE FUNCTION saqr_order_money_guard() RETURNS trigger AS $$
BEGIN
  IF NEW."customerId" IS DISTINCT FROM OLD."customerId"
     OR NEW."merchantId" IS DISTINCT FROM OLD."merchantId"
     OR NEW."subtotalCents" IS DISTINCT FROM OLD."subtotalCents"
     OR NEW."discountCents" IS DISTINCT FROM OLD."discountCents"
     OR NEW."deliveryFeeCents" IS DISTINCT FROM OLD."deliveryFeeCents"
     OR NEW."totalCents" IS DISTINCT FROM OLD."totalCents"
     OR NEW."merchantTierSnap" IS DISTINCT FROM OLD."merchantTierSnap"
     OR NEW."commissionBp" IS DISTINCT FROM OLD."commissionBp"
     OR NEW."commissionBaseCents" IS DISTINCT FROM OLD."commissionBaseCents"
     OR NEW."commissionCents" IS DISTINCT FROM OLD."commissionCents"
     OR NEW."deliveryRuleSnap"::text IS DISTINCT FROM OLD."deliveryRuleSnap"::text
     OR NEW."addressSnap"::text IS DISTINCT FROM OLD."addressSnap"::text THEN
    RAISE EXCEPTION 'Money and ownership fields of an order cannot be changed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER order_money_guard BEFORE UPDATE ON "Order"
  FOR EACH ROW EXECUTE FUNCTION saqr_order_money_guard();
