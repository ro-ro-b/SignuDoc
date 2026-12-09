export function PostQuantumSigningNote({ copy }: { copy?: string }) {
  if (!copy) return null;

  return (
    <p className="max-w-2xl text-sm leading-6">
      <strong className="font-semibold">{copy}</strong>{" "}
      <a
        className="text-(--accent-ink) underline underline-offset-4"
        href="https://csrc.nist.gov/pubs/fips/204/final"
        rel="noopener noreferrer"
        target="_blank"
      >
        NIST FIPS 204
      </a>
    </p>
  );
}
