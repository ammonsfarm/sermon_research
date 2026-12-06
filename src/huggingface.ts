import type { Segment } from "./pipeline.ts";
import { concatenated, ProviderError, providerMessage, type TranscriptionUpload, withLength, withUserAgent } from "./providers.ts";

/**
 * A transcription Space on Hugging Face: a Gradio app with a `/transcribe`
 * endpoint taking (file, microphone, language, number of speakers, speaker
 * names) and returning a transcript, its files (one of them a `.json` of timed
 * sentences) and a summary line, like ammonsfarm/transcript-speakers. Gradio's
 * API is asynchronous: upload the file, start a job, wait on its event stream,
 * then download the `.json`.
 */
export interface TranscriptionSpace {
  /** owner/name on the Hub. */
  readonly id: string;
  /** The Space's own address, https://<subdomain>.hf.space. */
  readonly host: string;
  /** A Hugging Face access token that can read the Space; sent only to huggingface.co and the Space itself. */
  readonly token: string;
  readonly language: SpaceLanguage;
}

/** The languages the Space's Whisper is told to expect. Auto-detect lets it choose from the first 30 seconds. */
export const SPACE_LANGUAGES = ["English", "Auto-detect", "Spanish", "French", "German", "Portuguese", "Italian", "Korean", "Chinese", "Japanese", "Russian", "Arabic", "Hindi"] as const;
export type SpaceLanguage = (typeof SPACE_LANGUAGES)[number];

export function isSpaceLanguage(value: unknown): value is SpaceLanguage {
  return SPACE_LANGUAGES.includes(value as SpaceLanguage);
}

const HUB = "https://huggingface.co";
/** Stages in which the Space can't run until its owner fixes or restarts it. */
const BROKEN_STAGES = new Set(["BUILD_ERROR", "RUNTIME_ERROR", "CONFIG_ERROR", "NO_APP_FILE", "PAUSED", "DELETING"]);
/** Gradio error messages about the recording itself, which no retry can fix. */
const PERMANENT = /upload an audio|couldn't read that file|empty or too short|under 3 hours|no speech was found/iu;

/**
 * A Space's failure, explained. `permanent` means retrying the same audio can't help.
 * `retryAfterMs` is set when the account's ZeroGPU quota is used up: how long until it can run again.
 */
export class SpaceError extends ProviderError {
  readonly permanent: boolean;
  readonly retryAfterMs: number | null;

