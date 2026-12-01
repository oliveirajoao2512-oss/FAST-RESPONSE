-- "Começa às" (João, 01/12/2026): a program line can start at a time inside the day, so one machine can have two
-- setups on the same day (e.g. 11:00 and 21:00). Empty: the line starts with its first shift, as before.
ALTER TABLE pcp_program_items ADD COLUMN IF NOT EXISTS start_time text CHECK (start_time IS NULL OR start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$');
ALTER TABLE production_plan_items ADD COLUMN IF NOT EXISTS start_time text CHECK (start_time IS NULL OR start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$');
