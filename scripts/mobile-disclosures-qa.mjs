import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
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
  const footer = page.locator(".drop-home-footer");
  async function checkPlacement(width) {
    await expect(newButton).toHaveCount(1);
    await expect(searchButton).toHaveCount(1);
    await expect(page.locator(".page-header button")).toHaveCount(1);
    await expect(page.locator(".page-header").getByRole("button", { name: "Find Drop", exact: true })).toBeVisible();
    await expect(footer.getByRole("button", { name: "New Drop", exact: true })).toBeVisible();
    await expect(footer.locator("button")).toHaveCount(1);
    const [buttonBox, footerBox, timelineBox, composerBox, navBox] = await Promise.all([
      newButton, footer, page.locator(".drop-home > .drop-timeline-scroll, .drop-home > .empty-panel"),
      page.locator("#drop-home-composer"), page.getByRole("navigation"),
    ].map(locator => locator.boundingBox()));
    assert.ok(buttonBox && footerBox && timelineBox && navBox, "Home sections have layout boxes");
    assert.ok(Math.abs(buttonBox.x + buttonBox.width - footerBox.x - footerBox.width) <= 1, "New Drop is right-aligned");
    assert.ok(timelineBox.y + timelineBox.height <= footerBox.y + 1, "Footer is below timeline");
    if (await form.isVisible()) {
      assert.ok(composerBox && composerBox.y + composerBox.height <= footerBox.y + 1, "Footer is below open composer");
    }
    assert.ok(buttonBox.y >= 0 && buttonBox.y + buttonBox.height <= page.viewportSize().height, "Footer button is inside viewport");
    if (width < 768) {
      assert.ok(footerBox.y + footerBox.height <= navBox.y + 1, "Footer sits above mobile navigation without overlap");
      assert.ok(navBox.y + navBox.height <= page.viewportSize().height, "Mobile navigation is inside viewport");
    }
  }
  async function tabTo(button) {
    // Traverse the actual tab order rather than assuming adjacent header actions.
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press("Tab");
      if (await button.evaluate(el => el === document.activeElement)) return;
    }
    await expect(button).toBeFocused();
  }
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
   await check("Fresh phone home: header Find Drop and single footer New Drop, panels hidden", async () => {
    await expect(searchButton).toBeVisible();
    await expect(newButton).toBeVisible();
    await expect(search).toBeHidden();
    await expect(form).toBeHidden();
    await checkPlacement(390);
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
     await expect(searchButton).toHaveAttribute("aria-expanded", "true");
    await expect(form).toBeHidden();
     await newButton.tap();
     await expect(message).toBeFocused();
     await expect(newButton).toHaveAttribute("aria-expanded", "true");
     await checkPlacement(390);
    await expect(search).toBeVisible();
    await searchButton.tap();
    await expect(search).toBeHidden();
     await expect(searchButton).toBeFocused();
     await expect(searchButton).toHaveAttribute("aria-expanded", "false");
    await expect(form).toBeVisible();
    await newButton.tap();
    await expect(form).toBeHidden();
     await expect(newButton).toBeFocused();
     await expect(newButton).toHaveAttribute("aria-expanded", "false");
    assert.equal(await page.locator("article").count(), 0);
  });
   await check("Keyboard Tab, Enter and Space toggle header and footer at phone, breakpoint and desktop widths", async () => {
    for (const width of [390, 767, 768, 1440]) {
     await page.setViewportSize({ width, height: 900 });
     await page.reload();
     await expect(search).toBeHidden();
     await expect(form).toBeHidden();
     await checkPlacement(width);
     await tabTo(searchButton);
    await expect(searchButton).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(search).toBeFocused();
    await expect(form).toBeHidden();
     await tabTo(newButton);
    await expect(newButton).toBeFocused();
    await page.keyboard.press("Space");
    await expect(message).toBeFocused();
     await expect(search).toBeVisible();
     await expect(searchButton).toHaveAttribute("aria-expanded", "true");
     await expect(newButton).toHaveAttribute("aria-expanded", "true");
     await checkPlacement(width);
    await searchButton.focus();
    await page.keyboard.press("Space");
    await expect(search).toBeHidden();
     await expect(searchButton).toBeFocused();
     await expect(searchButton).toHaveAttribute("aria-expanded", "false");
    await expect(form).toBeVisible();
    await newButton.focus();
    await page.keyboard.press("Enter");
    await expect(form).toBeHidden();
     await expect(newButton).toBeFocused();
     await expect(newButton).toHaveAttribute("aria-expanded", "false");
    }
    await page.setViewportSize({ width: 390, height: 844 });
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
     await expect(newButton).toBeFocused();
     for (const width of [768, 767, 1440, 390]) {
       await page.setViewportSize({ width, height: 900 });
       await expect(form).toBeHidden();
       await expect(newButton).toHaveAttribute("aria-expanded", "false");
       await expect(newButton).toBeFocused();
       await expect(searchButton).toHaveAttribute("aria-expanded", "true");
       await checkPlacement(width);
      await expect(search).toBeVisible();
      await expect(search).toHaveValue("  needle  ");
      await expect(page.locator("article")).toHaveCount(1);
      assert.equal(await message.inputValue(), "Unsent QA draft");
      assert.equal(await form.getByText("draft.txt", { exact: true }).textContent(), "draft.txt");
    }
    await newButton.tap();
    await expect(message).toBeVisible();
     await expect(message).toHaveValue("Unsent QA draft");
     for (const width of [768, 767, 1440, 390]) {
       await page.setViewportSize({ width, height: 900 });
       await expect(form).toBeVisible();
       await expect(newButton).toHaveAttribute("aria-expanded", "true");
       await expect(message).toBeFocused();
       await expect(message).toHaveValue("Unsent QA draft");
       await expect(form.getByText("draft.txt", { exact: true })).toBeVisible();
       await expect(page.locator("article")).toHaveCount(1);
       await checkPlacement(width);
     }
     await searchButton.tap();
     await expect(page.locator("article")).toHaveCount(2);
     await form.getByRole("button", { name: "Send Drop", exact: true }).tap();
     const savedDraft = page.locator("article").filter({ hasText: "Unsent QA draft" });
     await expect(savedDraft).toBeVisible();
     await expect(savedDraft.getByText("draft.txt", { exact: true })).toBeVisible();
     const downloadEvent = page.waitForEvent("download");
     await savedDraft.getByRole("button", { name: "Download draft.txt", exact: true }).click();
     const download = await downloadEvent;
     assert.equal(download.suggestedFilename(), "draft.txt");
     assert.equal(await readFile(await download.path(), "utf8"), "QA unsent attachment");
     await expect(message).toHaveValue("");
  });
   await check("Desktop disclosures start collapsed; active desktop query and focus survive narrowing", async () => {
     await page.setViewportSize({ width: 1440, height: 900 });
     await page.reload();
     await expect(search).toBeHidden();
     await expect(form).toBeHidden();
     await expect(searchButton).toHaveAttribute("aria-expanded", "false");
     await expect(newButton).toHaveAttribute("aria-expanded", "false");
     await checkPlacement(1440);
     await searchButton.click();
     await search.fill("QA beta");
    await page.setViewportSize({ width: 767, height: 900 });
    await expect(search).toBeVisible();
    await expect(search).toHaveValue("QA beta");
     await expect(searchButton).toHaveAttribute("aria-expanded", "true");
     await expect(search).toBeFocused();
     await expect(form).toBeHidden();
    await expect(page.locator("article")).toHaveCount(1);
     await expect(page.locator("article")).toContainText("QA beta other");
     await searchButton.click();
     await expect(page.locator("article")).toHaveCount(3);
   });
   await check("Non-touch desktop browser has one footer disclosure and keyboard focus behavior", async () => {
     const desktopContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false });
     try {
       const desktop = await desktopContext.newPage();
       desktop.on("pageerror", error => errors.push(error.message));
       await desktop.goto(origin);
       const button = desktop.getByRole("button", { name: "New Drop", exact: true });
       const desktopForm = desktop.getByRole("form", { name: "New Drop", exact: true, includeHidden: true });
       await expect(button).toHaveCount(1);
       await expect(desktop.locator(".drop-home-footer").getByRole("button", { name: "New Drop", exact: true })).toBeVisible();
       await expect(desktop.locator(".page-header button")).toHaveCount(1);
       await expect(desktop.locator(".page-header").getByRole("button", { name: "Find Drop", exact: true })).toBeVisible();
       await expect(desktopForm).toBeHidden();
       await button.focus();
       await desktop.keyboard.press("Enter");
       await expect(desktopForm.getByRole("textbox", { name: "Message", exact: true })).toBeFocused();
       await expect(button).toHaveAttribute("aria-expanded", "true");
       await button.focus();
       await desktop.keyboard.press("Space");
       await expect(desktopForm).toBeHidden();
       await expect(button).toBeFocused();
       await expect(button).toHaveAttribute("aria-expanded", "false");
     } finally {
       await desktopContext.close();
     }
   });
  await check("Quick Drop directly shows composer at phone and desktop widths", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(origin);
    await expect(form).toBeHidden();
    await page.getByRole("navigation").getByRole("link", { name: "Quick Drop", exact: true }).tap();
    await expect(form).toBeVisible();
    await expect(searchButton).toHaveCount(0);
     await expect(newButton).toHaveCount(0);
     for (const width of [767, 768, 1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${origin}/quick-drop`);
      await expect(form).toBeVisible();
       await expect(message).toBeVisible();
       await expect(searchButton).toHaveCount(0);
       await expect(newButton).toHaveCount(0);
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
