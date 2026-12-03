-- Novo apontamento (João, 03/12/2026): the leader tells, per machine and hour, good pieces and scrap per defect letter
-- of each PN, and the stops by code (2 refeição … 9 falta de matéria-prima). The usual columns keep feeding the
-- Conferência and the OEE (quantity = good, scrap_pieces = all scrap, break_minutes = meal + stops outside the OEE,
-- other_stop_* = stops that count in the OEE); these keep what was typed so the hour can be opened and corrected.
ALTER TABLE production_entries
  ADD COLUMN IF NOT EXISTS scrap_codes jsonb,
  ADD COLUMN IF NOT EXISTS scrap_list text CHECK (scrap_list IS NULL OR scrap_list IN ('sopro', 'montagem')),
  ADD COLUMN IF NOT EXISTS stop_codes jsonb,
  ADD COLUMN IF NOT EXISTS ignored_stops text[],
  ADD COLUMN IF NOT EXISTS no_program boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'rodada' CHECK (origin IN ('rodada', 'lancamento'));
