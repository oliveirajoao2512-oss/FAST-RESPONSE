-- What the PCP plans for each PN (QTDE T1/T2/T3) and its remark (OBSERVAÇÕES): "Super crítico" marks a priority PN.
ALTER TABLE production_plan_items ADD COLUMN planned_qty numeric(10,1)[];
ALTER TABLE production_plan_items ADD COLUMN note text;
ALTER TABLE production_plan_items ADD COLUMN priority boolean NOT NULL DEFAULT false;
