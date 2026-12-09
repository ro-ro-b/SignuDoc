-- Pin the public name in the same transaction that authorizes an upload.
-- A null name preserves the original lookup for existing provider intents.
alter table public.signudoc_retained_pdf_copies
  add column opaque_name text check (opaque_name ~ '^asset-[0-9a-f]{32}\.json$');
