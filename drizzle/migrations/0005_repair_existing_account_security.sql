CREATE OR REPLACE FUNCTION public.handle_new_user() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$ BEGIN INSERT INTO public.user_settings (user_id, email) VALUES (NEW.id, NEW.email) ON CONFLICT (user_id) DO NOTHING; RETURN NEW; END; $$;
REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created AFTER INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typnamespace = 'public'::regnamespace AND typname = 'app_role') THEN CREATE TYPE public.app_role AS ENUM ('admin'); END IF; END $$;
CREATE TABLE IF NOT EXISTS public.user_roles (user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, role public.app_role NOT NULL, PRIMARY KEY (user_id, role));
GRANT SELECT ON public.user_roles TO authenticated;
GRANT ALL ON public.user_roles TO service_role;
ALTER TABLE public.user_roles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "own roles" ON public.user_roles;
CREATE POLICY "own roles" ON public.user_roles FOR SELECT TO authenticated USING (auth.uid() = user_id);
CREATE OR REPLACE FUNCTION public.has_role(_user_id uuid, _role public.app_role)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
 SELECT EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = _user_id AND role = _role AND (_user_id = auth.uid() OR (current_setting('role', true) = 'service_role' AND coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '') = 'service_role')))
$$;
REVOKE ALL ON FUNCTION public.has_role(uuid, public.app_role) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_role(uuid, public.app_role) TO authenticated, service_role;
REVOKE ALL ON public.user_roles FROM anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.user_roles FROM authenticated;
DROP POLICY IF EXISTS "add gpus" ON public.gpus;
DROP POLICY IF EXISTS "admins add gpus" ON public.gpus;
CREATE POLICY "admins add gpus" ON public.gpus FOR INSERT TO authenticated WITH CHECK (public.has_role(auth.uid(), 'admin'));
CREATE TABLE IF NOT EXISTS public.rate_limits (user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, action text NOT NULL, window_started_at timestamptz NOT NULL DEFAULT now(), count int NOT NULL DEFAULT 1, PRIMARY KEY (user_id, action));
GRANT ALL ON public.rate_limits TO service_role;
ALTER TABLE public.rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rate_limits FROM PUBLIC, anon, authenticated;
CREATE OR REPLACE FUNCTION public.consume_rate_limit(_user_id uuid, _action text, _max_count int, _window_seconds int)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE allowed boolean;
BEGIN
 IF _max_count < 1 OR _window_seconds < 1 THEN RAISE EXCEPTION 'paramètres de limitation invalides'; END IF;
 INSERT INTO public.rate_limits AS r (user_id, action, window_started_at, count) VALUES (_user_id, _action, now(), 1)
 ON CONFLICT (user_id, action) DO UPDATE SET window_started_at = CASE WHEN r.window_started_at <= now() - make_interval(secs => _window_seconds) THEN now() ELSE r.window_started_at END,
 count = CASE WHEN r.window_started_at <= now() - make_interval(secs => _window_seconds) THEN 1 ELSE r.count + 1 END
 WHERE r.window_started_at <= now() - make_interval(secs => _window_seconds) OR r.count < _max_count RETURNING true INTO allowed;
 RETURN coalesce(allowed, false);
END;
$$;
REVOKE ALL ON FUNCTION public.consume_rate_limit(uuid, text, int, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_rate_limit(uuid, text, int, int) TO service_role;