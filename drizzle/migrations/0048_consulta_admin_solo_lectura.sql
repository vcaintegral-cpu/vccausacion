REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.user_roles FROM authenticated,anon;
REVOKE SELECT ON public.user_roles FROM anon;