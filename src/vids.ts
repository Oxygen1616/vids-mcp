import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { Locator, Page } from "playwright-core";
import { EDITOR_PATH, HOME_DIR, getVidsPage, inEnglish, noteAccount, useAccount, vidsAccount, vidsHome } from "./chrome.js";

// Everything below was mapped live on docs.google.com/videos (2026-10-30, a personal Google account with a Google AI
// plan): the home page, the editor's Insertion toolbar, the "AI video clip" side sheet and its Create / Edit / Animate /
// Extend tabs, the generation settings popover, the Avatars dialog, the AI avatar and AI voiceover side sheets and the
// "Select a voice" dialog.

const pause = (page: Page, ms: number) => page.waitForTimeout(ms);
export const SHOTS_DIR = join(HOME_DIR, "shots");

export type ClipMode = "create" | "edit" | "animate" | "extend";
const TAB: Record<ClipMode, string> = { create: "Create", edit: "Edit", animate: "Animate", extend: "Extend" };
// The file button on each tab; every one of them opens a plain file chooser.
const FILE_BUTTON: Record<ClipMode, string> = { create: "Ingredients", edit: "Add video", animate: "Add image", extend: "Add video" };

const PANELS = {
  ai_video: { button: "Generate an AI video clip", sheet: "AI video clip" },
  avatar: { button: "Generate an avatar", sheet: "AI avatar" },
  voiceover: { button: "Generate a voiceover", sheet: "AI voiceover" },
  music: { button: "Generate music", sheet: "Generate a song" },
  captions: { button: "Captions", sheet: "Captions" },
} as const;
export type PanelName = keyof typeof PANELS;

export function videoIdOf(ref: string): string {
  const m = ref.match(/\/videos\/(?:u\/\d+\/)?d\/([\w-]{20,})/) ?? ref.match(/^([\w-]{20,})$/);
  if (!m) throw new Error(`"${ref}" is not a Google Vids link or video id.`);
  return m[1];
}
const editorUrl = (id: string) => inEnglish(`https://docs.google.com/videos/u/${vidsAccount}/d/${id}/edit`);

async function shot(page: Page, name: string): Promise<string> {
  mkdirSync(SHOTS_DIR, { recursive: true });
  const file = join(SHOTS_DIR, `${new Date().toISOString().replace(/[:.]/g, "-")}-${name}.png`);
  await page.screenshot({ path: file });
  return file;
}

// Popups this driver opens (the settings popover, the Avatars dialog) close on Escape. Focus is moved off any text field
// first so the key is not swallowed by the prompt box.
async function dismiss(page: Page): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.()).catch(() => {});
  await page.keyboard.press("Escape");
  await pause(page, 500);
}

export async function status(): Promise<Record<string, unknown>> {
  const page = await getVidsPage();
  if (!/docs\.google\.com\/videos/.test(page.url())) await page.goto(inEnglish(vidsHome()), { waitUntil: "domcontentloaded" });
  await pause(page, 1500);
  const account = await page
    .getByRole("button", { name: /^Google Account:/ })
    .first()
    .getAttribute("aria-label", { timeout: 8000 })
    .catch(() => null);
  const signedIn = Boolean(account) && !/accounts\.google\.com/.test(page.url());
  const inEditor = EDITOR_PATH.test(page.url());
  return {
    signed_in: signedIn,
    account: account?.replace(/^Google Account:\s*/, "").replace(/\s+/g, " ").trim() ?? null,
    page: page.url(),
    video: inEditor
      ? {
          id: videoIdOf(page.url()),
          title: await page.getByRole("textbox", { name: "Rename" }).inputValue().catch(() => null),
          length: await page.getByRole("timer").first().innerText().catch(() => null),
        }
      : null,
    hint: signedIn ? undefined : SIGN_IN,
  };
}

