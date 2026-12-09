import { RequestForm } from "@/components/intake/request-form";
export const metadata = {
  title: "Request an agreement",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};
export default async function IntakePage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  return (
    <main className="page-width mx-auto max-w-2xl px-5 py-12">
      <RequestForm key={token} token={token} />
    </main>
  );
}
