ALTER TABLE learned_workbench_checks ADD COLUMN research_selection TEXT
  CHECK (research_selection IS NULL OR json_valid(research_selection) AND json_type(research_selection)='array');