const SIGN_IN = "Not signed in. Ask the user to sign in to their Google account, by hand, in the Chrome window this tool opened, and to keep that window open (minimized is fine). Then check again.";
// Signed out, every Vids address ends on Google's sign-in page. Say so at once instead of waiting for buttons that never come.
function mustBeSignedIn(page: Page): void {
  if (/^https:\/\/accounts\.google\.com\//.test(page.url())) throw new Error(SIGN_IN);
}

// A new, empty video in the user's Drive (Vids saves it straight away). Free.
export async function newVideo(title?: string): Promise<{ id: string; url: string; title: string }> {
  const page = await getVidsPage();
  await page.goto(inEnglish(vidsHome()), { waitUntil: "domcontentloaded" });
  mustBeSignedIn(page);
  // One account shows a "Blank video" button; another (no videos yet) shows only an unnamed "+" tile in the
  // "Recently used templates" list (seen 2026-11-06 on a second signed-in account).
  await page
    .getByRole("button", { name: "Blank video", exact: true })
    .or(page.getByRole("listbox", { name: "Recently used templates" }).getByRole("option"))
    .first()
    .click({ timeout: 20_000 });
  await page.waitForURL(/\/videos\/(?:u\/\d+\/)?d\/[\w-]+/, { timeout: 30_000 });
  noteAccount(page.url());
  // A new video can open under the "start creating" card, which hides the toolbar.
  await dismissStartChooser(page);
  await dismissNews(page);
  await page.getByRole("toolbar", { name: "Insertion" }).waitFor({ timeout: 30_000 });
  if (title) await rename(page, title);
  const id = videoIdOf(page.url());
  return { id, url: editorUrl(id), title: title ?? "Untitled video" };
}

async function rename(page: Page, title: string): Promise<void> {
  const box = page.getByRole("textbox", { name: "Rename" });
  await box.click();
  await box.fill(title);
  await box.press("Enter");
  await pause(page, 800);
}

// An empty video reopens behind Vids' "Let's start creating" chooser, which hides the toolbar until it is closed.
async function dismissStartChooser(page: Page): Promise<void> {
  const chooser = page.getByRole("dialog").filter({ hasText: /start creating/i });
  for (let i = 0; i < 12; i++) {
    if (await chooser.isVisible().catch(() => false)) {
      await chooser.getByRole("button", { name: "Close" }).first().click().catch(() => {});
      return;
    }
    if (await page.getByRole("toolbar", { name: "Insertion" }).isVisible().catch(() => false)) return;
    await pause(page, 500);
  }
}

// A news card on a video opened for the first time hides the toolbar from the accessibility tree. It only informs.
async function dismissNews(page: Page): Promise<void> {
  const news = page.getByRole("dialog").filter({ visible: true }).filter({ hasText: "Edit with greater precision" });
  if (await news.first().waitFor({ timeout: 2_000 }).then(() => true, () => false)) {
    await news.first().getByRole("button", { name: "Got it" }).click();
    await pause(page, 500);
  }
}

export async function openVideo(ref: string): Promise<{ id: string; url: string }> {
  const id = videoIdOf(ref);
  const page = await getVidsPage();
  if (!page.url().includes(`/d/${id}`)) await page.goto(editorUrl(id), { waitUntil: "domcontentloaded" });
  mustBeSignedIn(page);
  await dismissStartChooser(page);
  await dismissNews(page);
  await page.getByRole("toolbar", { name: "Insertion" }).waitFor({ timeout: 30_000 });
  return { id, url: editorUrl(id) };
}

// Uploading a video (for Edit or Extend) can open Vids' "Rights to use this video" agreement, which blocks the whole page
// (seen 2026-10-30). Accepting an agreement is the user's decision, so the tool stops and says so instead of clicking.
async function blockingAgreement(page: Page): Promise<void> {
  const dialog = page.getByRole("dialog", { name: "Rights to use this video" });
  if (await dialog.isVisible().catch(() => false))
    throw new Error(
      'Vids is showing its "Rights to use this video" agreement (only upload content you have the rights to use; follow Google\'s Prohibited Use Policy). ' +
        'That is yours to accept: click "I agree" in the Vids tab (tick "Don\'t show this again" so it stays away), then run this again.',
    );
}

async function editorPage(video?: string): Promise<Page> {
  // The avatar wizard hides the toolbar from the accessibility tree while it is open, and openVideo waits for that
  // toolbar too, so with the wizard open on this video go straight to the page.
  const current = await getVidsPage();
  const shownId = current.url().match(/\/videos\/(?:u\/\d+\/)?d\/([^/?#]+)/)?.[1];
  if ((await current.getByRole("progressbar", { name: /^step \d of 4$/ }).count()) && shownId && (!video || video.includes(shownId))) return current;
  // A leftover Avatars menu hides the toolbar in the same way, so close it first.
  const avatarsMenu = current.getByRole("dialog").filter({ has: current.getByRole("heading", { name: "Avatars" }) });
  if (await avatarsMenu.isVisible().catch(() => false)) {
    await avatarsMenu.getByRole("button", { name: "Close" }).first().click().catch(() => {});
    await current.waitForTimeout(800);
    if (await avatarsMenu.isVisible().catch(() => false)) await current.keyboard.press("Escape");
    await current.waitForTimeout(500);
  }
  if (video) await openVideo(video);
  const page = await getVidsPage();
  if (!EDITOR_PATH.test(page.url())) throw new Error("No Vids video is open. Pass `video` (a link or id), or make one with vids_new_video.");
  await blockingAgreement(page);
  await dismissNews(page);
  await page.getByRole("toolbar", { name: "Insertion" }).waitFor({ timeout: 30_000 });
  return page;
}

// Opens one of the editor's side sheets from the Insertion toolbar on the right and returns it.
export async function openPanel(page: Page, name: PanelName): Promise<Locator> {
  const { button, sheet } = PANELS[name];
  const panel = page.getByRole("complementary", { name: sheet });
  if (!(await panel.isVisible().catch(() => false))) {
    await page.getByRole("toolbar", { name: "Insertion" }).getByRole("button", { name: button }).click();
    await panel.waitFor({ timeout: 15_000 });
    await pause(page, 800);
  }
  return panel;
}

// Escape leaves the settings popover open (seen 2026-10-30), and while it is open it covers the composer's tabs. The
// settings button toggles it shut, so a leftover popover is closed before anything else is touched.
async function closeSettings(page: Page, panel: Locator): Promise<void> {
  const open = () => page.getByRole("radiogroup", { name: "Aspect ratio" }).isVisible().catch(() => false);
  for (let i = 0; i < 3 && (await open()); i++) {
    await dismiss(page);
    if (!(await open())) return;
    await panel.getByRole("button", { name: /^Generation settings/ }).first().click({ force: true }).catch(() => {});
    await pause(page, 600);
  }
}

// The settings popover sometimes needs a second click to open, as Flow's does.
async function openSettings(page: Page, panel: Locator): Promise<void> {
  const slider = page.getByRole("slider", { name: "Video duration" });
  const anyField = page.getByRole("radiogroup", { name: "Aspect ratio" }).or(slider);
  for (let i = 0; i < 3; i++) {
    if (await anyField.first().isVisible().catch(() => false)) return;
    await panel.getByRole("tabpanel").getByRole("button", { name: /^Generation settings/ }).click();
    await pause(page, 900);
  }
  if (!(await anyField.first().isVisible().catch(() => false))) throw new Error("Vids' generation settings did not open (three tries).");
}

// What Vids says about the account's AI video allowance, word for word, if anything.
async function limitText(page: Page): Promise<string | undefined> {
  const lines = (await page.evaluate(() => document.body.innerText).catch(() => "")).split("\n").map((l) => l.trim());
  return lines.find((l) => /reached your monthly limit|limits to reset|exceeds your remaining quota/i.test(l));
}

async function setDuration(page: Page, seconds: number): Promise<void> {
  const slider = page.getByRole("slider", { name: "Video duration" });
  // Both plans lock the slider (at 3 s) once the month's clips are used up (seen 2026-11-07 on both accounts).
  if (await slider.isDisabled().catch(() => false)) {
    const said = await limitText(page);
    await dismiss(page);
    throw new Error(`This Google account has used up its AI video clips for the month${said ? ` (Vids: "${said}")` : ""}. Nothing was generated. Wait for the reset, or switch account with vids_account.`);
  }
  const range = await slider.evaluate((e) => ({ min: Number((e as HTMLInputElement).min), max: Number((e as HTMLInputElement).max) }));
  const want = Math.min(range.max, Math.max(range.min, Math.round(seconds)));
  await slider.focus();
  await page.keyboard.press("Home");
  for (let i = range.min; i < want; i++) await page.keyboard.press("ArrowRight");
  await pause(page, 300);
  const now = await slider.getAttribute("aria-valuetext");
  if (!now?.startsWith(`${want} `)) throw new Error(`Could not set the clip length to ${want} s (Vids shows "${now}").`);
}

export type ClipSettings = { resolution?: "720p" | "1080p"; aspect?: "landscape" | "portrait"; seconds?: number };

async function applySettings(page: Page, panel: Locator, s: ClipSettings): Promise<string> {
  if (!s.resolution && !s.aspect && s.seconds === undefined) return (await settingsLabel(panel)) ?? "";
  await openSettings(page, panel);
  if (s.aspect) await page.getByRole("radiogroup", { name: "Aspect ratio" }).getByRole("radio", { name: s.aspect === "portrait" ? "Portrait" : "Landscape" }).click();
  if (s.resolution) {
    const current = page.getByRole("button", { name: /^(720p|1080p)$/ }).first();
    if ((await current.innerText()).trim() !== s.resolution) {
      await current.click();
      // The list's items were found as options or menu items depending on the build, so either is accepted.
      const choice = page
        .getByRole("option", { name: s.resolution, exact: true })
        .or(page.getByRole("menuitemradio", { name: s.resolution, exact: true }))
        .or(page.getByRole("menuitem", { name: s.resolution, exact: true }))
        .first();
      // A plan without it shows the item greyed out (a second account on 2026-11-06 offered 720p only).
      const off = await choice.evaluate((e) => e.getAttribute("aria-disabled") === "true" || (e as HTMLElement).matches?.(":disabled") || getComputedStyle(e).pointerEvents === "none").catch(() => false);
      if (off) {
        await dismiss(page);
        throw new Error(`This Google account's Vids plan does not offer ${s.resolution} (it is greyed out). Use 720p, or switch to an account with a plan that includes it.`);
      }
      await choice.click({ timeout: 8_000 });
      await pause(page, 500);
    }
  }
  if (s.seconds !== undefined && (await page.getByRole("slider", { name: "Video duration" }).isVisible().catch(() => false))) await setDuration(page, s.seconds);
  await closeSettings(page, panel);
  return (await settingsLabel(panel)) ?? "";
}

const settingsLabel = (panel: Locator) =>
  panel.getByRole("tabpanel").getByRole("button", { name: /^Generation settings/ }).getAttribute("aria-label").catch(() => null);

async function attachFile(page: Page, panel: Locator, mode: ClipMode, file: string): Promise<void> {
  const path = resolve(file);
  if (!existsSync(path)) throw new Error(`File not found: ${path}`);
  const tab = panel.getByRole("tabpanel", { name: TAB[mode] });
  const chooser = page.waitForEvent("filechooser", { timeout: 10_000 });
  // An unawaited rejection here killed the whole tool process once; it is always handled now.
  chooser.catch(() => undefined);
  const first = tab.getByRole("button", { name: FILE_BUTTON[mode], exact: true });
  if (await isOff(first)) {
    throw new Error(
      mode === "extend"
        ? "This Google account's Vids plan cannot extend an uploaded video (Vids: \"Upgrade to extend your uploads\"). It can extend a clip Vids generated: call vids_extend_clip without `file` (and `index` to pick a clip in the sheet). Nothing was generated."
        : `This Google account's Vids plan does not allow "${FILE_BUTTON[mode]}" on ${TAB[mode]} (the button is greyed out). Nothing was generated.`,
    );
  }
  if (mode === "create" && !(await first.isVisible().catch(() => false))) {
    // With one ingredient attached, the Ingredients button becomes "Add avatar or ingredients", which opens a small
    // chooser: Avatar or Upload.
    await tab.getByRole("button", { name: "Add avatar or ingredients" }).click({ timeout: 10_000 });
    await page.getByRole("button", { name: "Upload", exact: true }).click({ timeout: 10_000 });
  } else {
    await first.click({ timeout: 10_000 });
  }
  // On a fresh video of a new account a feature card ("Create videos that fit your screen") can swallow the first click,
  // so no file chooser opens: close what is in the way and press the button once more.
  let picker = await chooser.catch(() => null);
  if (!picker) {
    await dismiss(page);
    await pause(page, 600);
    const again = page.waitForEvent("filechooser", { timeout: 10_000 });
    again.catch(() => undefined);
    await (mode === "create" && !(await first.isVisible().catch(() => false)) ? tab.getByRole("button", { name: "Add avatar or ingredients" }) : first).click({ timeout: 10_000 });
    picker = await again.catch(() => null);
    if (!picker) throw new Error(`Vids' "${FILE_BUTTON[mode]}" button did not open a file picker (twice). Look at the Vids tab for a card or dialog in the way.`);
  }
  await picker.setFiles(path);
  await pause(page, 2500);
  await blockingAgreement(page);
}

export type PrepareClip = ClipSettings & { video?: string; mode: ClipMode; prompt: string; file?: string; ingredients?: string[]; avatar?: string };

// A fresh sheet shows the inspiration gallery and a collapsed composer whose Avatar / Ingredients buttons are not on
// screen yet, so the gallery is hidden and the composer expanded first.
async function ensureComposer(page: Page, panel: Locator): Promise<void> {
  const gallery = panel.getByRole("button", { name: "Hide gallery" });
  if (await gallery.isVisible().catch(() => false)) await gallery.click().catch(() => {});
  const expand = panel.getByRole("button", { name: "Expand", exact: true });
  if (await expand.isVisible().catch(() => false)) await expand.click().catch(() => {});
  await pause(page, 500);
}

// A preset or the user's own avatar as the character of a Create clip: it shows as a chip "@Mia" (button "Remove
// avatar"), and the prompt can call it by that name.
async function attachAvatar(page: Page, tab: Locator, name: string): Promise<void> {
  const direct = tab.getByRole("button", { name: "Avatar", exact: true });
  if (await direct.isVisible().catch(() => false)) await direct.click();
  else {
    await tab.getByRole("button", { name: "Add avatar or ingredients" }).click();
    await page.getByRole("button", { name: "Avatar", exact: true }).last().click();
  }
  const dialog = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "Avatars" }) });
  await dialog.waitFor({ timeout: 15_000 });
  const radio = dialog.getByRole("radio", { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(:|$)`, "i") }).first();
  if (!(await radio.count())) {
    await dialog.getByRole("button", { name: "Close" }).first().click().catch(() => dismiss(page));
    throw new Error(`Vids has no avatar called "${name}". vids_avatars lists them.`);
  }
  await radio.click();
  await dialog.getByRole("button", { name: "Select", exact: true }).click();
  await dialog.waitFor({ state: "hidden", timeout: 10_000 });
  await pause(page, 800);
}

// Vids carries attachments between tabs: a picture attached on Animate turned up on Create as ingredient "@Image1" and
// put a cut to that picture into a text-to-video clip; a video from Extend sat on Edit. So the tab in use is cleared
// of every leftover ("Remove image", "Remove image 1", "Remove video") before anything is attached.
async function clearAttachments(page: Page, tab: Locator): Promise<number> {
  const remove = tab.getByRole("button", { name: /^Remove (image|video|avatar)( \d+)?$/ });
  let n = 0;
  while ((await remove.count()) && n < 6) {
    await remove.first().click();
    await pause(page, 700);
    n++;
  }
  return n;
}

// Animate given a VIDEO starts on that video's last frame, so the new clip continues it with no cut (Three Tiers,
// 2026-10-31: extends of the piazza clip were refused four times; a fresh still put a visible jump at the join and the
// user rejected it; animating the clip's own last frame went through and joined like two frames of one shot).
async function lastFrame(video: string): Promise<string> {
  const out = join(mkdtempSync(join(tmpdir(), "vids-frame-")), `${basename(video).replace(/\.[^.]+$/, "")}-last-frame.png`);
  // -sseof -0.05 decoded nothing, and a .jpg of Vids' limited-range video would not encode: take the last half second
  // and keep overwriting one PNG, which leaves the very last frame.
  await run("ffmpeg", ["-v", "error", "-y", "-sseof", "-0.5", "-i", video, "-update", "1", out]);
  if (!existsSync(out)) throw new Error(`Could not take the last frame of ${basename(video)}.`);
  return out;
}

async function fillComposer(o: PrepareClip): Promise<{ page: Page; panel: Locator; tab: Locator; settings: string }> {
  if (o.mode === "animate" && o.file && /\.(mp4|mov|m4v|webm)$/i.test(o.file)) o = { ...o, file: await lastFrame(resolve(o.file)) };
  const page = await editorPage(o.video);
  const panel = await openPanel(page, "ai_video");
  await closeSettings(page, panel);
  await ensureComposer(page, panel);
  const modeTab = panel.getByRole("tab", { name: TAB[o.mode] });
  if (await isOff(modeTab)) throw new Error(`This Google account's Vids plan does not include ${TAB[o.mode]} (the tab is greyed out). vids_plan shows what this account can do.`);
  await modeTab.click();
  // The panel is looked up by the tab's own name: right after the click the old tab's panel can still be the one on
  // screen, and clearing that one left the Extend tab holding the previous clip (the past-20 s extend failed on it).
  const tab = panel.getByRole("tabpanel", { name: TAB[o.mode] });
  await tab.waitFor({ timeout: 10_000 });
  await pause(page, 700);
  const files = o.mode === "create" ? (o.ingredients ?? []) : o.file ? [o.file] : [];
  if (o.mode !== "create" && !o.file) throw new Error(`${TAB[o.mode]} needs a ${o.mode === "animate" ? "picture" : "video"} file.`);
  await clearAttachments(page, tab);
  if (o.avatar) {
    if (o.mode !== "create") throw new Error("An avatar can only be added to a Create clip.");
    await attachAvatar(page, tab, o.avatar);
  }
  for (const f of files) await attachFile(page, panel, o.mode, f);
  await typePrompt(page, tab, o.prompt);
  const settings = await applySettings(page, panel, o);
  return { page, panel, tab, settings };
}

async function typePrompt(page: Page, tab: Locator, prompt: string): Promise<void> {
  const box = tab.getByRole("textbox").first();
  // On a freshly opened sheet a span of the inspiration gallery lies over the prompt box and swallows clicks (the first
  // 10 s validation run died on it), so the gallery is hidden and the box is focused directly.
  const gallery = page.getByRole("complementary", { name: "AI video clip" }).getByRole("button", { name: "Hide gallery" });
  if (await gallery.isVisible().catch(() => false)) await gallery.click().catch(() => {});
  await box.click({ timeout: 4000 }).catch(() => box.focus());
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
  await page.keyboard.press("Backspace");
  await typeLong(box, prompt);
}

// Long prompts outlast Playwright's default 30 s: a 489-word prompt (about 3,000 characters with the no-text clauses) was
// still being typed when it timed out, before anything was generated. The box is read back afterwards, because a prompt
// the box cut short would otherwise generate a clip from half the directions.
async function typeLong(box: Locator, text: string): Promise<void> {
  await box.pressSequentially(text, { delay: 5, timeout: Math.max(30_000, text.length * 150) });
  const squeeze = (t: string) => t.replace(/\s+/g, "");
  // The clip composer is a rich text box, the music sheet a plain textarea whose words are in .value, not innerText.
  const typed = squeeze(await box.evaluate((el) => (el as HTMLTextAreaElement).value || (el as HTMLElement).innerText || ""));
  if (typed.length < squeeze(text).length) {
    throw new Error(`The prompt box kept ${typed.length} of ${squeeze(text).length} characters, so Vids would see only part of the prompt. Nothing was generated. Shorten the prompt.`);
  }
}

// Fills the AI video clip composer exactly as asked and stops before Generate, so the result can be checked (a
// screenshot comes back) without spending anything.
export async function prepareClip(o: PrepareClip): Promise<{ settings: string; screenshot: string; ready: boolean; note: string }> {
  const { page, tab, settings } = await fillComposer(o);
  const ready = await tab.getByRole("button", { name: "Generate", exact: true }).isEnabled().catch(() => false);
  return { settings, screenshot: await shot(page, `prepare-${o.mode}`), ready, note: "Filled in, not generated." };
}

// --- Generating (mapped on a real 4 s clip and its 4 s extension, 2026-10-30) ---------------------------------------
// After Generate the sheet keeps the prompt box and, when the clip is ready (~27 s for 4 s at 720p), adds a card: a
// button "Generated video: <prompt>, 720p, 4 seconds", a <video> whose src is a direct download link
// (contribution-rt.usercontent.google.com), and a group of buttons Insert / Extend / Edit / Upscale / Recreate /
// More actions (More actions holds only Remove). An alert "Your generated video is ready for preview" is announced.
// Cards stack in the order they were made. A card's Extend opens the Extend tab with that clip already attached
// ("Remove video"), and the extension comes back as ONE clip: the original plus the new seconds (4 + 4 = 8.04 s), with
// the original's frames unchanged. Insert puts the clip into the current scene (the scene became 8 s long). Nothing is
// kept in the sheet across a page reload, so every clip is downloaded as soon as it is ready.

export const OUTPUT_ROOT = process.env.VIDS_MCP_OUTPUT ?? join(homedir(), "vids-mcp-out");

// Each card IS a <video> carrying aria-label "Generated video: <prompt>, ...". Only the newest ~8 also carry
// role="button" and an action bar (Insert, Extend...); older ones keep the label without the role. Reading labels by
// role and videos by tag, then pairing them by position, matched a new label with an OLD video once the sheet held
// more than 8 cards: twice a beach clip came down as a Three Tiers wedding clip (2026-11-01). So label, link and
// length are read from the same element.
type Card = { label: string; src: string; seconds: number };
async function cards(panel: Locator): Promise<Card[]> {
  return panel.locator('video[aria-label^="Generated video:"]').evaluateAll((els) => els.map((v) => ({
    label: (v.getAttribute("aria-label") ?? "").replace(/^Generated video:\s*/, ""),
    src: (v as HTMLVideoElement).currentSrc || (v as HTMLVideoElement).src,
    seconds: (v as HTMLVideoElement).duration,
  })));
}

const cardGroups = (page: Page, panel: Locator) => panel.getByRole("group").filter({ has: page.getByRole("button", { name: "Insert", exact: true }) });

// The new card is found by POSITION, never by its download link (2026-11-01, Glow UGC): cards are added at the END of
// the sheet, but an old card's link can change when the sheet redraws, and "the first card with a link we have not
// seen" then saved a Three Tiers wedding clip (card 1 of 14) under the beach prompt. Only cards past the ones there
// before count, and among them the one whose label holds the prompt that was sent wins.
async function waitForNewCard(page: Page, panel: Locator, before: Card[], timeoutMs: number, prompt?: string): Promise<Card> {
  const flat = (s: string) => s.replace(/\s+/g, " ").trim();
  const want = prompt ? flat(prompt).slice(0, 120) : "";
  // A refused or failed generation leaves a FAILED card in the sheet (class ...FailedvideogenerationthumbnailContainer,
  // with "Try again" and "Remove"), seen 2026-10-31: "That request looks like it goes against our terms. Try asking
  // something else." Old failed cards stay in the sheet, so only a NEW one counts: matching the sheet's text would trip
  // over an earlier refusal.
  const failed = panel.locator('[class*="FailedvideogenerationthumbnailContainer"]');
  const failedBefore = await failed.count();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await pause(page, 2000);
    const added = (await cards(panel)).slice(before.length).filter((c) => c.src && c.seconds > 0);
    if (added.length) return added.find((c) => want && flat(c.label).startsWith(want)) ?? added.at(-1)!;
    if ((await failed.count()) > failedBefore) {
      // The card's text minus its action bar ("Try again Try generating again Remove Remove from feed").
      const why = await failed.last().evaluate((el) => {
        let t = (el as HTMLElement).innerText ?? "";
        const bar = el.querySelector('[class*="ThumbnailActionBar"]') as HTMLElement | null;
        if (bar) t = t.replace(bar.innerText, " ");
        return t.replace(/\s+/g, " ").trim();
      }).catch(() => "") || "no reason given";
      throw new Error(`Vids did not make the clip: "${why.slice(0, 240)}". Nothing came back, so it can be reworded and run again (an unsafe-looking action such as a reckless ride is a likely trigger).`);
    }
  }
  throw new Error(`No clip came back within ${Math.round(timeoutMs / 1000)} s. Check the AI video sheet in the Vids tab before trying again, so nothing is made twice.`);
}

async function saveCard(page: Page, card: Card, project: string, stem?: string): Promise<string> {
  const dir = join(OUTPUT_ROOT, project.replace(/[^\w.-]+/g, "_"));
  mkdirSync(dir, { recursive: true });
  let name = stem;
  if (!name) {
    const taken = readdirSync(dir).map((f) => Number(f.match(/^clip-(\d+)/)?.[1] ?? 0));
    name = `clip-${String(Math.max(0, ...taken) + 1).padStart(2, "0")}`;
  }
  const file = join(dir, `${name}.mp4`);
  const res = await page.context().request.get(card.src);
  if (!res.ok()) throw new Error(`The clip is made but its download failed (HTTP ${res.status()}). It is still in the Vids tab's AI video sheet.`);
  writeFileSync(file, await res.body());
  return file;
}

export type GenerateClip = PrepareClip & { project: string; insert?: boolean; timeout_seconds?: number; on_screen_text?: boolean };

// Clips are 10 s unless asked otherwise (the user's standing choice, 2026-10-30). Vids itself remembers the LAST length
// used, so the default is always set explicitly rather than left to the composer.
export const DEFAULT_SECONDS = 10;

// The user's rule for every video model (made for Flow, 2026-10-30): never let it write text. A 10 s Vids animate test
// put "20 ml ..." on a can that the prompt said had no text, so every prompt opens and closes on it unless the scene
// really wants words in the picture.
export function noTextPrompt(prompt: string, onScreenText?: boolean): string {
  if (onScreenText) return prompt;
  return `NO SUBTITLES, NO CAPTIONS, NO TEXT, LABELS OR LOGOS OF ANY KIND ON SCREEN. ${prompt.trim().replace(/\.?$/, ".")} NO TEXT ON SCREEN: never add subtitles, captions, titles, labels, logos, words or letters anywhere in the picture or on any object, at any moment; any speech is heard only, never written.`;
}

export async function generateClip(o: GenerateClip): Promise<Record<string, unknown>> {
  const sent = noTextPrompt(o.prompt, o.on_screen_text);
  const { page, panel, tab, settings } = await fillComposer({ ...o, prompt: sent, seconds: o.mode === "edit" ? undefined : (o.seconds ?? DEFAULT_SECONDS) });
  const before = await cards(panel);
  const go = tab.getByRole("button", { name: "Generate", exact: true });
  if (!(await go.isEnabled())) throw new Error(`Vids' Generate button is disabled (${settings}). Is every required file attached?`);
  const t0 = Date.now();
  await go.click();
  const card = await waitForNewCard(page, panel, before, (o.timeout_seconds ?? 300) * 1000, sent);
  const file = await saveCard(page, card, o.project);
  if (o.insert) await insertCard(page, panel, card);
  return { file, seconds: Number(card.seconds.toFixed(2)), settings, took_seconds: Math.round((Date.now() - t0) / 1000), inserted: Boolean(o.insert), prompt: card.label };
}

// Only the newest cards have an action bar, so the card's group is found by the clip's own link, never by position.
async function cardGroup(page: Page, panel: Locator, card: Card): Promise<Locator> {
  const groups = cardGroups(page, panel);
  const n = await groups.count();
  for (let i = 0; i < n; i++) {
    const src = await groups.nth(i).locator("video").first().evaluate((v) => (v as HTMLVideoElement).currentSrc || (v as HTMLVideoElement).src).catch(() => "");
    if (src === card.src) return groups.nth(i);
  }
  throw new Error("That clip's buttons are no longer in the AI video sheet (Vids only keeps them on the newest clips).");
}

async function insertCard(page: Page, panel: Locator, card: Card): Promise<void> {
  await (await cardGroup(page, panel, card)).getByRole("button", { name: "Insert", exact: true }).click();
  await pause(page, 3000);
}

// Continues the newest clip in the sheet (or a video file, with `file`): the result is the whole clip plus the new
// seconds, as Vids returns it.
const execRun = promisify(execFile);
// ffmpeg and ffprobe are the user's to install, so a missing one is said in words instead of "spawn ffmpeg ENOENT".
const run = ((cmd: string, ...rest: unknown[]) =>
  (execRun as unknown as (c: string, ...r: unknown[]) => Promise<unknown>)(cmd, ...rest).catch((e: NodeJS.ErrnoException) => {
    if (e?.code === "ENOENT" && /^ff(mpeg|probe)$/.test(cmd))
      throw new Error("FFmpeg is not installed, and this step needs it. Mac: brew install ffmpeg. Windows: winget install Gyan.FFmpeg. Then restart the assistant app and try again.");
    throw e;
  })) as unknown as typeof execRun;
async function seconds(file: string): Promise<number> {
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]);
  return Number(stdout.trim());
}
// How long the PICTURE lasts. Vids' sound runs ~0.03 s longer, and a concat of the two pads the picture with repeated
// frames: a hitch at the join. Each piece's sound is trimmed to this before joining.
async function pictureSeconds(file: string): Promise<number> {
  const { stdout } = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=duration", "-of", "csv=p=0", file]);
  return Number(stdout.trim()) || seconds(file);
}

