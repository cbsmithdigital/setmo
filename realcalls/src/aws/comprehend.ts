// The PII detector: Amazon Comprehend DetectPiiEntities. It only points at
// personal details (it isn't a generative model) and runs inside the box's
// account. Comprehend takes at most 100 KB per request, so long transcripts go
// in line-aligned chunks; offsets are mapped back to the full text.
import { DetectPiiEntitiesCommand, type DetectPiiEntitiesCommandOutput } from "@aws-sdk/client-comprehend";
import type { DetectedEntity, Language, PiiDetector } from "../mask/types";

type ComprehendLike = { send(command: DetectPiiEntitiesCommand): Promise<Pick<DetectPiiEntitiesCommandOutput, "Entities">> };

/** Splits text into pieces under `maxBytes` (UTF-8), at line breaks where possible. */
export function chunkText(text: string, maxBytes = 90_000): { offset: number; text: string }[] {
  const chunks: { offset: number; text: string }[] = [];
  let start = 0;
  while (start < text.length) {
    let end = text.length;
    if (Buffer.byteLength(text.slice(start, end), "utf8") > maxBytes) {
      // binary search the longest slice under the limit, then back up to a line break or space
      let lo = start + 1;
      let hi = text.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (Buffer.byteLength(text.slice(start, mid), "utf8") <= maxBytes) lo = mid;
        else hi = mid - 1;
      }
      end = lo;
      const nl = text.lastIndexOf("\n", end - 1);
      const sp = text.lastIndexOf(" ", end - 1);
      if (nl > start) end = nl + 1;
      else if (sp > start) end = sp + 1;
    }
    chunks.push({ offset: start, text: text.slice(start, end) });
    start = end;
  }
  return chunks;
}

/** Comprehend counts characters as code points; JS strings index UTF-16 units. */
function codePointToIndex(text: string): (cp: number) => number {
  if (!/[\uD800-\uDFFF]/.test(text)) return (cp) => cp;
  const map: number[] = [];
  let i = 0;
  for (const ch of text) {
    map.push(i);
    i += ch.length;
  }
  map.push(i);
  return (cp) => map[Math.min(cp, map.length - 1)];
}

export function comprehendDetector(client: ComprehendLike, opts: { maxBytes?: number } = {}): PiiDetector {
  return {
    async detect(text: string, language: Language): Promise<DetectedEntity[]> {
      const out: DetectedEntity[] = [];
      for (const chunk of chunkText(text, opts.maxBytes)) {
        if (!chunk.text.trim()) continue;
        const res = await client.send(new DetectPiiEntitiesCommand({ Text: chunk.text, LanguageCode: language }));
        const toIndex = codePointToIndex(chunk.text);
        for (const e of res.Entities ?? []) {
          if (e.Type == null || e.BeginOffset == null || e.EndOffset == null) continue;
          out.push({ type: e.Type, start: chunk.offset + toIndex(e.BeginOffset), end: chunk.offset + toIndex(e.EndOffset), score: e.Score ?? 0 });
        }
      }
      return out;
    },
  };
}
