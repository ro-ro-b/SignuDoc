import { notFound } from "next/navigation";
import {
  SMART_DEMO_SIGNER_NAME,
  smartDemoWorkspaceId,
} from "@/lib/services/smart-id-demo";
import { DemoReadback } from "./readback";
export const dynamic = "force-dynamic";
export const metadata = { title: "SK Smart-ID Demo", referrer: "no-referrer" };
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ state?: string }>;
}) {
  if (!smartDemoWorkspaceId()) notFound();
  const { state } = await searchParams;
  return (
    <main className="mx-auto max-w-lg space-y-4 p-6">
      <h1 className="text-2xl font-bold">SK Smart-ID Demo</h1>
      <p>
        The Sandbox responder signs as the fictional guest {SMART_DEMO_SIGNER_NAME}.
      </p>
      {state && /^[\w-]{32}$/.test(state) ? (
        <DemoReadback state={state} />
      ) : (
        <p role="alert">Open the verified signing invitation.</p>
      )}
    </main>
  );
}
