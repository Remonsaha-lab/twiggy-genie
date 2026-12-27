"use client";
import { useCallback, useEffect, useRef, useState } from "react";

export type VoiceLang = "hinglish" | "hindi" | "english";
export type VoiceState = "idle" | "listening" | "transcribing" | "speaking";

const sttConfig: Record<VoiceLang, { mode: string; language_code: string; tts_lang: "hi-IN" | "en-IN" }> = {
  hinglish: { mode: "translit", language_code: "unknown", tts_lang: "hi-IN" },
  hindi: { mode: "codemix", language_code: "hi-IN", tts_lang: "hi-IN" },
  english: { mode: "translate", language_code: "unknown", tts_lang: "en-IN" },
};

function pickMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  for (const type of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]) {
    if (MediaRecorder.isTypeSupported(type)) return type;
  }
  return undefined;
}

export function useVoice({
  enabled,
  onTranscript,
  onError,
}: {
  enabled: boolean;
  onTranscript: (text: string) => Promise<string>;
  onError: (message: string) => void;
}) {
  const [state, setState] = useState<VoiceState>("idle");
  const [lang, setLang] = useState<VoiceLang>("hinglish");
  const [handsFree, setHandsFree] = useState(false);

  const langRef = useRef(lang);
  const handsFreeRef = useRef(handsFree);
  const onTranscriptRef = useRef(onTranscript);
  const onErrorRef = useRef(onError);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const timerRef = useRef<number | null>(null);
  const maxTimerRef = useRef<number | null>(null);
  const playerRef = useRef<HTMLAudioElement | null>(null);
  const cancelledRef = useRef(false);

  useEffect(() => { langRef.current = lang; }, [lang]);
  useEffect(() => { handsFreeRef.current = handsFree; }, [handsFree]);
  useEffect(() => { onTranscriptRef.current = onTranscript; }, [onTranscript]);
  useEffect(() => { onErrorRef.current = onError; }, [onError]);

  const cleanupRecording = useCallback(() => {
    if (timerRef.current !== null) { window.clearInterval(timerRef.current); timerRef.current = null; }
    if (maxTimerRef.current !== null) { window.clearTimeout(maxTimerRef.current); maxTimerRef.current = null; }
    if (audioCtxRef.current) { void audioCtxRef.current.close().catch(() => {}); audioCtxRef.current = null; }
    if (streamRef.current) { streamRef.current.getTracks().forEach(t => t.stop()); streamRef.current = null; }
    recorderRef.current = null;
  }, []);

  const stopAll = useCallback(() => {
    cancelledRef.current = true;
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") {
      try { rec.stop(); } catch {}
    }
    cleanupRecording();
    if (playerRef.current) {
      playerRef.current.pause();
      playerRef.current.src = "";
      playerRef.current = null;
    }
    setState("idle");
  }, [cleanupRecording]);

  useEffect(() => () => stopAll(), [stopAll]);

  const speak = useCallback(async (text: string, resumeListening = false) => {
    const clean = text.trim();
    if (!enabled || !clean) {
      setState("idle");
      return;
    }
    if (playerRef.current) {
      playerRef.current.pause();
      playerRef.current = null;
    }
    cancelledRef.current = false;
    setState("speaking");
    let resumed = false;
    try {
      const cfg = sttConfig[langRef.current];
      const res = await fetch("/api/voice/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: clean, language_code: cfg.tts_lang }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Voice playback failed.");
      }
      if (cancelledRef.current) { setState("idle"); return; }
      const data = (await res.json()) as { audio: string; mime: string };
      await new Promise<void>((resolve, reject) => {
        const audio = new Audio(`data:${data.mime};base64,${data.audio}`);
        playerRef.current = audio;
        audio.onended = () => resolve();
        audio.onerror = () => reject(new Error("Could not play audio."));
        audio.play().catch(reject);
      });
      playerRef.current = null;
      if (cancelledRef.current) { setState("idle"); return; }
      if (resumeListening && handsFreeRef.current) {
        resumed = true;
        await new Promise(resolve => window.setTimeout(resolve, 220));
        if (!cancelledRef.current && handsFreeRef.current) {
          await startRef.current();
          return;
        }
        resumed = false;
      }
    } catch (e) {
      if (!cancelledRef.current) onErrorRef.current((e as Error).message);
    } finally {
      if (!resumed || cancelledRef.current) {
        setState("idle");
      }
    }
  }, [enabled]);

  const startListening = useCallback(async () => {
    if (!enabled) {
      onErrorRef.current("Set SARVAM_API_KEY in apps/web/.env.local (or Vercel) to enable voice ordering.");
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      onErrorRef.current("Your browser does not support microphone recording.");
      return;
    }
    if (recorderRef.current) return;
    if (playerRef.current) {
      playerRef.current.pause();
      playerRef.current = null;
    }
    cancelledRef.current = false;
    onErrorRef.current("");

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      onErrorRef.current("Microphone permission denied.");
      setState("idle");
      return;
    }
    if (cancelledRef.current) {
      stream.getTracks().forEach(t => t.stop());
      setState("idle");
      return;
    }

    streamRef.current = stream;
    const mimeType = pickMimeType();
    const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    recorderRef.current = recorder;
    const chunks: Blob[] = [];
    const startedAt = Date.now();
    let heardSpeech = false;
    let silenceSince: number | null = null;

    recorder.ondataavailable = ev => { if (ev.data.size > 0) chunks.push(ev.data); };
    recorder.onstop = () => {
      const wasCancelled = cancelledRef.current;
      const elapsed = Date.now() - startedAt;
      const blobType = mimeType?.split(";")[0] || "audio/webm";
      cleanupRecording();
      if (wasCancelled || elapsed < 350 || !chunks.length) {
        setState("idle");
        return;
      }
      void (async () => {
        setState("transcribing");
        try {
          const cfg = sttConfig[langRef.current];
          const form = new FormData();
          const ext = blobType.includes("mp4") ? "mp4" : blobType.includes("ogg") ? "ogg" : "webm";
          form.append("audio", new Blob(chunks, { type: blobType }), `speech.${ext}`);
          form.append("mode", cfg.mode);
          form.append("language_code", cfg.language_code);
          const res = await fetch("/api/voice/stt", { method: "POST", body: form });
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.error || "Speech recognition failed.");
          }
          const data = (await res.json()) as { transcript: string };
          if (cancelledRef.current) { setState("idle"); return; }
          if (!data.transcript) {
            if (handsFreeRef.current) {
              await startRef.current();
              return;
            }
            onErrorRef.current("Didn't catch that. Please try speaking again.");
            setState("idle");
            return;
          }
          const reply = await onTranscriptRef.current(data.transcript);
          if (cancelledRef.current) { setState("idle"); return; }
          if (handsFreeRef.current && reply) {
            await speak(reply, true);
          } else {
            setState("idle");
          }
        } catch (e) {
          if (!cancelledRef.current) onErrorRef.current((e as Error).message);
          setState("idle");
        }
      })();
    };

    recorder.start(200);
    setState("listening");

    // Auto-stop after ~1.4s of silence once speech has started.
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (AudioCtx) {
      const ctx = new AudioCtx();
      audioCtxRef.current = ctx;
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      const buffer = new Uint8Array(analyser.fftSize);
      timerRef.current = window.setInterval(() => {
        if (!recorderRef.current || recorderRef.current.state !== "recording") return;
        analyser.getByteTimeDomainData(buffer);
        let sum = 0;
        for (let i = 0; i < buffer.length; i++) {
          const sample = (buffer[i] - 128) / 128;
          sum += sample * sample;
        }
        const rms = Math.sqrt(sum / buffer.length);
        if (rms > 0.025) {
          heardSpeech = true;
          silenceSince = null;
        } else if (heardSpeech) {
          silenceSince ??= Date.now();
          if (Date.now() - silenceSince >= 950) {
            try { recorderRef.current.stop(); } catch {}
          }
        }
      }, 80);
    }

    // Hard cap below Sarvam's 30-second REST limit.
    maxTimerRef.current = window.setTimeout(() => {
      if (recorderRef.current?.state === "recording") {
        try { recorderRef.current.stop(); } catch {}
      }
    }, 25_000);
  }, [cleanupRecording, enabled, speak]);

  const startRef = useRef(startListening);
  useEffect(() => { startRef.current = startListening; }, [startListening]);

  const toggleMic = useCallback(() => {
    if (state === "listening") {
      if (recorderRef.current?.state === "recording") {
        try { recorderRef.current.stop(); } catch {}
      }
      return;
    }
    if (state === "speaking" || state === "transcribing") {
      stopAll();
      return;
    }
    void startListening();
  }, [startListening, state, stopAll]);

  const toggleHandsFree = useCallback(() => {
    setHandsFree(prev => {
      const next = !prev;
      handsFreeRef.current = next;
      if (next && state === "idle" && enabled) {
        void startListening();
      } else if (!next) {
        stopAll();
      }
      return next;
    });
  }, [enabled, startListening, state, stopAll]);

  return { state, lang, setLang, handsFree, toggleMic, toggleHandsFree, speak, stopAll };
}
