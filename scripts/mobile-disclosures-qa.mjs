import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createApp } from "../apps/server/dist/app.js";

// Uses an isolated database and browser context; never touches the live dataset.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const { expect } = await import(process.env.PLAYWRIGHT_TEST_MODULE || "playwright/test");
const output = await mkdtemp(join(process.env.TMPDIR || tmpdir(), "drop-disclosures-qa-"));
const origin = `http://127.0.0.1:${Number(process.env.QA_PORT || 3298)}`;
const app = await createApp({
  externalOrigin: origin,
  development: true,
  webRoot: resolve("apps/web/dist"),
  databasePath: join(output, "qa.sqlite"),
});
await app.listen({ host: "127.0.0.1", port: Number(new URL(origin).port) });
let browser;
const results = [];
const errors = [];
try {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
  });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on("pageerror", error => errors.push(error.message));
  const searchButton = page.getByRole("button", { name: "Find Drop", exact: true });
  const newButton = page.getByRole("button", { name: "New Drop", exact: true });
  const search = page.getByRole("searchbox", { name: "Find Drop", exact: true });
  const message = page.getByRole("textbox", { name: "Message", exact: true, includeHidden: true });
  const form = page.getByRole("form", { name: "New Drop", exact: true, includeHidden: true });
  async function check(name, run) {
    try {
      await run();
      results.push({ name, status: "PASS" });
    } catch (error) {
      results.push({ name, status: "FAIL", error: error.stack });
      await page.screenshot({ path: join(output, `failure-${results.length}.png`), fullPage: true });
    }
    console.log(`${results.at(-1).status}: ${name}`);
  }
  await page.goto(origin);
  await check("Fresh phone home: two icon-only disclosures, panels hidden, correct semantics", async () => {
    await expect(searchButton).toBeVisible();
    await expect(newButton).toBeVisible();
    await expect(search).toBeHidden();
    await expect(form).toBeHidden();
    assert.equal(await page.locator(".drop-home-actions button").count(), 2);
    for (const [button, panel] of [[searchButton, "drop-home-search"], [newButton, "drop-home-composer"]]) {
      await expect(button).toHaveAttribute("type", "button");
      await expect(button).toHaveAttribute("aria-expanded", "false");
      await expect(button).toHaveAttribute("aria-controls", panel);
      assert.equal((await button.innerText()).trim(), "");
      await expect(button.locator("svg")).toHaveAttribute("aria-hidden", "true");
    }
    assert.equal(await page.evaluate(() => navigator.maxTouchPoints > 0), true);
  });
  await check("Touch toggles independently; opening focuses input; closing returns focus", async () => {
    await searchButton.tap();
    await expect(search).toBeFocused();
    await expect(form).toBeHidden();
    await newButton.tap();
    await expect(message).toBeFocused();
    await expect(search).toBeVisible();
    await searchButton.tap();
    await expect(search).toBeHidden();
    await expect(searchButton).toBeFocused();
    await expect(form).toBeVisible();
    await newButton.tap();
    await expect(form).toBeHidden();
    await expect(newButton).toBeFocused();
    assert.equal(await page.locator("article").count(), 0);
  });
  await check("Keyboard Tab, Enter and Space independently toggle both panels", async () => {
    await page.reload();
    await page.keyboard.press("Tab");
    for (let i = 0; i < 12 && !(await searchButton.evaluate(el => el === document.activeElement)); i++) {
      await page.keyboard.press("Tab");
    }
    await expect(searchButton).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(search).toBeFocused();
    await expect(form).toBeHidden();
    await page.keyboard.press("Shift+Tab");
    await expect(newButton).toBeFocused();
    await page.keyboard.press("Space");
    await expect(message).toBeFocused();
    await expect(search).toBeVisible();
    await searchButton.focus();
    await page.keyboard.press("Space");
    await expect(search).toBeHidden();
    await expect(searchButton).toBeFocused();
    await expect(form).toBeVisible();
    await newButton.focus();
    await page.keyboard.press("Enter");
    await expect(form).toBeHidden();
    await expect(newButton).toBeFocused();
  });
  await check("Revealed mobile form sends Drops and server persists them", async () => {
    await page.reload();
    await newButton.tap();
    for (const text of ["QA alpha needle", "QA beta other"]) {
      await message.fill(text);
      await form.getByRole("button", { name: "Send Drop", exact: true }).tap();
      await expect(page.locator("article").filter({ hasText: text })).toBeVisible();
      await expect(message).toHaveValue("");
    }
    await page.waitForFunction(() => !/\d+ edits? (pending|syncing)/.test(document.querySelector(".offline-note")?.textContent || ""));
    await page.reload();
    await expect(page.locator("article")).toHaveCount(2);
    const verificationContext = await browser.newContext();
    const verificationPage = await verificationContext.newPage();
    await verificationPage.goto(origin);
    await expect(verificationPage.locator("article")).toHaveCount(2);
    await verificationContext.close();
  });
  await check("Find Drop filters, shows no-match state, and restores full timeline on clearing", async () => {
    await searchButton.tap();
    await search.fill("needle");
    await expect(page.locator("article")).toHaveCount(1);
    await expect(page.locator("article")).toContainText("QA alpha needle");
    await search.fill("no-such-drop-qa");
    await expect(page.getByRole("heading", { name: "No matching Drops" })).toBeVisible();
    await expect(page.locator("article")).toHaveCount(0);
    await search.fill("");
    await expect(search).toBeVisible();
    await expect(page.locator("article")).toHaveCount(2);
    await search.fill("needle");
    await searchButton.tap();
    await expect(search).toBeHidden();
    await expect(page.locator("article")).toHaveCount(2);
    await searchButton.tap();
    await expect(search).toHaveValue("");
  });
  await check("Query, unsent text and attachment survive collapse and breakpoint crossings", async () => {
    await search.fill("  needle  ");
    if (!(await form.isVisible())) await newButton.tap();
    await message.fill("Unsent QA draft");
    const attachment = join(output, "draft.txt");
    await writeFile(attachment, "QA unsent attachment");
    await form.getByLabel("Choose attachment", { exact: true }).setInputFiles(attachment);
    await newButton.tap();
    await expect(form).toBeHidden();
    for (const width of [768, 767, 1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(search).toBeVisible();
      await expect(search).toHaveValue("  needle  ");
      await expect(page.locator("article")).toHaveCount(1);
      assert.equal(await message.inputValue(), "Unsent QA draft");
      assert.equal(await form.getByText("draft.txt", { exact: true }).textContent(), "draft.txt");
    }
    await newButton.tap();
    await expect(message).toBeVisible();
    await expect(message).toHaveValue("Unsent QA draft");
    await searchButton.tap();
    await expect(page.locator("article")).toHaveCount(2);
  });
  await check("Desktop controls immediately visible in original order; active desktop query stays visible on narrowing", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(search).toBeVisible();
    await expect(form).toBeVisible();
    await expect(searchButton).toBeHidden();
    await expect(newButton).toBeHidden();
    const bounds = await Promise.all([search, page.getByRole("region", { name: "Drops timeline" }), form].map(el => el.boundingBox()));
    assert.ok(bounds.every(Boolean), "All desktop sections have layout boxes");
    assert.ok(bounds[0].y < bounds[1].y && bounds[1].y < bounds[2].y, "Search above timeline, composer below");
    await search.fill("QA beta");
    await page.getByRole("heading", { level: 1 }).focus();
    await page.setViewportSize({ width: 767, height: 900 });
    await expect(search).toBeVisible();
    await expect(search).toHaveValue("QA beta");
    await expect(searchButton).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator("article")).toHaveCount(1);
    await expect(page.locator("article")).toContainText("QA beta other");
  });
  await check("Quick Drop directly shows composer at phone and desktop widths", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(origin);
    await expect(form).toBeHidden();
    await page.getByRole("navigation").getByRole("link", { name: "Quick Drop", exact: true }).tap();
    await expect(form).toBeVisible();
    await expect(searchButton).toHaveCount(0);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${origin}/quick-drop`);
      await expect(form).toBeVisible();
      await expect(message).toBeVisible();
    }
  });
  await check("No uncaught browser errors", async () => assert.deepEqual(errors, []));
} finally {
  await browser?.close();
  await app.close();
  await writeFile(join(output, "results.json"), JSON.stringify({ results, errors }, null, 2));
  console.log(`Evidence: ${output}`);
}
if (results.some(result => result.status === "FAIL")) process.exitCode = 1;
