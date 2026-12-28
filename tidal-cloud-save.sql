BEGIN;
CREATE TABLE IF NOT EXISTS public.tidal_saves (
  owner_id text PRIMARY KEY DEFAULT (auth.uid()::text),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object' AND octet_length(payload::text) <= 400000)
);
ALTER TABLE public.tidal_saves ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tidal_saves FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.tidal_saves TO authenticated;
DROP POLICY IF EXISTS tidal_read ON public.tidal_saves;
DROP POLICY IF EXISTS tidal_create ON public.tidal_saves;
DROP POLICY IF EXISTS tidal_update ON public.tidal_saves;
CREATE POLICY tidal_read ON public.tidal_saves FOR SELECT TO authenticated USING (owner_id = (SELECT auth.uid())::text);
CREATE POLICY tidal_create ON public.tidal_saves FOR INSERT TO authenticated WITH CHECK (owner_id = (SELECT auth.uid())::text);
CREATE POLICY tidal_update ON public.tidal_saves FOR UPDATE TO authenticated USING (owner_id = (SELECT auth.uid())::text) WITH CHECK (owner_id = (SELECT auth.uid())::text);
COMMIT;

