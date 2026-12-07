-- Runs once, on first start of an empty data volume, against POSTGRES_DB.
-- Enables pgvector in the dev database, and in template1 so databases created
-- later (for example unbiased_test) get the extension too.
CREATE EXTENSION IF NOT EXISTS vector;

\connect template1
CREATE EXTENSION IF NOT EXISTS vector;
