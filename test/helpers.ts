import { readFileSync } from "node:fs";
import { crc32, deflateRawSync } from "node:zlib";

import worker from "../src/index.ts";
import { BIBLE } from "../src/bible.ts";
import type { AppEnv } from "../src/env.ts";
import { type PipelineStep, runEpisode } from "../src/pipeline.ts";
import { resetSchemaCache } from "../src/schema.ts";
import { writeDocument } from "../src/writing.ts";
import { putKey } from "../src/keys.ts";
import { saveDefaults, saveModel } from "../src/llm.ts";
import type { ReasoningEffort } from "../src/providers.ts";
import { createTestD1 } from "./d1-sqlite.ts";

export const ORIGIN = "https://sermons.example.org";
export const SECRET = "test-secret-0123456789-abcdefghijklmnop";

export interface FakeVectors {
  readonly stored: Map<string, VectorizeVector>;
  readonly deleted: string[];
  /** The options of every query, to check filters. */
  readonly queries: unknown[];
}

export interface FakeWorkflow {
  readonly created: { id: string; params: { episodeId: string } }[];
  /** Instance ids stopped with terminate(). */
  readonly terminated: string[];
  /** Set to make create() throw, as when Workflows is unavailable. */
  failing: boolean;
}

export interface FakeDocumentWorkflow {
  readonly created: { id: string; params: { documentId: string } }[];
  failing: boolean;
}

export interface TestApp {
  readonly env: AppEnv;
  readonly vectors: FakeVectors;
  readonly workflow: FakeWorkflow;
  /** Document runs started and not yet run by runDocuments(). */
  readonly documentRuns: FakeDocumentWorkflow;
  /** Ids of the Bible imports started. */
  readonly bibleRuns: string[];
  /** Objects in the fake AUDIO bucket, by key. */
  readonly audio: Map<string, { bytes: Uint8Array; contentType: string | undefined }>;
  request(path: string, init?: { method?: string; form?: Record<string, string | string[]>; body?: BodyInit; cookie?: string; headers?: Record<string, string> }): Promise<Response>;
}

