import { z } from "zod";

export const NO_ANSWER = "I don't know based on the provided documents.";

/**
 * The shape every answer must have. The model is constrained to produce JSON matching this,
 * and the result is validated against it before it reaches the client.
 * The descriptions are sent to the model too: they are part of the instructions.
 */
export const answerSchema = z.object({
  answer: z
    .string()
    .describe(`The answer, using only the context. If the context does not contain it, exactly: "${NO_ANSWER}"`),
  sources: z
    .array(
      z.object({
        doc: z.string().describe("The document name, copied exactly from the passage label."),
        page: z.number().int().nullable().describe("The page number from the passage label."),
      }),
    )
    .describe("Only the passages actually used for the answer. Empty when the answer is not in the context."),
  confidence: z
    .enum(["high", "medium", "low"])
    .describe(
      "high: the context states the answer directly. medium: the answer combines or interprets passages. low: the context only partly answers, or does not answer.",
    ),
});

// Gemini accepts a subset of JSON Schema (its "responseSchema"). Zod produces full JSON Schema,
// so keep only the supported keywords and turn "X or null" (anyOf) into Gemini's `nullable: true`.
const SUPPORTED = new Set(["type", "description", "enum", "properties", "required", "items", "nullable"]);

function toGeminiSchema(node) {
  if (Array.isArray(node.anyOf)) {
    const nonNull = node.anyOf.filter((option) => option.type !== "null");
    const merged = { ...nonNull[0], description: node.description ?? nonNull[0].description };
    return { ...toGeminiSchema(merged), ...(nonNull.length < node.anyOf.length && { nullable: true }) };
  }

  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (!SUPPORTED.has(key) || value === undefined) continue;
    if (key === "properties") {
      out.properties = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toGeminiSchema(v)]));
      out.propertyOrdering = Object.keys(value); // generate "answer" first, so it can stream first
    } else if (key === "items") {
      out.items = toGeminiSchema(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export const geminiAnswerSchema = toGeminiSchema(z.toJSONSchema(answerSchema));
