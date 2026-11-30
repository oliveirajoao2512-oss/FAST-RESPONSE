-- PCP inside Fast Response (João, 30/11/2026): the daily program is written here instead of the spreadsheet. Publishing a
-- program makes it the plan of the day (production_plans, read by the hour round and the panels) and creates the setups
-- the changes of PN require. Setups now live here too (they came from the separate "Controle de Setup" app).

CREATE TABLE pcp_programs (
  id serial PRIMARY KEY,
  plan_date date NOT NULL UNIQUE,
  updated_by uuid NOT NULL REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  published_by uuid REFERENCES users(id),
  -- the production_plans row created by the last publication
  plan_id integer REFERENCES production_plans(id),
  changed_since_publish boolean NOT NULL DEFAULT true
);
ALTER TABLE pcp_programs ENABLE ROW LEVEL SECURITY;

CREATE TABLE pcp_program_items (
  id serial PRIMARY KEY,
  program_id integer NOT NULL REFERENCES pcp_programs(id) ON DELETE CASCADE,
  position integer NOT NULL,
  machine text NOT NULL,
  pn text NOT NULL,
  op text,
  -- 1, 2, 3 = shifts the line runs
  shifts integer[] NOT NULL DEFAULT '{}',
  -- productive hours and operators (MOD) per shift, pieces planned per shift
  hours numeric(4,1)[] NOT NULL DEFAULT '{7,7,7}',
  operators numeric(4,1)[] NOT NULL DEFAULT '{1,1,1}',
  planned_qty numeric(10,1)[] NOT NULL DEFAULT '{0,0,0}',
  -- typed by the PCP; when null the quantity follows pieces per hour × hours × efficiency
  qty_manual boolean NOT NULL DEFAULT false,
  cycle_seconds numeric(8,2),
  cavities integer NOT NULL DEFAULT 1,
  -- 0 normal, 1 crítico, 2 super crítico
  priority smallint NOT NULL DEFAULT 0,
  due_at timestamptz,
  note text
);
CREATE INDEX pcp_program_items_program_idx ON pcp_program_items (program_id, position);
ALTER TABLE pcp_program_items ENABLE ROW LEVEL SECURITY;

CREATE TABLE setups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  machine text NOT NULL,
  -- PN going in (several PNs of the same mold are written "A / B") and the one going out
  pn text NOT NULL,
  from_pn text,
  status text NOT NULL CHECK (status IN ('programado', 'em_andamento', 'aguardando_producao', 'finalizado', 'cancelado')),
  source text NOT NULL CHECK (source IN ('pcp', 'manual', 'controle_setup')),
  plan_date date,
  planned_shift smallint,
  planned_at timestamptz,
  estimated_min integer,
  program_id integer REFERENCES pcp_programs(id),
  responsible_id uuid REFERENCES users(id),
  operator_name text,
  started_at timestamptz,
  finished_at timestamptz,
  production_at timestamptz,
  checklist jsonb,
  tool_delay boolean NOT NULL DEFAULT false,
  tool_reason text,
  tool_justification text,
  stop_after text,
  stop_after_detail text,
  rate_hour numeric(8,2),
  note text,
  -- id in the old Controle de Setup (history imported once)
  external_id text UNIQUE,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX setups_status_idx ON setups (status, planned_at);
CREATE INDEX setups_machine_idx ON setups (upper(replace(machine, ' ', '')), started_at DESC);
CREATE INDEX setups_started_idx ON setups (started_at);
ALTER TABLE setups ENABLE ROW LEVEL SECURITY;
