import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";

export const VIDS_HOME_URL = "https://docs.google.com/videos/u/0/";
// Which signed-in Google account Vids is used with: the N in /u/N/. A Chrome signed in to two accounts opens a
// /videos/d/<id> link in the FIRST one, so every address the tools build carries the account last seen in the Vids tab.
export let vidsAccount = Number(process.env.VIDS_MCP_ACCOUNT ?? 0);
export function noteAccount(url: string): void {
  const m = url.match(/\/videos\/u\/(\d+)\//) ?? url.match(/[?&]authuser=(\d+)/);
  if (m) vidsAccount = Number(m[1]);
}
export function useAccount(n: number): void {
  vidsAccount = n;
}
export const vidsHome = () => `https://docs.google.com/videos/u/${vidsAccount}/`;
export const EDITOR_PATH = /\/videos\/(?:u\/\d+\/)?d\//;
// Vids is found by the English names of its buttons ("Generate an AI video clip", "Generation settings"...), so it
// has to show in English whatever language the Google account uses. hl=en on the address does that, as in Flow.
export const inEnglish = (url: string): string => {
  const u = new URL(url);
  u.searchParams.set("hl", "en");
  return u.toString();
};
const VIDS_PAGES = /^https:\/\/docs\.google\.com\/videos\//;
// Google's sign-in page on the way to Vids. It is the Vids tab of someone who is not signed in yet: opening another one
// beside it left a row of sign-in tabs, one more for every check.
const SIGN_IN_FOR_VIDS = /^https:\/\/accounts\.google\.com\/.*docs\.google\.com(?:\/|%2F)videos/i;

// vids-mcp shares flow-mcp's Chrome: the same dedicated profile and debugging port, so one sign-in serves both and the
// user's everyday Chrome profile is never touched. VIDS_MCP_* overrides exist for a separate profile.
export const HOME_DIR = process.env.VIDS_MCP_HOME ?? join(homedir(), ".vids-mcp");
const PROFILE_DIR = process.env.VIDS_MCP_PROFILE ?? join(homedir(), ".flow-mcp", "chrome-profile");
export const CDP_PORT = Number(process.env.VIDS_MCP_CDP_PORT ?? 9333);
const REMOTE_CDP_URL = process.env.VIDS_MCP_CDP_URL?.trim();
const CDP_URL = REMOTE_CDP_URL || `http://127.0.0.1:${CDP_PORT}`;

const CHROME_PATHS = [
  process.env.VIDS_MCP_CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe` : undefined,
].filter((p): p is string => Boolean(p));

let browser: Browser | null = null;

async function cdpUp(): Promise<boolean> {
  try {
    const res = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

async function launchChrome(): Promise<void> {
  const chromePath = CHROME_PATHS.find((p) => existsSync(p));
  if (!chromePath) throw new Error("Google Chrome not found. Set VIDS_MCP_CHROME to the Chrome executable path.");
  mkdirSync(PROFILE_DIR, { recursive: true });
  const child = spawn(
    chromePath,
    [`--user-data-dir=${PROFILE_DIR}`, `--remote-debugging-port=${CDP_PORT}`, "--no-first-run", "--no-default-browser-check", inEnglish(VIDS_HOME_URL)],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  for (let i = 0; i < 40; i++) {
    if (await cdpUp()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Chrome started but CDP port ${CDP_PORT} never came up.`);
}

export async function getBrowser(): Promise<Browser> {
  if (browser?.isConnected()) return browser;
  if (!(await cdpUp())) {
    if (REMOTE_CDP_URL) {
      throw new Error(`Brave CDP is not reachable at ${CDP_URL}. Ensure Brave is running on Umbrel.`);
    }
    await launchChrome();
  }
  browser = await chromium.connectOverCDP(CDP_URL);
  return browser;
}

// The Vids tab to work in: an open video editor first, then the Vids home page, otherwise a new tab on the home page.
export async function getVidsPage(): Promise<Page> {
  const launching = !browser?.isConnected() && !(await cdpUp());
  const b = await getBrowser();
  const context = b.contexts()[0];
  if (!context) throw new Error("Chrome has no browser context; restart the Chrome window.");
  const find = () => {
    const pages = context.pages().filter((p) => VIDS_PAGES.test(p.url()));
    return pages.find((p) => EDITOR_PATH.test(p.url())) ?? pages[0] ?? context.pages().find((p) => SIGN_IN_FOR_VIDS.test(p.url()));
  };
  let page = find();
  // A Chrome this tool has just started is already loading Vids in its first tab, so wait for that one.
  for (let i = 0; launching && !page && i < 30; i++) {
    await new Promise((r) => setTimeout(r, 500));
    page = find();
  }
  if (page) {
    noteAccount(page.url());
    return page;
  }
  const fresh = await context.newPage();
  await fresh.goto(inEnglish(vidsHome()), { waitUntil: "domcontentloaded" });
  return fresh;
}
