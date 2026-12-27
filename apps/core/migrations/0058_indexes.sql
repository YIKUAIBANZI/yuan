-- 只补索引，不动表：这些查询每次拉消息、每条回复、每秒的汇报器都在跑，原来是全表扫。
CREATE INDEX agent_steps_turn ON agent_steps(turn_id, seq);
CREATE INDEX agent_files_turn ON agent_files(turn_id);
CREATE INDEX deliveries_turn ON deliveries(turn_id);
CREATE INDEX chat_sys_at ON chat_sys(created_at);
CREATE INDEX inbound_ticket ON inbound(ticket_id) WHERE ticket_id IS NOT NULL;
CREATE INDEX inbound_episode ON inbound(episode_id, created_at);
CREATE INDEX schedule_runs_inbound ON schedule_runs(inbound_id);
CREATE INDEX assignments_live ON assignments(status) WHERE ended_at IS NULL;
CREATE INDEX tickets_status ON tickets(status);
-- 看板每张票都按派工号查开工、停止送达。表达式要和查询里逐字一致才会被用上；effects.payload 只由 enqueue 和 Tickets.effect 写，都是 JSON.stringify，建索引不会碰到坏 JSON。
CREATE INDEX effects_assignment ON effects(json_extract(payload,'$.assignmentId'));
-- 代答被顶掉没有、工人在不在问你：按 ref_id 找提问卡，原来每次扫全部收件箱。
CREATE INDEX inbox_ref ON inbox_items(ref_id);
