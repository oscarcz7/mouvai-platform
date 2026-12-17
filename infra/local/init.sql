-- Se ejecuta solo la primera vez que se crea el volumen local.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Usuario de la aplicación: sin BYPASSRLS, sujeto a Row-Level Security.
CREATE ROLE mouvai_app LOGIN PASSWORD 'mouvai_app' NOBYPASSRLS;
GRANT CONNECT, CREATE ON DATABASE mouvai TO mouvai_app;
GRANT USAGE ON SCHEMA public TO mouvai_app;
CREATE SCHEMA IF NOT EXISTS pgboss AUTHORIZATION mouvai_app;
ALTER DEFAULT PRIVILEGES FOR ROLE mouvai_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO mouvai_app;
ALTER DEFAULT PRIVILEGES FOR ROLE mouvai_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO mouvai_app;
