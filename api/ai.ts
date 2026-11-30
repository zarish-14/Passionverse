/**
 * Vercel Serverless Function — Gemini proxy for Passionverse AI features.
 *
 * The Gemini key lives ONLY here (server-side) and is never shipped to the browser.
 *
 * Environment variables (set in Vercel → Project → Settings → Environment Variables):
 *   GEMINI_API_KEY   (required)  Google AI Studio API key
 *   GEMINI_MODEL     (optional)  defaults to "gemini-flash-latest"
 *
 * GET  /api/ai  → { configured: boolean }
 * POST /api/ai  → { text: string }   body: { prompt, system?, json? }
 *                 Requires `Authorization: Bearer <supabase access token>`.
 */

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const MAX_PROMPT_CHARS = 12000;
const MAX_SYSTEM_CHARS = 2000;

interface Req {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
}

interface Res {
  status(code: number): Res;
  json(body: unknown): void;
  setHeader(name: string, value: string): void;
}

/** Only signed-in Passionverse users may spend Gemini quota. */
async function isAuthenticated(req: Req): Promise<boolean> {
  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !anonKey) return false;

  const header = req.headers.authorization;
  const auth = Array.isArray(header) ? header[0] : header;
  if (!auth || !auth.startsWith("Bearer ")) return false;

  try {
    const res = await fetch(`${supabaseUrl.replace(/\/$/, "")}/auth/v1/user`, {
      headers: { Authorization: auth, apikey: anonKey },
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export default async function handler(req: Req, res: Res) {
  res.setHeader("Cache-Control", "no-store");

  const apiKey = process.env.GEMINI_API_KEY;
  const model = process.env.GEMINI_MODEL || "gemini-flash-latest";

  if (req.method === "GET") {
    return res.status(200).json({ configured: Boolean(apiKey) });
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  if (!apiKey) {
    return res.status(503).json({ error: "GEMINI_API_KEY is not configured" });
  }

  if (!(await isAuthenticated(req))) {
    return res.status(401).json({ error: "Sign in required" });
  }

  let body: { prompt?: unknown; system?: unknown; json?: unknown };
  try {
    body = typeof req.body === "string" ? JSON.parse(req.body) : ((req.body as typeof body) ?? {});
  } catch {
    return res.status(400).json({ error: "Invalid JSON body" });
  }

  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  const system = typeof body.system === "string" ? body.system.trim() : "";

  if (!prompt) return res.status(400).json({ error: "prompt is required" });
  if (prompt.length > MAX_PROMPT_CHARS || system.length > MAX_SYSTEM_CHARS) {
    return res.status(413).json({ error: "Prompt too long" });
  }

  try {
    const geminiRes = await fetch(`${GEMINI_BASE}/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.3,
          topP: 0.9,
          maxOutputTokens: 4096,
          ...(body.json ? { responseMimeType: "application/json" } : {}),
        },
      }),
      signal: AbortSignal.timeout(25000),
    });

    const data = (await geminiRes.json().catch(() => null)) as {
      candidates?: { content?: { parts?: { text?: string }[] } }[];
      error?: { message?: string };
    } | null;

    if (!geminiRes.ok) {
      console.error("Gemini error", geminiRes.status, data?.error?.message);
      const status = geminiRes.status === 429 ? 429 : 502;
      return res.status(status).json({ error: "AI provider request failed" });
    }

    const text = (data?.candidates?.[0]?.content?.parts ?? [])
      .map((p) => p.text ?? "")
      .join("")
      .trim();

    if (!text) return res.status(502).json({ error: "Empty AI response" });

    return res.status(200).json({ text });
  } catch (err) {
    console.error("Gemini request failed", err);
    return res.status(504).json({ error: "AI provider unreachable" });
  }
}
