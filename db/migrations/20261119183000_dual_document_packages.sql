ALTER TABLE envelopes ADD COLUMN tenant_document_package jsonb;
ALTER TABLE dual_tenant_agreement_templates ADD COLUMN tenant_document_package jsonb;

-- Recipient corrections copy these exact source bytes and their attribution.
CREATE FUNCTION dual_copy_correction_package() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_correction_of IS NOT NULL THEN
    SELECT tenant_document_package INTO NEW.tenant_document_package FROM envelopes
    WHERE id = NEW.tenant_correction_of AND workspace_id = NEW.workspace_id
      AND source_pdf_hash = NEW.source_pdf_hash;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER dual_copy_correction_package BEFORE INSERT ON envelopes
  FOR EACH ROW EXECUTE FUNCTION dual_copy_correction_package();

-- A release that cannot understand the original files cannot issue this draft.
CREATE FUNCTION dual_guard_package_issuance() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pack jsonb;
BEGIN
  SELECT tenant_document_package INTO pack FROM envelopes WHERE id = NEW.envelope_id;
  IF pack IS NOT NULL AND (convert_from(NEW.manifest,'UTF8')::jsonb #> '{source,document_package}') IS DISTINCT FROM pack THEN
    RAISE EXCEPTION 'Issuance must commit the exact document package';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER dual_guard_package_issuance BEFORE INSERT ON dual_tenant_agreements
  FOR EACH ROW EXECUTE FUNCTION dual_guard_package_issuance();

CREATE FUNCTION dual_immutable_document_package() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.tenant_document_package IS NOT NULL AND NEW.tenant_document_package IS DISTINCT FROM OLD.tenant_document_package THEN
    RAISE EXCEPTION 'Document package provenance is immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER dual_immutable_envelope_package BEFORE UPDATE OF tenant_document_package ON envelopes
  FOR EACH ROW EXECUTE FUNCTION dual_immutable_document_package();
CREATE TRIGGER dual_immutable_template_package BEFORE UPDATE OF tenant_document_package ON dual_tenant_agreement_templates
  FOR EACH ROW EXECUTE FUNCTION dual_immutable_document_package();
