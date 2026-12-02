-- Mão de obra (João, 02/12/2026): operators (MOD) each plan line needs per shift, from the PCP sheet (MOD T1/T2/T3),
-- and the number of operators the leader has in the shift. The last report of a date + shift is the one in force;
-- earlier ones stay as history.
ALTER TABLE production_plan_items ADD COLUMN IF NOT EXISTS operators numeric(4,1)[];

CREATE TABLE IF NOT EXISTS production_headcount (
  id serial PRIMARY KEY,
  shift_date date NOT NULL,
  shift smallint NOT NULL CHECK (shift BETWEEN 1 AND 3),
  operators smallint NOT NULL CHECK (operators BETWEEN 0 AND 500),
  reported_by uuid NOT NULL REFERENCES users(id),
  reported_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS production_headcount_day_idx ON production_headcount (shift_date, shift, reported_at DESC);
ALTER TABLE production_headcount ENABLE ROW LEVEL SECURITY;
