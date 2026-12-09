import { MainnetAgreementReview } from "@/components/workspace/mainnet-agreement-review";
import { ownerPageOnly } from "@/lib/dual-workspace/page-session";

export default async function MainnetReviewPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  await ownerPageOnly();
  const { id } = await params;
  return <MainnetAgreementReview key={id} id={id} />;
}
