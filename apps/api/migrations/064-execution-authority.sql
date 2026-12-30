DROP INDEX work_execution_active;
CREATE UNIQUE INDEX work_execution_active ON work_executions(kind,task_id)
 WHERE phase IN ('claimed','running','uncertain','pause_requested','paused','waiting_input','stop_requested');
