-- João, 04/12/2026: an OS/OA opened as "machine running" is offered to the leader; ticked, it counts as a stop of that hour.
ALTER TABLE production_entries ADD COLUMN IF NOT EXISTS included_stops text[];
