-- Ficha Técnica de Processo (João, 09/12/2026): process technicians fill the company's ficha model in the app; each save
-- is a new, immutable revision; the system writes the values into the original .xlsx model and warns João and Dyego,
-- who upload it to the SGI and mark it as done.

-- one model per machine group ("em branco 14, 15, 16, 23" …); the file of each version is kept as uploaded
CREATE TABLE IF NOT EXISTS ficha_models (
  id serial PRIMARY KEY,
  name text NOT NULL CHECK (length(trim(name)) > 0),
  machines text[] NOT NULL DEFAULT '{}',
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ficha_model_versions (
  id serial PRIMARY KEY,
  model_id integer NOT NULL REFERENCES ficha_models(id),
  version integer NOT NULL,
  filename text NOT NULL,
  file bytea NOT NULL,
  sha256 text NOT NULL,
  -- cells the administrator turned into fields ({"add": {"B9": "text"}}) or out of the fields ({"remove": ["C4"]})
  overrides jsonb NOT NULL DEFAULT '{}',
  overrides_rev integer NOT NULL DEFAULT 0,
  uploaded_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (model_id, version)
);

-- a ficha is one machine × part number; its content lives in the revisions
CREATE TABLE IF NOT EXISTS fichas (
  id serial PRIMARY KEY,
  model_id integer NOT NULL REFERENCES ficha_models(id),
  machine text NOT NULL CHECK (length(trim(machine)) > 0),
  part_number text NOT NULL CHECK (length(trim(part_number)) > 0),
  part_name text,
  revision integer NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS fichas_machine_pn_uq ON fichas (lower(machine), lower(part_number)) WHERE active;

CREATE TABLE IF NOT EXISTS ficha_revisions (
  id serial PRIMARY KEY,
  ficha_id integer NOT NULL REFERENCES fichas(id),
  revision integer NOT NULL,
  model_version_id integer NOT NULL REFERENCES ficha_model_versions(id),
  machine text NOT NULL,
  "values" jsonb NOT NULL,
  description text NOT NULL CHECK (length(trim(description)) > 0),
  -- what changed from the previous revision: [{ref, label, before, after, outOfPrevious}]
  changes jsonb NOT NULL DEFAULT '[]',
  out_of_range integer NOT NULL DEFAULT 0,
  picture_path text,
  picture_mime text,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- João / Dyego mark the revision as uploaded to the SGI
  sgi_at timestamptz,
  sgi_by uuid REFERENCES users(id),
  UNIQUE (ficha_id, revision)
);
CREATE INDEX IF NOT EXISTS ficha_revisions_pending_idx ON ficha_revisions (created_at DESC) WHERE sgi_at IS NULL;

-- a revision never changes once saved, except for the SGI mark
CREATE OR REPLACE FUNCTION ficha_revision_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Revisões de ficha técnica são imutáveis (%).', TG_TABLE_NAME;
  END IF;
  IF (NEW.ficha_id, NEW.revision, NEW.model_version_id, NEW.machine, NEW."values", NEW.description, NEW.changes, NEW.out_of_range,
      NEW.picture_path, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.ficha_id, OLD.revision, OLD.model_version_id, OLD.machine, OLD."values", OLD.description, OLD.changes, OLD.out_of_range,
      OLD.picture_path, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'Revisões de ficha técnica são imutáveis (%).', TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS ficha_revisions_immutable ON ficha_revisions;
CREATE TRIGGER ficha_revisions_immutable BEFORE UPDATE OR DELETE ON ficha_revisions
  FOR EACH ROW EXECUTE FUNCTION ficha_revision_immutable();

-- notifications that open a screen of their own (the ficha)
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS link text;

ALTER TABLE ficha_models ENABLE ROW LEVEL SECURITY;
ALTER TABLE ficha_model_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE fichas ENABLE ROW LEVEL SECURITY;
ALTER TABLE ficha_revisions ENABLE ROW LEVEL SECURITY;
