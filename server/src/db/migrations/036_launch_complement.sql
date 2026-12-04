-- João, 04/12/2026: when an OS/OA was closed earlier than the machine really came back, the leader completes the
-- order's time inside the hour (minutes per order ref). The order itself is not changed; the panels show the complement.
ALTER TABLE production_entries ADD COLUMN IF NOT EXISTS stop_extra jsonb;
