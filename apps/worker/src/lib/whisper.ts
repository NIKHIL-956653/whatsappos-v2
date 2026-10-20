import { type Logger, getEnv } from "@whatsappos/shared";
import OpenAI, { toFile } from "openai";

let cachedClient: OpenAI | undefined;

function getClient(): OpenAI {
  if (!cachedClient) {
    const env = getEnv();
    if (!env.OPENAI_API_KEY) {
      throw new Error("OPENAI_API_KEY required for Whisper");
    }
    cachedClient = new OpenAI({ apiKey: env.OPENAI_API_KEY });
  }
  return cachedClient;
}

export function resetWhisperClient(): void {
  cachedClient = undefined;
}

export interface TranscribeArgs {
  twilioMediaUrl: string;
  /** ISO language code hint (en/ar/hi). If omitted, Whisper auto-detects. */
  languageHint?: string;
  log?: Logger;
}

export interface TranscribeResult {
  text: string;
  language: string | null;
  durationSeconds: number;
}

/**
 * Downloads a Twilio voice note (which requires Basic Auth) and sends it to
 * OpenAI Whisper for transcription. Returns the transcript along with the
 * detected language and audio length so the cost tracker can record it.
 *
 * Cost: ~$0.006 per minute. Pilot 1 expected volume <$0.50/day.
 */
export async function transcribeAudio(args: TranscribeArgs): Promise<TranscribeResult> {
  const env = getEnv();

  const auth = btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`);
  const audioRes = await fetch(args.twilioMediaUrl, {
    headers: { Authorization: `Basic ${auth}` },
  });
  if (!audioRes.ok) {
    throw new Error(`twilio media fetch failed: ${audioRes.status} ${audioRes.statusText}`);
  }
  const contentType = audioRes.headers.get("content-type") ?? "audio/ogg";
  const buf = await audioRes.arrayBuffer();
  args.log?.debug("whisper: downloaded audio", {
    bytes: buf.byteLength,
    content_type: contentType,
  });

  const ext = inferExtension(contentType);
  const upload = await toFile(Buffer.from(buf), `voice-note.${ext}`, { type: contentType });

  const client = getClient();
  const transcription = await client.audio.transcriptions.create({
    file: upload,
    model: env.OPENAI_WHISPER_MODEL,
    response_format: "verbose_json",
    language: args.languageHint,
  });

  return {
    text: transcription.text,
    language: transcription.language ?? args.languageHint ?? null,
    durationSeconds: transcription.duration ?? 0,
  };
}

function inferExtension(mime: string): string {
  if (mime.includes("ogg")) return "ogg";
  if (mime.includes("mp4") || mime.includes("m4a")) return "m4a";
  if (mime.includes("mpeg") || mime.includes("mp3")) return "mp3";
  if (mime.includes("amr")) return "amr";
  if (mime.includes("wav")) return "wav";
  if (mime.includes("webm")) return "webm";
  return "ogg";
}
