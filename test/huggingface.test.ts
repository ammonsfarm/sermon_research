import assert from "node:assert/strict";
import test from "node:test";
import { checkSpace, quotaWait, sentencesToSegments, SpaceError, spaceId, spaceTranscribe, type TranscriptionSpace } from "../src/huggingface.ts";
import { getKey } from "../src/keys.ts";
import { runEpisode } from "../src/pipeline.ts";
import { getSetting, type TranscriptionSettings } from "../src/settings.ts";
import { AUDIO_BYTES, completeSetup, createApp, fakeProviders, inlineStep, PROVIDERS, SECRET, type ServerUpload, SPACE_HOST, SPACE_ID, spaceDocument, TRANSCRIPT_SEGMENTS } from "./helpers.ts";

const SPACE: TranscriptionSpace = { id: SPACE_ID, host: SPACE_HOST, token: "hf_space_token_1357", language: "English" };
const HUB_URL = `https://huggingface.co/api/spaces/${SPACE_ID}`;
const audio = () => ({ body: AUDIO_BYTES, bytes: AUDIO_BYTES.byteLength, filename: "sermon.mp3", contentType: "audio/mpeg" });

/** The fake providers, with some of the Space's answers replaced. */
function overriding(answers: Record<string, (url: string) => Response | undefined>): typeof fetch {
  const fallback = globalThis.fetch;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const answer = Object.entries(answers).find(([prefix]) => url.startsWith(prefix))?.[1](url);
    return answer ?? fallback(input, init);
  }) as typeof fetch;
}

const QUOTA_ERROR = "You have exceeded your free ZeroGPU quota (216s requested vs. 190s left). Try again in 19:31:11. Subscribe to Hugging Face PRO to get 40 min of ZeroGPU quota a day - https://huggingface.co/subscribe/pro?from=ZeroGPU";
const stream = (text: string) => new Response(text, { headers: { "Content-Type": "text/event-stream" } });

test("a Space is named by owner/name or its page on huggingface.co", () => {
  assert.equal(spaceId("ammonsfarm/transcript-speakers"), SPACE_ID);
  assert.equal(spaceId(" https://huggingface.co/spaces/ammonsfarm/transcript-speakers/ "), SPACE_ID);
  assert.equal(spaceId("huggingface.co/spaces/ammonsfarm/transcript-speakers/tree/main"), SPACE_ID);
  assert.equal(spaceId("https://hf.co/spaces/ammonsfarm/transcript-speakers"), SPACE_ID);
  assert.equal(spaceId("https://ammonsfarm-transcript-speakers.hf.space"), null, "the app's own address doesn't say the owner");
  assert.equal(spaceId("transcript-speakers"), null);
  assert.equal(spaceId("a/b/c"), null);
});

test("each of the Space's sentences becomes a timed segment", () => {
  assert.deepEqual(sentencesToSegments(spaceDocument("x.mp3").sentences), TRANSCRIPT_SEGMENTS);
  assert.deepEqual(sentencesToSegments([{ text: " Hi. ", start: 2, end: 2 }, { text: "", start: 3, end: 4 }, { text: "No times." }, null]), [{ text: "Hi.", start: 2, end: 2 }]);
});

