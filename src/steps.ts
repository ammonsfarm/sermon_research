import { type Context, redirect, requireAdmin, chrome } from "./context.ts";
import { FeedError, fetchFeed, type Feed } from "./feed.ts";
import { field, html, page, type Html } from "./html.ts";
import { checkSpace, isSpaceLanguage, SPACE_LANGUAGES, spaceId } from "./huggingface.ts";
import { getKey, keyInfo, putKey, type KeySlot } from "./keys.ts";
import { BUILTIN_PROVIDERS, checkTarget, describeModel, fitEffort, getProvider, getDefaults, KIND_NOTES, listProviders, type LlmProvider, saveDefaults, saveModel } from "./llm.ts";
import {
  checkEmbeddings,
  checkTranscription,
  checkTranscriptionServer,
  EMBEDDING_MODEL,
  isHttpsUrl,
  isTranscriptionProvider,
  MISTRAL_TRANSCRIPTION_MODEL,
  MUSE_TRANSCRIPTION_MODEL,
  ProviderError,
  sendEmail,
  serverBaseUrl,
  TRANSCRIPTION_MODELS,
  TRANSCRIPTION_PROVIDERS,
  type TranscriptionProvider,
} from "./providers.ts";
import {
  type CheckedSettings,
  type EmailSettings,
  getSetting,
  getSetupStep,
  nextStep,
  type PodcastSettings,
  putSetting,
  SETUP_STEPS,
  type SetupStep,
  type TranscriptionSettings,
} from "./settings.ts";

export type ProviderStep = "podcast" | "llm" | "embeddings" | "transcription" | "email";

export function isProviderStep(value: string): value is ProviderStep {
  return value === "podcast" || value === "llm" || value === "embeddings" || value === "transcription" || value === "email";
}

const TITLES: Record<ProviderStep, string> = {
  podcast: "Podcast feed",
  llm: "Answers AI",
  embeddings: "Search embeddings",
  transcription: "Transcription",
  email: "Email",
};

type Errors = Record<string, string>;
type Values = Record<string, string>;

interface StepState {
  readonly context: Context;
  readonly step: ProviderStep;
  readonly wizard: boolean;
  readonly keys: Awaited<ReturnType<typeof keyInfo>>;
}

function stepHeader(state: StepState): Html {
  const index = SETUP_STEPS.indexOf(state.step) + 1;
  return state.wizard ? html`<p class="steps">Setup · step ${index + 1} of ${SETUP_STEPS.length}</p>` : html``;
}

function action(state: StepState): string {
  return `${state.wizard ? "/setup" : "/admin"}/${state.step}`;
}

function keyHint(state: StepState, slot: KeySlot, base: string): string {
  const stored = state.keys[slot];
  return stored ? `${base} A key ending in ${stored.last4} is saved; leave this blank to keep it.` : base;
}

function render(state: StepState, body: Html, status = 200): Response {
  return page(TITLES[state.step], html`${stepHeader(state)}${body}`, { status, ...chrome(state.context) });
}

function podcastForm(state: StepState, errors: Errors = {}, values: Values = {}): Html {
  return html`<h1>Your podcast feed</h1>
<p class="lead">Paste the RSS address of your sermon podcast. You'll find it in your podcast host's settings, often labelled "RSS feed".</p>
${errors.form ? html`<p class="alert">${errors.form}</p>` : ""}
<form method="post" action="${action(state)}">
<input type="hidden" name="intent" value="check">
${field({ name: "feedUrl", label: "RSS feed address", type: "url", value: values.feedUrl ?? "", error: errors.feedUrl, required: true })}
<button type="submit">Check feed</button>
</form>`;
}

function podcastPreview(state: StepState, feedUrl: string, feed: Feed): Html {
  const newest = newestEpisode(feed);
  return html`<h1>Is this your podcast?</h1>
<dl>
<dt>Podcast</dt><dd>${feed.title}</dd>
<dt>Episodes</dt><dd>${feed.episodes.length}</dd>
<dt>Newest</dt><dd>${newest ? `${newest.title}${newest.publishedAt ? ` (${newest.publishedAt.slice(0, 10)})` : ""}` : "None yet"}</dd>
</dl>
<div class="row">
<form class="inline" method="post" action="${action(state)}">
<input type="hidden" name="intent" value="save">
<input type="hidden" name="feedUrl" value="${feedUrl}">
<button type="submit">Yes, use this feed</button>
</form>
<a href="${action(state)}">Use a different feed</a>
</div>`;
}

