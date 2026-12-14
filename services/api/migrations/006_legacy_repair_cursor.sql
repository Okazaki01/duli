ALTER TABLE learning.object_write_intents ADD COLUMN last_checked timestamptz;
GRANT SELECT(last_checked) ON learning.object_write_intents TO cpa_worker;
