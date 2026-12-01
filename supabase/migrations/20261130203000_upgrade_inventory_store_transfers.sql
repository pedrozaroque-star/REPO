-- Upgrade public.inventory_store_transfers for multi-item vouchers, carrier tracking,
-- operational reason, snapshot Store Cost USD accounting, and rejection reason.
-- 100% additive: preserves full compatibility with Orden Diaria, Food Cost TVF,
-- Historical Mass Balance, Toast vs. Sobrantes, and Portion Control Alerts.

ALTER TABLE public.inventory_store_transfers
  ADD COLUMN IF NOT EXISTS transfer_group_id UUID NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS folio_code TEXT,
  ADD COLUMN IF NOT EXISTS reason TEXT NOT NULL DEFAULT 'loan',
  ADD COLUMN IF NOT EXISTS carrier_name TEXT,
  ADD COLUMN IF NOT EXISTS unit_cost_usd NUMERIC(10, 4),
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_inventory_store_transfers_reason'
      AND conrelid = 'public.inventory_store_transfers'::regclass
  ) THEN
    ALTER TABLE public.inventory_store_transfers
      ADD CONSTRAINT chk_inventory_store_transfers_reason
      CHECK (reason IN ('emergency', 'loan', 'rebalance', 'other'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_inv_store_transfers_group_id
  ON public.inventory_store_transfers (transfer_group_id);

CREATE INDEX IF NOT EXISTS idx_inv_store_transfers_folio
  ON public.inventory_store_transfers (folio_code)
  WHERE folio_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_inv_store_transfers_pending
  ON public.inventory_store_transfers (status, transfer_date DESC)
  WHERE status = 'pending';

COMMENT ON COLUMN public.inventory_store_transfers.transfer_group_id IS 'Shared UUID grouping multiple product lines in a single inter-store transfer voucher.';
COMMENT ON COLUMN public.inventory_store_transfers.folio_code IS 'Human-readable voucher code (e.g. TR-261130-A4F2).';
COMMENT ON COLUMN public.inventory_store_transfers.reason IS 'Operational transfer reason: emergency | loan | rebalance | other.';
COMMENT ON COLUMN public.inventory_store_transfers.carrier_name IS 'Person or driver who physically transported the merchandise between stores.';
COMMENT ON COLUMN public.inventory_store_transfers.unit_cost_usd IS 'Snapshot of Store Unit Cost (USD) at the time of transfer for inter-store accounting reconciliation.';
COMMENT ON COLUMN public.inventory_store_transfers.rejection_reason IS 'Optional reason recorded when a receiving store or supervisor rejects a pending transfer.';
