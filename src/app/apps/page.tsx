import { connection } from "next/server";

import { AppDirectory, directoryMetadata } from "./directory";

export const metadata = directoryMetadata;

export default async function AppsPage() {
  await connection();
  return <AppDirectory />;
}