// Vids refuses to extend anything longer than 10 s ("This video is over the 10 second limit", seen on a 19.86 s clip).
// A longer clip is therefore extended from its last 10 s: that piece goes to Vids, comes back as itself plus the new
// seconds, and is joined onto the untouched start, so the cut is invisible and the clip can keep growing.
// Vids can hand a piece back far quieter than it went in (2026-11-01, Glow UGC: the 10 s sent came back 22.6 dB down,
// and so did the new seconds), so a rejoined clip dropped in volume at the join. The overlap is measured on both sides
// and the returned piece is brought back to the level it was sent at.
async function meanVolume(file: string, to: number, from = 0): Promise<number> {
  const { stderr } = await run("ffmpeg", ["-hide_banner", "-ss", from.toFixed(3), "-t", to.toFixed(3), "-i", file, "-map", "0:a", "-af", "volumedetect", "-f", "null", "-"]);
  return Number(String(stderr).match(/mean_volume:\s*(-?[\d.]+) dB/)?.[1] ?? NaN);
}

// A character whose face stays outside the last 10 s gets a new one drawn from the prompt's words (The Last Delivery,
// 2026-11-01: a back view from 37.5 to 47.5 s, then a different visor, head and colour at 49 s). Extend takes no reference
// picture, but it does read the whole video it is given, so `remind` opens that video with a short silent shot of the
// character. The shot is cut off what comes back and never reaches the film.
export type Remind = { file?: string; from: number; seconds: number; crop?: string };

export async function remindFeed(file: string, r: Remind, out: string): Promise<{ shot: number; cut: number }> {
  const total = await seconds(file);
  const cut = total - (10 - r.seconds);
  const { stdout } = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", file]);
  const [w, h] = stdout.trim().split(",").map(Number);
  const crop = r.crop ? `crop=${r.crop},` : "";
  await run("ffmpeg", [
    "-v", "error", "-y",
    "-ss", r.from.toFixed(3), "-t", r.seconds.toFixed(3), "-i", resolve(r.file ?? file),
    "-ss", cut.toFixed(3), "-i", file,
    "-f", "lavfi", "-t", r.seconds.toFixed(3), "-i", "anullsrc=r=48000:cl=stereo",
    "-filter_complex",
    `[0:v]${crop}scale=${w}:${h},setsar=1,fps=24,setpts=PTS-STARTPTS[v0];[1:v]setsar=1,fps=24,setpts=PTS-STARTPTS[v1];[1:a]aresample=48000,aformat=channel_layouts=stereo,atrim=end=${(10 - r.seconds).toFixed(3)},asetpts=PTS-STARTPTS[a1];[v0][2:a][v1][a1]concat=n=2:v=1:a=1[v][a]`,
    "-map", "[v]", "-map", "[a]", "-t", "10", "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", out,
  ]);
  return { shot: r.seconds, cut };
}

async function grayFrames(file: string, from: number, count: number): Promise<Buffer[]> {
  const size = 160 * 90;
  const { stdout } = await run("ffmpeg", ["-v", "error", "-ss", from.toFixed(3), "-i", file, "-frames:v", String(count), "-vf", "scale=160:90,format=gray", "-f", "rawvideo", "-"], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 });
  const raw = stdout as unknown as Buffer;
  return Array.from({ length: Math.floor(raw.length / size) }, (_, i) => raw.subarray(i * size, (i + 1) * size));
}

// Where the real footage starts in what Vids returned. Vids can come back a few frames off (10 s + 10 s = 19.86 s), so the
// spot is found by matching the frame instead of trusting the shot's length.
async function findStart(feed: string, shot: number, piece: string): Promise<number> {
  const [want] = await grayFrames(feed, shot, 1);
  const from = Math.max(0, shot - 0.5);
  const frames = await grayFrames(piece, from, 24);
  const diff = (b: Buffer) => b.reduce((sum, v, i) => sum + Math.abs(v - want[i]), 0);
  const best = frames.reduce((b, f, i) => (diff(f) < diff(frames[b]) ? i : b), 0);
  return from + best / 24;
}

async function extendLong(o: GenerateClip & { file: string; remind?: Remind }): Promise<Record<string, unknown>> {
  const total = await seconds(o.file);
  const work = mkdtempSync(join(tmpdir(), "vids-extend-"));
  const head = join(work, "head.mp4");
  const tail = join(work, "tail.mp4");
  const shot = o.remind?.seconds ?? 0;
  const cut = total - (10 - shot);
  const enc = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k"];
  await run("ffmpeg", ["-v", "error", "-y", "-i", o.file, "-t", cut.toFixed(3), ...enc, head]);
  if (o.remind) await remindFeed(o.file, o.remind, tail);
  else await run("ffmpeg", ["-v", "error", "-y", "-ss", cut.toFixed(3), "-i", o.file, ...enc, tail]);
  const { remind: _remind, ...send } = o;
  const made = await generateClip({ ...send, mode: "extend", file: tail });
  const piece = String(made.file);
  const out = piece.replace(/\.mp4$/, "-full.mp4");
  const start = o.remind ? await findStart(tail, shot, piece) : 0;
  const overlap = (await pictureSeconds(tail)) - shot;
  const lost = (await meanVolume(tail, overlap, shot)) - (await meanVolume(piece, overlap, start));
  const level = Math.abs(lost) > 1 ? `,volume=${lost.toFixed(2)}dB` : "";
  await run("ffmpeg", [
    "-v", "error", "-y", "-i", head, "-i", piece,
    "-filter_complex",
    `[1:v]trim=start=${start.toFixed(3)},setpts=PTS-STARTPTS[v1];[0:a]atrim=end=${(await pictureSeconds(head)).toFixed(3)},asetpts=PTS-STARTPTS[a0];[1:a]atrim=start=${start.toFixed(3)}:end=${(await pictureSeconds(piece)).toFixed(3)},asetpts=PTS-STARTPTS${level}[a1];[0:v][a0][v1][a1]concat=n=2:v=1:a=1[v][a]`,
    "-map", "[v]", "-map", "[a]", ...enc, out,
  ]);
  renameSync(out, piece);
  rmSync(work, { recursive: true, force: true });
  return { ...made, file: piece, seconds: Number((await seconds(piece)).toFixed(2)), note: `Vids only extends clips of up to 10 s, so the last ${(10 - shot).toFixed(1)} s of this ${total.toFixed(1)} s clip were extended and joined back on.${o.remind ? ` A ${shot} s reminder shot opened what Vids saw and was cut off at ${start.toFixed(2)} s.` : ""}${level ? ` Vids returned that piece ${Math.abs(lost).toFixed(1)} dB ${lost > 0 ? "quieter" : "louder"}, so its level was corrected.` : ""}` };
}

// Extending a card longer than 10 s (a 15 s clip) makes Vids continue from its last 10 s and hand back only those 10 s
// plus the new ones, so the start of the shot is missing from what it returns. This puts it back: the returned piece's
// first frame is found in the original (near 10 s before its end) and the piece is joined on there, at the same level.
export async function joinOnto(original: string, piece: string): Promise<{ at: number; seconds: number }> {
  const total = await pictureSeconds(original);
  const [want] = await grayFrames(piece, 0, 1);
  const from = Math.max(0, total - 10.6);
  const frames = await grayFrames(original, from, 30);
  const diff = (b: Buffer) => b.reduce((sum, v, i) => sum + Math.abs(v - want[i]), 0);
  const best = frames.reduce((b, f, i) => (diff(f) < diff(frames[b]) ? i : b), 0);
  // A different picture altogether (12 grey levels a pixel on average) means the two do not belong together.
  if (!frames.length || diff(frames[best]) / want.length > 12) throw new Error("the new clip does not start inside the original");
  const at = from + best / 24;
  const overlap = Math.min(total - at, await pictureSeconds(piece));
  const lost = (await meanVolume(original, overlap, at)) - (await meanVolume(piece, overlap));
  const level = Math.abs(lost) > 1 ? `,volume=${lost.toFixed(2)}dB` : "";
  const out = piece.replace(/\.mp4$/, "-full.mp4");
  await run("ffmpeg", [
    "-v", "error", "-y", "-i", original, "-i", piece,
    "-filter_complex",
    `[0:v]trim=end=${at.toFixed(3)},setpts=PTS-STARTPTS,fps=24,setsar=1[v0];[1:v]setpts=PTS-STARTPTS,fps=24,setsar=1[v1];[0:a]atrim=end=${at.toFixed(3)},asetpts=PTS-STARTPTS[a0];[1:a]atrim=end=${(await pictureSeconds(piece)).toFixed(3)},asetpts=PTS-STARTPTS${level}[a1];[v0][a0][v1][a1]concat=n=2:v=1:a=1[v][a]`,
    "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", out,
  ]);
  renameSync(out, piece);
  return { at, seconds: await seconds(piece) };
}
// The whole shot so far behind a card whose own video holds only its last 20 s, by the card's download link.
const shotBehind = new Map<string, string>();

