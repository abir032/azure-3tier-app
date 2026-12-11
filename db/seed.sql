-- Sample tasks. RUN ONCE: running again adds duplicates.
USE taskdb;
INSERT INTO tasks (title, done) VALUES
  ('Create resource group and VNet', TRUE),
  ('Deploy API to vm-api', FALSE),
  ('Deploy React build to vm-web', FALSE);