function llmForm(state: StepState, providers: readonly LlmProvider[], errors: Errors = {}, values: Values = {}): Html {
  const choices = [...BUILTIN_PROVIDERS.map((builtin) => ({ id: builtin.id, name: builtin.name })), { id: "custom", name: "Other OpenAI-compatible service" }];
  const selected = values.provider ?? "openai";
  const saved = providers.find((provider) => provider.id === selected)?.keyLast4;
  return html`<h1>Answers AI</h1>
<p class="lead">This AI writes episode summaries and answers research questions. Start with one provider and model here; you can connect more providers, pull their model lists and choose a model for each job later in Admin → Answers AI.</p>
${errors.form ? html`<p class="alert">${errors.form}</p>` : ""}
<form method="post" action="${action(state)}">
<fieldset class="choices"><legend>Provider</legend>
${choices.map((choice) => html`<label class="choice"><input type="radio" name="provider" value="${choice.id}"${choice.id === selected ? html` checked` : ""}><span><strong>${choice.name}</strong>${choice.id === "custom" ? "" : html`<br><span class="hint">${KIND_NOTES[BUILTIN_PROVIDERS.find((builtin) => builtin.id === choice.id)!.kind]}</span>`}</span></label>`)}
${errors.provider ? html`<p class="error">${errors.provider}</p>` : ""}
</fieldset>
${field({ name: "baseUrl", label: "API base address (only for Other)", type: "url", value: values.baseUrl ?? "", error: errors.baseUrl, hint: "The service's OpenAI-compatible address, such as https://api.mistral.ai/v1." })}
${field({ name: "model", label: "Model", value: values.model ?? "", error: errors.model, hint: "For example gpt-5-mini, gemini-2.5-flash or claude-sonnet-4-6.", required: true })}
${field({ name: "apiKey", label: "API key", type: "password", error: errors.apiKey, hint: saved ? `Stored encrypted. A key ending in ${saved} is saved for the chosen provider; leave this blank to keep it.` : "Stored encrypted.", autocomplete: "new-password" })}
<button type="submit">Test and save</button>
</form>`;
}

function embeddingsForm(state: StepState, errors: Errors = {}, reuse = false): Html {
  return html`<h1>Search embeddings</h1>
<p class="lead">Search uses OpenAI's ${EMBEDDING_MODEL} model to find passages by meaning. This needs an OpenAI API key.</p>
${errors.form ? html`<p class="alert">${errors.form}</p>` : ""}
<form method="post" action="${action(state)}">
${field({ name: "apiKey", label: "OpenAI API key", type: "password", error: errors.apiKey, hint: keyHint(state, "embeddings", reuse ? "Leave blank to reuse the key from the Answers AI step." : "Stored encrypted."), autocomplete: "new-password" })}
<button type="submit">Test and save</button>
</form>`;
}

const TRANSCRIPTION_CHOICES: Record<TranscriptionProvider, { name: string; hint: string }> = {
  mistral: { name: "Mistral", hint: `${MISTRAL_TRANSCRIPTION_MODEL}. Takes full-length recordings in any common format. Create a key at console.mistral.ai.` },
  muse: { name: "Muse", hint: `Meta's ${MUSE_TRANSCRIPTION_MODEL}. Muse only accepts WAV, so this site converts your feed's MP3s to WAV and sends them a few minutes at a time. Feeds in other formats need Mistral. Create a key at dev.meta.ai.` },
  server: { name: "Your own server", hint: "Any server with an OpenAI-compatible /audio/transcriptions API, such as whisper.cpp's server, faster-whisper (speaches), LocalAI or vLLM. MP3s are sent a few minutes at a time as WAV, so a Cloudflare Tunnel's 100-second limit isn't a problem; other formats go whole. The server must be reachable from the internet over https." },
  huggingface: { name: "Your Hugging Face Space", hint: "A Gradio Space with a /transcribe API, like a Whisper and speaker-labels Space on ZeroGPU. Each sermon goes whole (up to 3 hours, any common format) and comes back with a timing for every sentence. It runs on your Hugging Face account's daily ZeroGPU quota, and a sleeping Space takes a few minutes to wake." },
};

