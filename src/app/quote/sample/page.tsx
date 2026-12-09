"use client";

import { useRouter } from "next/navigation";
import QuoteExperience from "@/components/quote-demo/quote-experience";

export default function TryQuotePage() {
  const router = useRouter();
  return <QuoteExperience onExit={() => router.push("/quote")} />;
}
