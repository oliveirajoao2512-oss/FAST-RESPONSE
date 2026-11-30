-- Profile "Setup" (João, 30/11/2026): the setup team uses the Setup board and may open (and follow) maintenance and
-- adjustment orders; nothing else of the system.
ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'setupista';
