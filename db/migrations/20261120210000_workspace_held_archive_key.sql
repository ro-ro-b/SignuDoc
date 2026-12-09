-- Existing archives keep their sealed recovery keys. A workspace-encrypted
-- archive stores its encrypted asset and never receives the decryption key.
alter table dual_agreement_archives
  alter column key_sealed drop not null,
  add constraint dual_agreement_archives_key_custody check (
    (not (state ? 'keyCustody') and key_sealed is not null)
    or (state @> '{"keyCustody":"workspace"}' and key_sealed is null)
  );