export function createApp(overrides: Partial<AppEnv> = {}): TestApp {
  resetSchemaCache();
  const vectors: FakeVectors = { stored: new Map(), deleted: [], queries: [] };
  const workflow: FakeWorkflow = { created: [], terminated: [], failing: false };
  const documentRuns: FakeDocumentWorkflow = { created: [], failing: false };
  const bibleRuns: string[] = [];
  const VECTORS = {
    async upsert(items: VectorizeVector[]) {
      for (const item of items) vectors.stored.set(item.id, item);
      return { mutationId: "m" };
    },
    async query(_vector: number[], options: { topK?: number; filter?: { episodeId?: string | { $in?: string[]; $ne?: string } } } = {}) {
      const wanted = options.filter?.episodeId;
      const allowed = typeof wanted === "string" ? [wanted] : wanted?.$in;
      const excluded = typeof wanted === "string" ? undefined : wanted?.$ne;
      const ids = [...vectors.stored.values()].filter((item) => (!allowed || allowed.includes(String(item.metadata?.episodeId))) && item.metadata?.episodeId !== excluded).map((item) => item.id);
      vectors.queries.push(options);
      return { count: 0, matches: ids.slice(0, options.topK ?? 5).map((id) => ({ id, score: 0.9 })) };
    },
    async deleteByIds(ids: string[]) {
      for (const id of ids) { vectors.deleted.push(id); vectors.stored.delete(id); }
      return { mutationId: "m" };
    },
  };
  const EPISODE_WORKFLOW = {
    async create(options: { id: string; params: { episodeId: string } }) {
      if (workflow.failing) throw new Error("Workflows unavailable");
      workflow.created.push(options);
      return { id: options.id };
    },
    async get(id: string) {
      return { id, async terminate() { workflow.terminated.push(id); } };
    },
  };
  const DOCUMENT_WORKFLOW = {
    async create(options: { id: string; params: { documentId: string } }) {
      if (documentRuns.failing) throw new Error("Workflows unavailable");
      documentRuns.created.push(options);
      return { id: options.id };
    },
  };
  const BIBLE_WORKFLOW = {
    async create(options: { id: string }) {
      bibleRuns.push(options.id);
      return { id: options.id };
    },
  };
  const audio: TestApp["audio"] = new Map();
  const AUDIO = {
    async put(key: string, value: ReadableStream | ArrayBuffer | Uint8Array, options: { httpMetadata?: { contentType?: string } } = {}) {
      const bytes = value instanceof Uint8Array ? value.slice() : new Uint8Array(value instanceof ArrayBuffer ? value : await new Response(value).arrayBuffer());
      audio.set(key, { bytes, contentType: options.httpMetadata?.contentType });
      return { key, size: bytes.byteLength };
    },
    async delete(key: string) {
      audio.delete(key);
    },
    async createMultipartUpload(key: string, options: { httpMetadata?: { contentType?: string } } = {}) {
      const parts = new Map<number, Uint8Array>();
      return {
        key,
        async uploadPart(partNumber: number, value: Uint8Array) {
          parts.set(partNumber, value.slice());
          return { partNumber, etag: `etag-${partNumber}` };
        },
        async complete(uploaded: { partNumber: number }[]) {
          const bytes = new Uint8Array(await new Blob(uploaded.map((part) => parts.get(part.partNumber)!)).arrayBuffer());
          audio.set(key, { bytes, contentType: options.httpMetadata?.contentType });
          return { key, size: bytes.byteLength };
        },
        async abort() {
          parts.clear();
        },
      };
    },
    async head(key: string) {
      const stored = audio.get(key);
      return stored ? { key, size: stored.bytes.byteLength } : null;
    },
    async get(key: string, options: { range?: Headers } = {}) {
      const stored = audio.get(key);
      if (!stored) return null;
      const size = stored.bytes.byteLength;
      const match = /^bytes=(\d+)-(\d*)$/u.exec(options.range?.get("Range") ?? "");
      const range = match ? { offset: Number(match[1]), length: (match[2] ? Number(match[2]) + 1 : size) - Number(match[1]) } : undefined;
      const bytes = range ? stored.bytes.slice(range.offset, range.offset + range.length) : stored.bytes;
      return {
        key, size, range, body: new Response(bytes).body,
        writeHttpMetadata(headers: Headers) { if (stored.contentType) headers.set("Content-Type", stored.contentType); },
      };
    },
  };
  const env = { DB: createTestD1(), APP_SECRET: SECRET, VECTORS, EPISODE_WORKFLOW, DOCUMENT_WORKFLOW, BIBLE_WORKFLOW, AUDIO, ...overrides } as unknown as AppEnv;
  return {
    env,
    vectors,
    workflow,
    documentRuns,
    bibleRuns,
    audio,
    request(path, init = {}) {
      const headers = new Headers(init.headers);
      if (init.cookie) headers.set("Cookie", init.cookie);
      const method = init.method ?? (init.form || init.body ? "POST" : "GET");
      if (method === "POST" && !headers.has("Origin")) headers.set("Origin", ORIGIN);
      const body = init.body ?? (init.form ? new URLSearchParams(Object.entries(init.form).flatMap(([name, value]) => (Array.isArray(value) ? value : [value]).map((each): [string, string] => [name, each]))) : undefined);
      return worker.fetch(new Request(ORIGIN + path, { method, headers, ...(body ? { body } : {}) }), env);
    },
  };
}

/** Returns `name=value` from a response's Set-Cookie, ready for a Cookie header. */
export function cookieFrom(response: Response): string {
  const header = response.headers.get("Set-Cookie") ?? "";
  return header.split(";")[0] ?? "";
}

export const ADMIN = { setupCode: SECRET, name: "Jane Admin", email: "Jane@Example.org", password: "correct horse battery", confirm: "correct horse battery" };
export const MINISTRY = { siteTitle: "Grace Sermons", churchName: "Grace Church", speakerNames: "Pastor Jane Doe, John Smith", description: "Sunday teaching", logoUrl: "" };

export const FEED_URL = "https://feeds.example.org/grace.rss";
export const FEED_XML = `<?xml version="1.0"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
<title><![CDATA[Grace Church Sermons]]></title>
<item><title>Faith &amp; Works</title><guid isPermaLink="false">ep-2</guid><pubDate>Sun, 14 Sep 2026 15:00:00 GMT</pubDate>
<description><![CDATA[<p>Sermon from <b>John  Smith</b> on September 14, 2026</p>]]></description><itunes:author>Grace Church</itunes:author>
<enclosure url="https://cdn.example.org/ep2.mp3?a=1&amp;b=2" length="1" type="audio/mpeg"/><itunes:duration>45:30</itunes:duration></item>
<item><title>Grace Alone</title><guid>ep-1</guid><pubDate>Sun, 07 Sep 2026 15:00:00 GMT</pubDate>
<enclosure url="https://cdn.example.org/ep1.mp3" length="1" type="audio/mpeg"/><itunes:duration>2700</itunes:duration></item>
</channel></rss>`;

