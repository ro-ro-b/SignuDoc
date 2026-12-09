-- Prior application releases refuse sessions carrying an unknown key id.
-- Mark guarded member rows so an overlapping deployment cannot accidentally
-- authorize these sessions through its pre-enterprise membership check.
CREATE FUNCTION dual_mark_enterprise_session() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE configured boolean := false;
BEGIN
  IF NEW.stage = 'active' AND NEW.role = 'member' AND NEW.workspace_id IS NOT NULL THEN
    SELECT enterprise_policy IS NOT NULL INTO configured FROM public.dual_workspaces
      WHERE id=NEW.workspace_id FOR SHARE;
  END IF;
  NEW.key_id := regexp_replace(NEW.key_id, '^enterprise-v1:', '');
  IF configured THEN NEW.key_id := 'enterprise-v1:' || NEW.key_id; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER dual_mark_enterprise_session BEFORE INSERT OR UPDATE OF key_id,stage,role,workspace_id
  ON public.dual_workspace_sessions FOR EACH ROW EXECUTE FUNCTION dual_mark_enterprise_session();

CREATE FUNCTION dual_sync_enterprise_sessions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.enterprise_policy IS NULL) <> (NEW.enterprise_policy IS NULL) THEN
    UPDATE public.dual_workspace_sessions SET key_id=key_id
      WHERE workspace_id=NEW.id AND stage='active' AND role='member';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER dual_sync_enterprise_sessions AFTER UPDATE OF enterprise_policy ON public.dual_workspaces
  FOR EACH ROW EXECUTE FUNCTION dual_sync_enterprise_sessions();

UPDATE public.dual_workspace_sessions s SET key_id=s.key_id FROM public.dual_workspaces w
 WHERE w.id=s.workspace_id AND s.stage='active' AND s.role='member' AND w.enterprise_policy IS NOT NULL;