function transcriptionForm(state: StepState, errors: Errors = {}, provider: string = "mistral", values: Values = {}): Html {
  const serverKey = state.keys["transcription:server"];
  const serviceKey = state.keys.transcription;
  const spaceKey = state.keys["transcription:huggingface"];
  const hint = `Stored encrypted. Mistral and Muse each need their own key; your own server may need none; a Hugging Face Space needs an access token (hf_…, from huggingface.co/settings/tokens) that can read it.${serviceKey ? ` A key ending in ${serviceKey.last4} is saved for Mistral or Muse.` : ""}${serverKey ? ` A key ending in ${serverKey.last4} is saved for your server.` : ""}${spaceKey ? ` A token ending in ${spaceKey.last4} is saved for Hugging Face.` : ""}${serviceKey || serverKey || spaceKey ? " Leave this blank to keep the saved key." : ""}`;
  const language = isSpaceLanguage(values.language) ? values.language : "English";
  return html`<h1>Transcription</h1>
<p class="lead">Choose the service that turns sermon audio into text, then paste its API key.</p>
${errors.form ? html`<p class="alert">${errors.form}</p>` : ""}
<form method="post" action="${action(state)}">
<fieldset class="choices"><legend>Transcription service</legend>
${TRANSCRIPTION_PROVIDERS.map((value) => html`<label class="choice"><input type="radio" name="provider" value="${value}"${value === provider ? html` checked` : ""}><span><strong>${TRANSCRIPTION_CHOICES[value].name}</strong><br><span class="hint">${TRANSCRIPTION_CHOICES[value].hint}</span></span></label>`)}
${errors.provider ? html`<p class="error">${errors.provider}</p>` : ""}
</fieldset>
<fieldset><legend>Your own server only</legend>
${field({ name: "baseUrl", label: "API address", type: "url", value: values.baseUrl ?? "", error: errors.baseUrl, hint: "The part before /audio/transcriptions, for example https://whisper.example.org/v1." })}
${field({ name: "model", label: "Model", value: values.model ?? "", error: errors.model, hint: "The model name your server expects, for example whisper-1 or Systran/faster-whisper-large-v3." })}
${serverKey ? html`<label class="check"><input type="checkbox" name="noKey" value="1"> Remove the saved server key: my server needs none</label>` : ""}
</fieldset>
<fieldset><legend>Hugging Face Space only</legend>
${field({ name: "space", label: "Space", value: values.space ?? "", error: errors.space, hint: "Its name, owner/space-name, or its page on huggingface.co, for example ammonsfarm/transcript-speakers." })}
<div class="field"><label for="f-language">Language of the sermons</label>
<p class="hint">Auto-detect lets Whisper guess from the first 30 seconds, which music or silence can mislead.</p>
<select id="f-language" name="language">${SPACE_LANGUAGES.map((each) => html`<option value="${each}"${each === language ? html` selected` : ""}>${each}</option>`)}</select>
${errors.language ? html`<p class="error">${errors.language}</p>` : ""}</div>
</fieldset>
${field({ name: "apiKey", label: "API key", type: "password", error: errors.apiKey, hint, autocomplete: "new-password" })}
<button type="submit">Test and save</button>
</form>`;
}

function emailForm(state: StepState, errors: Errors = {}, values: Values = {}): Html {
  return html`<h1>Email (optional)</h1>
<p class="lead">With email set up, people can sign in with a link instead of a password. This uses Resend (resend.com); the sender address must be on a domain you've verified there.</p>
${errors.form ? html`<p class="alert">${errors.form}</p>` : ""}
<form method="post" action="${action(state)}">
<input type="hidden" name="intent" value="save">
${field({ name: "from", label: "Send from", value: values.from ?? "", error: errors.from, hint: "For example: Grace Church <sermons@gracechurch.org>" })}
${field({ name: "apiKey", label: "Resend API key", type: "password", error: errors.apiKey, hint: keyHint(state, "email", "Stored encrypted."), autocomplete: "new-password" })}
<div class="row"><button type="submit">Send a test email and save</button></div>
</form>
${state.wizard ? html`<form method="post" action="${action(state)}"><input type="hidden" name="intent" value="skip"><p><button class="quiet" type="submit">Skip for now</button></p></form>` : ""}`;
}

