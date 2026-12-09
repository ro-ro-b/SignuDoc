import { publicFiles, readPublicFile } from "@/lib/public-docs";

export const dynamic = "force-static";
export const dynamicParams = false;

export function generateStaticParams() {
  return [...publicFiles.keys()].map((file) => ({ file }));
}

export async function GET(
  _request: Request,
  context: RouteContext<"/docs/files/[file]">,
) {
  const file = readPublicFile((await context.params).file);
  if (!file) return new Response(null, { status: 404 });

  const headers = new Headers({
    "Content-Type": file.mime,
    "X-Content-Type-Options": "nosniff",
  });
  if (file.mime !== "image/jpeg")
    headers.set("Content-Disposition", `attachment; filename="${file.name}"`);
  return new Response(file.content, { headers });
}
