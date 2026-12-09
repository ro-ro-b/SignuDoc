import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";

import { ProductHome } from "@/components/products/product-landing";
import {
  mainnetIssuance,
  productTitle,
} from "@/components/products/product-content";
import { currentSignuDocApp } from "@/lib/signudoc-app";

export const metadata: Metadata = {
  title: productTitle("issuance"),
  description: mainnetIssuance.description,
};

export default async function DocumentIssuancePage() {
  await connection();
  if (
    currentSignuDocApp() !== "issuance" ||
    process.env.DUAL_WORKSPACE_NETWORK !== "mainnet"
  ) {
    notFound();
  }
  return <ProductHome app="issuance" mainnet />;
}