/** A zip archive of `files`, deflated or stored, laid out as zip programs write them. */
export function zipOf(files: Record<string, string>, deflate = true): Uint8Array {
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.from(content);
    const data = deflate ? deflateRawSync(raw) : raw;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(deflate ? 8 : 0, 8);
    header.writeUInt32LE(crc32(raw), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(raw.length, 22);
    header.writeUInt16LE(Buffer.byteLength(name), 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    header.copy(entry, 10, 8, 30);
    entry.writeUInt32LE(offset, 42);
    locals.push(header, Buffer.from(name), data);
    directory.push(entry, Buffer.from(name));
    offset += 30 + Buffer.byteLength(name) + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, ...directory, end]));
}

/** A few verses in eBible.org's verse-per-line layout. Acts 8:37 is empty, as in the real file, and Psalm 23 is long enough for two passages. */
export const BIBLE_VERSES = [
  "\uFEFFGEN 1:1 In the beginning, God created the heavens and the earth.",
  "GEN 1:2 The earth was formless and empty.",
  `PSA 23:1 Yahweh is my shepherd; I shall lack nothing. ${"He makes me lie down in green pastures. ".repeat(12)}`,
  `PSA 23:2 He leads me beside still waters. ${"He restores my soul. ".repeat(25)}`,
  "JOH 3:16 For God so loved the world, that he gave his only born Son, that whoever believes in him should not perish, but have eternal life.",
  "JOH 3:17 For God didn’t send his Son into the world to judge the world, but that the world should be saved through him.",
  "ACT 8:36 As they went on the way, they came to some water.",
  "ACT 8:37 ",
  "ACT 8:38 He commanded the chariot to stand still.",
  "JUD 1:5 Now I desire to remind you <i>&</i> that the Lord saved a people out of the land of Egypt.",
].join("\r\n");
export const BIBLE_ZIP = zipOf({ "engwebp_about.htm": "<p>About</p>", "engwebp_vpl.txt": BIBLE_VERSES, "engwebp_vpl.xml": "<verseFile/>" });

/** SBLGNT books as its repository serves them; any other book gets a single verse. */
export const GREEK_FILES: Record<string, string> = {
  John: "ΚΑΤΑ ΙΩΑΝΝΗΝ\nJohn 3:16\tΟὕτως γὰρ ἠγάπησεν ὁ θεὸς τὸν κόσμον ὥστε τὸν υἱὸν τὸν μονογενῆ ἔδωκεν, ἵνα πᾶς ὁ πιστεύων εἰς αὐτὸν μὴ ἀπόληται ἀλλὰ ἔχῃ ζωὴν αἰώνιον. \nJohn 3:17\tοὐ γὰρ ἀπέστειλεν ὁ θεὸς τὸν ⸀υἱὸν εἰς τὸν κόσμον ἵνα κρίνῃ τὸν κόσμον, ἀλλʼ ἵνα σωθῇ ὁ κόσμος διʼ αὐτοῦ. \n",
  Acts: "ΠΡΑΞΕΙΣ ΑΠΟΣΤΟΛΩΝ\nActs 8:36\tὡς δὲ ἐπορεύοντο κατὰ τὴν ὁδόν, ἦλθον ἐπί τι ὕδωρ, \nActs 8:38\tκαὶ ἐκέλευσεν στῆναι τὸ ἅρμα, \n",
};

