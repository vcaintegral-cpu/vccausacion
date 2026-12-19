CREATE TABLE IF NOT EXISTS public.user_roles (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, role text NOT NULL CHECK (role IN ('company_directory_admin')), UNIQUE(user_id,role));
GRANT SELECT ON public.user_roles TO authenticated;
GRANT ALL ON public.user_roles TO service_role;
ALTER TABLE public.user_roles ENABLE ROW LEVEL SECURITY;
CREATE POLICY "read own directory role" ON public.user_roles FOR SELECT TO authenticated USING (user_id=auth.uid());
INSERT INTO public.user_roles(user_id,role) VALUES ('f6a50e5c-5af1-48b8-b416-de7491e664ac','company_directory_admin') ON CONFLICT(user_id,role) DO NOTHING;
CREATE OR REPLACE FUNCTION public.can_read_company_directory() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$ SELECT EXISTS(SELECT 1 FROM public.user_roles WHERE user_id=auth.uid() AND role='company_directory_admin') $$;
REVOKE ALL ON FUNCTION public.can_read_company_directory() FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.can_read_company_directory() TO authenticated;
CREATE OR REPLACE FUNCTION public.company_directory(_offset integer DEFAULT 0) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public AS $$
DECLARE result jsonb;
BEGIN
 IF auth.uid() IS NULL OR NOT public.can_read_company_directory() THEN RAISE EXCEPTION 'No tienes permiso para consultar usuarios y empresas' USING ERRCODE='42501'; END IF;
 WITH personas AS (SELECT p.id,p.email,p.full_name FROM public.profiles p ORDER BY p.id LIMIT 50 OFFSET greatest(0,coalesce(_offset,0))), relaciones AS (
 SELECT c.created_by AS user_id,c.id,c.name,c.nit,'Propietario'::text AS role FROM public.companies c
 UNION ALL
 SELECT m.user_id,c.id,c.name,c.nit,m.role FROM public.company_members m JOIN public.companies c ON c.id=m.company_id WHERE m.user_id IS DISTINCT FROM c.created_by
 ) SELECT jsonb_build_object('total',(SELECT count(*) FROM public.profiles),'users',coalesce(jsonb_agg(jsonb_build_object('id',p.id,'email',p.email,'name',p.full_name,'companies',coalesce((SELECT jsonb_agg(jsonb_build_object('id',r.id,'name',r.name,'nit',r.nit,'role',r.role) ORDER BY r.name,r.id) FROM relaciones r WHERE r.user_id=p.id),'[]'::jsonb)) ORDER BY p.id),'[]'::jsonb)) INTO result FROM personas p;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.company_directory(integer) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.company_directory(integer) TO authenticated;
NOTIFY pgrst,'reload schema';