  constructor(message: string, permanent = false, retryAfterMs: number | null = null) {
    super(message);
    this.permanent = permanent;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * How long ZeroGPU says to wait, from its quota error ("You have exceeded your
 * free ZeroGPU quota (216s requested vs. 190s left). Try again in 19:31:11."),
 * in milliseconds. Null when the message isn't about the quota or gives no time.
 */
export function quotaWait(message: string): number | null {
  if (!/quota/iu.test(message)) return null;
  const match = /try again in (?:(\d+):)?(\d{1,2}):(\d{2})/iu.exec(message);
  if (!match) return null;
  const [hours, minutes, seconds] = [Number(match[1] ?? 0), Number(match[2]), Number(match[3])];
  return ((hours * 60 + minutes) * 60 + seconds) * 1000;
}

/**
 * The Space's owner/name from what an admin pasted: `owner/name`, or its page
 * on huggingface.co (`https://huggingface.co/spaces/owner/name`, with or
 * without more after it). Null for anything else.
 */
export function spaceId(value: string): string | null {
  const trimmed = value.trim().replace(/\/+$/u, "");
  const fromPage = /^(?:https?:\/\/)?(?:www\.)?(?:huggingface\.co|hf\.co)\/spaces\/([\w.-]+\/[\w.-]+)/u.exec(trimmed);
  const id = fromPage ? fromPage[1]! : trimmed;
  return /^[\w.-]{1,96}\/[\w.-]{1,96}$/u.test(id) ? id : null;
}

interface SpaceInfo {
  readonly host: string;
  readonly stage: string | null;
}

/** Reads the Space from the Hub: confirms the token can see it, and gives its address and whether it's running. */
async function spaceInfo(id: string, token: string, fetcher: typeof fetch): Promise<SpaceInfo> {
  let response: Response;
  try {
    response = await fetcher(`${HUB}/api/spaces/${id}`, { headers: withUserAgent({ Authorization: `Bearer ${token}`, Accept: "application/json" }), signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new SpaceError("Hugging Face didn't respond. Try again in a minute.");
  }
  if (response.status === 401) throw new SpaceError("Hugging Face refused the access token (HTTP 401). Create a token at huggingface.co/settings/tokens and paste it again.");
  if (response.status === 403 || response.status === 404) {
    throw new SpaceError(`Hugging Face has no Space ${id} that this token can read (HTTP ${response.status}). Check the name, and that the token belongs to an account that can see the Space.`);
  }
  if (!response.ok) throw new SpaceError(`Hugging Face returned HTTP ${response.status} for the Space.`);
  const body = await response.json().catch(() => null) as { host?: unknown; subdomain?: unknown; sdk?: unknown; runtime?: { stage?: unknown } } | null;
  const host = typeof body?.host === "string" ? body.host : typeof body?.subdomain === "string" ? `https://${body.subdomain}.hf.space` : "";
  // The token goes to this address, so it must be the Space's own.
  if (!/^https:\/\/[a-z0-9-]+\.hf\.space$/u.test(host)) throw new SpaceError(`Hugging Face didn't give an address for ${id}. Check that it's a Gradio Space.`);
  if (body?.sdk !== undefined && body.sdk !== "gradio") throw new SpaceError(`${id} isn't a Gradio Space, so it has no /transcribe API.`);
  const stage = typeof body?.runtime?.stage === "string" ? body.runtime.stage : null;
  if (stage && BROKEN_STAGES.has(stage)) {
    throw new SpaceError(stage === "PAUSED" ? `The Space ${id} is paused. Restart it in its Settings on huggingface.co.`
      : `The Space ${id} can't run (${stage}). Open it on huggingface.co to see its logs.`);
  }
  return { host, stage };
}

/** GET a path on the Space, with the token. */
async function spaceGet(space: Pick<TranscriptionSpace, "host" | "token">, path: string, fetcher: typeof fetch, timeoutMs = 30_000): Promise<Response> {
  return fetcher(`${space.host}${path}`, { headers: withUserAgent({ Authorization: `Bearer ${space.token}` }), signal: AbortSignal.timeout(timeoutMs) });
}

/** Whether the Space's Gradio API offers `/transcribe` with its five inputs. */
async function hasTranscribe(response: Response): Promise<boolean> {
  const info = await response.json().catch(() => null) as { named_endpoints?: Record<string, { parameters?: unknown[] }> } | null;
  return (info?.named_endpoints?.["/transcribe"]?.parameters?.length ?? 0) === 5;
}

/**
 * Confirms the token can read the Space and, if it's awake, that it has the
 * `/transcribe` API. A sleeping Space is accepted without waking it: waking
 * takes minutes, and each episode wakes it anyway. Nothing is transcribed, so
 * no GPU quota is used. Returns the Space's address.
 */
export async function checkSpace(id: string, token: string, fetcher: typeof fetch = fetch): Promise<string> {
  const { host, stage } = await spaceInfo(id, token, fetcher);
  if (stage !== "RUNNING") return host;
  let response: Response;
  try {
    response = await spaceGet({ host, token }, "/gradio_api/info", fetcher);
  } catch {
    return host; // Running but slow to answer; an episode will find out.
  }
  if (response.status === 401 || response.status === 403 || response.status === 404) throw new SpaceError(`The Space refused the access token (HTTP ${response.status}). The token must be able to read ${id}.`);
  if (response.ok && !(await hasTranscribe(response))) throw new SpaceError(`The Space ${id} is running but has no /transcribe API with the five inputs this site sends (file, microphone, language, speakers, names).`);
  return host;
}

/**
 * Waits until the Space answers, waking it if it's asleep: a request to a
 * sleeping Space starts it, and booting and loading its models can take
 * several minutes.
 */
async function wake(space: TranscriptionSpace, fetcher: typeof fetch, onWaiting: () => Promise<void>, timeoutMs: number, pollMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let told = false;
  for (;;) {
    const response = await spaceGet(space, "/gradio_api/info", fetcher).catch(() => null);
    if (response?.ok && (await hasTranscribe(response))) return;
    if (response && (response.status === 401 || response.status === 403)) throw new SpaceError(`The Space refused the access token (HTTP ${response.status}). Check it in Admin → Transcription.`);
    // The Hub says whether it's starting or broken, so a broken one fails now instead of after the wait.
    const { stage } = await spaceInfo(space.id, space.token, fetcher);
    if (response?.ok && stage === "RUNNING") throw new SpaceError(`The Space ${space.id} has no /transcribe API with the five inputs this site sends.`);
    if (Date.now() + pollMs > deadline) throw new SpaceError(`The Space ${space.id} didn't wake up within ${Math.round(timeoutMs / 60_000)} minutes${stage ? ` (it's ${stage})` : ""}. Open it on huggingface.co to see whether it's starting.`);
    if (!told) {
      told = true;
      await onWaiting();
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/** Uploads the recording to the Space, streamed, and returns its path there. */
async function upload(space: TranscriptionSpace, file: TranscriptionUpload, fetcher: typeof fetch): Promise<string> {
  const boundary = `sermon-research-${crypto.randomUUID()}`;
  const encoder = new TextEncoder();
  const head = encoder.encode(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${file.filename.replace(/["\r\n]/gu, "")}"\r\nContent-Type: ${file.contentType}\r\n\r\n`);
  const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
  const body = withLength(concatenated([head, file.body, tail]), head.byteLength + file.bytes + tail.byteLength);
  let response: Response;
  try {
    response = await fetcher(`${space.host}/gradio_api/upload`, {
      method: "POST",
      headers: withUserAgent({ Authorization: `Bearer ${space.token}`, "Content-Type": `multipart/form-data; boundary=${boundary}` }),
      body, duplex: "half", signal: AbortSignal.timeout(10 * 60_000),
    } as RequestInit);
  } catch {
    throw new SpaceError("The Hugging Face Space didn't take the upload. Try again in a minute.");
  }
  if (response.status === 413) throw new SpaceError("The Hugging Face Space says the recording is too large to upload (HTTP 413).", true);
  if (!response.ok) throw failure("The Hugging Face Space refused the upload", response.status, await response.text().catch(() => ""));
  const paths = await response.json().catch(() => null) as unknown;
  if (!Array.isArray(paths) || typeof paths[0] !== "string") throw new SpaceError("The Hugging Face Space took the upload but didn't say where it put it.");
  return paths[0];
}

function failure(what: string, status: number, body: string): SpaceError {
  const detail = providerMessage(body);
  const said = detail ? ` It said: "${detail}"` : "";
  if (status === 401 || status === 403) return new SpaceError(`${what} (HTTP ${status}): the access token can't use it. Check it in Admin → Transcription.${said}`);
  if (status === 503) return new SpaceError(`${what} (HTTP 503): its queue is full or it's restarting. It's tried again shortly.${said}`);
  return new SpaceError(`${what} (HTTP ${status}).${said}`);
}

/** Starts a `/transcribe` job on an uploaded file and returns its event id. */
async function start(space: TranscriptionSpace, path: string, filename: string, fetcher: typeof fetch): Promise<string> {
  const file = { path, orig_name: filename, meta: { _type: "gradio.FileData" } };
  let response: Response;
  try {
    response = await fetcher(`${space.host}/gradio_api/call/transcribe`, {
      method: "POST",
      headers: withUserAgent({ Authorization: `Bearer ${space.token}`, "Content-Type": "application/json" }),
      // file, microphone, language, number of speakers, speaker names. The site keeps no speaker
      // labels, and 1 speaker tells the Space to skip finding them, which saves a second GPU call.
      body: JSON.stringify({ data: [file, null, space.language, 1, ""] }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    throw new SpaceError("The Hugging Face Space didn't respond when starting the transcription. Try again in a minute.");
  }
  if (!response.ok) throw failure("The Hugging Face Space wouldn't start the transcription", response.status, await response.text().catch(() => ""));
  const body = await response.json().catch(() => null) as { event_id?: unknown } | null;
  if (typeof body?.event_id !== "string" || !body.event_id) throw new SpaceError("The Hugging Face Space started the transcription but gave no event id to follow it by.");
  return body.event_id;
}

/** One event from Gradio's stream: `event: <name>` then `data: <JSON>`. */
interface StreamEvent {
  readonly event: string;
  readonly data: string;
}

/** Reads server-sent events until the stream ends. */
async function* events(stream: ReadableStream<Uint8Array>): AsyncGenerator<StreamEvent> {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const parse = (block: string): StreamEvent | null => {
    let event = "message";
    const data: string[] = [];
    for (const line of block.split(/\r?\n/u)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /u, ""));
    }
    return data.length || event !== "message" ? { event, data: data.join("\n") } : null;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) buffer += value;
      let split: RegExpExecArray | null;
      while ((split = /\r?\n\r?\n/u.exec(buffer))) {
        const parsed = parse(buffer.slice(0, split.index));
        buffer = buffer.slice(split.index + split[0].length);
        if (parsed) yield parsed;
      }
      if (done) break;
    }
    const last = buffer.trim() ? parse(buffer) : null;
    if (last) yield last;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** Waits on the job's event stream for its three outputs. Heartbeats keep the connection open meanwhile. */
async function result(space: TranscriptionSpace, eventId: string, fetcher: typeof fetch, timeoutMs: number): Promise<unknown[]> {
  let response: Response;
  try {
    response = await spaceGet(space, `/gradio_api/call/transcribe/${encodeURIComponent(eventId)}`, fetcher, timeoutMs);
    if (!response.ok || !response.body) throw failure("The Hugging Face Space wouldn't share the transcription's progress", response.status, await response.text().catch(() => ""));
    for await (const { event, data } of events(response.body)) {
      if (event === "complete") {
        const outputs = JSON.parse(data) as unknown;
        if (!Array.isArray(outputs)) throw new SpaceError("The Hugging Face Space finished, but its result wasn't the list of outputs expected.");
        return outputs;
      }
      if (event === "error") {
        const message = gradioError(data);
        const permanent = PERMANENT.test(message);
        const wait = quotaWait(message);
        const advice = wait !== null ? " Your account's ZeroGPU quota is used up for now, so this episode waits until it's back and tries again."
          : /quota/iu.test(message) ? " Your account's daily ZeroGPU quota may be used up; retry once it resets." : "";
        throw new SpaceError(message ? `The Hugging Face Space couldn't transcribe this: "${message}"${advice}`
          : "The Hugging Face Space hit an error without saying what. Open it on huggingface.co to see its logs.", permanent, wait);
      }
    }
  } catch (error) {
    if (error instanceof SpaceError) throw error;
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    throw new SpaceError(timedOut ? `The Hugging Face Space hadn't finished after ${Math.round(timeoutMs / 60_000)} minutes.`
      : "The connection to the Hugging Face Space dropped before the transcription finished.");
  }
  throw new SpaceError("The Hugging Face Space's stream ended before the transcription finished.");
}

/** The message in an `error` event: Gradio's object with `error`, or a bare string. */
function gradioError(data: string): string {
  try {
    const parsed = JSON.parse(data) as unknown;
    if (typeof parsed === "string") return parsed.trim();
    const error = (parsed as { error?: unknown } | null)?.error;
    return typeof error === "string" ? error.trim() : "";
  } catch {
    return data.trim();
  }
}

/** The `.json` among the job's output files, downloaded with the token from the Space's own address. */
async function document(space: TranscriptionSpace, outputs: unknown[], fetcher: typeof fetch): Promise<TranscriptDocument> {
  const files = Array.isArray(outputs[1]) ? outputs[1] as { path?: unknown }[] : [];
  const path = files.map((file) => file?.path).find((each): each is string => typeof each === "string" && each.endsWith(".json"));
  if (!path) throw new SpaceError("The Hugging Face Space finished but listed no .json transcript among its files.");
  let response: Response;
  try {
    response = await spaceGet(space, `/gradio_api/file=${path}`, fetcher, 2 * 60_000);
  } catch {
    throw new SpaceError("The Hugging Face Space didn't send the finished transcript. Try again in a minute.");
  }
  if (!response.ok) throw failure("The Hugging Face Space wouldn't send the finished transcript", response.status, await response.text().catch(() => ""));
  const body = await response.json().catch(() => null) as TranscriptDocument | null;
  if (!body || !Array.isArray(body.sentences)) throw new SpaceError("The Hugging Face Space's transcript file wasn't in the expected shape (no sentences).");
  return body;
}

/** The Space's `.json` download, as much of it as this site reads. */
interface TranscriptDocument {
  readonly asr_model?: unknown;
  readonly sentences: readonly unknown[];
}

/** Each sentence becomes a timed segment. Speaker labels and word timings aren't kept. */
export function sentencesToSegments(sentences: readonly unknown[]): Segment[] {
  return sentences.flatMap((sentence): Segment[] => {
    const { text, start, end } = (sentence ?? {}) as Record<string, unknown>;
    return typeof text === "string" && text.trim() && typeof start === "number" && typeof end === "number" ? [{ text: text.trim(), start, end: Math.max(start, end) }] : [];
  });
}

export interface SpaceTranscript {
  readonly segments: Segment[];
  /** The speech model the Space reports, for naming the draft. */
  readonly model: string;
}

export interface SpaceOptions {
  readonly fetcher?: typeof fetch;
  /** Called once if the Space has to be woken first. */
  readonly onWaking?: () => Promise<void>;
  /** Called when the job is queued on the Space. */
  readonly onStarted?: () => Promise<void>;
  readonly wakeMs?: number;
  readonly pollMs?: number;
  readonly resultMs?: number;
}

/**
 * Transcribes a whole recording with the Space: wake it, upload the file
 * (streamed, so a long sermon never sits in the Worker's memory), start
 * `/transcribe`, wait for it to finish, and read the sentences from its `.json`.
 */
export async function spaceTranscribe(space: TranscriptionSpace, file: TranscriptionUpload, options: SpaceOptions = {}): Promise<SpaceTranscript> {
  const fetcher = options.fetcher ?? fetch;
  await wake(space, fetcher, options.onWaking ?? (async () => undefined), options.wakeMs ?? 10 * 60_000, options.pollMs ?? 15_000);
  const path = await upload(space, file, fetcher);
  const eventId = await start(space, path, file.filename, fetcher);
  await options.onStarted?.();
  const outputs = await result(space, eventId, fetcher, options.resultMs ?? 40 * 60_000);
  const transcript = await document(space, outputs, fetcher);
  return { segments: sentencesToSegments(transcript.sentences), model: typeof transcript.asr_model === "string" && transcript.asr_model ? transcript.asr_model : space.id };
}
