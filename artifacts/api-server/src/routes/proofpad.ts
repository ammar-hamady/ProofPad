import {
  Router,
  type IRouter,
  type Request,
  type Response,
} from "express";
import {
  CompleteProofBody,
  CompleteProofResponse,
  SuggestProofBody,
  SuggestProofResponse,
  TidyLatexBody,
  TidyLatexResponse,
} from "@workspace/api-zod";

const router: IRouter = Router();
const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 12;
const requestCounts = new Map<string, { count: number; resetAt: number }>();
let lastPrunedAt = 0;

const systemPrompt = `You are ProofPad, a proof-writing collaborator, not an answer generator. The student is the author. Give only the level they explicitly selected and keep it short. Never claim that any step or proof has been verified; frame every suggestion as a possible next step. Ground your suggestion in the supplied LaTeX source, preserving its definitions and notation. If the requested step needs unstated assumptions, say so briefly instead of inventing them. Return only LaTeX/plain text that can be placed inside a proof environment; do not use Markdown code fences.

Help-level rules:
- hint: exactly one short sentence pointing at the next idea. Plain language only; no LaTeX commands or math delimiters; do not give a proof step.
- step: exactly one proof step in LaTeX, followed by one short justification on a separate line. Do not continue the proof.
- skeleton: output a \\begin{proof}...\\end{proof} structure containing only commented placeholders such as % [show f is bounded]. Do not fill in any argument.
- sketch: only when the user explicitly selected Full sketch; give a complete but terse proof sketch, not an essay.

Do not provide more help than the requested level.`;
const completionSystemPrompt = `You provide a short inline LaTeX completion while a student writes a proof. Complete the text at the cursor using the surrounding context and existing notation. Return only the exact text to insert at the cursor, including any necessary spaces or line breaks. Do not repeat text before or after the cursor. Do not add Markdown fences, explanations, labels, or claims that the proof is correct. Keep the completion to at most two concise lines.`;

function rateLimit(req: Request, res: Response): void {
  const now = Date.now();
  if (now - lastPrunedAt > WINDOW_MS) {
    for (const [ip, entry] of requestCounts) {
      if (entry.resetAt <= now) requestCounts.delete(ip);
    }
    lastPrunedAt = now;
  }

  const ip = req.ip ?? req.socket.remoteAddress ?? "unknown";
  const current = requestCounts.get(ip);
  if (!current || current.resetAt <= now) {
    requestCounts.set(ip, { count: 1, resetAt: now + WINDOW_MS });
    return;
  }

  current.count += 1;
  if (current.count > MAX_REQUESTS_PER_WINDOW) {
    res.setHeader(
      "Retry-After",
      String(Math.max(1, Math.ceil((current.resetAt - now) / 1000))),
    );
    res.status(429).json({ error: "Too many copilot requests. Try again shortly." });
  }
}

async function completeWithGroq(
  messages: Array<{ role: "system" | "user"; content: string }>,
  maxTokens: number,
): Promise<string> {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new Error("GROQ_API_KEY is not configured");

  const response = await fetch(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "openai/gpt-oss-20b",
        messages,
        max_completion_tokens: maxTokens,
        reasoning_effort: "low",
        reasoning_format: "hidden",
      }),
      signal: AbortSignal.timeout(35_000),
    },
  );

  if (!response.ok) {
    throw new Error(`Groq returned HTTP ${response.status}`);
  }

  const payload = (await response.json()) as {
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  const content = payload.choices?.[0]?.message?.content;
  if (typeof content !== "string" || content.trim().length === 0) {
    throw new Error("Groq returned an empty response");
  }

  return content
    .trim()
    .replace(/^```(?:latex|tex)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
}

function keepOneHintSentence(value: string): string {
  const flattened = value.replace(/\s+/g, " ").trim();
  const match = flattened.match(/^.*?[.!?](?=\s|$)/);
  return (match?.[0] ?? flattened).trim();
}

function keepSkeletonPlaceholders(value: string): string {
  const placeholders = value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^%(?!%)/.test(line) && line.length > 2);
  const body =
    placeholders.length > 0
      ? placeholders.join("\n")
      : "% [outline the remaining proof steps]";
  return `\\begin{proof}\n${body}\n\\end{proof}`;
}

router.post("/proofpad/suggest", (req, res, next) => {
  rateLimit(req, res);
  if (res.headersSent) return;
  next();
});

router.post("/proofpad/suggest", async (req, res): Promise<void> => {
  const parsed = SuggestProofBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const { source, selection, level } = parsed.data;
  const userContext = [
    `Selected help level: ${level}`,
    selection
      ? `Selected passage (focus on this passage):\n${selection}`
      : "No passage is selected; use the full document.",
    `Current LaTeX source:\n${source}`,
  ].join("\n\n");

  try {
    let latex = await completeWithGroq(
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: userContext },
      ],
      level === "hint"
        ? 768
        : level === "step"
          ? 1200
          : level === "skeleton"
            ? 1800
            : 3200,
    );
    if (level === "hint") latex = keepOneHintSentence(latex);
    if (level === "skeleton") latex = keepSkeletonPlaceholders(latex);
    res.json(SuggestProofResponse.parse({ latex }));
  } catch (error) {
    req.log.warn(
      { error: error instanceof Error ? error.message : "Unknown Groq error" },
      "ProofPad suggestion request failed",
    );
    res.status(503).json({
      error: "Copilot unavailable — your draft is safe.",
    });
  }
});

router.post("/proofpad/tidy", (req, res, next) => {
  rateLimit(req, res);
  if (res.headersSent) return;
  next();
});

router.post("/proofpad/tidy", async (req, res): Promise<void> => {
  const parsed = TidyLatexBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  try {
    const cleanedSource = await completeWithGroq(
      [
        {
          role: "system",
          content:
            "You are a conservative LaTeX formatter. Return only the cleaned source, without Markdown fences or commentary. Preserve all mathematical meaning and proof content exactly; do not add, remove, or verify arguments. Fix mismatched \\left( / \\right) delimiters, normalize => to \\implies, and clean up alignment inside existing align environments. If uncertain, preserve the original text.",
        },
        { role: "user", content: parsed.data.source },
      ],
      4000,
    );
    res.json(TidyLatexResponse.parse({ cleanedSource }));
  } catch (error) {
    req.log.warn(
      { error: error instanceof Error ? error.message : "Unknown Groq error" },
      "ProofPad tidy request failed",
    );
    res.status(503).json({
      error: "Copilot unavailable — your draft is safe.",
    });
  }
});

router.post("/proofpad/complete", (req, res, next) => {
  rateLimit(req, res);
  if (res.headersSent) return;
  next();
});

router.post("/proofpad/complete", async (req, res): Promise<void> => {
  const parsed = CompleteProofBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const { prefix, suffix } = parsed.data;
  try {
    const completion = await completeWithGroq(
      [
        { role: "system", content: completionSystemPrompt },
        {
          role: "user",
          content: `Text before cursor:\n${prefix}\n\nText after cursor:\n${suffix}\n\nReturn only the insertion for the cursor.`,
        },
      ],
      350,
    );
    res.json(CompleteProofResponse.parse({ completion: completion.slice(0, 2000) }));
  } catch (error) {
    req.log.warn(
      { error: error instanceof Error ? error.message : "Unknown Groq error" },
      "ProofPad inline completion request failed",
    );
    res.status(503).json({
      error: "Copilot unavailable — your draft is safe.",
    });
  }
});

export default router;
