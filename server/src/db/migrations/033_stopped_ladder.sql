-- escalation ladder of stopped machines (Configurações → Avisos das ordens): highest level already warned per order
ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS ladder_level int NOT NULL DEFAULT 0;