/** A Tanach.us book file around its chapters. */
export function hebrewBook(chapters: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Tanach><teiHeader><title>Tanach</title></teiHeader>\n<tanach><book><names><name>Book</name></names>${chapters}<vs>2</vs></book></tanach><notes><note><code>t</code></note></notes></Tanach>`;
}

/** Tanach.us books; any other gets a single verse. Psalm 23 has the same numbers as the English; Psalm 51's first two verses are its heading. */
export const HEBREW_FILES: Record<string, string> = {
  Genesis: `<c n="1"><v n="1"><w>בְּרֵאשִׁ֖ית</w><w>בָּרָ֣א</w><w>אֱלֹהִ֑ים</w><w>אֵ֥ת</w><w>הַשָּׁמַ֖יִם</w><w>וְאֵ֥ת</w><w>הָאָֽרֶץ׃</w></v>
<v n="2"><w>וְהָאָ֗רֶץ</w><w>הָיְתָ֥ה</w><w>תֹ֙הוּ֙</w><w>וָבֹ֔הוּ</w><pe/></v><vs>2</vs></c>`,
  Psalms: `<c n="23"><v n="1"><w>מִזְמ֥וֹר</w><w>לְדָוִ֑ד</w><w>יְהוָ֥ה</w><w>רֹ֝עִ֗י</w><w>לֹ֣א</w><w>אֶחְסָֽר׃</w></v><v n="2"><w>בִּנְא֣וֹת</w><w>דֶּ֭שֶׁא</w><w>יַרְבִּיצֵ֑נִי</w><w>עַל־</w><w>מֵ֖י</w><w>מְנֻח֣וֹת</w><w>יְנַהֲלֵֽנִי׃</w></v></c>
<c n="51"><v n="1"><w>לַמְנַצֵּ֗חַ</w><w>מִזְמ֥וֹר</w><w>לְדָוִֽד׃</w></v><v n="2"><w>בְּֽבוֹא־</w><w>אֵ֭לָיו</w></v><v n="3"><w>חָנֵּ֣נִי</w><w>אֱלֹהִ֣ים</w><w>כְּחַסְדֶּ֑ךָ</w></v></c>`,
};

/** What the fake church website serves for every episode's MP3. */
export const AUDIO_BYTES = new TextEncoder().encode("ID3 fake mp3 audio bytes");
/** A real MP3, 44.1 kHz stereo: 2.5 s of tone, 0.6 s of silence, 2.4 s of tone. */
export const TONES_MP3 = new Uint8Array(readFileSync(`${import.meta.dirname}/fixtures/tones.mp3`));

/** What Mistral hears, mistakes included. The fake answers AI's cleanup turns it into "Welcome, church. Today we read Ephesians 2:8." */
export const TRANSCRIPT_SEGMENTS = [
  { text: "Welcome. church.", start: 0, end: 4.5 },
  { text: "Today we read a fusions 2:8.", start: 4.5, end: 11 },
];

/** Fixes the transcript's two mistakes and returns the segments in the same JSON, as the cleanup prompt asks. */
function cleanupReply(user: string): string {
  const items = JSON.parse(user.slice(user.indexOf("Segments:\n") + "Segments:\n".length)) as { id: number; text: string }[];
  const fixed = items.map((item) => ({ id: item.id, text: item.text.replace("Welcome. church.", "Welcome, church.").replace("a fusions", "Ephesians") }));
  return `\`\`\`json\n${JSON.stringify(fixed)}\n\`\`\``;
}
export const SUMMARY_REPLY = "```json\n{\"summary\": \"Grace is a gift.\", \"mainScripture\": \"Ephesians 2:1–10\", \"topics\": [\"grace\"], \"scriptures\": [\"Ephesians 2:8\"]}\n```";

export const DOCUMENT_REPLY = "```markdown\n# Saved by Grace\n\n**Big idea:** grace is a gift [1].\n\n## Main points\n\n1. Grace is unearned [1]\n   - Read Ephesians 2:8\n2. Faith receives it [2]\n\n<script>alert(1)</script> [evil](javascript:alert(1))\n```";

export const ANSWER_REPLY = "Salvation is by grace [1].\n\nSee also [1, 2] and <b>[9]</b>.";

