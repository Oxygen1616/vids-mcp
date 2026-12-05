#!/usr/bin/env node
import { PLAYBOOK } from "./playbook.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { randomBytes, randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { HOME_DIR } from "./chrome.js";
import { OUTPUT_ROOT, addCaptions, blurBox, planCheck, switchAccount, clearScenes, cornerPresenter, placeLayer, seekTo, setSound, splitScene, uploadMedia, customAvatar, finishCustomAvatar, exportVideo, extendClip, generateClip, makeMusic, upscaleClip, insertClip, listAvatars, makeAvatar, makeVoiceover, listVoices, newVideo, openVideo, prepareClip, prepareScript, sheetClips, syncSheetClips, status } from "./vids.js";

// A stray rejected promise must never take the whole tool down (one did, mid-validation).
process.on("unhandledRejection", (err) => console.error("vids-mcp: unhandled rejection:", err));

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
const reply = async (work: Promise<unknown>): Promise<ToolResult> => {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await work, null, 2) }] };
  } catch (err) {
    return { content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }, null, 2) }], isError: true };
  }
};

// Browser steps run one at a time: two tools clicking in the same Vids tab at once would trip over each other.
let chain: Promise<unknown> = Promise.resolve();
const serial = <T>(work: () => Promise<T>): Promise<T> => {
  const next = chain.then(work, work);
  chain = next.catch(() => undefined);
  return next;
};

// Apps stop waiting on a tool after about a minute, and a clip can take longer. A slow call answers within 45 s with a
// task id and keeps working; vids_wait collects the result (the same arrangement as flow-mcp's flow_wait).
const PATIENCE_MS = Number(process.env.VIDS_MCP_PATIENCE_MS ?? 45_000);
type Task = { task_id: string; tool: string; status: "running" | "done" | "failed"; result?: unknown; error?: string };
const tasks = new Map<string, Task>();
const patient = async (tool: string, work: Promise<unknown>): Promise<unknown> => {
  const task: Task = { task_id: `task-${randomUUID().slice(0, 8)}`, tool, status: "running" };
  const settled = work.then(
    (r) => ((task.status = "done"), (task.result = r)),
    (e) => ((task.status = "failed"), (task.error = e instanceof Error ? e.message : String(e))),
  );
  let timer: NodeJS.Timeout | undefined;
  const first = await Promise.race([settled.then(() => "settled" as const), new Promise<"late">((r) => (timer = setTimeout(() => r("late"), PATIENCE_MS)))]);
  clearTimeout(timer);
  if (first === "settled") return work;
  tasks.set(task.task_id, task);
  return { still_working: true, task_id: task.task_id, note: `Vids is still on it - not a failure. Call vids_wait with task_id "${task.task_id}", and do not call ${tool} again.` };
};

const video = z.string().optional().describe("Vids video link or id to work in. Default: the video already open in the Vids tab.");

