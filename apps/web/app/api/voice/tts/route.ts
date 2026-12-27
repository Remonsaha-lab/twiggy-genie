import { z } from "zod";
import { current, sameOrigin } from "../../../../lib/session";

export const runtime = "nodejs";

const bodySchema = z.strictObject({
  text: z.string().trim().min(1).max(2500),
  language_code: z.enum(["hi-IN", "en-IN"]).default("hi-IN"),
});

function toSpeechText(raw: string): string {
  return raw
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "your order ID")
    .replace(/[✓↗×·🔊🎤■]+/g, "")
    .replace(/[`*_#]+/g, "")
    .replace(/₹\s*(\d[\d,]*)/g, "$1 rupees")
    .replace(/\n+/g, ". ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1000);
}

export async function POST(req: Request) {
  if (!sameOrigin(req)) return new Response(null, { status: 403 });
  const session = await current();
  if (!session) return Response.json({ error: "Please sign in first." }, { status: 401 });

  const apiKey = process.env.SARVAM_API_KEY?.trim();
  if (!apiKey) {
    return Response.json({ error: "Voice output is not configured (missing SARVAM_API_KEY)." }, { status: 503 });
  }

  let parsedBody: unknown;
  try {
    parsedBody = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const parsed = bodySchema.safeParse(parsedBody);
  if (!parsed.success) {
    return Response.json({ error: "Invalid TTS request." }, { status: 400 });
  }

  const text = toSpeechText(parsed.data.text);
  if (!text) {
    return Response.json({ error: "Nothing to speak." }, { status: 400 });
  }

  const response = await fetch("https://api.sarvam.ai/text-to-speech", {
    method: "POST",
    headers: {
      "api-subscription-key": apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      text,
      language_code: parsed.data.language_code,
      model: process.env.SARVAM_TTS_MODEL || "bulbul:v3",
      speaker: process.env.SARVAM_TTS_SPEAKER || "shubh",
      pace: 1.08,
      speech_sample_rate: 22050,
      output_audio_codec: "mp3",
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    console.error("Sarvam TTS failed:", response.status, detail.slice(0, 200));
    return Response.json({ error: "Speech synthesis failed." }, { status: 502 });
  }

  const data = (await response.json()) as { audios?: string[] };
  const audio = data.audios?.[0];
  if (!audio) {
    return Response.json({ error: "Empty audio response." }, { status: 502 });
  }

  return Response.json(
    { audio, mime: "audio/mpeg", language_code: parsed.data.language_code },
    { headers: { "Cache-Control": "no-store" } },
  );
}