/** The planner's reply for a long custom document. Sermons are numbered oldest first: 1 is Grace Alone. */
export const PLAN_REPLY = "```json\n{\"title\": \"Grace, Chapter by Chapter\", \"parts\": [{\"heading\": \"Chapter 1: Grace Alone\", \"brief\": \"Grace is a gift.\", \"sermons\": [1], \"words\": 2300}, {\"heading\": \"Chapter 2: Faith and Works\", \"brief\": \"Faith receives it.\", \"sermons\": [2, 7], \"words\": 99999}]}\n```";
/** The planner's reply for an outline or study guide: one part from both sermons. */
export const PLAN_SINGLE_REPLY = "{\"title\": \"Saved by Grace\", \"parts\": [{\"heading\": \"Outline\", \"brief\": \"\", \"sermons\": [1, 2], \"words\": 900}]}";
/** Names whoever preached each numbered episode, untidily, as models do: Faith & Works is John Smith's, the rest Jane Doe's. */
function speakerReply(episodes: string): string {
  return JSON.stringify(Object.fromEntries([...episodes.matchAll(/^(\d+)\. "([^"]*)"/gmu)].map(([, n, title]) => [n, title!.includes("Faith") ? "Rev. John  Smith" : "Pastor Jane Doe"])));
}

/** Gives each numbered sermon a main passage, except Faith & Works, which is topical. */
function mainTextReply(sermons: string): string {
  return JSON.stringify(Object.fromEntries([...sermons.matchAll(/^(\d+)\. "([^"]*)"/gmu)].map(([, n, title]) => [n, title!.includes("Faith") ? null : "Ephesians 2:8–10."])));
}

/** Each part of a long document. In a part, [1] is its sermon's summary and [2] its transcript. */
export const PART_REPLY = "## Chapter from the model\n\nThe preacher told a story about a gift [2]. Faith receives it [1, 2]. Not a source [9].\n\n### Questions\n\n1. What is grace? [1-2]";

export interface FakeCall { readonly url: string; readonly method: string; readonly authorization: string | null; readonly userAgent: string | null; readonly body: unknown }

/** A Muse request as the server would read it: each part's headers, the request JSON, and the WAV's format and samples. */
export interface MuseUpload {
  readonly requestHeaders: string;
  readonly audioHeaders: string;
  readonly request: Record<string, unknown>;
  readonly wav: { readonly riff: string; readonly format: number; readonly channels: number; readonly rate: number; readonly bits: number; readonly samples: Int16Array };
}

export async function readMuseUpload(body: Blob, contentType: string): Promise<MuseUpload> {
  const boundary = /boundary=(.+)$/u.exec(contentType)![1]!;
  const bytes = new Uint8Array(await body.arrayBuffer());
  const text = new TextDecoder("latin1").decode(bytes);
  const parts = new Map<string, { headers: string; start: number; end: number }>();
  let at = text.indexOf(`--${boundary}\r\n`);
  while (at >= 0) {
    const headersEnd = text.indexOf("\r\n\r\n", at);
    const next = text.indexOf(`\r\n--${boundary}`, headersEnd);
    const headers = text.slice(text.indexOf("\r\n", at) + 2, headersEnd);
    parts.set(/name="([^"]+)"/u.exec(headers)![1]!, { headers, start: headersEnd + 4, end: next });
    at = text.startsWith("--", next + 4 + boundary.length) ? -1 : next + 2;
  }
  const request = parts.get("request")!;
  const audio = parts.get("audio")!;
  const view = new DataView(bytes.buffer, audio.start, audio.end - audio.start);
  const samples = new Int16Array(bytes.slice(audio.start + 44, audio.end).buffer);
  return {
    requestHeaders: request.headers,
    audioHeaders: audio.headers,
    request: JSON.parse(text.slice(request.start, request.end)) as Record<string, unknown>,
    wav: { riff: text.slice(audio.start, audio.start + 4), format: view.getUint16(20, true), channels: view.getUint16(22, true), rate: view.getUint32(24, true), bits: view.getUint16(34, true), samples },
  };
}

/** The fake transcription server's address, as an admin would enter it. */
export const SERVER_URL = "https://whisper.example.org/v1";

/** The admin's Hugging Face Space, and where its Gradio app answers. */
export const SPACE_ID = "ammonsfarm/transcript-speakers";
export const SPACE_HOST = "https://ammonsfarm-transcript-speakers.hf.space";

/**
 * The Space's `.json` for TRANSCRIPT_SEGMENTS: each sentence with its words
 * and speaker, as the real Space writes it.
 */
export function spaceDocument(sourceFile: string) {
  return {
    source_file: sourceFile, duration_seconds: 11, asr_model: "openai/whisper-large-v3-turbo",
    diarization_model: "pyannote/speaker-diarization-community-1", speakers: ["Speaker 1"],
    sentences: TRANSCRIPT_SEGMENTS.map((segment) => ({
      speaker: "Speaker 1", start: segment.start, end: segment.end, text: segment.text,
      words: segment.text.split(" ").map((word, index) => ({ word, start: segment.start + index, end: segment.start + index + 0.5, speaker: "Speaker 1" })),
    })),
  };
}

/** A fake Gradio Space: the Hub's record of it, its API info, upload, a job that completes, and its .json output. */
function spaceResponse(url: string, body: unknown): Response | null {
  if (url === `https://huggingface.co/api/spaces/${SPACE_ID}`) {
    return Response.json({ id: SPACE_ID, host: SPACE_HOST, subdomain: "ammonsfarm-transcript-speakers", private: true, sdk: "gradio", runtime: { stage: "RUNNING" } });
  }
  if (!url.startsWith(SPACE_HOST)) return null;
  const path = url.slice(SPACE_HOST.length);
  if (path === "/gradio_api/info") {
    const parameter = (name: string) => ({ parameter_name: name });
    return Response.json({ named_endpoints: { "/transcribe": { parameters: ["file_path", "mic_path", "language_label", "num_speakers", "speaker_names"].map(parameter) } } });
  }
  if (path === "/gradio_api/upload") return Response.json([`/tmp/gradio/in/${(body as ServerUpload).file.name}`]);
  if (path === "/gradio_api/call/transcribe") return Response.json({ event_id: "event-1" });
  if (path === "/gradio_api/call/transcribe/event-1") {
    const file = (name: string) => ({ path: `/tmp/gradio/out/${name}`, url: `${SPACE_HOST}/gradio_api/file=/tmp/gradio/out/${name}`, size: 100, orig_name: name, mime_type: null, is_stream: false, meta: { _type: "gradio.FileData" } });
    const outputs = ["Speaker 1:\n[00:00:00] Welcome. church.\n", ["sermon.txt", "sermon.srt", "sermon.json", "sermon_words.csv"].map(file), "Done."];
    return new Response(`event: heartbeat\ndata: null\n\nevent: heartbeat\ndata: null\n\nevent: complete\ndata: ${JSON.stringify(outputs)}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
  }
  if (path === "/gradio_api/file=/tmp/gradio/out/sermon.json") return Response.json(spaceDocument("sermon.mp3"));
  return new Response("not found", { status: 404 });
}

/** A transcription server request as the server would read it: the form fields, and the file's name, type and bytes. */
export interface ServerUpload {
  readonly fields: Record<string, string>;
  readonly file: { readonly name: string; readonly type: string; readonly bytes: Uint8Array };
  /** True when the body came as a stream, as it must for long sermons. */
  readonly streamed: boolean;
}

async function readServerUpload(body: BodyInit, contentType: string): Promise<ServerUpload> {
  const form = await new Response(body, { headers: { "Content-Type": contentType } }).formData();
  const fields: Record<string, string> = {};
  let file: ServerUpload["file"] | null = null;
  for (const [name, value] of form) {
    if (typeof value === "string") fields[name] = value;
    else file = { name: value.name, type: value.type, bytes: new Uint8Array(await value.arrayBuffer()) };
  }
  return { fields, file: file!, streamed: body instanceof ReadableStream };
}

/** Muse hears two turns in any part with sound, its first and second half, and nothing in silence. */
function museReply(upload: MuseUpload) {
  const ms = Math.round(upload.wav.samples.length / upload.wav.rate * 1000);
  if (upload.wav.samples.every((sample) => sample === 0)) return { sessionId: "s", transcript: "", audioDurationMs: ms, turns: [] };
  const half = Math.round(ms / 2);
  return {
    sessionId: "s", transcript: "First half. Second half.", audioDurationMs: ms,
    turns: [{ turnId: 0, startMs: 0, endMs: half, transcript: " First half. " }, { turnId: 1, startMs: half, endMs: ms, transcript: "Second half." }],
  };
}

/** The samples of a WAV file sent to the fake transcription server. */
export function wavSamples(bytes: Uint8Array): Int16Array {
  return new Int16Array(bytes.slice(44).buffer);
}

/**
 * A whisper-style server in verbose_json: silence comes back empty; a WAV part
 * with sound is heard as its first and second half, timed from the part's
 * start; any other file (a whole MP3) is Mistral's transcript.
 */
function serverReply(upload: ServerUpload) {
  const segment = (id: number, text: string, start: number, end: number) => ({ id, text, start, end, tokens: [], avg_logprob: -0.2 });
  if (upload.file.type !== "audio/wav") return { task: "transcribe", language: "en", duration: 11, text: "full", segments: TRANSCRIPT_SEGMENTS.map((item, id) => segment(id, item.text, item.start, item.end)) };
  const samples = wavSamples(upload.file.bytes);
  if (samples.every((sample) => sample === 0)) return { text: "" };
  const seconds = samples.length / 16_000;
  return { task: "transcribe", language: "en", duration: seconds, text: " First half. Second half.", segments: [segment(0, " First half.", 0, seconds / 2), segment(1, " Second half.", seconds / 2, seconds)] };
}

/**
 * Replaces global fetch with fake podcast, OpenAI, Mistral and Resend endpoints.
 * `fail` maps a URL prefix to an HTTP status to return instead.
 */
export function fakeProviders(fail: Record<string, number> = {}): { calls: FakeCall[]; restore(): void } {
  const original = globalThis.fetch;
  const calls: FakeCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? JSON.parse(init.body)
      : init.body instanceof Blob && url === "https://api.meta.ai/v1/asr/transcribe" ? await readMuseUpload(init.body, headers.get("Content-Type") ?? "")
        : init.body && (url.startsWith(SERVER_URL) || url === `${SPACE_HOST}/gradio_api/upload`) ? await readServerUpload(init.body, headers.get("Content-Type") ?? "") : null;
    calls.push({ url, method: init.method ?? "GET", authorization: headers.get("Authorization"), userAgent: headers.get("User-Agent"), body });
    const failure = Object.entries(fail).find(([prefix]) => url.startsWith(prefix));
    if (failure) return new Response("{\"error\":\"nope\"}", { status: failure[1] });
    if (url.startsWith("https://cdn.example.org/")) return new Response(AUDIO_BYTES, { headers: { "Content-Type": "audio/mpeg", "Content-Length": String(AUDIO_BYTES.byteLength) } });
    const greek = /^https:\/\/raw\.githubusercontent\.com\/Faithlife\/SBLGNT\/master\/data\/sblgnt\/text\/(\w+)\.txt$/u.exec(url);
    if (greek) return new Response(GREEK_FILES[greek[1]!] ?? `TITLE\n${greek[1]} 1:1\tλόγος \n`);
    const hebrew = /^https:\/\/tanach\.us\/Books\/(\w+)\.xml$/u.exec(url);
    if (hebrew) return new Response(hebrewBook(HEBREW_FILES[hebrew[1]!] ?? `<c n="1"><v n="1"><w>דָּבָר</w></v></c>`));
    if (url === BIBLE.url) return new Response(BIBLE_ZIP, { headers: { "Content-Type": "application/zip" } });
    if (url === FEED_URL) return new Response(FEED_XML, { headers: { "Content-Type": "application/rss+xml" } });
    if (url.endsWith("/chat/completions")) {
      const messages = (body as { messages?: { role: string; content: string }[] } | null)?.messages ?? [];
      const system = messages.find((message) => message.role === "system")?.content ?? "";
      const user = messages.find((message) => message.role === "user")?.content ?? "";
      const content = system.includes("You are a transcript editor") ? cleanupReply(user)
        : system.includes("who preached each sermon") ? speakerReply(user)
        : system.includes("main Bible passage each sermon preaches from") ? mainTextReply(user)
        : system.includes("You plan documents") ? (system.includes("so plan a single part") ? PLAN_SINGLE_REPLY : PLAN_REPLY)
        : system.includes("one part of a longer document") ? PART_REPLY
          : system.includes("Markdown document") ? DOCUMENT_REPLY
            : system.includes("numbered sources") ? ANSWER_REPLY : system ? SUMMARY_REPLY : "OK";
      return Response.json({ choices: [{ message: { content } }] });
    }
    if (url === "https://api.openai.com/v1/embeddings") {
      const input = (body as { input?: unknown } | null)?.input;
      const count = Array.isArray(input) ? input.length : 1;
      return Response.json({ data: Array.from({ length: count }, (_unused, index) => ({ index, embedding: Array(1536).fill(0.01) })) });
    }
    if (url === "https://api.mistral.ai/v1/audio/transcriptions") return Response.json({ text: "full", segments: TRANSCRIPT_SEGMENTS });
    if (url === "https://api.meta.ai/v1/asr/transcribe") return Response.json(museReply(body as MuseUpload));
    if (url === `${SERVER_URL}/audio/transcriptions`) return Response.json(serverReply(body as ServerUpload));
    const space = spaceResponse(url, body);
    if (space) return space;
    if (url === "https://api.mistral.ai/v1/models") return Response.json({ data: [] });
    if (url === "https://api.openai.com/v1/models") return Response.json({ data: ["gpt-test", "gpt-5-mini", "o3", "text-embedding-3-small", "gpt-4o-transcribe"].map((id) => ({ id })) });
    if (url === "https://api.meta.ai/v1/models") return Response.json({ data: [{ id: "muse-test" }, { id: "muse-two" }] });
    if (url === "https://api.resend.com/emails") return Response.json({ id: "email-1" });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

export const PROVIDERS = {
  llm: { provider: "openai", model: "gpt-test", apiKey: "sk-llm-key-1234" },
  embeddings: { apiKey: "" },
  transcription: { apiKey: "mistral-key-5678" },
  muse: { provider: "muse", apiKey: "muse-key-4321" },
  server: { provider: "server", baseUrl: SERVER_URL, model: "Systran/faster-whisper-large-v3", apiKey: "" },
  huggingface: { provider: "huggingface", space: `https://huggingface.co/spaces/${SPACE_ID}`, language: "English", apiKey: "hf_space_token_1357" },
  email: { intent: "save", from: "Grace Church <sermons@grace.example>", apiKey: "re_key_9999" },
};

export const SCHEDULE_FORM = { frequency: "weekly", weekday: "0", hour: "9", timeZone: "America/Chicago" };

/** Runs the whole setup wizard (importing `count` episodes) and returns the admin's session cookie. */
export async function completeSetup(app: TestApp, options: { email?: boolean; count?: number; stopBefore?: string } = {}): Promise<string> {
  const providers = fakeProviders();
  try {
    const created = await app.request("/setup", { form: ADMIN });
    const cookie = cookieFrom(created);
    const steps: [string, Record<string, string>, string][] = [
      ["/setup/ministry", MINISTRY, "/setup/podcast"],
      ["/setup/podcast", { intent: "save", feedUrl: FEED_URL }, "/setup/llm"],
      ["/setup/llm", PROVIDERS.llm, "/setup/embeddings"],
      ["/setup/embeddings", PROVIDERS.embeddings, "/setup/transcription"],
      ["/setup/transcription", PROVIDERS.transcription, "/setup/email"],
      ["/setup/email", options.email ? PROVIDERS.email : { intent: "skip" }, "/setup/import"],
      ["/setup/import", { count: String(options.count ?? 0), ...SCHEDULE_FORM }, "/admin/episodes"],
    ];
    for (const [path, form, next] of steps) {
      if (path === options.stopBefore) break;
      const response = await app.request(path, { form, cookie });
      if (response.headers.get("Location") !== next) throw new Error(`${path} went to ${response.status} ${response.headers.get("Location")}, expected ${next}`);
    }
    return cookie;
  } finally {
    providers.restore();
  }
}

/** Runs workflow steps inline, like a Workflow run with no retries. */
export const inlineStep: PipelineStep = { do: (_name, _config, callback) => callback(), sleep: async () => undefined };

/** Runs every document workflow started so far, as Workflows would in the background. */
export async function runDocuments(app: TestApp): Promise<void> {
  for (const run of app.documentRuns.created.splice(0)) await writeDocument(app.env, inlineStep, run.params.documentId);
}

/** A finished site with both feed episodes processed. Leaves fake providers installed. */
export async function indexedSite(): Promise<{ app: TestApp; cookie: string; ids: string[]; providers: ReturnType<typeof fakeProviders>; restore(): void }> {
  const app = createApp();
  const providers = fakeProviders();
  const cookie = await completeSetup(app, { count: 2 });
  const { results } = await app.env.DB.prepare("SELECT id FROM episodes ORDER BY published_at DESC").all<{ id: string }>();
  const ids = results.map((row) => row.id);
  for (const id of ids) await runEpisode(app.env, inlineStep, id);
  return { app, cookie, ids, providers, restore: providers.restore };
}

/**
 * Adds a model to a built-in provider (with a key) and makes it the choice for every job,
 * as the setup wizard does for the first one.
 */
export async function configureLlm(env: AppEnv, options: { provider?: string; model?: string; efforts?: readonly ReasoningEffort[]; effort?: ReasoningEffort | null } = {}): Promise<void> {
  const provider = options.provider ?? "meta";
  const model = options.model ?? "muse";
  const efforts = options.efforts ?? ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
  await putKey(env.DB, SECRET, `llm:${provider}`, "test-key-0000");
  await saveModel(env.DB, { providerId: provider, modelId: model, label: model, efforts, defaultEffort: efforts.includes("low") ? "low" : null, contextWindow: null, enabled: true });
  const choice = { provider, model, effort: options.effort ?? null };
  await saveDefaults(env.DB, { summary: choice, chat: choice, document: choice });
}