// Each extend only sees the last 10 s and takes no reference picture, so people drift hop by hop (Three Tiers,
// 2026-10-31: Teo's tight curls had become wavy, swept-back hair by 30 s). Every extend prompt therefore opens by
// asking for the same people, the user's standing rule; the caller should still describe each character in full.
export function keepCast(prompt: string): string {
  return `SAME PEOPLE THROUGHOUT: keep every person exactly as they look in this video - the same face, hair, beard, build, clothes and props - and never change, swap or redesign anyone. ${prompt.trim()}`;
}

export async function extendClip(o: { index?: number; video?: string; project: string; prompt: string; seconds?: number; file?: string; resolution?: "720p" | "1080p"; aspect?: "landscape" | "portrait"; insert?: boolean; timeout_seconds?: number; on_screen_text?: boolean; same_people?: boolean; remind?: Remind }): Promise<Record<string, unknown>> {
  o = { ...o, prompt: o.same_people === false ? o.prompt : keepCast(o.prompt) };
  if (o.remind && (!o.file || (await seconds(resolve(o.file))) <= 10.05)) throw new Error("`remind` needs a `file` longer than 10 s: its last seconds make room for the reminder shot.");
  if (o.file) {
    const f = resolve(o.file);
    // Vids keeps whatever aspect the composer last had, so a vertical clip extended after a landscape one would come back
    // landscape. The clip's own shape decides unless the caller says otherwise.
    if (!o.aspect) {
      const { stdout } = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", f]);
      const [w, h] = stdout.trim().split(",").map(Number);
      if (w && h) o = { ...o, aspect: h > w ? "portrait" : "landscape" };
    }
    if ((await seconds(f)) > 10.05) return extendLong({ ...o, file: f, mode: "extend", prompt: o.prompt, seconds: o.seconds ?? DEFAULT_SECONDS });
    return generateClip({ ...o, mode: "extend", seconds: o.seconds ?? DEFAULT_SECONDS });
  }
  const page = await editorPage(o.video);
  const panel = await openPanel(page, "ai_video");
  await closeSettings(page, panel);
  const before = await cards(panel);
  if (!before.length) throw new Error("There is no generated clip in the AI video sheet to extend (the sheet empties on a page reload). Pass `file` to extend a video file instead.");
  // Vids extended clips of up to 10 s; since the 2026-11 update clips run to 15 s, so a 15 s card is offered too.
  // `index` (1 = the first clip in the sheet) extends an older clip instead of the newest, e.g. to redo an extend.
  const pick = o.index ? before[o.index - 1] : before.at(-1);
  if (!pick) throw new Error(`There is no clip ${o.index} in the AI video sheet (it holds ${before.length}).`);
  const long = pick.seconds > 10.05;
  await (o.index ? cardGroups(page, panel).nth(o.index - 1) : cardGroups(page, panel).last()).getByRole("button", { name: "Extend", exact: true }).click();
  await pause(page, 1500);
  // A 15 s card opens the picker (checked). A longer one is only continued if the picker opens for it too.
  const picked = await pickExtendSegment(page);
  if (!picked && pick.seconds > 15.1)
    throw new Error(`That clip is ${pick.seconds.toFixed(1)} s and Vids did not offer to continue from its last 10 s. Pass its file (the one vids_extend_clip saved) as \`file\`: the tool then extends its last 10 s and joins it back on (needs a plan that can extend uploads).`);
  const tab = panel.getByRole("tabpanel", { name: "Extend" });
  if (!(await tab.getByRole("button", { name: "Remove video" }).isVisible().catch(() => false))) throw new Error("Vids did not attach the clip to Extend.");
  await typePrompt(page, tab, noTextPrompt(o.prompt, o.on_screen_text));
  const settings = await applySettings(page, panel, { seconds: o.seconds ?? DEFAULT_SECONDS, resolution: o.resolution });
  const t0 = Date.now();
  await tab.getByRole("button", { name: "Generate", exact: true }).click();
  const card = await waitForNewCard(page, panel, before, (o.timeout_seconds ?? 300) * 1000);
  const file = await saveCard(page, card, o.project);
  if (o.insert) await insertCard(page, panel, card);
  let whole = card.seconds;
  let note: string | undefined;
  if (long) {
    const work = mkdtempSync(join(tmpdir(), "vids-join-"));
    try {
      let original = shotBehind.get(pick.src);
      if (!original || !existsSync(original)) {
        original = join(work, "original.mp4");
        const res = await page.context().request.get(pick.src);
        if (!res.ok()) throw new Error(`HTTP ${res.status()}`);
        writeFileSync(original, await res.body());
      }
      const joined = await joinOnto(original, file);
      shotBehind.set(card.src, file);
      whole = joined.seconds;
      note = `Vids continues a clip longer than 10 s from its last 10 s and returns only that part, so its first ${joined.at.toFixed(1)} s were joined back on: this file is the whole shot.${o.insert ? " The clip inserted into the video is Vids' own, without that start." : ""}`;
    } catch (e) {
      note = `This file is the last 10 s of the clip it extends plus the new seconds. Its start could not be joined back on (${e instanceof Error ? e.message : String(e)}).`;
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  return { file, seconds: Number(whole.toFixed(2)), note, extended_from: pick.label, settings, took_seconds: Math.round((Date.now() - t0) / 1000), inserted: Boolean(o.insert) };
}

// A clip longer than 10 s opens "Select a 10-second segment to extend" (seen 2026-11-07 after the 15 s update): Vids
// extends 10 s of it, chosen on a filmstrip. It opens with the LAST 10 s selected, which is what continuing a clip
// needs, so the tool keeps that and presses Select.
async function pickExtendSegment(page: Page): Promise<boolean> {
  const dialog = page.getByRole("dialog").filter({ hasText: /Select a 10-second segment to extend/ });
  if (!(await dialog.waitFor({ timeout: 4_000 }).then(() => true, () => false))) return false;
  const clock = (await dialog.getByRole("timer").first().innerText().catch(() => "")).replace(/\s+/g, " ");
  const [at, of] = clock.split("/").map((t) => toSeconds(t || "0"));
  if (of && Math.abs(of - at - 10) > 0.6) throw new Error(`Vids' segment picker starts at ${at} s of ${of} s, not at the last 10 s. Look at the Vids tab.`);
  await dialog.getByRole("button", { name: "Select", exact: true }).click();
  await dialog.waitFor({ state: "hidden", timeout: 10_000 });
  await pause(page, 1200);
  return true;
}

// Greyed-out controls: Vids marks some with aria-disabled, others only by fading them.
async function isOff(l: Locator): Promise<boolean> {
  return l
    .first()
    .evaluate((e) => e.getAttribute("aria-disabled") === "true" || (e as HTMLButtonElement).disabled === true || Number(getComputedStyle(e).opacity) < 0.6)
    .catch(() => false);
}

// What this Google account's Vids plan allows, read from the editor (mapped 2026-11-07 on a Google AI Pro account and a
// free one): the free one greys out the Edit tab, 1080p and "Add video" on Extend, and has no Music button at all. It
// only reads: tabs are switched and the settings popover opened, nothing is filled in or generated.
export async function planCheck(o: { video?: string }): Promise<Record<string, unknown>> {
  const page = await editorPage(o.video);
  const account = (await page.getByRole("button", { name: /^Google Account:/ }).first().getAttribute("aria-label").catch(() => "")) ?? "";
  const rail = page.getByRole("toolbar", { name: "Insertion" });
  const has = async (name: string) => (await rail.getByRole("button", { name }).count()) > 0;
  const panel = await openPanel(page, "ai_video");
  await closeSettings(page, panel);
  await ensureComposer(page, panel);
  const tabs: Record<string, boolean> = {};
  for (const m of ["create", "edit", "animate", "extend"] as ClipMode[]) tabs[m] = !(await isOff(panel.getByRole("tab", { name: TAB[m] })));
  let extendUploads: boolean | undefined;
  if (tabs.extend) {
    await panel.getByRole("tab", { name: TAB.extend }).click();
    const tab = panel.getByRole("tabpanel", { name: TAB.extend });
    await tab.waitFor({ timeout: 10_000 }).catch(() => {});
    extendUploads = !(await isOff(tab.getByRole("button", { name: FILE_BUTTON.extend, exact: true })));
  }
  await panel.getByRole("tab", { name: TAB.create }).click();
  await pause(page, 600);
  await openSettings(page, panel);
  const slider = page.getByRole("slider", { name: "Video duration" });
  const range = await slider.evaluate((e) => ({ min: Number((e as HTMLInputElement).min), max: Number((e as HTMLInputElement).max), locked: (e as HTMLInputElement).disabled })).catch(() => null);
  const resButton = page.getByRole("button", { name: /^(720p|1080p)$/ }).first();
  const resolutions: string[] = [];
  if (await resButton.isVisible().catch(() => false)) {
    await resButton.click();
    await pause(page, 500);
    for (const r of ["720p", "1080p"]) {
      const item = page.getByRole("option", { name: r, exact: true }).or(page.getByRole("menuitemradio", { name: r, exact: true })).or(page.getByRole("menuitem", { name: r, exact: true }));
      if ((await item.count()) && !(await isOff(item))) resolutions.push(r);
    }
    await page.keyboard.press("Escape");
  }
  await closeSettings(page, panel);
  const said = await limitText(page);
  const free = /Upgrade to unlock higher video generation limits/.test(await page.evaluate(() => document.body.innerText).catch(() => ""));
  return {
    account: account.replace(/^Google Account:\s*/, "").replace(/\s+/g, " ").trim(),
    account_index: vidsAccount,
    plan: free || !tabs.edit ? "free (Vids shows upgrade offers)" : "paid (no upgrade offers seen)",
    clips_left_this_month: range ? !range.locked : undefined,
    limit_note: range?.locked ? said ?? "The clip length slider is locked: this month's clips are used up." : undefined,
    clip_seconds: range ? `${range.min}-${range.max}` : undefined,
    resolutions,
    modes: tabs,
    extend_uploaded_video: extendUploads,
    extend_generated_clip: tabs.extend,
    music: await has(PANELS.music.button),
    avatar: await has(PANELS.avatar.button),
    voiceover: await has(PANELS.voiceover.button),
  };
}

// Switches which signed-in Google account the tools work in. Chrome can hold several; Vids numbers them /u/0/, /u/1/...
// Finds `account` (an email, a name, or the number) by opening each one's Vids home, and stays there.
export async function switchAccount(o: { account: string }): Promise<Record<string, unknown>> {
  const page = await getVidsPage();
  const want = o.account.trim().toLowerCase();
  const seen: string[] = [];
  for (let n = 0; n < 6; n++) {
    if (/^\d+$/.test(want) && Number(want) !== n) continue;
    await page.goto(inEnglish(`https://docs.google.com/videos/u/${n}/`), { waitUntil: "domcontentloaded" });
    await pause(page, 1500);
    const label = ((await page.getByRole("button", { name: /^Google Account:/ }).first().getAttribute("aria-label", { timeout: 8000 }).catch(() => "")) ?? "").replace(/^Google Account:\s*/, "").replace(/\s+/g, " ").trim();
    if (!label || seen.includes(label)) break;
    seen.push(label);
    if (/^\d+$/.test(want) || label.toLowerCase().includes(want)) {
      useAccount(n);
      return { account: label, account_index: n, home: page.url(), note: "Every Vids tool now works in this account. vids_plan shows what its plan allows (open a video first)." };
    }
  }
  throw new Error(`No signed-in Google account matches "${o.account}". Signed in: ${seen.join("; ") || "none found"}. Sign in to another account in the Vids Chrome window yourself, then try again.`);
}

// Clips made in this session that are still in the sheet: newest last.
export async function sheetClips(video?: string): Promise<Card[]> {
  const page = await editorPage(video);
  return cards(await openPanel(page, "ai_video"));
}

export async function syncSheetClips(o: { video?: string; project?: string }): Promise<{ saved: string[]; total_in_sheet: number }> {
  const page = await editorPage(o.video);
  const all = await cards(await openPanel(page, "ai_video"));
  const project = (o.project || "vids-studio").replace(/[^\w.-]+/g, "_");
  const dir = join(OUTPUT_ROOT, project);
  mkdirSync(dir, { recursive: true });
  const manifestPath = join(dir, ".synced.json");
  let seen: Record<string, string> = {};
  try {
    if (existsSync(manifestPath)) seen = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {}
  const saved: string[] = [];
  for (const card of all) {
    if (seen[card.src] && existsSync(seen[card.src])) continue;
    const file = await saveCard(page, card, project);
    seen[card.src] = file;
    saved.push(file);
  }
  writeFileSync(manifestPath, JSON.stringify(seen, null, 2));
  return { saved, total_in_sheet: all.length };
}

export async function insertClip(o: { video?: string; index?: number }): Promise<{ inserted: string; video_length: string }> {
  const page = await editorPage(o.video);
  const panel = await openPanel(page, "ai_video");
  const all = await cards(panel);
  if (!all.length) throw new Error("There is no generated clip in the AI video sheet.");
  const card = all[o.index !== undefined ? o.index - 1 : all.length - 1];
  if (!card) throw new Error(`There are only ${all.length} clip(s) in the sheet.`);
  await insertCard(page, panel, card);
  return { inserted: card.label, video_length: (await page.getByRole("timer").first().innerText()).replace(/\s+/g, " ") };
}

// Avatars, from the dialog the AI video composer's "Avatar" button opens: the user's own ("Me"), custom ones and the
// presets, each with the voice Vids gives it.
export async function listAvatars(video?: string): Promise<{ group: string; name: string; voice: string }[]> {
  const page = await editorPage(video);
  const panel = await openPanel(page, "ai_video");
  await closeSettings(page, panel);
  await ensureComposer(page, panel);
  await panel.getByRole("tab", { name: "Create" }).click();
  const tab = panel.getByRole("tabpanel", { name: "Create" });
  await clearAttachments(page, tab);
  await tab.getByRole("button", { name: "Avatar", exact: true }).click();
  const dialog = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "Avatars" }) });
  await dialog.waitFor({ timeout: 15_000 });
  const out: { group: string; name: string; voice: string }[] = [];
  for (const group of await dialog.getByRole("radiogroup").all()) {
    // The groups are named by a heading (aria-labelledby), not an aria-label.
    const g = await group.evaluate((el) => {
      const ids = el.getAttribute("aria-labelledby")?.split(/\s+/) ?? [];
      const byIds = ids.map((id) => document.getElementById(id)?.textContent ?? "").join(" ").trim();
      return byIds || el.getAttribute("aria-label") || "";
    });
    for (const radio of await group.getByRole("radio").all()) {
      const label = (await radio.getAttribute("aria-label")) ?? (await radio.innerText());
      const m = label.match(/^([^:]+):\s*(.+?)(?:\s*\((?:Classic, )?preset\))?$/);
      out.push({ group: g, name: (m?.[1] ?? label).trim(), voice: (m?.[2] ?? "").trim() });
    }
  }
  await dialog.getByRole("button", { name: "Close" }).first().click().catch(() => dismiss(page));
  return out;
}