test("an admin's Hugging Face Space is checked without transcribing, and its token gets its own slot", async () => {
  const app = createApp();
  const cookie = await completeSetup(app);
  const providers = fakeProviders();
  const spaceCalls = () => providers.calls.filter((call) => call.url.startsWith(SPACE_HOST) || call.url.startsWith("https://huggingface.co/"));
  try {
    const form = await (await app.request("/admin/transcription", { cookie })).text();
    assert.match(form, /<input type="radio" name="provider" value="huggingface"><span><strong>Your Hugging Face Space<\/strong>/);
    assert.match(form, /<option value="English" selected>English<\/option>/);

    const invalid = await app.request("/admin/transcription", { form: { provider: "huggingface", space: "transcript-speakers", language: "Klingon", apiKey: "" }, cookie });
    assert.equal(invalid.status, 400);
    const page = await invalid.text();
    assert.match(page, /Enter the Space as owner\/space-name/);
    assert.match(page, /Choose a language from the list\./);
    assert.match(page, /Enter a Hugging Face access token/);
    assert.match(page, /value="huggingface" checked/, "the choice is kept");
    assert.equal(spaceCalls().length, 0);

    const saved = await app.request("/admin/transcription", { form: PROVIDERS.huggingface, cookie });
    assert.equal(saved.headers.get("Location"), "/admin?saved=1");
    assert.deepEqual(spaceCalls().map((call) => [call.method, call.url, call.authorization]), [
      ["GET", HUB_URL, "Bearer hf_space_token_1357"],
      ["GET", `${SPACE_HOST}/gradio_api/info`, "Bearer hf_space_token_1357"],
    ], "it reads the Space and its API, and transcribes nothing");
    const setting = await getSetting<TranscriptionSettings>(app.env.DB, "transcription");
    assert.deepEqual([setting?.provider, setting?.model, setting?.baseUrl, setting?.language], ["huggingface", SPACE_ID, SPACE_HOST, "English"]);
    assert.equal(await getKey(app.env.DB, SECRET, "transcription:huggingface"), "hf_space_token_1357");
    assert.equal(await getKey(app.env.DB, SECRET, "transcription"), "mistral-key-5678", "Mistral's key stays for switching back");
    assert.match(await (await app.request("/admin", { cookie })).text(), /<dd>Hugging Face Space ammonsfarm\/transcript-speakers · key ending 1357<\/dd>/);

    const reopened = await (await app.request("/admin/transcription", { cookie })).text();
    assert.match(reopened, /value="huggingface" checked/);
    assert.match(reopened, /name="space" type="text" value="ammonsfarm\/transcript-speakers"/);
    assert.match(reopened, /A token ending in 1357 is saved for Hugging Face\./);

    // Left blank, the saved token is used, and only Hugging Face's.
    await app.request("/admin/transcription", { form: { ...PROVIDERS.huggingface, language: "Auto-detect", apiKey: "" }, cookie });
    assert.equal(spaceCalls().at(-1)!.authorization, "Bearer hf_space_token_1357");
    assert.equal((await getSetting<TranscriptionSettings>(app.env.DB, "transcription"))?.language, "Auto-detect");
  } finally {
    providers.restore();
  }

  const missing = fakeProviders({ [HUB_URL]: 404 });
  try {
    const refused = await app.request("/admin/transcription", { form: PROVIDERS.huggingface, cookie });
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), /Hugging Face has no Space ammonsfarm\/transcript-speakers that this token can read \(HTTP 404\)/);
  } finally {
    missing.restore();
  }
});