/** GET /setup/<step> and /admin/<step>. */
export async function stepForm(context: Context, step: ProviderStep, wizard: boolean): Promise<Response> {
  const denied = requireAdmin(context);
  if (denied) return denied;
  const current = await getSetupStep(context.db);
  if (wizard && current === "complete") return redirect(`/admin/${step}`);
  if (wizard && SETUP_STEPS.indexOf(step) > SETUP_STEPS.indexOf(current)) return redirect(`/setup/${current}`);
  if (!wizard && current !== "complete") return redirect(`/setup/${current}`);
  const state: StepState = { context, step, wizard, keys: await keyInfo(context.db) };
  const db = context.db;
  switch (step) {
    case "podcast": return render(state, podcastForm(state, {}, { feedUrl: (await getSetting<PodcastSettings>(db, "podcast"))?.feedUrl ?? "" }));
    case "llm": {
      const [providers, defaults] = await Promise.all([listProviders(db), getDefaults(db)]);
      return render(state, llmForm(state, providers, {}, defaults.chat ? { provider: defaults.chat.provider, model: defaults.chat.model } : {}));
    }
    case "embeddings": return render(state, embeddingsForm(state, {}, await canReuseLlmKey(db, context.env.APP_SECRET ?? "")));
    case "transcription": {
      const saved = await getSetting<TranscriptionSettings>(db, "transcription");
      const values = saved?.provider === "server" ? { baseUrl: saved.baseUrl ?? "", model: saved.model }
        : saved?.provider === "huggingface" ? { space: saved.model, language: saved.language ?? "English" } : {};
      return render(state, transcriptionForm(state, {}, saved?.provider ?? "mistral", values));
    }
    case "email": {
      const email = await getSetting<EmailSettings>(db, "email");
      return render(state, emailForm(state, {}, email && "from" in email ? { from: email.from } : {}));
    }
  }
}