// Voiceover voices, from the AI voiceover sheet's "Select a voice" dialog.
export async function listVoices(video?: string): Promise<{ name: string; description: string }[]> {
  const page = await editorPage(video);
  const panel = await openPanel(page, "voiceover");
  await panel.getByRole("button", { name: "Change the voice" }).click();
  const dialog = page.getByRole("dialog", { name: "Select a voice" });
  await dialog.waitFor({ timeout: 15_000 });
  const labels = await dialog.getByRole("menuitem").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label") ?? ""));
  await dialog.getByRole("button", { name: "Close dialog" }).click().catch(() => dismiss(page));
  return labels
    .map((l) => l.match(/voices\.\s*(\S+) voice that is (.+?)\.\s*Press enter/))
    .filter((m): m is RegExpMatchArray => Boolean(m))
    .map((m) => ({ name: m[1], description: m[2] }));
}

// Types a script into the AI avatar or AI voiceover sheet for the current scene. The script box is a Docs-style editor:
// clicking it moves the keyboard focus into Vids' hidden text iframe, so the words go in as key presses.
export async function writeScript(page: Page, panel: Locator, text: string): Promise<void> {
  await panel.getByRole("form", { name: "Scripts" }).click();
  await pause(page, 400);
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
  await page.keyboard.press("Backspace");
  // insertText puts the whole script in at once (typing 2,500 characters key by key took minutes).
  await page.keyboard.insertText(text);
  await pause(page, 1000);
}

export async function prepareScript(o: { video?: string; panel: "avatar" | "voiceover"; script: string }): Promise<{ script: string; screenshot: string; note: string }> {
  const page = await editorPage(o.video);
  const panel = await openPanel(page, o.panel);
  await writeScript(page, panel, o.script);
  const shown = (await panel.getByRole("form", { name: "Scripts" }).innerText().catch(() => "")).replace(/\s+/g, " ").trim();
  return {
    script: shown,
    screenshot: await shot(page, `script-${o.panel}`),
    note: "Script typed, nothing generated. Choosing the avatar or voice and inserting are not wired in yet.",
  };
}

// --- Avatars and voiceovers (mapped and run 2026-10-31) ---------------------------------------------------------------
// AI avatar sheet: script box, "Change the avatar" -> dialog "Avatars" -> a radio ("Sofia: Easy-going, medium pitch
// (preset)", "Me") -> SELECT (the radio alone changes nothing). The script is capped at 800 characters ("Character limit
// reached 909/800", Preview disabled); 797 characters previewed at 1:00, Google's stated 60 s maximum. Preview (~3 s)
// makes the voice only ("Lip syncing will happen after rendering") and offers Generate / Cancel. Generate renders with a
// "NN% Generating avatar for scene N" readout (a 9 s script: ~97 s) and puts the avatar video into the current scene;
// its <video> src is a direct contribution-rt link. Vids then asks "How would you rate the avatar?".
// AI voiceover sheet: "Change the voice" -> dialog "Select a voice" -> menuitem "<N> out of 37 voices. <Name> voice that
// is ..." -> SELECT. Script capped at 2,500 characters ("2,594/2,500"). "Insert voiceover" (later "Update voiceover",
// which asks "Replace existing voiceover?" -> Replace) makes it in seconds (2,406 characters = 145.96 s of 24 kHz mono
// WAV in ~18 s) and the scene grows to match. The audio never gets an <audio> element: it is caught as the audio/wav
// response Vids fetches and downloaded again from that address. A script of one sentence repeated 30 times was refused
// ("We're still learning, and can't help with that").

export const AVATAR_MAX_CHARS = 800;
export const VOICEOVER_MAX_CHARS = 2500;

async function nextFile(project: string, prefix: string, ext: string): Promise<string> {
  const dir = join(OUTPUT_ROOT, project.replace(/[^\w.-]+/g, "_"));
  mkdirSync(dir, { recursive: true });
  const taken = readdirSync(dir).map((f) => Number(f.match(new RegExp(`^${prefix}-(\\d+)`))?.[1] ?? 0));
  return join(dir, `${prefix}-${String(Math.max(0, ...taken) + 1).padStart(2, "0")}.${ext}`);
}

async function refusal(page: Page): Promise<string | null> {
  const alerts = (await page.getByRole("alert").allInnerTexts().catch(() => [])).join(" | ").replace(/\s+/g, " ");
  return /try again|can.t help|couldn.t|failed/i.test(alerts) ? alerts : null;
}

async function newScene(page: Page): Promise<void> {
  await page.getByRole("button", { name: "New scene (Ctrl+M)" }).first().click();
  await pause(page, 1500);
}

async function chooseAvatar(page: Page, panel: Locator, name: string): Promise<void> {
  await panel.getByRole("button", { name: "Change the avatar" }).click();
  const dialog = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "Avatars" }) });
  await dialog.waitFor({ timeout: 15_000 });
  const radio = dialog.getByRole("radio", { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(:|$)`, "i") }).first();
  if (!(await radio.count())) {
    await dialog.getByRole("button", { name: "Close" }).first().click().catch(() => dismiss(page));
    throw new Error(
      /^me$/i.test(name)
        ? 'The AI avatar panel does not offer the personal "Me" avatar (only presets and custom avatars). Use it as the character of an AI clip instead: vids_generate_clip with avatar "Me".'
        : `Vids has no avatar called "${name}". vids_avatars lists them.`,
    );
  }
  await radio.click();
  await dialog.getByRole("button", { name: "Select", exact: true }).click();
  await dialog.waitFor({ state: "hidden", timeout: 10_000 });
  await pause(page, 800);
}

async function chooseVoice(page: Page, panel: Locator, name: string): Promise<void> {
  await panel.getByRole("button", { name: "Change the voice" }).click();
  const dialog = page.getByRole("dialog", { name: "Select a voice" });
  await dialog.waitFor({ timeout: 15_000 });
  const item = dialog.getByRole("menuitem", { name: new RegExp(`\\. ${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} voice that is`, "i") }).first();
  if (!(await item.count())) {
    await dialog.getByRole("button", { name: "Close dialog" }).click().catch(() => dismiss(page));
    throw new Error(`Vids has no voice called "${name}". vids_voices lists them.`);
  }
  await item.click();
  await dialog.getByRole("button", { name: "Select", exact: true }).click();
  await dialog.waitFor({ state: "hidden", timeout: 10_000 });
  await pause(page, 800);
}

const directVideos = (page: Page) =>
  page.locator("video").evaluateAll((els) =>
    els.map((v) => ({ src: (v as HTMLVideoElement).currentSrc || (v as HTMLVideoElement).src, seconds: (v as HTMLVideoElement).duration })).filter((v) => /contribution-rt\.usercontent/.test(v.src)),
  );

// "Apply audio tags" has Gemini add delivery tags (pauses, emotions) to a script of 15+ words.
async function applyAudioTags(page: Page, panel: Locator): Promise<string> {
  const before = (await panel.getByRole("form", { name: "Scripts" }).innerText()).replace(/\s+/g, " ").trim();
  const button = panel.getByRole("button", { name: /apply audio tags/i });
  if (!(await button.isEnabled().catch(() => false))) throw new Error("Audio tags need a script of at least 15 words.");
  await button.click();
  for (let i = 0; i < 30; i++) {
    await pause(page, 1000);
    const now = (await panel.getByRole("form", { name: "Scripts" }).innerText()).replace(/\s+/g, " ").trim();
    if (now !== before && /\[[^\]]+\]/.test(now)) return now;
  }
  return (await panel.getByRole("form", { name: "Scripts" }).innerText()).replace(/\s+/g, " ").trim();
}

export async function makeAvatar(o: { video?: string; project: string; script: string; avatar?: string; new_scene?: boolean; audio_tags?: boolean; timeout_seconds?: number }): Promise<Record<string, unknown>> {
  if (o.script.length > AVATAR_MAX_CHARS) throw new Error(`An avatar script can be at most ${AVATAR_MAX_CHARS} characters (about 60 s of speech); this one is ${o.script.length}.`);
  const page = await editorPage(o.video);
  if (o.new_scene) await newScene(page);
  const panel = await openPanel(page, "avatar");
  if (o.avatar) await chooseAvatar(page, panel, o.avatar);
  await writeScript(page, panel, o.script);
  const tagged = o.audio_tags ? await applyAudioTags(page, panel) : undefined;
  const known = new Set((await directVideos(page)).map((v) => v.src));
  await panel.getByRole("button", { name: "Preview", exact: true }).click();
  const generate = panel.getByRole("button", { name: "Generate", exact: true });
  await generate.waitFor({ timeout: 90_000 });
  const preview = (await panel.innerText()).match(/\b(\d+:\d\d)\b/)?.[1];
  const t0 = Date.now();
  await generate.click();
  const deadline = Date.now() + (o.timeout_seconds ?? 600) * 1000;
  let made: { src: string; seconds: number } | undefined;
  while (Date.now() < deadline && !made) {
    await pause(page, 3000);
    const why = await refusal(page);
    if (why) throw new Error(`Vids did not make the avatar: "${why}"`);
    if (/Generating avatar/i.test(await panel.innerText().catch(() => ""))) continue;
    made = (await directVideos(page)).find((v) => !known.has(v.src) && v.seconds > 0);
  }
  if (!made) throw new Error(`No avatar video came back within ${o.timeout_seconds ?? 600} s. Look at the Vids tab before running it again.`);
  const file = await nextFile(o.project, "avatar", "mp4");
  const res = await page.context().request.get(made.src);
  if (!res.ok()) throw new Error(`The avatar is made (it is in the scene) but its download failed (HTTP ${res.status()}).`);
  writeFileSync(file, await res.body());
  return { file, seconds: Number(made.seconds.toFixed(2)), preview_length: preview, script_with_tags: tagged, avatar: (await panel.innerText()).match(/Change\s+(\S+)/)?.[1], took_seconds: Math.round((Date.now() - t0) / 1000) };
}

// Scene > "Delete scenes" removes the current scene with what is on it. The AI avatar sheet's "Scene N / M" says where we
// are and its "Previous script" button moves to the scene before, so go to the first scene and delete until one is left:
// the last scene is the one that stays, and a cleared video ends on an empty scene when the last one was empty.
export async function clearScenes(o: { video?: string }): Promise<Record<string, unknown>> {
  const page = await editorPage(o.video);
  const panel = await openPanel(page, "avatar");
  const where = async () => {
    const m = (await panel.innerText()).match(/Scene\s+(\d+)\s*\/\s*(\d+)/);
    return { at: Number(m?.[1] ?? 1), of: Number(m?.[2] ?? 1) };
  };
  const before = (await where()).of;
  for (let i = 0; i < 200 && (await where()).at > 1; i++) {
    await panel.getByRole("button", { name: "Previous script" }).click();
    await pause(page, 500);
  }
  for (let i = 0; i < 200 && (await where()).of > 1; i++) {
    const was = (await where()).of;
    await page.getByRole("menuitem", { name: "Scene", exact: true }).click();
    await page.getByRole("menuitem", { name: /^Delete scenes?\b/ }).click();
    for (let t = 0; t < 20 && (await where()).of === was; t++) await pause(page, 300);
    if ((await where()).of === was) throw new Error("Vids did not delete the scene. Look at the Vids tab.");
  }
  // Deleting a scene does NOT delete its voiceovers: they slide onto the next scene (seen 2026-11-02). Remove them one by one.
  const audio = page.locator('[aria-label*="starting in scene"]');
  let removed = 0;
  for (let i = 0; i < 50 && (await audio.count()); i++) {
    const was = await audio.count();
    await page.keyboard.press("Escape");
    // A locator click or the Delete key does nothing here: it takes a real pointer press, then Edit > Delete.
    const box = await audio.first().boundingBox();
    if (!box) throw new Error("A voiceover on the timeline could not be selected. Look at the Vids tab.");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.up();
    await pause(page, 500);
    await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
    await page.getByRole("menuitem", { name: /^Delete/ }).filter({ visible: true }).first().click();
    for (let t = 0; t < 10 && (await audio.count()) === was; t++) await pause(page, 300);
    if ((await audio.count()) === was) throw new Error("Vids did not remove a voiceover from the timeline. Look at the Vids tab.");
    removed++;
  }
  await writeScript(page, panel, "");
  return { scenes_before: before, scenes_now: (await where()).of, voiceovers_removed: removed, length: (await page.getByRole("timer").first().innerText()).replace(/\s+/g, " ") };
}

export async function makeVoiceover(o: { video?: string; project: string; script: string; voice?: string; new_scene?: boolean; audio_tags?: boolean; timeout_seconds?: number }): Promise<Record<string, unknown>> {
  if (o.script.length > VOICEOVER_MAX_CHARS) throw new Error(`A voiceover script can be at most ${VOICEOVER_MAX_CHARS} characters (about 2.5 minutes); this one is ${o.script.length}.`);
  const page = await editorPage(o.video);
  if (o.new_scene) await newScene(page);
  const panel = await openPanel(page, "voiceover");
  if (o.voice) await chooseVoice(page, panel, o.voice);
  await writeScript(page, panel, o.script);
  const tagged = o.audio_tags ? await applyAudioTags(page, panel) : undefined;
  let audioUrl: string | undefined;
  const watch = (r: import("playwright-core").Response) => {
    if (/audio\/(wav|x-wav|mpeg)/.test(r.headers()["content-type"] ?? "") && /contribution-rt\.usercontent/.test(r.url())) audioUrl = r.url();
  };
  page.on("response", watch);
  const t0 = Date.now();
  try {
    await panel.getByRole("button", { name: /^(Insert|Update) voiceover$/ }).click();
    const replace = page.getByRole("dialog", { name: "Replace existing voiceover?" });
    if (await replace.waitFor({ timeout: 3000 }).then(() => true, () => false)) await replace.getByRole("button", { name: "Replace" }).click();
    const deadline = Date.now() + (o.timeout_seconds ?? 300) * 1000;
    while (Date.now() < deadline && !audioUrl) {
      await pause(page, 2000);
      const why = await refusal(page);
      if (why) throw new Error(`Vids did not make the voiceover: "${why}"`);
    }
  } finally {
    page.off("response", watch);
  }
  if (!audioUrl) throw new Error("The voiceover was not seen arriving. Look at the Vids tab: it may still be in the scene.");
  const file = await nextFile(o.project, "voiceover", "wav");
  const res = await page.context().request.get(audioUrl);
  if (!res.ok()) throw new Error(`The voiceover is in the scene but its download failed (HTTP ${res.status()}).`);
  writeFileSync(file, await res.body());
  return { file, script_with_tags: tagged, voice: (await panel.innerText()).match(/Change\s+(\S+)/)?.[1], took_seconds: Math.round((Date.now() - t0) / 1000), video_length: (await page.getByRole("timer").first().innerText()).replace(/\s+/g, " ") };
}

// --- Exporting the whole video (mapped 2026-10-31) --------------------------------------------------------------------
// File > Download > "MP4 video (.mp4)" (also "GIF animation (.gif)"; File also has Export to Drive / Export to YouTube).
// Vids renders it server side, shows "Download started - The media is downloading to your device" and hands Chrome the
// file: a 2:44 video came back after ~4 min as 1920x1080, 30 fps H.264 + AAC + a mov_text subtitle track. The download
// is caught with the page's download event and saved from there (falling back to the browser's temporary copy, the trap
// flow-mcp hit when another connection swept the artifacts folder).
export async function exportVideo(o: { video?: string; project: string; format?: "mp4" | "gif"; name?: string; timeout_seconds?: number }): Promise<Record<string, unknown>> {
  const page = await editorPage(o.video);
  await dismiss(page);
  const ext = o.format === "gif" ? "gif" : "mp4";
  const download = page.waitForEvent("download", { timeout: (o.timeout_seconds ?? 1200) * 1000 });
  download.catch(() => undefined);
  await page.getByRole("menuitem", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Download/ }).first().hover();
  await pause(page, 800);
  const t0 = Date.now();
  await page.getByRole("menuitem", { name: ext === "gif" ? /^GIF animation/ : /^MP4 video/ }).click();
  const dl = await download.catch(() => {
    throw new Error(`Vids did not hand over the export within ${o.timeout_seconds ?? 1200} s. It may still arrive in Chrome's downloads.`);
  });
  const dir = join(OUTPUT_ROOT, o.project.replace(/[^\w.-]+/g, "_"));
  mkdirSync(dir, { recursive: true });
  const file = o.name ? join(dir, `${o.name.replace(/[^\w.-]+/g, "_").replace(new RegExp(`\\.${ext}$`), "")}.${ext}`) : await nextFile(o.project, "export", ext);
  await dl.saveAs(file).catch(async () => {
    const tmp = await dl.path();
    if (!tmp) throw new Error("The export arrived but could not be saved.");
    copyFileSync(tmp, file);
  });
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-show_entries", "stream=width,height", "-of", "json", file]).catch(() => ({ stdout: "{}" }));
  const info = JSON.parse(stdout || "{}");
  const v = (info.streams ?? []).find((s: { width?: number }) => s.width);
  return { file, seconds: Number(Number(info.format?.duration ?? 0).toFixed(2)), size: v ? `${v.width}x${v.height}` : undefined, took_seconds: Math.round((Date.now() - t0) / 1000), title: await page.getByRole("textbox", { name: "Rename" }).inputValue().catch(() => null) };
}