function createMcpServer(): McpServer {
  const server = new McpServer({ name: "vids-mcp", version: "0.1.0" });

server.registerTool(
  "vids_status",
  { description: "Check the Google Vids session: signed in or not, which account, and the video open in the Vids tab. Call this first. It also returns the playbook, starting with the questions to ask the user before generating any video: answer nothing on their behalf.", inputSchema: {} },
  async () => reply(serial(async () => ({ ...(await status()), playbook: PLAYBOOK }))),
);

server.registerTool(
  "vids_account",
  {
    description: "Switch which signed-in Google account the Vids tools work in (Chrome can hold several). account: an email, a name, or the account number (0 = the first). Free. Signing in to a new account is the user's to do, by hand.",
    inputSchema: { account: z.string().min(1) },
  },
  async (a) => reply(serial(() => switchAccount(a))),
);

server.registerTool(
  "vids_plan",
  {
    description: "Read what this Google account's Vids plan allows, without making anything: clips left this month, clip length, resolutions (free plans: 720p only), which modes work (free plans: no Edit), whether an uploaded video can be extended (free plans: no; a clip Vids generated can be), and whether music, avatars and voiceovers are offered (free plans: no music). Call it before planning a film. Needs a video open.",
    inputSchema: { video },
  },
  async (a) => reply(serial(() => planCheck(a))),
);

server.registerTool(
  "vids_new_video",
  {
    description: "Make a new, empty Google Vids video (saved to the user's Drive straight away) and open it. Free.",
    inputSchema: { title: z.string().max(200).optional().describe("Name for the video. Default: Untitled video.") },
  },
  async ({ title }) => reply(serial(() => newVideo(title))),
);

server.registerTool(
  "vids_open",
  { description: "Open an existing Google Vids video by link or id.", inputSchema: { video: z.string().describe("Vids video link or id.") } },
  async (a) => reply(serial(() => openVideo(a.video))),
);

server.registerTool(
  "vids_avatars",
  { description: "List the avatars Vids offers (the user's own 'Me', custom avatars, Realistic / 3D Cartoon / 2D Cartoon presets) with each one's voice.", inputSchema: { video } },
  async (a) => reply(serial(() => listAvatars(a.video))),
);

server.registerTool(
  "vids_voices",
  { description: "List the voiceover voices Vids offers (Gemini TTS), with a short description of each.", inputSchema: { video } },
  async (a) => reply(serial(() => listVoices(a.video))),
);

server.registerTool(
  "vids_prepare_clip",
  {
    description:
      "Fill in Vids' AI video clip composer and stop before Generate, returning a screenshot to check. Modes: create (text to video, with optional ingredient images), edit (change an existing video), animate (a picture to video), extend (continue a video). Spends nothing; vids_generate_clip makes the clip.",
    inputSchema: {
      video,
      mode: z.enum(["create", "edit", "animate", "extend"]).default("create"),
      prompt: z.string().min(1).max(4000).describe("What should happen, as in Flow: one continuous shot, timed actions, any spoken lines in quotes."),
      file: z.string().optional().describe("edit/extend: the video file to start from; animate: the picture, or a video to continue from its exact last frame (no cut). Absolute path."),
      ingredients: z.array(z.string()).max(3).optional().describe("create: reference images (characters, products), absolute paths."),
      resolution: z.enum(["720p", "1080p"]).optional(),
      aspect: z.enum(["landscape", "portrait"]).optional(),
      seconds: z.number().min(3).max(15).optional().describe("Clip length, 3-15 s. Default 10."),
    },
  },
  async (a) => reply(serial(() => prepareClip(a))),
);

server.registerTool(
  "vids_prepare_script",
  {
    description: "Type a script into Vids' AI avatar or AI voiceover panel for the current scene and stop before generating, returning a screenshot. Spends nothing.",
    inputSchema: { video, panel: z.enum(["avatar", "voiceover"]), script: z.string().min(1).max(5000) },
  },
  async (a) => reply(serial(() => prepareScript(a))),
);

const clipSettings = {
  resolution: z.enum(["720p", "1080p"]).optional(),
  aspect: z.enum(["landscape", "portrait"]).optional(),
  seconds: z.number().min(3).max(15).optional().describe("Clip length, 3-15 s. Default 10. For extend: the seconds ADDED, and Vids added only about 10 s when set to 15 (2026-11-07)."),
};
const project = z.string().default("Vids").describe("Folder under ~/vids-mcp-out for the downloaded clips.");

server.registerTool(
  "vids_generate_clip",
  {
    description:
      "Generate an AI video clip in Google Vids (model Omni, 720p or 1080p, 3-15 s) and download it as clip-NN.mp4. Uses the user's Vids AI allowance: get their OK first. Modes: create (text to video, optional ingredient images), edit (change a video file), animate (a picture to video), extend (continue a video file). A 4 s 720p clip took about 27 s. insert: true also puts it into the current scene.",
    inputSchema: {
      video,
      project,
      mode: z.enum(["create", "edit", "animate", "extend"]).default("create"),
      prompt: z.string().min(1).max(4000),
      file: z.string().optional().describe("edit/extend: the video file; animate: the picture, or a video to continue from its exact last frame (no cut). Absolute path."),
      ingredients: z.array(z.string()).max(3).optional().describe("create: up to 3 reference images, absolute paths."),
      avatar: z.string().optional().describe("create: a Vids avatar (from vids_avatars, e.g. Mia, or Me) as the clip's character; call it @Mia in the prompt."),
      ...clipSettings,
      insert: z.boolean().default(false),
      on_screen_text: z.boolean().optional().describe("true when words SHOULD appear in the picture. By default every prompt forbids subtitles, labels and any on-screen text."),
    },
  },
  async (a) => reply(patient("vids_generate_clip", serial(() => generateClip(a)))),
);

server.registerTool(
  "vids_extend_clip",
  {
    description:
      "Continue the newest clip made in this Vids session (or a video `file`): Vids returns the whole clip plus the new seconds as one seamless clip (10 s + 10 s = 19.86 s, the original frames unchanged), downloaded as clip-NN.mp4. Vids only extends clips of up to 10 s; for a longer `file` the tool extends its last 10 s and joins it back on, so a clip can keep growing. Uses the Vids AI allowance: get the user's OK first. The sheet empties on a page reload, so extend right after generating or pass `file`. Each step only sees the last 10 s and takes no reference picture, so small details (hair) drift over several steps: describe every character word for word in each prompt and keep faces big. Never ask for a turn while the camera travels with the subject (it reads as a sideways slide); change the place around them instead.",
    inputSchema: { video, project, index: z.number().int().min(1).optional().describe("Which clip in the AI video sheet to extend, 1 = the first (vids_clips lists them). Default: the newest. Use it to redo an extend from the same clip."), prompt: z.string().min(1).max(4000).describe("What happens next."), same_people: z.boolean().optional().describe("Default true: the prompt is opened with a line asking Vids to keep every person exactly as they look. false leaves it out, to test whether that line is behind a refusal."), file: z.string().optional(), remind: z.object({ file: z.string().optional().describe("Video holding the shot. Default: the clip being extended."), from: z.number().min(0).describe("Where the shot starts, in seconds."), seconds: z.number().min(0.5).max(4).describe("How long it lasts."), crop: z.string().regex(/^\d+:\d+:\d+:\d+$/).optional().describe("ffmpeg crop w:h:x:y, to make the face bigger.") }).optional().describe("Use when the character's face is not visible in the last 10 s of `file`, so Vids would have to invent it. Opens what Vids sees with this short silent shot of the character; the shot is cut off the result and never reaches the film. Say in the prompt that the video opens with a close-up showing how the character looks and that the new footage continues from its last moment."), seconds: clipSettings.seconds, resolution: clipSettings.resolution, aspect: clipSettings.aspect.describe("Default: the shape of `file` (portrait when it is taller than wide)."), insert: z.boolean().default(false) },
  },
  async (a) => reply(patient("vids_extend_clip", serial(() => extendClip(a)))),
);

server.registerTool(
  "vids_clips",
  { description: "List the clips generated in this Vids session that are still in the AI video sheet (newest last), with their length.", inputSchema: { video } },
  async (a) => reply(serial(() => sheetClips(a.video))),
);

server.registerTool(
  "vids_insert_clip",
  { description: "Put a generated clip from the AI video sheet into the current scene of the video. Default: the newest. Free.", inputSchema: { video, index: z.number().int().min(1).optional().describe("1 = the first clip in the sheet.") } },
  async (a) => reply(serial(() => insertClip(a))),
);

server.registerTool(
  "vids_avatar",
  {
    description:
      "Make a talking AI avatar video in Google Vids from a script (at most 800 characters, about 60 s) and download it as avatar-NN.mp4. It lands in the current scene (new_scene: true puts it in a scene of its own). Uses the Vids avatar allowance (about 25 a month). A 9 s script took about 97 s.",
    inputSchema: {
      video,
      project,
      script: z.string().min(1).max(800).describe("What the avatar says. Type '[' in Vids for audio tags such as pauses or emotions."),
      avatar: z.string().optional().describe("Avatar name from vids_avatars (e.g. Sofia, Mia). The personal 'Me' avatar is only offered in AI clips (vids_generate_clip). Default: the one already chosen."),
      new_scene: z.boolean().default(false),
      audio_tags: z.boolean().default(false).describe("Let Gemini add delivery tags (pauses, emotions) to the script first; needs 15+ words."),
    },
  },
  async (a) => reply(patient("vids_avatar", serial(() => makeAvatar(a)))),
);

server.registerTool(
  "vids_custom_avatar",
  {
    description:
      "Design a new custom AI avatar in Google Vids from a description (gender, age, outfit, details), pick one of Vids' four portraits, optionally refine it, name it and give it a voice. It is saved with the video and works in vids_avatar afterwards.",
    inputSchema: {
      video,
      name: z.string().min(1).max(60),
      gender: z.enum(["male", "female", "any"]).optional(),
      age: z.enum(["young adult", "adult", "middle-aged", "senior"]).optional(),
      outfit: z.enum(["casual", "business casual", "formal"]).optional(),
      racial_background: z.string().optional().describe("Vids opens this form with random choices, so set it: 'Black / African Descent', 'East Asian', 'Hispanic / Latino', 'Middle Eastern', 'Pacific Islander', 'South Asian', 'Southeast Asian', 'White / European Descent' or 'Any'."),
      portraits_only: z.boolean().default(false).describe("Stop at the four portraits, save them as images for the user to choose from, and leave the form open. Then call vids_custom_avatar_finish."),
      project: z.string().optional().describe("Folder for the saved portraits."),
      details: z.string().max(5000).optional().describe("Hair, face, accessories, clothes, background."),
      option: z.number().int().min(1).max(4).default(1).describe("Which of the four portraits to keep (the reply lists their captions)."),
      refine: z.string().max(1000).optional().describe("A tweak to the chosen portrait, e.g. 'make her hair a little shorter'."),
      voice: z.string().optional().describe("Voice name from vids_voices."),
    },
  },
  async (a) => reply(patient("vids_custom_avatar", serial(() => customAvatar(a)))),
);

server.registerTool(
  "vids_custom_avatar_finish",
  {
    description: "Finish an avatar started with vids_custom_avatar portraits_only: keep the portrait the user picked, optionally refine it, name it, give it a voice and save it. The Vids tab must still be on the portraits.",
    inputSchema: {
      video,
      name: z.string().min(1).max(60),
      option: z.number().int().min(1).max(4).describe("Which portrait the user picked."),
      refine: z.string().max(1000).optional(),
      voice: z.string().optional().describe("Voice name from vids_voices."),
    },
  },
  async (a) => reply(patient("vids_custom_avatar_finish", serial(() => finishCustomAvatar(a)))),
);

server.registerTool(
  "vids_clear_scenes",
  { description: "Delete every scene of the video except the last, with everything on them, such as voiceover samples. The last scene stays. Vids' Undo can bring them back.", inputSchema: { video } },
  async (a) => reply(serial(() => clearScenes(a))),
);

server.registerTool(
  "vids_voiceover",
  {
    description:
      "Make a Gemini TTS voiceover in Google Vids (at most 2,500 characters, about 2.5 minutes) for the current scene and download it as voiceover-NN.wav. Replaces a voiceover already in that scene (new_scene: true starts a new one). The scene stretches to the voiceover's length. 2,406 characters took about 18 s.",
    inputSchema: {
      video,
      project,
      script: z.string().min(1).max(2500).describe("Plain text, no emojis or symbols. Type '[' in Vids for audio tags."),
      voice: z.string().optional().describe("Voice name from vids_voices (e.g. Tova, Nyla, Holt). Default: the one already chosen."),
      new_scene: z.boolean().default(false),
      audio_tags: z.boolean().default(false).describe("Let Gemini add delivery tags (pauses, emotions) to the script first; needs 15+ words."),
    },
  },
  async (a) => reply(patient("vids_voiceover", serial(() => makeVoiceover(a)))),
);

server.registerTool(
  "vids_upscale",
  {
    description: "Upscale a generated clip in the AI video sheet to 1920x1080 (default: the newest) and download it as clip-NN-1080p.mp4. About 40 s for a 10 s clip.",
    inputSchema: { video, project, index: z.number().int().min(1).optional().describe("1 = the first clip in the sheet. Default: the newest.") },
  },
  async (a) => reply(patient("vids_upscale", serial(() => upscaleClip(a)))),
);

server.registerTool(
  "vids_music",
  {
    description: "Generate a song with Lyria 3.5 in Google Vids and download it as music-NN.wav: a 30 s clip or a full song (about 3 min), with or without vocals. A full song took about 30 s. insert: true adds it to the video.",
    inputSchema: {
      video,
      project,
      prompt: z.string().min(1).max(2000).describe("Genre, mood, instruments - or your own lyrics."),
      length: z.enum(["30s", "full"]).default("30s"),
      instrumental: z.boolean().default(true),
      insert: z.boolean().default(false),
    },
  },
  async (a) => reply(patient("vids_music", serial(() => makeMusic(a)))),
);

server.registerTool(
  "vids_captions",
  {
    description: "Add Vids' own styled captions (Vids transcribes the speech) to all scenes or the current one. style: words from a style's description, e.g. 'yellow emphasis' or 'green highlight'; the reply lists every style. They are burned into vids_export's MP4.",
    inputSchema: { video, style: z.string().optional(), scope: z.enum(["all", "current"]).default("all") },
  },
  async (a) => reply(serial(() => addCaptions(a))),
);

const at = z.number().min(0).optional().describe("Move the playhead here first (seconds). Layers belong to the scene at the playhead.");
const corner = z.enum(["bottom_right", "bottom_left", "top_right", "top_left"]);

server.registerTool(
  "vids_seek",
  { description: "Move the playhead to a time and list the scenes and the layers in the scene there. Free.", inputSchema: { video, seconds: z.number().min(0) } },
  async (a) => reply(serial(() => seekTo(a))),
);

server.registerTool(
  "vids_split_scene",
  { description: "Split the scene at a time, keeping an avatar's sound intact (Scene > Split scene at playhead), so the two parts can have different layouts. Free.", inputSchema: { video, at: z.number().min(0).describe("Where to split, in seconds.") } },
  async (a) => reply(serial(() => splitScene(a))),
);

server.registerTool(
  "vids_upload",
  {
    description: "Upload a video, picture or sound file from this computer into the scene at the playhead (Insert > Upload). The scene grows to fit it. Returns its layer name for vids_place and vids_sound. Free.",
    inputSchema: { video, file: z.string().describe("Absolute path."), at, timeout_seconds: z.number().min(10).max(1800).optional() },
  },
  async (a) => reply(patient("vids_upload", serial(() => uploadMedia(a)))),
);

server.registerTool(
  "vids_place",
  {
    description: "Arrange one layer of the scene at the playhead, in exact pixels on the stage (1920x1080 for 16:9): order, fill the frame, cut to a circle, size and position. Free. Returns a screenshot to check.",
    inputSchema: {
      video,
      at,
      layer: z.string().describe("The layer's name on the timeline: the file name, or \"Video\" for an avatar. vids_seek lists them."),
      order: z.enum(["back", "front"]).optional(),
      fill: z.boolean().optional().describe("Fill the whole frame, keeping the shape."),
      circle: z.boolean().optional().describe("Mask to an oval and crop the sides in, centred, to a true circle."),
      width: z.number().min(10).max(4000).optional().describe("Width in stage pixels; the shape is kept."),
      corner: corner.optional(),
      margin: z.number().min(0).max(500).optional().describe("Gap from the corner in stage pixels. Default 40."),
      x: z.number().optional(),
      y: z.number().optional(),
    },
  },
  async (a) => reply(patient("vids_place", serial(() => placeLayer(a)))),
);

server.registerTool(
  "vids_sound",
  {
    description: "Set one track's sound: mute, volume, fades and automatic ducking. For music under a voice, keep the music at 100% with ducking \"background\" and a fade_out: it sits at about -38 dB in the voice's pauses and comes back up when the voice stops, and an avatar needs nothing set. Vids' volume scale is very steep: 28% is already too low to hear. Free.",
    inputSchema: {
      video,
      at,
      layer: z.string().describe("The layer's name on the timeline."),
      mute: z.boolean().optional(),
      volume: z.number().min(0).max(100).optional().describe("Percent. Very steep: 28% is too low to hear."),
      fade_in: z.number().min(0).optional().describe("Seconds."),
      fade_out: z.number().min(0).optional().describe("Seconds."),
      ducking: z.enum(["off", "narrative", "background"]).optional().describe("narrative lowers other clips while this one plays; background lowers this one while narrative clips play."),
    },
  },
  async (a) => reply(patient("vids_sound", serial(() => setSound(a)))),
);

server.registerTool(
  "vids_corner_presenter",
  {
    description: "Build the presenter layout in one call, inside Vids: the avatar stays full frame for full_seconds, then shrinks to a circle in a corner over a background video that fills the frame, with the background's sound off. Run it with the avatar in the current scene, then vids_export. Free: it generates nothing. A background from Google's models carries a small mark at the bottom right, and the default corner and size cover it.",
    inputSchema: {
      video,
      background: z.string().describe("The background video file, absolute path."),
      presenter: z.string().optional().describe("The presenter's layer name. Default: the only layer in the scene."),
      full_seconds: z.number().min(0).optional().describe("How long the presenter stays full frame first. Default 0: in the corner from the start."),
      corner: corner.optional().describe("Default bottom_right."),
      size: z.number().min(100).max(1000).optional().describe("The circle's width in stage pixels. Default 400."),
      margin: z.number().min(0).max(500).optional().describe("Gap from the corner in stage pixels. Default 40."),
      mute_background: z.boolean().optional().describe("Default true."),
    },
  },
  async (a) => reply(patient("vids_corner_presenter", serial(() => cornerPresenter(a)))),
);

server.registerTool(
  "vids_blur",
  {
    description: "Blur a soft-edged box of a finished video on this computer, usually a watermark that nothing covers, and save it as <name>-blur.mp4. Default box: the small mark at the bottom right of a Vids avatar's full-frame shot. Hides the visible mark only: the invisible one stays, and platforms may still expect an AI label.",
    inputSchema: {
      file: z.string().describe("Absolute path."),
      from: z.number().min(0).optional().describe("Start, in seconds. Default: the start."),
      to: z.number().min(0).optional().describe("End, in seconds. Default: the end."),
      x: z.number().min(0).optional(),
      y: z.number().min(0).optional(),
      width: z.number().min(2).optional(),
      height: z.number().min(2).optional(),
      strength: z.number().min(1).max(60).optional().describe("Default 14."),
      name: z.string().optional().describe("Output file name."),
    },
  },
  async (a) => reply(patient("vids_blur", blurBox(a))),
);

server.registerTool(
  "vids_export",
  {
    description:
      "Render the whole Vids video (every scene, voiceovers and avatars included) and download it: MP4 at 1920x1080, 30 fps, with a subtitle track, or a GIF. Free. A 2:44 video took about 4 minutes; the call hands back a task id meanwhile.",
    inputSchema: { video, project, format: z.enum(["mp4", "gif"]).default("mp4"), name: z.string().optional().describe("File name. Default: export-NN.") },
  },
  async (a) => reply(patient("vids_export", serial(() => exportVideo(a)))),
);

server.registerTool(
  "vids_wait",
  { description: "Collect the result of a call that answered still_working. Comes back within about 40 s; call again while it is still running.", inputSchema: { task_id: z.string() } },
  async ({ task_id }) => {
    const deadline = Date.now() + Math.max(5_000, PATIENCE_MS - 5_000);
    while (Date.now() < deadline && tasks.get(task_id)?.status === "running") await new Promise((r) => setTimeout(r, 1000));
    return reply(Promise.resolve(tasks.get(task_id) ?? { task_id, status: "unknown", note: "This tool restarted since that call. Check the Vids tab before running it again." }));
  },
);

  return server;
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        fail(new Error("Body too large."));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => ok(Buffer.concat(chunks)));
    req.on("error", fail);
  });
}

