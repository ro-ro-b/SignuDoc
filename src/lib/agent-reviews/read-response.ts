export const packedReviewFormat = "signudoc.freight-review.gzip.v1";

export async function readReviewResponse(response: Response) {
  const data = await response.json();
  if (data?.format !== packedReviewFormat) return data;
  if (typeof data.data !== "string")
    throw Error("Invalid freight review response.");
  const bytes = Uint8Array.from(atob(data.data), (character) =>
    character.charCodeAt(0),
  );
  const contents = new Blob([bytes])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  return new Response(contents).json();
}
