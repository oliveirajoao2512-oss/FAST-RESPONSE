-- Ficha técnica (João, 09/12/2026): customer of each ficha for the Banco de fichas, and the CQI-23 check list filled
-- by the process technician once per shift, after 4 h of machine stopped and after a setup.
ALTER TABLE fichas ADD COLUMN IF NOT EXISTS customer text;

CREATE TABLE IF NOT EXISTS ficha_cqi (
  id serial PRIMARY KEY,
  ficha_id integer NOT NULL REFERENCES fichas(id),
  revision integer NOT NULL,
  -- the plant machine that was checked (17A / 17B share the ficha of 17)
  machine text NOT NULL,
  part_number text NOT NULL,
  shift_date date NOT NULL,
  -- 1, 2, 3; null = out of the shift calendar
  shift smallint,
  kind char(1) NOT NULL CHECK (kind IN ('P', 'L')),
  reason text NOT NULL CHECK (reason IN ('turno', 'parada', 'setup', 'outro')),
  plant_temp numeric(5,1),
  readings jsonb NOT NULL,
  out_of_range integer NOT NULL DEFAULT 0,
  note text,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ficha_cqi_ficha_idx ON ficha_cqi (ficha_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ficha_cqi_machine_idx ON ficha_cqi (upper(machine), created_at DESC);
ALTER TABLE ficha_cqi ENABLE ROW LEVEL SECURITY;