const json = (res: ServerResponse, code: number, data: unknown) => {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
};

const STUDIO_HTML = fileURLToPath(new URL("../studio/index.html", import.meta.url));
const UPLOAD_DIR = join(HOME_DIR, "uploads");
const MIME: Record<string, string> = {
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".gif": "image/gif",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4",
};
const inside = (file: string, dir: string) => resolve(file).startsWith(resolve(dir) + sep);

function sendMedia(req: IncomingMessage, res: ServerResponse, file: string) {
  if (!(inside(file, OUTPUT_ROOT) || inside(file, HOME_DIR)) || !existsSync(file)) return json(res, 404, { error: "Not found." });
  const { size } = statSync(file);
  const type = MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
  const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
  if (range) {
    const start = range[1] ? Number(range[1]) : 0;
    const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    res.writeHead(206, { "content-type": type, "accept-ranges": "bytes", "content-range": `bytes ${start}-${end}/${size}`, "content-length": end - start + 1 });
    return createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { "content-type": type, "accept-ranges": "bytes", "content-length": size });
  createReadStream(file).pipe(res);
}

function listOutputFiles(dir: string, depth = 0): { path: string; name: string; size: number; mtimeMs: number; ext: string }[] {
  if (!existsSync(dir) || depth > 3) return [];
  const items: { path: string; name: string; size: number; mtimeMs: number; ext: string }[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "uploads") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      items.push(...listOutputFiles(full, depth + 1));
    } else {
      const ext = extname(entry.name).toLowerCase();
      if (MIME[ext]) {
        const st = statSync(full);
        items.push({ path: full, name: entry.name, size: st.size, mtimeMs: st.mtimeMs, ext });
      }
    }
  }
  return items.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 60);
}

