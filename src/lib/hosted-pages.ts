import { notFound } from "next/navigation";
import { connection } from "next/server";

import { currentSignuDocApp } from "./signudoc-app.ts";
import { signuDocAppLinks } from "./signudoc-app-links.ts";
import { isHostedMode } from "./utils/env.ts";

/** Use the operator's published information for split apps and their combined directory. */
export async function publicInformationMode(): Promise<
  "hosted" | "installation"
> {
  await connection();
  if (isHostedMode()) return "hosted";
  if (currentSignuDocApp() || Object.keys(signuDocAppLinks()).length) {
    return "installation";
  }
  notFound();
}
