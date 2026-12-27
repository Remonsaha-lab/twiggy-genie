import { current, sameOrigin } from "../../../../lib/session";

export const runtime = "nodejs";

const maxBytes = 5 * 1024 * 1024;
const allowedModes = new Set(["transcribe", "translate", "translit", "codemix"]);
const allowedLangs = new Set(["unknown", "hi-IN", "en-IN", "bn-IN", "gu-IN", "kn-IN", "ml-IN", "mr-IN", "od-IN", "pa-IN", "ta-IN", "te-IN"]);

export async function POST(req: Request) {
  if (!sameOrigin(req)) return new Response(null, { status: 403 });
  const session = await current();
  if (!session) return Response.json({ error: "Please sign in first." }, { status: 401 });

  const apiKey = process.env.SARVAM_API_KEY?.trim();
  if (!apiKey) {
    return Response.json({ error: "Voice ordering is not configured (missing SARVAM_API_KEY)." }, { status: 503 });
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return Response.json({ error: "Expected multipart/form-data with audio." }, { status: 400 });
  }

  const audio = form.get("audio");
  if (!(audio instanceof File) || audio.size === 0) {
    return Response.json({ error: "Audio clip is required." }, { status: 400 });
  }
  if (audio.size > maxBytes) {
    return Response.json({ error: "Audio clip is too large (max 5 MB)." }, { status: 413 });
  }

  const rawMode = String(form.get("mode") ?? "translit").trim();
  const mode = allowedModes.has(rawMode) ? rawMode : "translit";
  const rawLang = String(form.get("language_code") ?? "unknown").trim();
  const languageCode = allowedLangs.has(rawLang) ? rawLang : "unknown";

  const upstream = new FormData();
  const filename = audio.name || (audio.type.includes("mp4") ? "speech.mp4" : "speech.webm");
  upstream.append("file", audio, filename);
  upstream.append("model", process.env.SARVAM_STT_MODEL || "saaras:v4");
  upstream.append("mode", mode);
  upstream.append("language_code", languageCode);

  const response = await fetch("https://api.sarvam.ai/speech-to-text", {
    method: "POST",
    headers: { "api-subscription-key": apiKey },
    body: upstream,
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    console.error("Sarvam STT failed:", response.status, detail.slice(0, 200));
    return Response.json({ error: "Speech recognition failed. Please try again." }, { status: 502 });
  }

  const data = (await response.json()) as { transcript?: string; language_code?: string };
  return Response.json(
    {
      transcript: (data.transcript ?? "").trim(),
      language_code: data.language_code ?? languageCode,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