const httpPort = process.env.VIDS_MCP_PORT ? Number(process.env.VIDS_MCP_PORT) : 0;
if (httpPort > 0) {
  mkdirSync(UPLOAD_DIR, { recursive: true });
  const bind = process.env.VIDS_MCP_BIND ?? "0.0.0.0";
  const pinned = process.env.VIDS_MCP_TOKEN?.trim();
  const token = pinned || randomBytes(24).toString("hex");
  const extraHosts = (process.env.VIDS_MCP_ALLOW_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  const allowAnyHost = extraHosts.includes("*");
  const allowedHosts = new Set([`127.0.0.1:${httpPort}`, `localhost:${httpPort}`, "127.0.0.1", "localhost", ...extraHosts]);
  for (const h of extraHosts) {
    if (h.includes(":")) allowedHosts.add(h.split(":")[0]);
  }

  const httpServer = createServer(async (req, res) => {
    try {
      if (!allowAnyHost && !allowedHosts.has(req.headers.host ?? "")) return json(res, 403, { error: "Bad host." });
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      if (req.method === "GET" && url.pathname === "/api/health") return json(res, 200, { name: "vids-mcp" });
      if (req.method === "GET" && url.pathname === "/") {
        if (existsSync(STUDIO_HTML)) {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
          return res.end(readFileSync(STUDIO_HTML, "utf8").replace("__VIDS_TOKEN__", token));
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(`<!doctype html><html><body style="font-family:sans-serif;background:#0f172a;color:#f8fafc;padding:2rem;"><h1>Vids MCP</h1><p>Streamable HTTP MCP endpoint: <code>/mcp</code></p></body></html>`);
      }

      const bearer = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
      const given = req.headers["x-vids-token"] ?? req.headers["x-flow-token"] ?? bearer ?? url.searchParams.get("token");
      if (given !== token) return json(res, 401, { error: "Missing or wrong token." });

      if (req.method === "GET" && url.pathname === "/media") return sendMedia(req, res, url.searchParams.get("path") ?? "");
      if (req.method === "GET" && url.pathname === "/api/files") {
        const merged = [...listOutputFiles(OUTPUT_ROOT), ...listOutputFiles(HOME_DIR)].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 60);
        return json(res, 200, { files: merged });
      }

      if (req.method === "POST" && url.pathname === "/api/upload") {
        const name = basename(url.searchParams.get("name") ?? "upload").replace(/[^\w.-]+/g, "_");
        const path = join(UPLOAD_DIR, `${randomBytes(4).toString("hex")}-${name}`);
        writeFileSync(path, await readBody(req, 200 * 1024 * 1024));
        return json(res, 200, { path });
      }

      if (req.method === "POST" && url.pathname.startsWith("/api/")) {
        const action = url.pathname.slice(5);
        const raw = (await readBody(req, 2 * 1024 * 1024)).toString("utf8") || "{}";
        const body = JSON.parse(raw) as Record<string, any>;
        const handlers: Record<string, () => Promise<unknown>> = {
          status: () => serial(() => status()),
          account: () => serial(() => switchAccount(body as any)),
          plan: () => serial(() => planCheck(body as any)),
          new_video: () => serial(() => newVideo(body.title)),
          open_video: () => serial(() => openVideo(body.video)),
          avatars: () => serial(() => listAvatars(body.video)),
          voices: () => serial(() => listVoices(body.video)),
          clips: () => serial(() => sheetClips(body.video)),
          sync_clips: () => serial(() => syncSheetClips(body as any)),
          insert_clip: () => serial(() => insertClip(body as any)),
          generate_clip: () => patient("vids_generate_clip", serial(() => generateClip(body as any))),
          extend_clip: () => patient("vids_extend_clip", serial(() => extendClip(body as any))),
          upscale: () => patient("vids_upscale", serial(() => upscaleClip(body as any))),
          avatar: () => patient("vids_avatar", serial(() => makeAvatar(body as any))),
          voiceover: () => patient("vids_voiceover", serial(() => makeVoiceover(body as any))),
          music: () => patient("vids_music", serial(() => makeMusic(body as any))),
          upload_media: () => patient("vids_upload", serial(() => uploadMedia(body as any))),
          export: () => patient("vids_export", serial(() => exportVideo(body as any))),
          wait: async () => {
            const deadline = Date.now() + Math.max(5_000, PATIENCE_MS - 5_000);
            while (Date.now() < deadline && tasks.get(body.task_id)?.status === "running") await new Promise((r) => setTimeout(r, 1000));
            return tasks.get(body.task_id) ?? { task_id: body.task_id, status: "unknown" };
          },
        };
        const fn = handlers[action];
        if (!fn) return json(res, 404, { error: `Unknown action: ${action}` });
        return json(res, 200, await fn());
      }

      if (url.pathname === "/mcp") {
        const mcp = createMcpServer();
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => {
          void transport.close();
          void mcp.close();
        });
        await mcp.connect(transport);
        const raw = req.method === "POST" ? (await readBody(req, 4 * 1024 * 1024)).toString("utf8") : "";
        return await transport.handleRequest(req, res, raw ? JSON.parse(raw) : undefined);
      }
      json(res, 404, { error: "Not found." });
    } catch (err) {
      json(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  httpServer.listen(httpPort, bind, () => {
    console.log(`vids-mcp listening on http://${bind}:${httpPort}/mcp`);
  });
} else {
  await createMcpServer().connect(new StdioServerTransport());
}