// --- Upscale (mapped 2026-10-31) --------------------------------------------------------------------------------------
// A card's Upscale ("Upscale to 1080p video") shows "Bringing your vision to life! This could take about 50 seconds. NN%
// ... Upscaling to 1080p video..." and adds a NEW card (1920x1080, 9.96 s for a 10.03 s clip, ~40 s); the alert says
// "Upscale complete" and the source card's Upscale reads "Already upscaled to 1080p" - but it still upscales again if
// pressed (a second 1080p card in 35 s), so nothing stops a repeat.
export async function upscaleClip(o: { video?: string; project: string; index?: number; timeout_seconds?: number }): Promise<Record<string, unknown>> {
  const page = await editorPage(o.video);
  const panel = await openPanel(page, "ai_video");
  const before = await cards(panel);
  if (!before.length) throw new Error("There is no generated clip in the AI video sheet to upscale (the sheet empties on a page reload).");
  const i = o.index !== undefined ? o.index - 1 : before.length - 1;
  if (!before[i]) throw new Error(`There are only ${before.length} clip(s) in the sheet.`);
  const button = (await cardGroup(page, panel, before[i])).getByRole("button", { name: "Upscale", exact: true });
  const t0 = Date.now();
  await button.click();
  const card = await waitForNewCard(page, panel, before, (o.timeout_seconds ?? 300) * 1000);
  const file = await saveCard(page, card, o.project);
  const final = file.replace(/\.mp4$/, "-1080p.mp4");
  renameSync(file, final);
  return { file: final, seconds: Number(card.seconds.toFixed(2)), took_seconds: Math.round((Date.now() - t0) / 1000), from: before[i].label.slice(-80) };
}

// --- Music (mapped and run 2026-10-31) --------------------------------------------------------------------------------
// Sheet "Generate a song" (Lyria 3.5): prompt textbox (genre, mood, instruments or your own lyrics), a settings button
// ("Full • Vocal settings") whose popover has radios "30 second clip" / "Full song" and an Instrumental switch, and
// Generate. "Music generation is in progress NN%": a full song (2:59) took ~30 s. The result is a group with Play, a
// Seek slider, Insert and Recreate. Like voiceovers, the track has no <audio> element; it arrives as audio/wav
// responses from contribution-rt and is downloaded again from that address.
export async function makeMusic(o: { video?: string; project: string; prompt: string; length?: "30s" | "full"; instrumental?: boolean; insert?: boolean; timeout_seconds?: number }): Promise<Record<string, unknown>> {
  const page = await editorPage(o.video);
  if (!(await page.getByRole("toolbar", { name: "Insertion" }).getByRole("button", { name: PANELS.music.button }).count()))
    throw new Error("This Google account's Vids plan has no music generation (there is no Music button). Make the music on another account, or use a music file with flow_assemble.");
  const panel = await openPanel(page, "music");
  // The settings button is named after the current settings ("Full • Instrumental", seen 2026-11-01), no longer "settings".
  const settingsButton = panel.getByRole("button", { name: /settings|•/i }).first();
  await settingsButton.click();
  const full = page.getByRole("radio", { name: "Full song" });
  await full.waitFor({ timeout: 10_000 });
  await page.getByRole("radio", { name: o.length === "30s" ? "30 second clip" : "Full song" }).click();
  const sw = page.getByRole("switch").filter({ visible: true }).last();
  const on = (await sw.getAttribute("aria-checked")) === "true";
  if (Boolean(o.instrumental) !== on) await sw.click();
  await dismiss(page);
  if (await full.isVisible().catch(() => false)) await settingsButton.click().catch(() => {});
  await pause(page, 500);
  const box = panel.getByRole("textbox").first();
  await box.click();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
  await page.keyboard.press("Backspace");
  await typeLong(box, o.prompt);
  const results = panel.getByRole("group").filter({ has: page.getByRole("button", { name: "Recreate" }) });
  const before = await results.count();
  let url: string | undefined;
  const watch = (r: import("playwright-core").Response) => {
    if (/audio\/(wav|x-wav|mpeg)/.test(r.headers()["content-type"] ?? "") && /contribution-rt\.usercontent/.test(r.url())) url = r.url();
  };
  page.on("response", watch);
  const t0 = Date.now();
  try {
    await panel.getByRole("button", { name: "Generate", exact: true }).click();
    const deadline = Date.now() + (o.timeout_seconds ?? 300) * 1000;
    while (Date.now() < deadline && !((await results.count()) > before && url)) {
      await pause(page, 2000);
      const why = await refusal(page);
      if (why) throw new Error(`Vids did not make the music: "${why}"`);
    }
  } finally {
    page.off("response", watch);
  }
  if (!url) throw new Error("The song was not seen arriving. Look at the Vids tab's music sheet.");
  const file = await nextFile(o.project, "music", "wav");
  const res = await page.context().request.get(url);
  if (!res.ok()) throw new Error(`The song is made but its download failed (HTTP ${res.status()}).`);
  writeFileSync(file, await res.body());
  if (o.insert) await results.last().getByRole("button", { name: "Insert", exact: true }).click();
  const length = (await results.last().innerText().catch(() => "")).match(/\/\s*(\d+:\d\d)/)?.[1];
  return { file, length, instrumental: Boolean(o.instrumental), took_seconds: Math.round((Date.now() - t0) / 1000), inserted: Boolean(o.insert) };
}

// --- Captions (mapped 2026-10-31) -------------------------------------------------------------------------------------
// Sheet "Captions": radiogroup "Apply to" (All scenes / Current scene), style buttons grouped under "Word emphasis",
// "Line by line" and "Word by word", each named by a description ("Bold large white text with a yellow emphasis color,
// drop shadow, and no background."). Clicking one adds a "Caption for Video" track at once and lists it under "Used in
// this vid" (with Edit). Vids transcribes the speech itself; the export has the captions burned in, the spoken word in
// the emphasis colour.
export async function addCaptions(o: { video?: string; style?: string; scope?: "all" | "current" }): Promise<Record<string, unknown>> {
  const page = await editorPage(o.video);
  const panel = await openPanel(page, "captions");
  await panel.getByRole("radiogroup", { name: "Apply to" }).getByRole("radio", { name: o.scope === "current" ? "Current scene" : "All scenes" }).click();
  const styles = panel.getByRole("list").filter({ hasNot: page.getByRole("heading", { name: "Used in this vid" }) }).getByRole("button").filter({ hasNotText: /^Edit$/ });
  const names = (await styles.evaluateAll((els) => els.map((e) => e.getAttribute("aria-label") ?? ""))).filter((n) => n && n !== "Edit" && !/^Custom preset/.test(n));
  const want = o.style?.toLowerCase();
  const pick = want ? names.find((n) => n.toLowerCase().includes(want)) : names[0];
  if (!pick) throw new Error(`No caption style matches "${o.style}". Styles: ${names.join(" | ")}`);
  await panel.getByRole("button", { name: pick, exact: true }).first().click();
  await pause(page, 3000);
  return { applied: pick, scope: o.scope ?? "all", styles: names };
}

// --- Custom avatars (mapped and run 2026-10-31) -----------------------------------------------------------------------
// Avatars dialog > "Design a custom avatar" opens a 4-step wizard ("Create custom avatar", progressbar "step N of 4"):
// 1 "Start with an image" (4 starter radios) or "Build from scratch": radiogroups Gender (Male/Female/Any), Age (Young
//   adult/Adult/Middle-aged/Senior), combobox "Racial background", Outfit (Casual/Business casual/Formal), textbox
//   "Additional details" (up to 5,000 characters), "I'm feeling lucky", "Create options".
// 2 "Select avatar": four image buttons named by a caption ("a woman with long brown hair is smiling in a kitchen"),
//   Recreate, "Refine selected" (shows "Creating .." while the options render).
// 3 "Add finishing touches": the picture, textbox "Refine" + "Update", "Upload logo (optional)", "Select voice".
// 4 "Finalize avatar": textbox "Name", menu "Select voice" (same 37 voices, a few marked Recommended), "Save".
// Save returns to the Avatars dialog with the new avatar under "Custom avatars"; it then works in vids_avatar like a
// preset (Ava, 8.11 s, 76 s). Google: custom avatars are saved in the project (a copy of the video carries them).
export type CustomAvatar = {
  video?: string;
  name: string;
  gender?: "male" | "female" | "any";
  age?: "young adult" | "adult" | "middle-aged" | "senior";
  outfit?: "casual" | "business casual" | "formal";
  racial_background?: string;
  details?: string;
  option?: number;
  refine?: string;
  voice?: string;
  // Stop at the four portraits and save them, leaving the wizard open for finishCustomAvatar.
  portraits_only?: boolean;
  project?: string;
};

