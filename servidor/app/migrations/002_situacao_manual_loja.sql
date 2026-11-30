-- Situação marcada à mão na loja (aditivo).
-- sem_cameras : loja ativa sem câmeras instaladas.
-- acesso_local: câmeras funcionam na loja, mas o DVR não tem acesso externo; ip_acesso guarda o IP/DDNS quando houver.
ALTER TABLE stores ADD COLUMN IF NOT EXISTS sem_cameras boolean NOT NULL DEFAULT false;
ALTER TABLE stores ADD COLUMN IF NOT EXISTS acesso_local boolean NOT NULL DEFAULT false;
ALTER TABLE stores ADD COLUMN IF NOT EXISTS ip_acesso text NOT NULL DEFAULT '';
ALTER TABLE stores ADD COLUMN IF NOT EXISTS dvr_info text NOT NULL DEFAULT '';
