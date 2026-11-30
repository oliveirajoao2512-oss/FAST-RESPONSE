-- Priority sequence of the PCP (João, 30/11/2026): the small numbers in the T1/T2/T3 columns of the planning sheet
-- (1 = most urgent; 1 to 10 painted red). Kept on the program line, on the plan of the day and on the setup it creates.
ALTER TABLE pcp_program_items ADD COLUMN seq smallint CHECK (seq BETWEEN 1 AND 99);
ALTER TABLE production_plan_items ADD COLUMN seq smallint CHECK (seq BETWEEN 1 AND 99);
ALTER TABLE setups ADD COLUMN seq smallint CHECK (seq BETWEEN 1 AND 99);