export async function customAvatar(o: CustomAvatar): Promise<Record<string, unknown>> {
  const page = await editorPage(o.video);
  // A wizard left open by an earlier portraits_only run blocks the page. Closing asks "Cancel avatar creation?", whose
  // "Close" leaves and whose "Cancel" stays.
  const leftOpen = page.getByRole("dialog").filter({ visible: true }).filter({ has: page.getByRole("progressbar", { name: /^step \d of 4$/ }) });
  if (await leftOpen.count()) {
    await leftOpen.last().getByRole("button", { name: "Close" }).first().click();
    const sure = page.getByRole("dialog", { name: "Cancel avatar creation?" });
    if (await sure.waitFor({ timeout: 3000 }).then(() => true, () => false)) await sure.getByRole("button", { name: "Close" }).click();
    await pause(page, 1000);
  }
  const panel = await openPanel(page, "avatar");
  await panel.getByRole("button", { name: "Change the avatar" }).click();
  await page.getByRole("button", { name: "Design a custom avatar" }).click();
  const wizard = customWizard(page);
  await wizard().getByRole("heading", { name: "Create custom avatar" }).waitFor({ timeout: 15_000 });
  // The form opens with RANDOM choices (seen: racial background East Asian, unasked) and everything disabled while
  // "Randomizing" runs, so wait it out and set every field the caller named.
  const racial = wizard().getByRole("combobox", { name: "Racial background" });
  for (let i = 0; i < 40 && !(await racial.isEnabled().catch(() => false)); i++) await pause(page, 500);
  const cap = (s: string) => s.replace(/(^|\s)\S/g, (c) => c.toUpperCase()).replace("Middle-Aged", "Middle-aged").replace("Business Casual", "Business casual");
  if (o.gender) await wizard().getByRole("radiogroup", { name: "Gender" }).getByRole("radio", { name: cap(o.gender), exact: true }).click();
  if (o.age) await wizard().getByRole("radiogroup", { name: "Age" }).getByRole("radio", { name: o.age === "young adult" ? "Young adult" : cap(o.age), exact: true }).click();
  if (o.outfit) await wizard().getByRole("radiogroup", { name: "Outfit" }).getByRole("radio", { name: o.outfit === "business casual" ? "Business casual" : cap(o.outfit), exact: true }).click();
  if (o.racial_background) {
    await racial.click();
    const choice = page.getByRole("option", { name: o.racial_background, exact: true });
    if (!(await choice.count())) throw new Error(`Vids has no racial background "${o.racial_background}". It offers: ${(await page.getByRole("option").allInnerTexts()).join(", ")}.`);
    await choice.click();
  }
  if (o.details) await wizard().getByRole("textbox").first().fill(o.details.slice(0, 5000));
  await wizard().getByRole("button", { name: "Create options" }).click();
  // Step 2: the four buttons appear at once as empty placeholders and only get their pictures (and a caption as their
  // name) when rendered; picking a placeholder went straight on with nothing chosen, so wait for real captions.
  // Only real portraits are counted: a button holding an <img> with a caption as its alt text (the rating and Recreate
  // buttons carry icons, not captioned pictures).
  const options = portraitButtons(wizard);
  let labels: string[] = [];
  for (let i = 0; i < 90; i++) {
    await pause(page, 2000);
    labels = await options.evaluateAll((els) => els.map((e) => e.querySelector("img")?.getAttribute("alt") ?? "")).catch(() => []);
    if (labels.length >= 1 && !/Creating/.test(await wizard().innerText().catch(() => ""))) break;
    // Seen 2026-11-02 after about five rounds of four portraits: four warning tiles and this message, with no reset time.
    const limit = (await wizard().innerText().catch(() => "")).match(/You've hit your limits?[^\n]*/)?.[0];
    if (limit) throw new Error(`Vids stopped the avatar design: "${limit}" Portraits are limited separately from clips and avatar videos, and Vids gives no reset time.`);
  }
  if (!labels.length) throw new Error("Vids' avatar options did not finish rendering within 3 minutes.");
  if (o.portraits_only) {
    // The alt text arrives before the picture: screenshots taken then were blank blue placeholders.
    for (let i = 0; i < 30; i++) {
      const ready = await options.evaluateAll((els) => els.every((e) => { const img = e.querySelector("img") as HTMLImageElement | null; return Boolean(img?.complete && img.naturalWidth > 0); })).catch(() => false);
      if (ready) break;
      await pause(page, 1000);
    }
    await pause(page, 3000);
    const files: string[] = [];
    for (let i = 0; i < labels.length; i++) {
      const file = await nextFile(o.project ?? o.name, "portrait", "png");
      await options.nth(i).screenshot({ path: file });
      files.push(file);
    }
    return { options: labels, files, note: "The wizard is still open on these portraits. Show them to the user, then call vids_custom_avatar_finish with the option they pick. Nothing is saved until then." };
  }
  return finishWizard(page, labels, o);
}

// By its progress bar: Vids' "Add styled captions" prompt is also a dialog and can sit on top of it in the page's order.
const customWizard = (page: Page) => () => page.getByRole("dialog").filter({ visible: true }).filter({ has: page.getByRole("progressbar", { name: /^step \d of 4$/ }) }).last();
const portraitButtons = (wizard: () => Locator) => wizard().locator("button:has(img[alt]:not([alt='']))");

// Continues a wizard left open by customAvatar with portraits_only: picks the portrait, names the avatar, saves it.
export async function finishCustomAvatar(o: { video?: string; name: string; option: number; refine?: string; voice?: string }): Promise<Record<string, unknown>> {
  const page = await editorPage(o.video);
  const options = portraitButtons(customWizard(page));
  const labels = await options.evaluateAll((els) => els.map((e) => e.querySelector("img")?.getAttribute("alt") ?? "")).catch(() => [] as string[]);
  if (!labels.length) throw new Error("The avatar portraits are no longer open in Vids. Run vids_custom_avatar with portraits_only again.");
  return finishWizard(page, labels, o);
}

async function finishWizard(page: Page, labels: string[], o: { name: string; option?: number; refine?: string; voice?: string }): Promise<Record<string, unknown>> {
  const wizard = customWizard(page);
  const options = portraitButtons(wizard);
  const n = Math.min(Math.max(1, o.option ?? 1), labels.length);
  await options.nth(n - 1).click();
  await wizard().getByRole("button", { name: "Refine selected" }).click();
  await wizard().getByRole("heading", { name: "Add finishing touches" }).waitFor({ timeout: 60_000 });
  if (o.refine) {
    await wizard().getByRole("textbox", { name: "Refine" }).fill(o.refine);
    await wizard().getByRole("button", { name: "Update" }).click();
    for (let i = 0; i < 60; i++) {
      await pause(page, 2000);
      if (!/Creating|Updating/.test(await wizard().innerText().catch(() => ""))) break;
    }
  }
  await wizard().getByRole("button", { name: "Select voice" }).click();
  await wizard().getByRole("heading", { name: "Finalize avatar" }).waitFor({ timeout: 30_000 });
  await wizard().getByRole("textbox", { name: "Name" }).fill(o.name);
  let voice: string | undefined;
  if (o.voice) {
    const item = wizard().getByRole("menuitem", { name: new RegExp(`\\. ${o.voice.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} voice that is`, "i") }).first();
    if (!(await item.count())) throw new Error(`Vids has no voice called "${o.voice}". vids_voices lists them.`);
    await item.click();
    voice = o.voice;
  }
  await wizard().getByRole("button", { name: "Save", exact: true }).click();
  // Back in the Avatars dialog: make the new avatar the current one.
  const avatars = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "Avatars" }) });
  await avatars.waitFor({ timeout: 60_000 });
  const radio = avatars.getByRole("radio", { name: new RegExp(`^${o.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(:|$)`, "i") }).first();
  if (await radio.count()) {
    await radio.click();
    await avatars.getByRole("button", { name: "Select", exact: true }).click().catch(() => {});
  } else await avatars.getByRole("button", { name: "Close" }).first().click().catch(() => {});
  await pause(page, 1000);
  return { name: o.name, picked: labels[n - 1], options: labels, voice, note: "Saved in this video's avatars; use it with vids_avatar (avatar: name)." };
}

// --- Building a film in the editor (mapped 2026-11-02 on a throwaway video) --------------------------------------------
// Timeline: rect.appsFlixTimelineSceneItemBorder ("Scene 1 of 2") per scene; bars in .appsFlixTimelineObjectItemContainer,
// labelled by file name ("Video" for an avatar) and only for the scene the playhead is in. A press on a scene strip moves
// the playhead and a press on a bar selects it, but only with a real pointer (page.mouse). The strip's top edge is the
// safe place to press: "New scene" and "Add transition" float over its middle.
// Format options sheet: pixels on a 1920x1080 stage (16:9), so placing a layer needs no dragging and no window sizes.
// Typing a width with the ratio unlocked SQUASHES the picture (it does not crop), so a circle still takes the crop
// handles: in crop mode they are svg paths filled #000000, stroked #ffffff, 6x24 on the sides and 24x6 top and bottom.
// Sound sheet: Volume, Mute, Fade in/out and Automatic ducking (Off / Narrative / Background), per track. Its volume scale
// is very steep: music at 100% sat at -21 dB and at 28% under -60 dB, too low to hear. Music at 100% with Background sits at
// -38 dB in a voice's pauses and comes back up when the voice stops; an avatar needs nothing set for it to work.
// A sound file lands on the timeline cut to the video's length, so a long song does not stretch the video.

// A hidden template strip with no size sits first in the list, so only the labelled ones count.
const SCENE_STRIP = 'rect.appsFlixTimelineSceneItemBorder[aria-label^="Scene "]';
// Sound files and voiceovers have their own bars, in a track of their own under the picture layers, and run across scenes.
const LAYER_BAR = ".appsFlixTimelineObjectItemContainer, .appsFlixTimelineAudioItemContainer";
type Bar = { label: string; x: number; y: number; width: number; height: number };

const toSeconds = (t: string) => t.trim().split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
async function clock(page: Page): Promise<{ at: number; of: number }> {
  const [at, of] = (await page.getByRole("timer").first().innerText()).split("/");
  return { at: toSeconds(at), of: toSeconds(of) };
}

async function press(page: Page, x: number, y: number): Promise<void> {
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.up();
  await pause(page, 600);
}

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 8 });
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await pause(page, 200);
  await page.mouse.up();
  await pause(page, 700);
}

// The timeline as it stands: hidden tracks shown, every scene in view.
async function showTimeline(page: Page): Promise<void> {
  const show = page.getByRole("button", { name: /^Show timing/ }).filter({ visible: true });
  if (await show.count()) await show.first().click();
  await page.getByRole("button", { name: "Zoom to fit timeline" }).click();
  await pause(page, 500);
}

async function sceneList(page: Page): Promise<string[]> {
  return page.locator(".appsFlixTimelineSceneDurationLabelText").evaluateAll((all) => all.map((e) => (e.textContent ?? "").trim()).filter(Boolean));
}

async function sceneLengthHere(page: Page): Promise<number> {
  const { at } = await clock(page);
  const lengths = (await sceneList(page)).map(toSeconds);
  let end = 0;
  for (const length of lengths) if ((end += length) > at) return length;
  return lengths.at(-1) ?? 0;
}

async function seek(page: Page, seconds: number): Promise<number> {
  await showTimeline(page);
  const { of } = await clock(page);
  if (seconds < 0 || seconds > of) throw new Error(`${seconds} s is outside this video, which runs ${of} s.`);
  const strips = await page.locator(SCENE_STRIP).evaluateAll((all) => all.map((e) => { const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, right: b.right }; }));
  if (!strips.length) throw new Error("The timeline is not showing. Look at the Vids tab.");
  const left = Math.min(...strips.map((s) => s.x));
  const perSecond = (Math.max(...strips.map((s) => s.right)) - left) / of;
  let x = left + seconds * perSecond;
  let now = 0;
  for (let i = 0; i < 5; i++) {
    await press(page, x, strips[0].y + 6);
    now = (await clock(page)).at;
    if (Math.abs(now - seconds) <= Math.max(0.1, 1 / perSecond)) return now;
    x += (seconds - now) * perSecond;
  }
  throw new Error(`The playhead stopped at ${now} s, not ${seconds} s. Look at the Vids tab.`);
}

async function layerBars(page: Page): Promise<Bar[]> {
  return page.locator(LAYER_BAR).evaluateAll((all) =>
    all.map((e) => {
      const b = e.getBoundingClientRect();
      return { label: (e.querySelector(".appsFlixTimelineObjectItemLabel, .appsFlixTimelineAudioItemLabel")?.textContent ?? "").trim(), x: b.x, y: b.y, width: b.width, height: b.height };
    }).filter((b) => b.width > 0 && b.label),
  );
}

async function selectLayer(page: Page, name: string): Promise<string> {
  await showTimeline(page);
  const bars = await layerBars(page);
  const wanted = name.toLowerCase();
  const bar = bars.find((b) => b.label.toLowerCase() === wanted) ?? bars.find((b) => b.label.toLowerCase().includes(wanted));
  if (!bar) throw new Error(`No layer called "${name}" in the scene at the playhead. It has: ${bars.map((b) => b.label).join(", ") || "nothing"}.`);
  // The canvas only shows what plays at the playhead, and a layer that is not showing gets no floating toolbar, even with
  // its bar selected. So the playhead goes inside the bar first (the strip above it, as a press on a bar may not move it).
  const strip = await page.locator(SCENE_STRIP).evaluateAll((all) => all.map((e) => e.getBoundingClientRect().y).find((y) => y > 0));
  if (strip !== undefined) await press(page, bar.x + bar.width / 2, strip + 6);
  // Stays clear of the playhead, which sits on top of the bars.
  const head = await page.getByRole("time").first().boundingBox();
  const headX = head ? head.x + head.width / 2 : -1;
  const spots = [0.25, 0.5, 0.75].map((f) => bar.x + bar.width * f).sort((a, b) => Math.abs(b - headX) - Math.abs(a - headX));
  await press(page, spots[0], bar.y + bar.height / 2);
  // A sound bar's floating toolbar has no name and no Format options, so look for its buttons instead.
  const floating = page.getByRole("button", { name: /^(Sound|Format options)$/ }).filter({ visible: true }).first();
  await floating.waitFor({ timeout: 8_000 }).catch(() => {
    throw new Error(`Pressing the "${bar.label}" bar did not select it. Look at the Vids tab.`);
  });
  return bar.label;
}

async function stageSize(page: Page): Promise<{ width: number; height: number }> {
  const label = (await page.getByRole("option", { name: /^Video size list/ }).first().getAttribute("aria-label")) ?? "";
  const m = label.match(/(\d+):(\d+)/);
  const [a, b] = m ? [Number(m[1]), Number(m[2])] : [16, 9];
  return a >= b ? { width: 1920, height: Math.round((1920 * b) / a) } : { width: Math.round((1920 * a) / b), height: 1920 };
}

// Comes back with Size & rotation and Position open, for the selected layer.
async function formatFields(page: Page) {
  const sheet = page.getByRole("complementary", { name: "Format options" });
  if (!(await sheet.isVisible().catch(() => false))) {
    await page.getByRole("button", { name: "Format options", exact: true }).filter({ visible: true }).first().click();
    await sheet.waitFor({ timeout: 10_000 });
    await pause(page, 500);
  }
  for (const name of ["Size & rotation", "Position"]) {
    const region = sheet.getByRole("region", { name });
    if (!(await region.isVisible().catch(() => false))) {
      await sheet.getByRole("button", { name, exact: true }).click();
      await region.waitFor({ timeout: 5_000 });
    }
  }
  const size = sheet.getByRole("region", { name: "Size & rotation" });
  const where = sheet.getByRole("region", { name: "Position" });
  return {
    width: size.getByRole("spinbutton", { name: "Width", exact: true }),
    height: size.getByRole("spinbutton", { name: "Height", exact: true }),
    lock: size.getByRole("checkbox", { name: "Lock aspect ratio" }),
    x: where.getByRole("spinbutton", { name: "X", exact: true }),
    y: where.getByRole("spinbutton", { name: "Y", exact: true }),
  };
}

