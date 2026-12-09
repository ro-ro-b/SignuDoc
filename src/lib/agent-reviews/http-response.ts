import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { packedReviewFormat } from "./read-response.ts";

const compress = promisify(gzip);

// Large batches repeat their rate references in the evidence for each charge.
// Keep the response ordinary JSON so the hosting platform owns HTTP compression.
export async function reviewResponse(result: Promise<Response>) {
  const response = await result;
  if (!response.ok || !response.body) return response;
  const json = await response.text();
  const options = { status: response.status, headers: response.headers };
  if (Buffer.byteLength(json) < 750000) return new Response(json, options);
  const packed = await compress(json);
  return Response.json(
    { format: packedReviewFormat, data: packed.toString("base64") },
    options,
  );
}
