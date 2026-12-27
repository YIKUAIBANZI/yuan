ALTER TABLE agent_files ADD COLUMN rel_path TEXT;
UPDATE agent_files SET rel_path = substr(id, length(ticket_id) + 2)
  WHERE ticket_id IS NOT NULL AND rel_path IS NULL AND substr(id, 1, length(ticket_id) + 1) = ticket_id || ':';
CREATE UNIQUE INDEX agent_files_ticket_rel ON agent_files(ticket_id, rel_path) WHERE ticket_id IS NOT NULL AND rel_path IS NOT NULL;

CREATE TEMP TABLE file_id_map (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL UNIQUE);
INSERT INTO file_id_map SELECT id, 'file-' || lower(hex(randomblob(8))) FROM agent_files
  WHERE (ticket_id IS NOT NULL AND substr(id, 1, length(ticket_id) + 1) = ticket_id || ':') OR instr(id, '/') > 0 OR instr(id, '?') > 0 OR instr(id, '#') > 0 OR instr(id, '%') > 0 OR instr(id, ' ') > 0;
UPDATE agent_file_text SET file_id = (SELECT new_id FROM file_id_map WHERE old_id = file_id) WHERE file_id IN (SELECT old_id FROM file_id_map);
UPDATE feedback SET target_id = (SELECT new_id FROM file_id_map WHERE old_id = target_id) WHERE target_kind = 'result' AND target_id IN (SELECT old_id FROM file_id_map);
UPDATE agent_files SET id = (SELECT new_id FROM file_id_map WHERE old_id = id) WHERE id IN (SELECT old_id FROM file_id_map);
DROP TABLE file_id_map;