async function setField(field: Locator, value: number, exact = false): Promise<void> {
  await field.click();
  await field.fill(String(exact ? value : Math.round(value)));
  await field.press("Tab");
  await field.page().waitForTimeout(500);
}

async function setBox(box: Locator, on: boolean): Promise<void> {
  if ((await box.isChecked()) !== on) {
    await box.click();
    await box.page().waitForTimeout(300);
  }
}

// Oval mask, then the sides cropped in until it is a true circle.
async function makeCircle(page: Page): Promise<void> {
  await page.getByRole("button", { name: /^Mask / }).click();
  await page.getByRole("gridcell", { name: "Oval", exact: true }).filter({ visible: true }).click();
  await pause(page, 800);
  const f = await formatFields(page);
  const size = async () => ({ w: Number(await f.width.inputValue()), h: Number(await f.height.inputValue()) });
  const was = await size();
  if (Math.abs(was.w - was.h) > 2) {
    await page.getByRole("button", { name: /^Crop / }).click();
    await pause(page, 900);
    const handles = await page.locator('.workspace svg path[fill="#000000"][stroke="#ffffff"]').evaluateAll((all) =>
      all.map((e) => { const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2, w: b.width, h: b.height }; }),
    );
    const sides = handles.filter((h) => h.w < 10 && h.h > 15).sort((a, b) => a.x - b.x);
    const ends = handles.filter((h) => h.h < 10 && h.w > 15).sort((a, b) => a.y - b.y);
    if (sides.length !== 2 || ends.length !== 2) throw new Error("The crop handles were not where they were mapped. Look at the Vids tab.");
    const across = sides[1].x - sides[0].x;
    const down = ends[1].y - ends[0].y;
    if (across > down) {
      const trim = (across - down) / 2;
      await drag(page, sides[0], { x: sides[0].x + trim, y: sides[0].y });
      await drag(page, sides[1], { x: sides[1].x - trim, y: sides[1].y });
    } else {
      const trim = (down - across) / 2;
      await drag(page, ends[0], { x: ends[0].x, y: ends[0].y + trim });
      await drag(page, ends[1], { x: ends[1].x, y: ends[1].y - trim });
    }
    await page.keyboard.press("Enter");
    await pause(page, 900);
  }
  const now = await size();
  if (Math.abs(now.w - now.h) > Math.max(now.w, now.h) * 0.04) throw new Error(`The crop came out ${now.w}x${now.h}, not square. Look at the Vids tab.`);
  // The handles land within a few pixels; the last few are too small to see as squash.
  if (now.w !== now.h) {
    await setBox(f.lock, false);
    await setField(f.height, now.w);
  }
  await setBox(f.lock, true);
}

export type Corner = "bottom_right" | "bottom_left" | "top_right" | "top_left";
type Place = { layer: string; order?: "back" | "front"; fill?: boolean; circle?: boolean; width?: number; x?: number; y?: number; corner?: Corner; margin?: number };

async function placeOnPage(page: Page, o: Place): Promise<Record<string, unknown>> {
  const label = await selectLayer(page, o.layer);
  if (o.order) {
    await page.getByRole("menuitem", { name: "Arrange", exact: true }).click();
    await page.getByRole("menuitem", { name: /^Order/ }).filter({ visible: true }).click();
    await pause(page, 400);
    await page.getByRole("menuitem", { name: o.order === "back" ? /^Send to back/ : /^Bring to front/ }).filter({ visible: true }).click();
    await pause(page, 800);
    await selectLayer(page, label);
  }
  if (o.circle) await makeCircle(page);
  const f = await formatFields(page);
  const stage = await stageSize(page);
  await setBox(f.lock, true);
  if (o.fill) {
    const shape = Number(await f.width.inputValue()) / Number(await f.height.inputValue());
    await setField(f.width, shape >= stage.width / stage.height ? stage.height * shape : stage.width);
    await setField(f.x, (stage.width - Number(await f.width.inputValue())) / 2);
    await setField(f.y, (stage.height - Number(await f.height.inputValue())) / 2);
  }
  if (o.width) await setField(f.width, o.width);
  if (o.corner) {
    const margin = o.margin ?? 40;
    const w = Number(await f.width.inputValue());
    const h = Number(await f.height.inputValue());
    await setField(f.x, o.corner.endsWith("right") ? stage.width - w - margin : margin);
    await setField(f.y, o.corner.startsWith("bottom") ? stage.height - h - margin : margin);
  }
  if (o.x !== undefined) await setField(f.x, o.x);
  if (o.y !== undefined) await setField(f.y, o.y);
  return { layer: label, width: Number(await f.width.inputValue()), height: Number(await f.height.inputValue()), x: Number(await f.x.inputValue()), y: Number(await f.y.inputValue()), stage };
}

type Sound = { layer: string; mute?: boolean; volume?: number; fade_in?: number; fade_out?: number; ducking?: "off" | "narrative" | "background" };
const DUCKING = { off: /^Off/, narrative: /^Narrative/, background: /^Background/ };

async function soundOnPage(page: Page, o: Sound): Promise<Record<string, unknown>> {
  const label = await selectLayer(page, o.layer);
  const sheet = page.getByRole("complementary", { name: "Sound" });
  if (!(await sheet.isVisible().catch(() => false))) {
    await page.getByRole("button", { name: "Sound", exact: true }).filter({ visible: true }).first().click();
    await sheet.waitFor({ timeout: 10_000 });
    await pause(page, 500);
  }
  await sheet.getByRole("tab", { name: "This track" }).click();
  const volume = sheet.getByRole("spinbutton", { name: "Volume" });
  const fadeIn = sheet.getByRole("spinbutton", { name: /fade in/ });
  const fadeOut = sheet.getByRole("spinbutton", { name: /fade out/ });
  const mute = sheet.getByRole("checkbox", { name: "Mute" });
  if (o.volume !== undefined) await setField(volume, o.volume);
  if (o.fade_in !== undefined) await setField(fadeIn, o.fade_in, true);
  if (o.fade_out !== undefined) await setField(fadeOut, o.fade_out, true);
  if (o.mute !== undefined) await setBox(mute, o.mute);
  if (o.ducking) {
    await sheet.getByRole("radio", { name: DUCKING[o.ducking] }).check();
    await pause(page, 400);
  }
  return { layer: label, muted: await mute.isChecked(), volume: Number(await volume.inputValue()), fade_in: Number(await fadeIn.inputValue()), fade_out: Number(await fadeOut.inputValue()) };
}

async function uploadOnPage(page: Page, file: string, timeoutSeconds = 300): Promise<string> {
  const path = resolve(file);
  if (!existsSync(path)) throw new Error(`There is no file at ${path}.`);
  const name = basename(path);
  const count = async () => (await layerBars(page)).filter((b) => b.label === name).length;
  const before = await count();
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser", { timeout: 15_000 }),
    (async () => {
      await page.getByRole("menuitem", { name: "Insert", exact: true }).click();
      await page.getByRole("menuitem", { name: /^Upload/ }).filter({ visible: true }).first().click();
    })(),
  ]);
  await chooser.setFiles(path);
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < deadline && (await count()) <= before) await pause(page, 1000);
  if ((await count()) <= before) throw new Error(`${name} did not reach the timeline within ${timeoutSeconds} s. Look at the Vids tab.`);
  await pause(page, 1000);
  return name;
}

export async function seekTo(o: { video?: string; seconds: number }): Promise<Record<string, unknown>> {
  const page = await editorPage(o.video);
  const at = await seek(page, o.seconds);
  return { at, scenes: await sceneList(page), layers_here: (await layerBars(page)).map((b) => b.label) };
}

export async function splitScene(o: { video?: string; at: number }): Promise<Record<string, unknown>> {
  const page = await editorPage(o.video);
  await seek(page, o.at);
  const before = await page.locator(SCENE_STRIP).count();
  await page.getByRole("menuitem", { name: "Scene", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Split scene at playhead/ }).filter({ visible: true }).click();
  for (let i = 0; i < 20 && (await page.locator(SCENE_STRIP).count()) === before; i++) await pause(page, 300);
  if ((await page.locator(SCENE_STRIP).count()) === before) throw new Error("Vids did not split the scene. Look at the Vids tab.");
  await pause(page, 800);
  return { split_at: (await clock(page)).at, scenes: await sceneList(page) };
}

export async function uploadMedia(o: { video?: string; file: string; at?: number; timeout_seconds?: number }): Promise<Record<string, unknown>> {
  const page = await editorPage(o.video);
  if (o.at !== undefined) await seek(page, o.at);
  const layer = await uploadOnPage(page, o.file, o.timeout_seconds);
  return { layer, length: (await clock(page)).of, scenes: await sceneList(page) };
}

export async function placeLayer(o: Place & { video?: string; at?: number }): Promise<Record<string, unknown>> {
  const page = await editorPage(o.video);
  if (o.at !== undefined) await seek(page, o.at);
  const placed = await placeOnPage(page, o);
  return { ...placed, screenshot: await shot(page, "place") };
}

export async function setSound(o: Sound & { video?: string; at?: number }): Promise<Record<string, unknown>> {
  const page = await editorPage(o.video);
  if (o.at !== undefined) await seek(page, o.at);
  return soundOnPage(page, o);
}

// The whole presenter layout from one call: the presenter full frame for their first line, then small in a corner over a
// background that fills the frame, with the background's own sound off. Only ever adds to the scene at the playhead.
export async function cornerPresenter(o: { video?: string; background: string; presenter?: string; full_seconds?: number; corner?: Corner; size?: number; margin?: number; mute_background?: boolean; timeout_seconds?: number }): Promise<Record<string, unknown>> {
  const page = await editorPage(o.video);
  const full = o.full_seconds ?? 0;
  await seek(page, full);
  if (full > 0) {
    const before = await page.locator(SCENE_STRIP).count();
    await page.getByRole("menuitem", { name: "Scene", exact: true }).click();
    await page.getByRole("menuitem", { name: /^Split scene at playhead/ }).filter({ visible: true }).click();
    for (let i = 0; i < 20 && (await page.locator(SCENE_STRIP).count()) === before; i++) await pause(page, 300);
    if ((await page.locator(SCENE_STRIP).count()) === before) throw new Error("Vids did not split the scene. Look at the Vids tab.");
    await pause(page, 800);
    await seek(page, full + 0.5);
  }
  const here = (await layerBars(page)).map((b) => b.label);
  const presenter = o.presenter ?? (here.length === 1 ? here[0] : undefined);
  if (!presenter) throw new Error(`Say which layer is the presenter (\`presenter\`). This scene has: ${here.join(", ") || "nothing"}.`);
  const left = await sceneLengthHere(page);
  const background = await uploadOnPage(page, o.background, o.timeout_seconds);
  const behind = await placeOnPage(page, { layer: background, order: "back", fill: true });
  const placed = await placeOnPage(page, { layer: presenter, circle: true, width: o.size ?? 400, corner: o.corner ?? "bottom_right", margin: o.margin });
  const sound = o.mute_background === false ? undefined : await soundOnPage(page, { layer: background, mute: true });
  const short = left - (await seconds(resolve(o.background)));
  return {
    presenter: placed,
    background: behind,
    background_muted: sound?.muted ?? false,
    scenes: await sceneList(page),
    length: (await clock(page)).of,
    note: short > 0.2 ? `The background ends ${short.toFixed(1)} s before the presenter does. Start them full frame for longer, or extend the background.` : undefined,
    screenshot: await shot(page, "corner-presenter"),
  };
}

// Blurs a box of a finished video on this computer, for a watermark in a shot Vids will not let you cover. The default box
// is the small mark in the bottom right corner of a Vids avatar's full-frame shot.
export async function blurBox(o: { file: string; x?: number; y?: number; width?: number; height?: number; from?: number; to?: number; strength?: number; name?: string }): Promise<Record<string, unknown>> {
  const file = resolve(o.file);
  if (!existsSync(file)) throw new Error(`There is no file at ${file}.`);
  const { stdout } = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", file]);
  const [W, H] = stdout.trim().split(",").map(Number);
  const s = W / 1920;
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
  const w = even(o.width ?? 110 * s);
  const h = even(o.height ?? 80 * s);
  const x = Math.min(even(o.x ?? 1810 * s), W - w);
  const y = Math.min(even(o.y ?? 1000 * s), H - h);
  const when = o.from !== undefined || o.to !== undefined ? `:enable='between(t,${o.from ?? 0},${o.to ?? 1e9})'` : "";
  const edge = Math.max(4, Math.round(Math.min(w, h) / 5));
  const soft = `geq=lum='p(X,Y)':cb='p(X,Y)':cr='p(X,Y)':a='255*min(1,min(min(X,W-1-X),min(Y,H-1-Y))/${edge})'`;
  const graph = `[0:v]split[base][c];[c]crop=${w}:${h}:${x}:${y},gblur=sigma=${o.strength ?? 14},format=yuva444p,${soft}[b];[base][b]overlay=${x}:${y}${when},format=yuv420p[v]`;
  const out = join(file.replace(/[^/\\]+$/, ""), `${(o.name ?? `${basename(file).replace(/\.[^.]+$/, "")}-blur`).replace(/[^\w.-]+/g, "_").replace(/\.mp4$/, "")}.mp4`);
  await run("ffmpeg", ["-y", "-v", "error", "-i", file, "-filter_complex", graph, "-map", "[v]", "-map", "0:a?", "-c:v", "libx264", "-crf", "16", "-preset", "medium", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-c:a", "copy", out]);
  return { file: out, seconds: await seconds(out), box: { x, y, width: w, height: h }, from: o.from ?? 0, to: o.to ?? "the end" };
}
