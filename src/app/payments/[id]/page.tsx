import { GuestPayment } from "@/components/workspace/agreement-payment";
export default async function PaymentPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return <GuestPayment id={(await params).id} />;
}
