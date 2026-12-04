// The Claude models the box uses, through Amazon Bedrock (inside the box's AWS
// account, under Amazon's BAA; set to keep nothing).
//
// SDK: @anthropic-ai/bedrock-sdk pinned to major version 0. Newer versions send
// an API version Sonnet 4.6 and Haiku 4.5 reject on Bedrock; 0.36 sends
// "bedrock-2023-05-31". Model ids are Bedrock's US inference profiles ("us."),
// so processing stays in us-east-1, us-east-2 and us-west-2 (a 10% premium over
// "global." profiles, accepted for keeping patient data in the US).
//
// To confirm on the first deploy (docs disagree): Sonnet 4.6 on bedrock-runtime
// with messages.parse + output_config (structured output + effort). If effort is
// refused, set BOX_GRADE_EFFORT="" to leave it out.

import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { z } from "zod";

export type Effort = "low" | "medium" | "high";
export type Usage = { model: string; inputTokens: number; outputTokens: number };

export type StructuredRequest<S extends z.ZodType> = {
  model: string;
  system: string;
  user: string;
  schema: S;
  maxTokens: number;
  /** Adaptive thinking, as SetMo's scorer uses for grading. */
  thinking?: boolean;
  effort?: Effort | null;
};

/** The one thing the grader needs from a model: a request in, validated JSON out. */
export interface ModelClient {
  structured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<{ data: z.infer<S>; usage: Usage }>;
}

export const MODELS = {
  /** Grading: the same model SetMo grades practice calls with. */
  grade: process.env.BOX_GRADE_MODEL || "us.anthropic.claude-sonnet-4-6",
  /** The quick check (opportunity? which call type?). */
  triage: process.env.BOX_TRIAGE_MODEL || "us.anthropic.claude-haiku-4-5-20251001-v1:0",
};

export function gradeEffort(): Effort | null {
  const v = process.env.BOX_GRADE_EFFORT;
  if (v === undefined) return "medium";
  return v === "low" || v === "medium" || v === "high" ? v : null;
}

/** The Bedrock client. Credentials come from the Lambda's role (AWS default chain). */
export function bedrockModelClient(opts: { region?: string; timeoutMs?: number; maxRetries?: number } = {}): ModelClient {
  const client = new AnthropicBedrock({
    awsRegion: opts.region ?? process.env.AWS_REGION ?? "us-east-1",
    timeout: opts.timeoutMs ?? 120_000,
    maxRetries: opts.maxRetries ?? 2,
  });
  return {
    async structured(req) {
      const res = await client.messages.parse({
        model: req.model,
        max_tokens: req.maxTokens,
        ...(req.thinking ? { thinking: { type: "adaptive" as const } } : {}),
        output_config: { format: zodOutputFormat(req.schema), ...(req.effort ? { effort: req.effort } : {}) },
        system: req.system,
        messages: [{ role: "user", content: req.user }],
      });
      // Never put the response text in an error: it could quote the call.
      if (!res.parsed_output) throw new Error(`model returned no structured output (stop_reason: ${res.stop_reason})`);
      return {
        data: res.parsed_output as z.infer<typeof req.schema>,
        usage: { model: req.model, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens },
      };
    },
  };
}