test("a sleeping Space is accepted without waking it, and a paused one is refused", async () => {
  const providers = fakeProviders();
  try {
    const hub = (stage: string) => overriding({ [HUB_URL]: () => Response.json({ id: SPACE_ID, host: SPACE_HOST, sdk: "gradio", runtime: { stage } }) });
    assert.equal(await checkSpace(SPACE_ID, "hf_x", hub("SLEEPING")), SPACE_HOST);
    assert.equal(providers.calls.filter((call) => call.url.startsWith(SPACE_HOST)).length, 0);
    await assert.rejects(checkSpace(SPACE_ID, "hf_x", hub("PAUSED")), /is paused\. Restart it/);
    await assert.rejects(checkSpace(SPACE_ID, "hf_x", hub("RUNTIME_ERROR")), /can't run \(RUNTIME_ERROR\)/);
    const elsewhere = overriding({ [HUB_URL]: () => Response.json({ id: SPACE_ID, host: "https://evil.example.org", sdk: "gradio" }) });
    await assert.rejects(checkSpace(SPACE_ID, "hf_x", elsewhere), /didn't give an address/, "the token only goes to an hf.space address");
  } finally {
    providers.restore();
  }
});

test("an episode goes to the Space whole, streamed from R2, and its sentences become the draft", async () => {
  const app = createApp();
  const providers = fakeProviders();
  try {
    const cookie = await completeSetup(app, { count: 1 });
    await app.request("/admin/transcription", { form: PROVIDERS.huggingface, cookie });
    const { results: [episode] } = await app.env.DB.prepare("SELECT id FROM episodes").all<{ id: string }>();
    const before = providers.calls.length;
    await runEpisode(app.env, inlineStep, episode!.id);
    const row = await app.env.DB.prepare("SELECT status, error FROM episodes WHERE id = ?").bind(episode!.id).first<{ status: string; error: string | null }>();
    assert.deepEqual({ ...row }, { status: "done", error: null });

    const calls = providers.calls.slice(before).filter((call) => call.url.startsWith(SPACE_HOST));
    assert.deepEqual(calls.map((call) => `${call.method} ${call.url.slice(SPACE_HOST.length)}`), [
      "GET /gradio_api/info",
      "POST /gradio_api/upload",
      "POST /gradio_api/call/transcribe",
      "GET /gradio_api/call/transcribe/event-1",
      "GET /gradio_api/file=/tmp/gradio/out/sermon.json",
    ]);
    assert.ok(calls.every((call) => call.authorization === "Bearer hf_space_token_1357"));
    const upload = calls[1]!.body as ServerUpload;
    assert.deepEqual([upload.file.name, upload.file.type], [`${episode!.id}.mp3`, "audio/mpeg"]);
    assert.deepEqual(upload.file.bytes, AUDIO_BYTES, "the R2 copy, as stored");
    assert.ok(upload.streamed, "streamed rather than held in memory");
    assert.deepEqual(calls[2]!.body, { data: [{ path: `/tmp/gradio/in/${episode!.id}.mp3`, orig_name: `${episode!.id}.mp3`, meta: { _type: "gradio.FileData" } }, null, "English", 1, ""] }, "1 speaker, so the Space skips finding speakers");
    assert.equal(providers.calls.filter((call) => call.url.includes("mistral.ai/v1/audio")).length, 0, "Mistral isn't used");

    const draft = await app.env.DB.prepare("SELECT segments_json, model FROM transcripts_draft WHERE episode_id = ?").bind(episode!.id).first<{ segments_json: string; model: string }>();
    assert.equal(draft?.model, "openai/whisper-large-v3-turbo");
    assert.deepEqual(JSON.parse(draft!.segments_json), TRANSCRIPT_SEGMENTS);
    const transcript = await app.env.DB.prepare("SELECT text FROM transcripts WHERE episode_id = ?").bind(episode!.id).first<{ text: string }>();
    assert.equal(transcript?.text, "Welcome, church. Today we read Ephesians 2:8.", "cleaned up like the others");
  } finally {
    providers.restore();
  }
});

test("a sleeping Space is woken and waited for before the upload", async () => {
  const providers = fakeProviders();
  try {
    let infos = 0;
    let waking = 0;
    const fetcher = overriding({
      [`${SPACE_HOST}/gradio_api/info`]: () => (++infos < 3 ? new Response("<html>starting</html>", { status: 503 }) : undefined),
      [HUB_URL]: () => Response.json({ id: SPACE_ID, host: SPACE_HOST, sdk: "gradio", runtime: { stage: "APP_STARTING" } }),
    });
    const result = await spaceTranscribe(SPACE, audio(), { fetcher, pollMs: 1, onWaking: async () => { waking++; } });
    assert.equal(infos, 3);
    assert.equal(waking, 1, "the dashboard is told once");
    assert.deepEqual(result, { segments: TRANSCRIPT_SEGMENTS, model: "openai/whisper-large-v3-turbo" });

    const never = overriding({ [`${SPACE_HOST}/gradio_api/info`]: () => new Response("", { status: 503 }), [HUB_URL]: () => Response.json({ host: SPACE_HOST, runtime: { stage: "APP_STARTING" } }) });
    await assert.rejects(spaceTranscribe(SPACE, audio(), { fetcher: never, pollMs: 1, wakeMs: 5 }), /didn't wake up within 0 minutes \(it's APP_STARTING\)/);
  } finally {
    providers.restore();
  }
});

test("the Space's errors say what happened, and ones about the recording aren't retried", async () => {
  const providers = fakeProviders();
  try {
    const failing = (data: string) => overriding({ [`${SPACE_HOST}/gradio_api/call/transcribe/`]: () => stream(`event: heartbeat\ndata: null\n\nevent: error\ndata: ${data}\n\n`) });
    const noSpeech = await spaceTranscribe(SPACE, audio(), { fetcher: failing(JSON.stringify({ error: "No speech was found in that recording.", title: "Error" })) }).catch((error: unknown) => error);
    assert.ok(noSpeech instanceof SpaceError);
    assert.equal(noSpeech.message, "The Hugging Face Space couldn't transcribe this: \"No speech was found in that recording.\"");
    assert.ok(noSpeech.permanent);

    const quota = await spaceTranscribe(SPACE, audio(), { fetcher: failing(JSON.stringify({ error: "You have exceeded your GPU quota (60s requested vs. 12s left)." })) }).catch((error: unknown) => error);
    assert.ok(quota instanceof SpaceError);
    assert.match(quota.message, /exceeded your GPU quota.*daily ZeroGPU quota may be used up; retry once it resets\./);
    assert.equal(quota.permanent, false);
    assert.equal(quota.retryAfterMs, null, "no time given, so it's retried like any other error");

    const timed = await spaceTranscribe(SPACE, audio(), { fetcher: failing(JSON.stringify({ error: QUOTA_ERROR })) }).catch((error: unknown) => error);
    assert.ok(timed instanceof SpaceError);
    assert.match(timed.message, /Try again in 19:31:11\..*" Your account's ZeroGPU quota is used up for now, so this episode waits until it's back and tries again\.$/);
    assert.equal(timed.retryAfterMs, ((19 * 60 + 31) * 60 + 11) * 1000);

    await assert.rejects(spaceTranscribe(SPACE, audio(), { fetcher: failing("null") }), /hit an error without saying what/);
    const cut = overriding({ [`${SPACE_HOST}/gradio_api/call/transcribe/`]: () => stream("event: heartbeat\ndata: null\n\n") });
    await assert.rejects(spaceTranscribe(SPACE, audio(), { fetcher: cut }), /stream ended before the transcription finished/);
    const full = overriding({ [`${SPACE_HOST}/gradio_api/call/transcribe`]: (url) => (url.endsWith("/transcribe") ? new Response("queue full", { status: 503 }) : undefined) });
    await assert.rejects(spaceTranscribe(SPACE, audio(), { fetcher: full }), /wouldn't start the transcription \(HTTP 503\): its queue is full/);
  } finally {
    providers.restore();
  }
});

test("ZeroGPU's quota error says how long to wait", () => {
  assert.equal(quotaWait(QUOTA_ERROR), ((19 * 60 + 31) * 60 + 11) * 1000);
  assert.equal(quotaWait("You have exceeded your GPU quota. Try again in 5:07."), (5 * 60 + 7) * 1000);
  assert.equal(quotaWait("You have exceeded your GPU quota (60s requested vs. 12s left)."), null);
  assert.equal(quotaWait("Something else broke. Try again in 0:01:00."), null);
});

test("an episode waits out a used-up ZeroGPU quota, checking in every hour, then transcribes", async () => {
  const app = createApp();
  const providers = fakeProviders();
  const fetch = globalThis.fetch;
  const now = Date.now;
  try {
    const cookie = await completeSetup(app, { count: 1 });
    await app.request("/admin/transcription", { form: PROVIDERS.huggingface, cookie });
    let tries = 0;
    globalThis.fetch = overriding({ [`${SPACE_HOST}/gradio_api/call/transcribe/`]: () => (++tries === 1 ? stream(`event: error\ndata: ${JSON.stringify({ error: QUOTA_ERROR })}\n\n`) : undefined) });
    const { results: [episode] } = await app.env.DB.prepare("SELECT id FROM episodes").all<{ id: string }>();
    let skew = 0;
    const start = now();
    Date.now = () => start + skew;
    const sleeps: number[] = [];
    const details: string[] = [];
    const steps: string[] = [];
    await runEpisode(app.env, {
      do: async (name, _config, callback) => {
        steps.push(name);
        const value = await callback();
        const row = await app.env.DB.prepare("SELECT detail FROM episodes WHERE id = ?").bind(episode!.id).first<{ detail: string | null }>();
        if (row?.detail?.startsWith("Waiting")) details.push(row.detail);
        return value;
      },
      sleep: async (_name, ms) => { sleeps.push(ms); skew += ms; },
    }, episode!.id);

    assert.equal(tries, 2, "tried once, waited, then tried again");
    assert.ok(steps.includes("transcribe with Hugging Face") && steps.includes("transcribe with Hugging Face, try 2"));
    const wait = ((19 * 60 + 31) * 60 + 11) * 1000 + 2 * 60_000;
    assert.equal(sleeps.reduce((a, b) => a + b, 0), wait, "the time ZeroGPU gave, plus a little");
    assert.ok(sleeps.every((ms) => ms <= 60 * 60_000), "never quiet for more than an hour");
    assert.equal(sleeps.length, 20);
    assert.equal(details[0], "Waiting for your Hugging Face ZeroGPU quota; trying again in about 20 hours");
    assert.equal(details.at(-1), "Waiting for your Hugging Face ZeroGPU quota; trying again in about 34 minutes");
    const row = await app.env.DB.prepare("SELECT status, error FROM episodes WHERE id = ?").bind(episode!.id).first<{ status: string; error: string | null }>();
    assert.deepEqual({ ...row }, { status: "done", error: null });
  } finally {
    Date.now = now;
    globalThis.fetch = fetch;
    providers.restore();
  }
});

test("an episode gives up after waiting out the quota three times", async () => {
  const app = createApp();
  const providers = fakeProviders();
  const fetch = globalThis.fetch;
  try {
    const cookie = await completeSetup(app, { count: 1 });
    await app.request("/admin/transcription", { form: PROVIDERS.huggingface, cookie });
    globalThis.fetch = overriding({ [`${SPACE_HOST}/gradio_api/call/transcribe/`]: () => stream(`event: error\ndata: ${JSON.stringify({ error: "You have exceeded your free ZeroGPU quota (60s requested vs. 10s left). Try again in 0:00:00." })}\n\n`) });
    const { results: [episode] } = await app.env.DB.prepare("SELECT id FROM episodes").all<{ id: string }>();
    const now = Date.now;
    let skew = 0;
    const start = now();
    Date.now = () => start + skew;
    try {
      await runEpisode(app.env, { ...inlineStep, sleep: async (_name, ms) => { skew += ms; } }, episode!.id);
    } finally {
      Date.now = now;
    }
    const row = await app.env.DB.prepare("SELECT status, error FROM episodes WHERE id = ?").bind(episode!.id).first<{ status: string; error: string }>();
    assert.equal(row?.status, "failed");
    assert.match(row!.error, /ZeroGPU quota was still used up after 3 waits/);
  } finally {
    globalThis.fetch = fetch;
    providers.restore();
  }
});

test("a Space that can't read the recording fails the episode without retrying", async () => {
  const app = createApp();
  const providers = fakeProviders();
  const fetch = globalThis.fetch;
  try {
    const cookie = await completeSetup(app, { count: 1 });
    await app.request("/admin/transcription", { form: PROVIDERS.huggingface, cookie });
    globalThis.fetch = overriding({ [`${SPACE_HOST}/gradio_api/call/transcribe/`]: () => stream(`event: error\ndata: ${JSON.stringify({ error: "That recording is empty or too short." })}\n\n`) });
    const { results: [episode] } = await app.env.DB.prepare("SELECT id FROM episodes").all<{ id: string }>();
    const thrown: unknown[] = [];
    await runEpisode(app.env, { ...inlineStep, do: async (_name, _config, callback) => callback().catch((error: unknown) => { thrown.push(error); throw error; }) }, episode!.id);
    assert.equal((thrown[0] as Error).name, "NonRetryableError");
    const row = await app.env.DB.prepare("SELECT status, error FROM episodes WHERE id = ?").bind(episode!.id).first<{ status: string; error: string }>();
    assert.deepEqual({ ...row }, { status: "failed", error: "The Hugging Face Space couldn't transcribe this: \"That recording is empty or too short.\"" });
  } finally {
    globalThis.fetch = fetch;
    providers.restore();
  }
});