/** POST /setup/<step> and /admin/<step>. */
export async function stepSubmit(context: Context, step: ProviderStep, wizard: boolean): Promise<Response> {
  const denied = requireAdmin(context);
  if (denied) return denied;
  const current = await getSetupStep(context.db);
  if (wizard ? current === "complete" || SETUP_STEPS.indexOf(step) > SETUP_STEPS.indexOf(current) : current !== "complete") {
    return redirect(current === "complete" ? "/admin" : `/setup/${current}`);
  }
  const secret = context.env.APP_SECRET ?? "";
  const state: StepState = { context, step, wizard, keys: await keyInfo(context.db) };
  const form = await context.request.formData();
  const text = (name: string, max = 2048) => String(form.get(name) ?? "").trim().slice(0, max);
  const { db } = context;

  const done = async (): Promise<Response> => {
    if (!wizard) return redirect("/admin?saved=1");
    const next: SetupStep = nextStep(step);
    // Only move forward; revisiting an earlier step must not rewind progress.
    if (SETUP_STEPS.indexOf(next) > SETUP_STEPS.indexOf(current)) await putSetting(db, "setup_step", next);
    const resume = SETUP_STEPS.indexOf(next) > SETUP_STEPS.indexOf(current) ? next : current;
    return redirect(resume === "complete" ? "/admin" : `/setup/${resume}`);
  };

  const keyOrStored = async (slot: KeySlot): Promise<string | null> => text("apiKey", 500) || await getKey(db, secret, slot);

  try {
    switch (step) {
      case "podcast": {
        const feedUrl = text("feedUrl");
        let feed: Feed;
        try {
          feed = await fetchFeed(feedUrl);
        } catch (error) {
          if (error instanceof FeedError) return render(state, podcastForm(state, { feedUrl: error.message }, { feedUrl }), 400);
          throw error;
        }
        if (text("intent") !== "save") return render(state, podcastPreview(state, feedUrl, feed));
        const newest = newestEpisode(feed);
        await putSetting(db, "podcast", {
          feedUrl, title: feed.title, episodeCount: feed.episodes.length,
          newestTitle: newest?.title ?? null, newestAt: newest?.publishedAt ?? null, checkedAt: new Date().toISOString(),
        } satisfies PodcastSettings);
        return done();
      }
      case "llm": {
        const providers = await listProviders(db);
        const values = { provider: text("provider", 60) || "openai", baseUrl: text("baseUrl").replace(/\/+$/u, ""), model: text("model", 200) };
        const errors: Errors = {};
        const fail = (extra: Errors = errors) => render(state, llmForm(state, providers, extra, values), 400);
        let provider = providers.find((each) => each.id === values.provider) ?? null;
        if (values.provider === "custom") {
          if (!isHttpsUrl(values.baseUrl)) errors.baseUrl = "Use an https:// address.";
        } else if (!provider) {
          errors.provider = "Choose a provider from the list.";
        }
        if (!values.model) errors.model = "Enter a model name.";
        const apiKey = text("apiKey", 500) || (provider ? await getKey(db, secret, provider.keySlot) : null);
        if (!apiKey) errors.apiKey = "Enter an API key.";
        if (Object.keys(errors).length > 0 || !apiKey) return fail();
        if (values.provider === "custom") {
          await db.prepare(
            `INSERT INTO llm_providers (id, kind, name, base_url, key_slot, position, created_at) VALUES ('custom', 'custom', 'Custom provider', ?, 'llm:custom', 10, ?)
             ON CONFLICT(id) DO UPDATE SET base_url = excluded.base_url`,
          ).bind(values.baseUrl, new Date().toISOString()).run();
          provider = await getProvider(db, "custom");
        }
        if (!provider) return fail({ provider: "Choose a provider from the list." });
        try {
          await checkTarget({ kind: provider.kind, providerName: provider.name, baseUrl: provider.baseUrl.replace(/\/+$/u, ""), apiKey, model: values.model, effort: null });
        } catch (error) {
          if (error instanceof ProviderError) return fail({ form: error.message });
          throw error;
        }
        const details = await describeModel(provider, apiKey, values.model);
        const model = { providerId: provider.id, modelId: values.model, label: details.label, efforts: details.efforts, defaultEffort: details.defaultEffort, contextWindow: details.contextWindow, enabled: true };
        await putKey(db, secret, provider.keySlot, apiKey);
        await saveModel(db, model);
        // The first model does every job until an admin picks others.
        const choice = { provider: provider.id, model: model.modelId, effort: fitEffort(model, "low") };
        await saveDefaults(db, { summary: choice, chat: choice, document: choice });
        return done();
      }
      case "embeddings": {
        const reuse = await canReuseLlmKey(db, secret);
        const apiKey = text("apiKey", 500) || await getKey(db, secret, "embeddings") || (reuse ? await openaiKey(db, secret) : null);
        if (!apiKey) return render(state, embeddingsForm(state, { apiKey: "Enter an OpenAI API key." }, reuse), 400);
        try {
          await checkEmbeddings(apiKey);
        } catch (error) {
          if (error instanceof ProviderError) return render(state, embeddingsForm(state, { form: error.message }, reuse), 400);
          throw error;
        }
        await putKey(db, secret, "embeddings", apiKey);
        await putSetting(db, "embeddings", { model: EMBEDDING_MODEL, checkedAt: new Date().toISOString() } satisfies CheckedSettings);
        return done();
      }
      case "transcription": {
        const provider = text("provider", 20) || "mistral";
        if (!isTranscriptionProvider(provider)) return render(state, transcriptionForm(state, { provider: "Choose Mistral, Muse, your own server or your Hugging Face Space." }), 400);
        if (provider === "huggingface") {
          const values = { space: text("space", 300), language: text("language", 40) };
          const id = spaceId(values.space);
          const errors: Errors = {};
          if (!id) errors.space = "Enter the Space as owner/space-name, or paste its huggingface.co page.";
          if (!isSpaceLanguage(values.language)) errors.language = "Choose a language from the list.";
          // Only Hugging Face's own slot: the other services' keys must never go to it.
          const token = text("apiKey", 500) || await getKey(db, secret, "transcription:huggingface");
          if (!token) errors.apiKey = "Enter a Hugging Face access token that can read the Space.";
          if (!id || !token || !isSpaceLanguage(values.language) || Object.keys(errors).length > 0) return render(state, transcriptionForm(state, errors, provider, values), 400);
          let host: string;
          try {
            host = await checkSpace(id, token);
          } catch (error) {
            if (error instanceof ProviderError) return render(state, transcriptionForm(state, { form: error.message }, provider, values), 400);
            throw error;
          }
          await putKey(db, secret, "transcription:huggingface", token);
          await putSetting(db, "transcription", { provider, model: id, baseUrl: host, language: values.language, checkedAt: new Date().toISOString() } satisfies TranscriptionSettings);
          return done();
        }
        if (provider === "server") {
          const values = { baseUrl: text("baseUrl"), model: text("model", 200) };
          const errors: Errors = {};
          const baseUrl = serverBaseUrl(values.baseUrl);
          if (!baseUrl) errors.baseUrl = "Use an https:// address.";
          if (!values.model) errors.model = "Enter the model name your server expects.";
          if (!baseUrl || Object.keys(errors).length > 0) return render(state, transcriptionForm(state, errors, provider, values), 400);
          // Only the server's own slot: Mistral's or Muse's key must never go to it.
          const apiKey = text("apiKey", 500) || (text("noKey") ? null : await getKey(db, secret, "transcription:server"));
          try {
            await checkTranscriptionServer({ baseUrl, model: values.model, apiKey });
          } catch (error) {
            if (error instanceof ProviderError) return render(state, transcriptionForm(state, { form: error.message }, provider, values), 400);
            throw error;
          }
          if (apiKey) await putKey(db, secret, "transcription:server", apiKey);
          else await db.prepare("DELETE FROM provider_keys WHERE slot = 'transcription:server'").run();
          await putSetting(db, "transcription", { provider, model: values.model, baseUrl, checkedAt: new Date().toISOString() } satisfies TranscriptionSettings);
          return done();
        }
        const apiKey = await keyOrStored("transcription");
        if (!apiKey) return render(state, transcriptionForm(state, { apiKey: `Enter a ${TRANSCRIPTION_CHOICES[provider].name} API key.` }, provider), 400);
        try {
          await checkTranscription(provider, apiKey);
        } catch (error) {
          if (error instanceof ProviderError) return render(state, transcriptionForm(state, { form: error.message }, provider), 400);
          throw error;
        }
        await putKey(db, secret, "transcription", apiKey);
        await putSetting(db, "transcription", { provider, model: TRANSCRIPTION_MODELS[provider], checkedAt: new Date().toISOString() } satisfies TranscriptionSettings);
        return done();
      }
      case "email": {
        if (text("intent") === "skip" && wizard) {
          if (!(await getSetting<EmailSettings>(db, "email"))) await putSetting(db, "email", { skipped: true } satisfies EmailSettings);
          return done();
        }
        const values = { from: text("from", 320) };
        const errors: Errors = {};
        if (!/^(?:[^<>]{1,100}<)?[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>?$/u.test(values.from)) errors.from = "Enter an address like sermons@yourchurch.org or Name <sermons@yourchurch.org>.";
        const apiKey = await keyOrStored("email");
        if (!apiKey) errors.apiKey = "Enter a Resend API key.";
        // Password managers like to fill the site password into this field.
        else if (!apiKey.startsWith("re_")) errors.apiKey = "Resend keys start with re_. If your browser filled this in, clear it and paste the key from Resend.";
        if (Object.keys(errors).length > 0 || !apiKey) return render(state, emailForm(state, errors, values), 400);
        try {
          await sendEmail({
            apiKey, from: values.from, to: context.session!.user.email,
            subject: "Sermon Research email is working",
            text: "This test message confirms your site can send sign-in links.",
          });
        } catch (error) {
          if (error instanceof ProviderError) return render(state, emailForm(state, { form: error.message }, values), 400);
          throw error;
        }
        await putKey(db, secret, "email", apiKey);
        await putSetting(db, "email", { from: values.from, checkedAt: new Date().toISOString() } satisfies EmailSettings);
        return done();
      }
    }
  } catch (error) {
    console.error("setup step failed", step, error);
    return render(state, html`<h1>${TITLES[step]}</h1><p class="alert">Something went wrong saving this step. Try again; if it keeps happening, check the Worker logs.</p><p><a href="${action(state)}">Back</a></p>`, 500);
  }
}

/** The OpenAI provider's key, which embeddings can reuse. */
async function openaiKey(db: D1Database, secret: string): Promise<string | null> {
  const provider = await getProvider(db, "openai");
  return provider ? getKey(db, secret, provider.keySlot) : null;
}

async function canReuseLlmKey(db: D1Database, secret: string): Promise<boolean> {
  return (await openaiKey(db, secret)) !== null;
}

function newestEpisode(feed: Feed): Feed["episodes"][number] | undefined {
  return [...feed.episodes].sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""))[0];
}
