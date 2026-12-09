export default function WorkspaceLoading() {
  return (
    <div aria-busy="true" aria-label="Loading" className="space-y-5">
      <section className="panel space-y-3 px-6 py-7 sm:px-8">
        <div className="h-9 w-56 animate-pulse rounded-full bg-[#eeeff4]" />
        <div className="h-4 w-full max-w-md animate-pulse rounded-full bg-[#eeeff4]" />
      </section>
      <section className="panel space-y-3 p-6 sm:p-8">
        <div className="h-12 w-48 animate-pulse rounded-2xl bg-[#eeeff4]" />
        <div className="h-4 w-2/3 animate-pulse rounded-full bg-[#eeeff4]" />
      </section>
    </div>
  );
}
