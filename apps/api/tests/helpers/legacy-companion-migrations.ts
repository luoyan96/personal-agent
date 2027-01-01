/** Use only when simulating a historical schema from a fully migrated fixture. */
export const rewindStructuredMemoryMigrations = `
  ALTER TABLE assistant_topic_entries DROP COLUMN resolution_message_id;
  ALTER TABLE assistant_topic_entries DROP COLUMN resolution_reason;
  ALTER TABLE assistant_topic_entries DROP COLUMN decision_option;
  ALTER TABLE assistant_relationship_memories DROP COLUMN followup_paused;
  DROP TABLE assistant_memory_source_links;
  DROP TABLE personal_memory_source_blocks;
  DROP TABLE scoped_memory_revisions;
  DROP TABLE scoped_memory_scopes;
  DELETE FROM schema_migrations WHERE version BETWEEN 73 AND 74;
`
export const rewindTaskExecutionMigrations = rewindStructuredMemoryMigrations + `
  DROP TABLE learned_workbench_checks;
  DROP TABLE learned_skill_uses;
  DROP TABLE learned_skill_contributions;
  DROP TABLE learned_skill_categories;
  DROP TABLE learned_skills;
  DROP TABLE library_learning_chunks;
  DROP TABLE library_learning_files;
  DROP TABLE library_learning_sources;
  DROP TABLE archived_outcome_reuses;
  DROP TABLE archived_task_outcomes;
  DROP TRIGGER group_join_boundary_update;
  DROP TRIGGER group_join_boundary_insert;
  DROP VIEW assistant_long_memory_current;
  DROP TABLE task_explorations;
  DROP TABLE assistant_progress_scopes;
  DROP TABLE assistant_progress_preferences;
  DROP TABLE task_communication_notes;
  DROP TABLE group_shared_plan_sources;
  DROP TABLE group_derived_message_sources;
  DROP TABLE group_personal_references;
  DROP TABLE group_shared_corrections;
  DROP TABLE group_shared_versions;
  DROP TABLE group_shared_entries;
  DROP TABLE group_dialogue_preference_sources;
  DROP TABLE group_native_message_times;
  DROP TABLE group_join_boundaries;
  DROP TABLE assistant_long_memory_revisions;
  DROP TABLE assistant_topic_deletions;
  DROP TABLE task_working_file_names;
  DROP TABLE task_working_collections;
  DROP INDEX assistant_progress_evidence_delivery;
  ALTER TABLE assistant_progress_deliveries DROP COLUMN text_digest;
  ALTER TABLE assistant_progress_deliveries DROP COLUMN evidence_fingerprint;
  DROP TABLE personal_task_collaboration_plans;
  DROP TABLE personal_task_classification;
  DROP TABLE deliverable_dependency_versions;
  DROP INDEX work_execution_active;
  CREATE UNIQUE INDEX work_execution_active ON work_executions(kind,task_id) WHERE phase IN ('claimed','running','uncertain');
  DROP INDEX team_task_children;
  DROP TABLE team_review_sessions;
  DROP INDEX one_open_collaboration;
  DROP INDEX one_pending_invitation;
  DROP INDEX one_lead_commitment;
  ALTER TABLE assignments DROP COLUMN role;
  CREATE UNIQUE INDEX one_lead_commitment ON assignments(task_id) WHERE status='accepted';
  CREATE UNIQUE INDEX one_pending_invitation ON assignments(task_id) WHERE status='pending';
  DELETE FROM schema_migrations WHERE version BETWEEN 63 AND 72;
`
export const rewindTaskHomeMigration = rewindTaskExecutionMigrations + `
  DROP TABLE personal_task_home_plans;
  DROP TABLE personal_task_home_defaults;
  DELETE FROM schema_migrations WHERE version=62;
`
export const rewindAssistantProgressMigration = rewindTaskHomeMigration + `
  DROP TRIGGER assistant_progress_conversation;
  DROP TRIGGER assistant_progress_account;
  DROP TRIGGER assistant_progress_policy_insert;
  DROP TRIGGER assistant_progress_policy_update;
  DROP TRIGGER assistant_progress_model_insert;
  DROP TRIGGER assistant_progress_model_update;
  DROP TABLE assistant_progress_deliveries;
  DROP TABLE assistant_progress_reviews;
  DELETE FROM schema_migrations WHERE version=61;
`
export const rewindPriorityMigrations = rewindAssistantProgressMigration + `
  DROP TABLE task_progress_entries;
  DROP TRIGGER priority_review_account_insert;
  DROP TRIGGER priority_review_account_update;
  DROP TRIGGER priority_review_membership_insert;
  DROP TRIGGER priority_review_membership_update;
  DROP TRIGGER priority_review_work_insert;
  DROP TRIGGER priority_review_work_update;
  DROP TRIGGER priority_review_task_insert;
  DROP TRIGGER priority_review_task_update;
  DROP TRIGGER priority_review_access_insert;
  DROP TRIGGER priority_review_access_update;
  DROP TRIGGER priority_review_manual_insert;
  DROP TRIGGER priority_review_manual_update;
  DROP TRIGGER priority_review_assignment_insert;
  DROP TRIGGER priority_review_assignment_update;
  DROP TRIGGER priority_review_followup_insert;
  DROP TRIGGER priority_review_followup_update;
  DROP TRIGGER priority_review_model_insert;
  DROP TRIGGER priority_review_model_update;
  DROP TRIGGER priority_review_policy_insert;
  DROP TRIGGER priority_review_policy_update;
  DROP TRIGGER priority_review_quiet_update;
  DROP TABLE personal_priority_notices;
  DROP TABLE personal_priority_progress;
  DROP TABLE personal_priority_review_jobs;
  DROP TABLE personal_priority_refreshes;
  DROP TABLE personal_task_priorities;
  DELETE FROM schema_migrations WHERE version>=57;
`
export const rewindCompanionMigrations = rewindPriorityMigrations + `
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
