-- Horário de carregamento (João, 01/12/2026): the time the pieces of a line must be ready, carried from the PCP program
-- to the plan, so the production sees it on the tablet.
ALTER TABLE production_plan_items ADD COLUMN IF NOT EXISTS due_at timestamptz;
