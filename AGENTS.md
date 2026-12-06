# Guide for AI assistants

You're helping someone run **Sermon Research**, a single Cloudflare Worker
that turns a church's sermon podcast into a searchable archive. The person
may not be technical. Explain what you're about to do in plain words, and ask
before anything in the "Ask first" list below.

## Repo map

| Path | Purpose |
|---|---|
| `src/index.ts` | Worker entry point and router |
| `src/auth.ts` | Users, password sign-in, 30-day sessions, rate limits |
| `src/crypto.ts` | PBKDF2 password hashing, tokens, constant-time compare |
| `src/schema.ts` | Database migrations; the Worker applies them itself on first request |
| `src/settings.ts` | Key-value settings stored in D1 (ministry details, provider choices, wizard progress) |
| `src/steps.ts` | Wizard and admin pages for the podcast feed, embeddings, transcription and email, and the wizard's first answers-AI step |
| `src/llm.ts` | Answers-AI providers and models: the five built-in providers, how each one's chat request differs (`chatBody`), listing a provider's models and working out their reasoning levels (`fetchCatalog`), site defaults and fallbacks per job, per-person limits, `resolveTargets`, which picks the models for a call, and `chatWithFallback`, which tries them in turn |
| `src/llm-admin.ts` | Admin → Answers AI (`/admin/llm/*`): providers and keys, pulling and adding models, the model, effort and fallbacks for each job, and models per person |
| `src/feed.ts` | Podcast RSS fetch and parse, including each episode's description and author |
| `src/providers.ts` | Live checks and calls to OpenAI-compatible APIs, OpenAI embeddings, Mistral, Muse transcription and the admin's own transcription server (with their error messages), and Resend |
| `src/keys.ts` | API keys stored AES-GCM encrypted in `provider_keys` |
| `src/links.ts` | Emailed sign-in links |
| `src/imports.ts` | Import step with cost estimate, episodes dashboard (filtered by text and status, 200 a page), schedule page, hourly cron logic |
| `src/audio.ts` | Copies episode audio into the `AUDIO` R2 bucket, signs short-lived links for the transcription service, serves `/audio/:id` with ranges |
| `src/upload.ts` | Admin → Upload a sermon (`/admin/episodes/upload`): the form, reading the multipart upload as it arrives (`readMultipart`), writing the MP3 into R2 a part at a time (`AudioUpload`), and the `episodes` row it queues |
| `src/episodes.ts` | Episode rows from the feed, the queue, re-processing requests (`requestRedo`), the dashboard's filter, and starting workflow runs (up to the admin's "episodes at once" setting) |
| `src/pipeline.ts` | The per-episode steps: transcribe (Mistral in one step, or Muse a part at a time) into `transcripts_draft`, clean up into `transcripts`, summarize and identify the speaker (answers AI), chunk, embed and write to Vectorize |
| `src/huggingface.ts` | The admin's Hugging Face Space as a transcription service: checking it on the Hub, waking it, uploading the R2 copy, starting Gradio's `/transcribe`, reading its event stream, and turning its `.json` sentences into segments |
| `src/mp3.ts`, `src/mp3.wasm` | Decodes the stored MP3 to 16 kHz mono for Muse, inside the Worker. The `.wasm` is minimp3 (public domain, `vendor/minimp3`) with the small wrapper in `wasm/mp3.c`; it's committed, and `scripts/build-mp3-wasm.sh` rebuilds it with Zig |
| `src/muse.ts` | Muse's side of transcription: WAV files, ending each part at a pause, and turning Muse's turns into timed segments |
| `src/cleanup.ts` | Transcript cleanup: the prompt, batching, and keeping the draft wherever the answers AI's change looks like more than a correction |
| `src/workflow.ts` | The Cloudflare Workflow classes: one runs `pipeline.ts` for an episode, one runs `writing.ts` for a document, and one runs the Bible import in `bible.ts` |
| `src/schedule.ts` | Daily/weekly schedule in the church's time zone |
| `src/ask.ts` | Ask home page, the ask box, conversations (the `turns` table, with follow-ups) and the Library |
| `src/scope.ts` | Question scope: series (taken from the " - Series" end of a title), speaker, date range and specific sermons, plus the "Sermon text" choice (automatic, full sermons, search only) and sermons always included in full |
| `src/scriptures.ts` | Each sermon's main passage (`summaries.main_scripture`): the hourly catch-up for sermons summarized before it was kept, and reference cleanup |
| `src/speakers.ts` | Who preached each sermon: the answers AI reads the feed's description and author and the start of the transcript (pipeline step for new sermons, hourly for older ones); name cleanup; spotting a speaker named in a question |
| `src/sermons.ts` | Sermons grid with search and filters, and the sermon page (player, read-along, Summary / Ask / Create panel, and the admin's speaker and Re-process controls) |
| `src/research.ts` | Retrieval (whole sermons for a narrow scope or by choice, within a budget taken from the model's context window; otherwise Vectorize hits with the chunks around them, filtered to a scope), cited answers, sources, question limits and research access settings |
| `src/documents.ts`, `src/markdown.ts` | Markdown documents written from the sermons (outline, study questions, custom): starting one, its page (live progress while it's written, Try again if it failed) and `.md` download; a small Markdown renderer that escapes everything it doesn't handle |
| `src/writing.ts` | How a document is written, in the background: the answers AI picks the sermons from a catalog (titles, dates, scripture, topics) and splits long requests into parts, then each part is written from the full transcripts of its sermons, and the parts are joined with their citations renumbered |
| `src/bible.ts` | The Bible: the 66 books, reading references ("John 3:16"), the import from eBible.org (unzip, verses into `bible_verses`, runs of verses into `bible_passages`, embeddings into Vectorize), and search by meaning or by words |
| `src/originals.ts` | The Greek New Testament (SBLGNT) and the Hebrew Bible (UXLC, from Tanach.us): reading their files, the import into `bible_originals`, and `toOriginal`, which turns an English Bible chapter and verse into the Hebrew or Greek text's own |
| `src/bible-pages.ts` | The Bible tab (`/bible`, `/bible/:book`, `/bible/:book/:chapter`) and Admin → Bible |
| `src/api.ts` | The read-only JSON API under `/api/v1` (search, sermons, one sermon, filters) and its OpenAPI description |
| `src/api-keys.ts` | API keys (only a SHA-256 is stored), the per-key hourly limit, and Admin → API keys |
| `src/members.ts` | Member invites, invite acceptance, removing members |
| `src/usage.ts` | Hourly and daily counters for questions and searches |
| `src/context.ts` | Request context and shared redirects |
| `src/views.ts`, `src/html.ts`, `src/layout.ts` | Server-rendered pages; `html` escapes every value. `layout.ts` holds the header tabs and the admin side menu (add admin pages to `ADMIN_MENU`) |
| `src/theme.ts` | Color schemes admins pick in Admin → Ministry (add one to `SCHEMES`: header, button and highlight colors), and each visitor's light / dark / device switch (`sr_mode` cookie) |
| `src/assets.ts` | The only CSS (`/assets/app.css`) and JavaScript (`/assets/app.js`): busy state on forms, tabs, the read-along. Pages work without the script |
| `public/fonts/` | Self-hosted Inter and Source Serif 4 (SIL Open Font License), served as static assets before the Worker runs |
| `test/` | `node:test` suites; `test/d1-sqlite.ts` stands in for D1 |
| `wrangler.jsonc` | Worker name, D1, Vectorize, the three Workflows and the hourly cron |

Commands: `npm run verify` (typecheck and tests), `npm run dev` (local),
`npx wrangler deploy` (production), `npm run cf-typegen` (after config changes).

## First deploy

1. `npm install`, then `npx wrangler login`.
2. Create the search index (Wrangler doesn't create Vectorize on deploy):
   `npx wrangler vectorize create sermon-research --dimensions=1536 --metric=cosine`, then
   `npx wrangler vectorize create-metadata-index sermon-research --property-name=episodeId --type=string`.
   The dimensions must be 1536 to match `text-embedding-3-small`.
3. `npx wrangler deploy`. Current Wrangler creates the `sermon-research` D1
   database automatically when `database_id` is missing. If yours refuses:
   run `npx wrangler d1 create sermon-research` and paste the printed
   `database_id` into `wrangler.jsonc`. The `sermon-research-audio` R2
   bucket is created the same way; if not, `npx wrangler r2 bucket create sermon-research-audio`.
4. Set the secret: `openssl rand -base64 32`, then
   `npx wrangler secret put APP_SECRET`, and paste the value. Tell the person
   to save it in a password manager: it's their setup code, and it encrypts
   their stored API keys.
5. Open the printed `https://sermon-research.<subdomain>.workers.dev` URL and
   let the person complete the wizard themselves.

**Deploying from GitHub instead:** `.github/workflows/deploy.yml` does steps
2 to 4 when run from the Actions tab. It needs the repository secrets
`CLOUDFLARE_API_TOKEN` (an API token from the "Edit Cloudflare Workers"
template, which includes Workers R2 Storage Edit, plus D1 Edit and Vectorize Edit), `CLOUDFLARE_ACCOUNT_ID` and
`APP_SECRET`. Have the person create these themselves, and never ask them to
paste the values into chat.

There's no migration command. `src/schema.ts` runs pending migrations on the
first request after each deploy.

## Common tasks

- **Custom domain:** in the Cloudflare dashboard, go to Workers & Pages →
  sermon-research → Settings → Domains & Routes → Add → Custom domain. The
  domain must already be on Cloudflare DNS. Don't hardcode the domain
  anywhere; the app uses the request's own origin.
- **Rename the Worker:** change `name` in `wrangler.jsonc` and redeploy. The
  old `workers.dev` URL stops working.
- **A member forgot their password:** an admin opens Admin → Members and
  presses "New invite link" next to them. The link lets them choose a new
  password and signs them out elsewhere.
- **Connect a Custom GPT or another system:** an admin creates a key in
  Admin → API keys (shown once; only a hash is kept). In ChatGPT: edit the
  GPT → Configure → Create new action → Import from URL
  `https://<site>/api/v1/openapi.json`, then Authentication → API Key →
  Bearer, and paste the key. Endpoints, all GET with
  `Authorization: Bearer <key>`: `/api/v1/search?q=` (the closest passages
  with their neighbours, as the Ask box gets, made by `retrieve` with
  `mode: "search"`), `/api/v1/sermons` (list with `q`, `sort`, `limit`,
  `offset`), `/api/v1/sermons/{id}` (`transcript=true` for the whole text) and
  `/api/v1/filters` (series, speakers, dates). `series`, `speaker`, `from`,
  `to` and `sermon_id` filter search and the list; speaker matches part of
  the name. The API ignores Admin → Research access: a key always works, and
  revoking it stops it at once. Each key gets `API_REQUESTS_PER_HOUR` (600)
  requests an hour, counted in `login_attempts` under `api:<key id>`. Search
  costs one embeddings call and no answers-AI calls. `/api/` requests skip
  sessions and the cross-site POST check, and only GET is answered. If you
  add an endpoint, add it to `openApi` too and keep each operation's
  description under 300 characters (GPT Actions' limit).
- **The Bible:** an admin presses the button in Admin → Bible. A Workflow run
  (`sermon-research-bible`) downloads the World English Bible from eBible.org
  (`BIBLE.url` in `src/bible.ts`: a zip with one verse per line, public
  domain, 66 books without the Apocrypha), stores about 31,000 verses in
  `bible_verses`, groups each chapter's verses into about 5,300 passages of
  up to 900 characters in `bible_passages`, and embeds them 256 at a time
  with the embeddings key (about a million tokens in all, a few cents). The
  `bible` setting holds the status and counts; the Bible tab appears once
  verses are stored, and it follows Admin → Research access like the sermons.
  The search box sends a reference ("John 3:16", "1 cor 13") straight to its
  chapter, and otherwise shows the passages closest in meaning (one
  embeddings call, counted against the same hourly search limit as the
  Sermons page) and then verses containing the words. Bible vectors live in
  the sermons' index with ids like `bible:43:3:16` and `episodeId: "bible"`
  in their metadata. Once they exist, every sermon search that isn't already
  limited to chosen sermons adds the filter `episodeId != "bible"` (`nearest`
  in `src/research.ts`), which relies on the `episodeId` metadata index from
  First deploy. If sermon search or answers come back empty right after the
  Bible is added, that index is missing or was created after the sermons
  were indexed: create it, then re-process the search vectors. "Add it again"
  replaces the text with eBible.org's current edition and embeds it again.
  The text is stored exactly as downloaded; "World English Bible" is
  eBible.org's trademark and may only name the unchanged text. To remove the
  Bible, ask first, then delete the vectors whose ids are in
  `bible_passages`, both tables' rows and the `bible` setting. If the
  download fails with a message about a page instead of the file, eBible.org
  answered the Worker with something other than the zip; try again later.
- **Asking the Bible:** once the Bible is added, the Ask box has an "Answer
  from" choice: Sermons (the default), Sermons and the Bible, or The Bible.
  It's kept as `sources` in the conversation's scope (`"both"`, `"bible"`, or
  unset), so follow-ups ask the same places. For the Bible, `bibleForQuestion`
  in `src/bible.ts` first reads the verses the question names
  (`referencesIn` finds up to three, like "Romans 8:28-30" or "Psalm 23",
  up to 8 passages of a chapter each), then adds the passages closest in
  meaning with the ones around them (see "How much text an answer gets"),
  and joins passages that follow one another.
  They're numbered after the sermon sources, marked "The Bible" in the
  prompt, and link to the verse on the Bible tab. With both, the answers AI
  is told to keep what the Bible says apart from what a preacher said. The
  sermon scope (series, speaker, dates) only applies to the sermons.
  Documents (outlines, study questions) and the API are still written from
  the sermons alone, as are questions asked on a sermon's own page. Asking
  both costs two embeddings calls instead of one.
- **Greek and Hebrew:** Admin → Bible has a second button, "Add the Greek
  and Hebrew". A `sermon-research-bible` run with `texts: "originals"`
  fetches the SBL Greek New Testament a book at a time from its GitHub
  repository (27 text files) and the Unicode/XML Leningrad Codex from
  `tanach.us/Books/<Book>.xml` (39 files), and stores about 31,000 verses in
  `bible_originals` in each text's own numbering. No AI provider is called,
  so it costs nothing. Each chapter on the Bible tab then has English,
  "English and Greek" (or Hebrew) and Greek-only views (`?text=both`,
  `?text=original`). The Ask box gains "The Bible, with Greek and Hebrew" and
  "Sermons and the Bible, with Greek and Hebrew" (`original: true` in the
  scope): passages are still found through the English, and each one's Greek
  or Hebrew verses are added under it for the answers AI, Hebrew without its
  cantillation marks to save room. The AI is told it may explain the
  original wording from its own knowledge of the languages, to say when it
  does, and not to make claims about manuscripts or variants. Hebrew
  numbering differs from the English Bible's in places (Joel has four
  chapters, Malachi three, a psalm's heading is verse 1): `SHIFTS` and the
  psalm lists in `src/originals.ts` hold every difference, checked verse by
  verse against the World English Bible, UXLC 2.6 and SBLGNT 1.2. Don't edit
  them by hand without re-checking. Licences: the SBLGNT is CC BY 4.0 and its
  credit line (`ORIGINALS.greek.credit`) must stay on pages that show it; its
  apparatus marks are stripped, which the credit says. Tanach.us lets the
  Hebrew be copied freely, asks to be cited, and asks that it not be called
  the Westminster Leningrad Codex. These are edited texts: neither download
  has variant readings or manuscript lists, so the site can't answer
  questions about which manuscripts read what.
- **How much text an answer gets:** Admin → Answer sources (the `sources`
  setting; `sourceSettings` and `DEFAULT_SOURCES` in `src/research.ts`). For
  sermons and for the Bible separately it sets how many of the closest
  passages a search finds (1 to 40), how many passages before and after each
  come with it (0 to 10), and a character limit for that kind of source
  (1,000 to 400,000): past it, the less close passages are left out. It
  starts at 8 passages with 2 either side and 60,000 characters for sermons,
  and 12 with 1 either side and 30,000 for the Bible. A sermon passage is
  about 1,200 characters; a Bible passage is up to 900 (about five verses),
  and its neighbours stay inside the chapter. The same page sets what the
  Ask box's "Answer from" starts on. These numbers apply to searched
  passages in answers only: whole sermons (a narrow scope, or "Full
  sermons") are limited by the model's context window instead, and documents
  and the API keep their own numbers. A thin answer to a broad Bible
  question ("What are Jesus' prayers like?") usually means the search found
  passages that talk about the subject rather than the ones that show it:
  raise "Passages to find" and the ones around each, or name the passage in
  the question ("see John 17"), which is read directly.
- **Make the research page public or change the daily cap:** Admin →
  Research access. Public visitors get 20 questions an hour each; signed-in
  people get 60. The daily cap covers everyone but admins and resets at
  midnight UTC. These hourly numbers are constants at the top of
  `src/research.ts`.
- **Answers are poor or say the sources don't cover it:** check that episodes
  show Done in Admin → Episodes. A stronger answers-AI model helps most.
  Admin → Answer sources sets how many passages each answer sees.
  Documents read whole transcripts instead (see the next item).
- **How documents are written:** in a Workflow run
  (`sermon-research-document`), so the person can leave the page. First the
  answers AI gets a catalog of the sermons in scope (title, date, scripture,
  topics) and chooses the ones the request needs. A long request (a book, a
  course) is split into up to `MAX_PARTS` parts with a word count each, and
  each part is its own AI call with the full transcripts of its sermons, the
  whole plan and the end of the part before. Outlines and study guides of
  chosen sermons (the sermon page's Create buttons) skip the planning call.
  A part's sources are capped at `PART_SOURCE_CHARS` (about 60k tokens);
  past that it keeps every summary plus the closest passages. Lower it for
  a model with a small context window. A long book is many calls, so it
  takes minutes and costs more than an answer, but it counts as one
  question against the limits. A run that reports nothing for 2 hours is
  marked failed by the hourly tick, and the document page offers Try again.
- **Add or change a document type:** edit `OUTPUTS` in `src/ask.ts` (the
  menu) and `INSTRUCTIONS` in `src/writing.ts` (what the AI is told).
  Documents count against the same question limits and need a signed-in person.
- **Speakers:** each sermon's `episodes.speaker` is set by the answers AI
  (`speaker_source = 'ai'`) from the feed's description and author and the
  first 1,500 characters of the transcript, using the spellings in Admin →
  Ministry → Speaker names. New sermons get it as a pipeline step; older ones
  are done by the hourly tick or Admin → Episodes → "Identify now". An admin
  can set or clear one on its sermon page (`speaker_source = 'admin'`), and
  the AI never changes those. To have the AI look again at everything it
  named: `npx wrangler d1 execute sermon-research --remote --command
  "UPDATE episodes SET speaker_source = NULL WHERE speaker_source = 'ai'"`.
  A question that names exactly one speaker ("Pastor Phil's sermons",
  "Friesen") is scoped to their sermons automatically; first names count
  only after a title or as a possessive, and Bible book names never do.
- **Transcript cleanup:** the transcript (Mistral's or Muse's) is saved as it came back in
  `transcripts_draft`. The answers AI then corrects it (`CLEANUP_PROMPT` in
  `src/cleanup.ts`: proper nouns, stray periods at pauses, capitals) about
  8,000 characters at a time, sending the segments as JSON with IDs, and the
  result goes to `transcripts` with the original timings. It uses the
  "Summaries and sermon processing" model and effort from Admin → Answers AI. Everything after that
  (summary, speaker, main text, search, read-along, documents) reads the
  cleaned one. A segment keeps its draft text when the reply leaves it out,
  isn't JSON, or changes more than about a fifth of its words. Each batch is
  saved in `transcripts_draft.cleaned_json`, so a retry carries on from there.
  `transcripts.cleaned_by` names the model; it's null for sermons transcribed
  before cleanup existed, which aren't cleaned. A `transcripts_draft` table
  made outside the app before migration 11 lacked `cleaned_json`; migration 13
  adds it wherever it's missing (`columns` in `src/schema.ts` adds a column
  only when a table doesn't have it yet).
- **Main texts:** the summary step asks the answers AI for the passage a
  sermon preaches from (`summaries.main_scripture`) as well as every
  reference it mentions. Sermons summarized before that are caught up by
  the hourly tick or Admin → Episodes → "Choose now", which reads the start
  of each transcript, where the text is usually announced. An empty string
  means the AI found no single main passage (a topical sermon); null means
  it hasn't been checked. To check everything again:
  `npx wrangler d1 execute sermon-research --remote --command "UPDATE summaries SET main_scripture = NULL"`.
- **Scoped questions:** a scope of 40 sermons or fewer is filtered inside
  Vectorize (`episodeId` metadata index); larger scopes fetch more matches and
  filter afterwards. Follow-ups keep the conversation's scope and send the last
  3 exchanges to the answers AI.
- **Word highlighting is early or late:** Mistral returns sentence timings, so
  the word is estimated by spreading each sentence evenly over its words.
  Sentence highlighting is exact; true word timings would need re-transcribing.
- **The admin is locked out (forgot password):** there's no reset for admins. With the
  person's permission, generate a hash locally:
  `node -e "import('./src/crypto.ts').then(async c => console.log(await c.hashPassword(process.argv[1])))" 'new password here'`
  Then run `npx wrangler d1 execute sermon-research --remote --command "UPDATE users SET password_hash='<hash>' WHERE email='<email>'"`.
- **Too many sign-in attempts:** the limit is 10 failures per 15 minutes per IP
  and per email, and it clears on its own. To clear it now:
  `npx wrangler d1 execute sermon-research --remote --command "DELETE FROM login_attempts"`.
- **Change a provider or rotate a key:** have the person use Admin →
  Answers AI (or Connections for the others). A blank key field keeps the
  saved key. Keys can't be read back out of the database in plain text by design.
- **Answers-AI providers, models and reasoning effort:** Admin → Answers AI
  holds Meta (Muse), Google Gemini, OpenAI, Anthropic and OpenRouter by
  default (rows in `llm_providers`; usable once a key is saved in
  `provider_keys` under `llm:<id>`) and lets an admin add any OpenAI-compatible
  address. "Pull the list of models" asks the provider (`fetchCatalog`) and the
  admin adds all or some to `llm_models`, each with the reasoning levels it
  takes (editable per model). Then one model and effort is chosen for each
  job (the `llm_defaults` setting): summaries and sermon processing, chat,
  and document creation. Each job can also have up to three fallback models
  (`fallbacks` in that setting, each with its own effort): when a call fails
  for any reason the provider reports (out of quota, rate limited, down, a
  refused key), `chatWithFallback` tries them in order, and only when every
  one fails does the call fail, with each model's error in the message. A
  person's own choice falls back to the same list. Fallbacks the person may
  not use or whose provider has no key are skipped, and a main model that's
  turned off hands the job to them. `transcripts.cleaned_by` and
  `summaries.model` name the model that actually answered. A person can be limited to some models
  (`user_llm_models`; none means the site list); the Ask box shows a Model
  picker when someone has two or more, and a document keeps the choice in
  `documents.model`. Code calls `chat(env, ..., { action, userId, model })` or
  `resolveTargets` + `chatWithFallback`; never build a chat request by hand.
  The providers differ, and `chatBody` handles it: OpenAI wants
  `max_completion_tokens` and `reasoning_effort` (its model list has only ids,
  so levels are inferred from names: o-series low to high, GPT-5 minimal to
  high, GPT-5.1 and later none to high, 5.2 and later also xhigh); Gemini takes
  `reasoning_effort` minimal to high, and only 2.5 Flash can use none; Anthropic's
  OpenAI-compatible endpoint ignores `reasoning_effort`, so an effort becomes
  `thinking: {type: "enabled", budget_tokens}` with `max_tokens` raised to
  cover it; OpenRouter takes `reasoning: {effort}` and reports each model's
  efforts; Muse takes `reasoning_effort` none to max; any other gateway gets no
  reasoning field unless an admin gives the model levels (some reject unknown
  fields with a 400). A site that had the single "llm" connection before
  migration 15 keeps its key (`key_slot = 'llm'`), model and efforts as the
  matching provider's first model and the defaults.
- **Sign-in link emails don't arrive:** the sender address must be on a domain
  verified in Resend (resend.com → Domains, which needs DNS records). Check
  the Resend dashboard's logs, then `npx wrangler tail` for
  `sign-in link email failed`.
- **A provider check fails with "didn't respond":** the Worker runs with
  `global_fetch_strictly_public`, so it can't reach private or local network
  addresses. A self-hosted AI gateway needs a public HTTPS address.
- **Change the schedule:** Admin → Episodes → Change. The cron in
  `wrangler.jsonc` stays hourly; don't edit it for schedule changes.
- **An episode failed:** the dashboard shows the provider's error. Common
  causes: the church's website sent a bot-check page instead of the MP3 (the
  Worker downloads the audio into R2 itself; ask the site owner to allow it),
  a key was revoked or ran out of credit, or the answers AI model
  doesn't return JSON (pick a stronger model). Fix the cause, then press Retry.
  Workflow runs are listed under Workers & Pages → Workflows →
  `sermon-research-episode`.
- **Upload a sermon that isn't in the feed:** Admin → Upload a sermon (also
  linked from Admin → Episodes). The admin chooses an MP3 and enters the
  title and the date preached, and optionally the preacher, series, main
  Scripture passage and a description. The row gets guid `upload:<id>`, no
  `audio_url`, `audio_key = episodes/<id>.mp3`, status `queued`, and the date
  at noon UTC; a series is added to the title as " - Series", which is how
  series are read everywhere (`seriesOf`). A preacher entered here is saved
  with `speaker_source = 'admin'`, so the AI never changes it; left blank,
  the AI names them as usual, reading the description. A passage entered
  here is kept in `episodes.main_scripture` (null for feed episodes) and the
  summary step uses it instead of the AI's choice, on re-processing too.
  From there it's an ordinary episode: it waits its turn under "Episodes at
  once", shows in Admin → Episodes marked "Uploaded", can be retried and
  re-processed, and works with Mistral, Muse, the admin's own server and their Hugging Face Space,
  since each reads the R2 copy. The feed check matches on the feed's guid,
  so it never updates or duplicates an upload, and `recordFeed` counts only
  rows with an `audio_url` when deciding whether this is the first import.
  Limits: MP3 only (the file must start with an ID3 tag or an MPEG audio
  frame, `looksLikeMp3`), and 100 MB (`MAX_UPLOAD_BYTES`), because
  Cloudflare refuses larger request bodies on its Free and Pro plans before
  the Worker runs; the page checks the size in the browser so the person
  sees a message rather than Cloudflare's bare 413 page. For a bigger
  recording, export it at a lower bitrate: 64 kbps mono is plenty for
  speech. The Worker never holds the file in memory: `request.formData()`
  would, so `readMultipart` reads the body as a stream and `AudioUpload`
  sends it to R2 as a multipart upload 10 MB at a time (one plain `put`
  for a file under 10 MB). When the form has an error, whatever reached R2
  is removed and the person has to choose the file again, since browsers
  don't keep a chosen file. There's no page for deleting a sermon or
  replacing its audio or details afterwards (the speaker can be changed on
  the sermon page); if the R2 copy of an upload is lost, the episode fails
  saying to upload it again.
- **Re-process a sermon:** on its page (Summary tab, admins only), choose the
  transcript from the audio, the transcript rewrite (grammar, names,
  capitals), the summary or the search vectors. Each also redoes the ones
  after it, since each is made from the one before. The episode keeps status
  `done` and its current transcript, summary and passages until each new one
  replaces it, so it never leaves the site; `episodes.redo` holds the earliest
  step still to redo, moves on as each step is redone, and clears when the run
  finishes. Re-transcribing uses the audio copy in R2 when there is one (so a
  hand-converted MP3 stays), and downloads from the feed otherwise. A rewrite
  starts again from the draft, or from the current transcript for sermons
  without one. Re-processing takes a place under "Episodes at once", goes
  ahead of the queue, and shows in Admin → Episodes (filter "Re-processing");
  a failed one keeps the earlier version and has a Retry button.
- **Find an episode in Admin → Episodes:** the list shows 200 at a time with
  Previous/Next links; the search box matches the title (which ends with the
  series), the speaker or the start of the date (2024-10), and the status
  menu shows how many each status has.
- **An episode is stuck on "Working":** runs that report nothing for 6 hours
  are marked failed by the next hourly tick, and can then be retried. A
  working episode showing "Last error" (Workflows is waiting to retry the
  step, up to several minutes) or quiet for 20 minutes has a "Retry now"
  button: it terminates that workflow run and starts the next attempt
  straight away (`restartEpisode`), which carries on from the saved progress
  with the current model choices. Use it after changing a model or key.
- **Process more or fewer episodes at once:** Admin → Episodes → "Episodes
  at once" (1 to 5, default 2). Use 1 for free or low-limit provider plans.
- **Transcription service:** Admin → Transcription chooses Mistral (the
  default; sites set up before the choice existed have no `provider` and
  read as Mistral), Muse (`muse-voice-transcribe-1.0`), the admin's own
  server or their Hugging Face Space (the two items after this one). Mistral and Muse use the same
  `transcription` key slot, so switching needs the other service's key; the
  Muse check transcribes one second of silence. Mistral fetches the audio
  itself from a signed link. Muse only takes mono 16-bit WAV of up to 10
  minutes and 32 MB, and Workers can't run ffmpeg, so each part is its own
  workflow step that decodes the R2 copy of the MP3 from the start with the
  WebAssembly decoder in `src/mp3.ts`, keeps up to 4 minutes
  (`MUSE_LIMITS` in `src/muse.ts`) as 16 kHz mono, ends it at the quietest
  quarter second in its last 30 seconds, and sends it. Muse accepts 10
  minutes, but its gateway returns 504 after about 2 minutes of
  transcribing: a 9.5-minute part timed out in production, and a 5-minute
  one went through. When Muse times out
  (408, 504, 524, or 500 for its processing budget), the part length halves,
  down to 30 seconds, and is saved site-wide in the `muse_part_seconds`
  setting so later episodes start there. To try longer parts again:
  `npx wrangler d1 execute sermon-research --remote --command "DELETE FROM settings WHERE key = 'muse_part_seconds'"`. Turns come back in
  milliseconds from the start of the part and are offset into the sermon.
  Progress is saved in `transcription_progress`, so a retry carries on from
  the last finished part. Decoding a 45-minute sermon's last part takes
  about 3 seconds of CPU and 45 MB of memory, inside the Workers Paid
  plan's 30-second default. Muse can't take M4A, AAC or other non-MP3
  feeds; those episodes fail with a message saying to switch to Mistral.
- **Your own transcription server:** the third choice in Admin →
  Transcription (`provider: "server"`) works with any server that offers
  OpenAI's `POST /audio/transcriptions`, such as whisper.cpp's server,
  faster-whisper (speaches), LocalAI or vLLM. The admin enters the address
  up to `/audio/transcriptions` (usually ending in `/v1`; a pasted full
  endpoint is trimmed), the model name the server expects, and a key if it
  needs one. The address must be https and reachable from the internet:
  Workers can't reach `localhost` or a home network. The key has its own
  slot, `transcription:server`, so Mistral's or Muse's key is never sent to
  the server, and it can be left blank. The check transcribes one second of
  silence (an empty reply is fine). MP3s go a part at a time, exactly like
  Muse ("transcribe with your server, part N", `transcribePart` in
  `src/pipeline.ts`): up to 4 minutes of 16 kHz mono WAV per request
  (`SERVER_LIMITS` in `src/muse.ts`), split at a pause, each part waiting
  up to 5 minutes, with progress in `transcription_progress`. This is
  because **a Cloudflare Tunnel or other Cloudflare proxy in front of the
  server returns HTTP 524 after 100 seconds**, which a whole sermon always
  passes. On 408, 504 or 524 the part length halves, down to 30 seconds,
  saved site-wide in `server_part_seconds` (separate from Muse's); to try
  longer parts again, delete that setting. Audio that isn't a readable MP3
  is streamed whole from R2 instead, waiting up to 14 minutes, so behind a
  Tunnel it still fails with 524. Each request (`serverTranscribe` in
  `src/providers.ts`) sends the multipart `file` with `model`,
  `response_format=verbose_json` and `timestamp_granularities[]=segment`.
  Timed `segments` are offset into the sermon and become the draft; a reply
  with only `text` becomes one segment covering its part (or, sent whole,
  one untimed segment, so the read-along can't follow along). The draft's
  `model` is the server's model name, and it's cleaned up like the others.
  The import estimate counts it as free.
- **A Hugging Face Space for transcription:** the fourth choice in Admin →
  Transcription (`provider: "huggingface"`) uses a private Gradio Space with
  a `/transcribe` endpoint taking (file, microphone, language, number of
  speakers, speaker names), such as ammonsfarm/transcript-speakers (Whisper
  large-v3-turbo with word timings and pyannote speaker labels, on ZeroGPU).
  The admin enters the Space (`owner/name` or its huggingface.co page), the
  language (English by default; Auto-detect can be misled by opening music)
  and a Hugging Face access token that can read it, kept in its own slot,
  `transcription:huggingface`. The setting keeps the Space's id as `model`,
  its `https://<subdomain>.hf.space` address as `baseUrl` (taken from the
  Hub, and the token is only ever sent there and to huggingface.co) and
  `language`. Saving reads the Space on the Hub and, if it's running, its
  `/gradio_api/info`; it transcribes nothing, so it uses no GPU quota, and a
  sleeping Space is accepted without waking it. Each episode is one workflow
  step ("transcribe with Hugging Face", 60 minutes, 3 retries):
  `spaceTranscribe` waits up to 10 minutes for a sleeping Space to wake
  (the dashboard says so), streams the whole R2 copy to `/gradio_api/upload`,
  starts `/gradio_api/call/transcribe` with 1 speaker and no names (1 tells
  the Space to skip speaker labels, saving a second GPU call), waits up
  to 40 minutes on the job's event stream, and downloads the `.json` from the
  `complete` event's file list. Each sentence becomes a draft segment with
  its own start and end; speaker labels and word timings are dropped. The
  draft's `model` is the Space's `asr_model`. The Space takes up to 3 hours
  of audio in any common format, one job at a time with 16 queued (a full
  queue is a 503, retried). Errors about the recording itself (empty, too
  long, no speech, unreadable) fail the episode without retrying. ZeroGPU
  turns a job away when the GPU time the Space asks for is more than is left
  of the account's quota, and says when to try again ("Try again in
  19:31:11"): the step then returns that wait instead of retrying, and the
  run sleeps it out (plus 2 minutes) an hour at a time, each check-in a step
  that updates `detail` ("Waiting for your Hugging Face ZeroGPU quota; trying
  again in about 20 hours") so the 6-hour stale-run sweep leaves it alone.
  After 3 waits it fails. A quota error without a time is retried like any
  other. For a big import lower "Episodes at once" to 1. The import estimate
  counts it as free. The Space asks ZeroGPU for 15 s plus 1.5 s per minute of
  audio and logs `[gpu] … took N s (asked for M s)` in its logs, to tune by.
- **Transcription says the file couldn't be fetched:** Mistral downloads the
  audio from `/audio/:id` on this site using a signed link, so the site must
  be reachable publicly. The link's origin is saved as `site_origin` whenever
  an admin opens Admin → Episodes; open it once after moving to a custom domain.
- **Vectorize "dimension mismatch":** the index wasn't created with 1536
  dimensions. With permission, `npx wrangler vectorize delete sermon-research`,
  recreate it as in First deploy, then retry the episodes (retrying
  re-indexes; transcripts and summaries are kept).
- **Read logs:** `npx wrangler tail`, or the dashboard's Workers Logs.
- **Back up the database:** `npx wrangler d1 export sermon-research --remote --output backup.sql`.

## Ask first

- Deleting or recreating the D1 database, or running any `DELETE`/`UPDATE`
  beyond the recipes above. Take a backup first.
- Changing `APP_SECRET` after setup. Once provider keys exist, changing it
  makes them unreadable and they must be re-entered.
- Anything that costs money: paid plans, or importing many episodes. The
  import page's estimate uses list prices from when it was written; have the
  person check current transcription (Mistral or Muse) and AI provider pricing for large imports.
- Deleting the Vectorize index.

## Never

- Commit secrets, `.dev.vars` or database exports.
- Delete D1 or Vectorize data without a backup.
- Print `APP_SECRET` or API keys back into chat logs unless the person asks.
- Skip or delete tests to get a deploy through.
