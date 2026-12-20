/** Use only when simulating a historical schema from a fully migrated fixture. */
export const rewindCompanionMigrations = `
  DROP TABLE personal_priority_refreshes;
  DROP TABLE personal_task_priorities;
  DROP TABLE task_chain_points;
  DROP TABLE task_chains;
  DROP TABLE team_task_nodes;
  ALTER TABLE assistant_topics DROP COLUMN context;
  DROP TABLE assistant_topic_entries;
  DROP TABLE assistant_chat_originals;
  DROP TABLE literature_arxiv_request_gate;
  DROP TABLE workbench_literature_refreshes;
  DROP TABLE workbench_literature_batches;
  DROP TABLE android_assistant_push_jobs;
  DROP TRIGGER android_push_devices_revoke_session;
  DROP TABLE android_push_devices;
  ALTER TABLE assistant_greetings DROP COLUMN last_morning_attempt_at;
  DROP TRIGGER IF EXISTS assistant_outreach_forget;
  DROP TRIGGER IF EXISTS assistant_outreach_withdraw;
  DROP TABLE IF EXISTS assistant_outreach_drafts;
  ALTER TABLE assistant_feedback DROP COLUMN learning_version;
  DROP TABLE IF EXISTS assistant_literature_batches;
  DROP TABLE IF EXISTS lab_research_directions;
  DROP TABLE IF EXISTS personal_research_directions;
  DROP TABLE IF EXISTS assistant_proactive_deliveries;
  DROP TABLE IF EXISTS assistant_proactive_settings;
  ALTER TABLE assistant_greetings DROP COLUMN last_daily_at;
  DROP TRIGGER assistant_relationship_withdraw;
  DROP TABLE assistant_topic_memory_sources;
  DROP TABLE assistant_relationship_memories;
  DELETE FROM schema_migrations WHERE version>=44;
`
