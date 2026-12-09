import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createApp } from "../apps/server/dist/app.js";

// Install Playwright separately, then pass its entry point with PLAYWRIGHT_MODULE.
// No existing server, database, browser profile, or project dependencies are changed.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const output = await mkdtemp(join(process.env.TMPDIR || tmpdir(), "drop-browser-qa-"));
const port = Number(process.env.QA_PORT || 3297);
const origin = `http://127.0.0.1:${port}`;
const app = await createApp({
  externalOrigin: origin,
  development: true,
  webRoot: resolve("apps/web/dist"),
  databasePath: join(output, "qa.sqlite")
});
await app.listen({ host: "127.0.0.1", port });
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {})
});
const desktop = await browser.newContext({
  viewport: { width: 1440, height: 900 }, permissions: ["clipboard-read", "clipboard-write"]
});
const mobile = await browser.newContext({
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
  permissions: ["clipboard-read", "clipboard-write"]
});
const mac = await desktop.newPage();
const phone = await mobile.newPage();
mac.setDefaultTimeout(10_000);
phone.setDefaultTimeout(10_000);
const results = [];
const errors = [];
for (const [label, page] of [["desktop", mac], ["mobile", phone]]) {
  page.on("pageerror", error => errors.push({ label, message: error.message }));
  page.on("dialog", dialog => dialog.accept());
}
const button = (page, name) => page.getByRole("button", { name, exact: true });
const article = (page, text) => page.locator("article").filter({ hasText: text });
async function textVisible(page, text) {
  await page.getByText(text, { exact: true }).first().waitFor({ state: "visible" });
}
async function nav(page, name) {
  const link = page.getByRole("navigation").getByRole("link", { name, exact: true });
  if (page === phone) await link.tap();
  else await link.click();
  const heading = name === "Drops" ? "Drop" : name;
  await page.getByRole("heading", { name: heading, exact: true, level: 1 }).waitFor();
}
async function settled(page) {
  await page.waitForFunction(() => {
    const status = document.querySelector(".offline-note")?.textContent || "";
    return status.includes("Connected to your Mac.") && !/\d+ edits? (pending|syncing)/.test(status);
  });
}
async function send(page, text, file, keyboard = false) {
  const form = page.getByRole("form", { name: "New Drop", exact: true });
  await form.getByLabel("Message", { exact: true }).fill(text);
  if (file) await form.getByLabel("Choose attachment", { exact: true }).setInputFiles(file);
  if (keyboard) await form.getByLabel("Message", { exact: true }).press("Meta+Enter");
  else if (page === phone) await form.getByRole("button", { name: "Send Drop", exact: true }).tap();
  else await form.getByRole("button", { name: "Send Drop", exact: true }).click();
  await textVisible(page, "Drop saved on this browser.");
}
async function check(name, run) {
  const start = Date.now();
  try {
    await run();
    results.push({ name, status: "PASS", durationMs: Date.now() - start });
  } catch (error) {
    results.push({ name, status: "FAIL", error: error.stack, durationMs: Date.now() - start });
    await Promise.all([mac, phone].map((page, index) =>
      page.screenshot({ path: join(output, `failure-${results.length}-${index}.png`), fullPage: true }).catch(() => {})));
    await mobile.setOffline(false);
    await Promise.all([mac.goto(origin), phone.goto(origin)]);
  }
  console.log(`${results.at(-1).status}: ${name}`);
}
try {
  await check("Clean storage, independent contexts, desktop sidebar and mobile bottom navigation", async () => {
    await phone.goto(`${origin}/qa-cache-seed`);
    await phone.evaluate(async () => {
      const legacy = await caches.open("drop-app-shell-qa-pre-csp");
      await legacy.put("/index.html", new Response("<p>Legacy shell</p>", { headers: { "Content-Type": "text/html" } }));
    });
    await Promise.all([mac.goto(origin), phone.goto(origin)]);
    await Promise.all([settled(mac), settled(phone)]);
    for (const page of [mac, phone]) {
      assert.equal(await page.locator("article").count(), 0);
      assert.equal(await page.getByRole("navigation").getByRole("link").count(), 4);
    }
    const desktopNav = await mac.getByRole("navigation").boundingBox();
    const mobileNav = await phone.getByRole("navigation").boundingBox();
    assert.ok(desktopNav.x < 300 && desktopNav.width < 300);
    assert.ok(mobileNav.x >= 0 && mobileNav.x + mobileNav.width <= phone.viewportSize().width, JSON.stringify(mobileNav));
    assert.equal(await phone.getByRole("navigation").evaluate(el => getComputedStyle(el).position), "fixed");
    assert.equal(await phone.evaluate(() => navigator.maxTouchPoints > 0), true);
  });
  await check("Theme/device settings persist and remain browser-local", async () => {
    for (const [page, name, theme] of [[mac, "QA MacBook", "dark"], [phone, "QA Phone", "light"]]) {
      await nav(page, "Settings");
      await page.getByLabel("Theme", { exact: true }).selectOption(theme);
      await page.getByLabel("Device name", { exact: true }).fill(name);
      await button(page, "Save name").click();
      await textVisible(page, "Device name saved.");
      await page.reload();
      await page.waitForFunction(expected => document.documentElement.dataset.theme === expected, theme);
      assert.equal(await page.getByLabel("Device name", { exact: true }).inputValue(), name);
      await nav(page, "Drops");
    }
  });
  const markdown = "# Desktop heading\n\n**Bold desktop** and *italic desktop*.\n\n[QA link](https://example.com/desktop)\n\n```js\nconst desktop = 42;\n```";
  await check("Desktop to phone: Markdown, links, code, keyboard send, author and copy", async () => {
    await send(mac, markdown, null, true);
    const item = article(phone, "Desktop heading");
    await item.getByRole("heading", { name: "Desktop heading" }).waitFor();
    assert.equal(await item.locator("strong").textContent(), "Bold desktop");
    assert.equal(await item.locator("em").textContent(), "italic desktop");
    assert.equal(await item.getByRole("link", { name: "QA link" }).getAttribute("href"), "https://example.com/desktop");
    assert.equal(await item.locator("pre code").textContent(), "const desktop = 42;");
    await item.getByText("QA MacBook", { exact: true }).waitFor();
    await item.getByRole("button", { name: "Copy message" }).tap();
    assert.equal(await phone.evaluate(() => navigator.clipboard.readText()), markdown);
  });
  const mobileText = "Phone message\n\nhttps://example.com/phone\n\n```text\nphone code\n```";
  await check("Phone to desktop: text, link, code and touch send", async () => {
    await send(phone, mobileText);
    const item = article(mac, "Phone message");
    await item.getByText("QA Phone", { exact: true }).waitFor();
    assert.equal(await item.locator("pre code").textContent(), "phone code");
    assert.equal(await item.getByRole("link", { name: "https://example.com/phone" }).getAttribute("href"), "https://example.com/phone");
  });
  await check("Bidirectional upload and byte-exact download", async () => {
    for (const [sender, receiver, name] of [[mac, phone, "desktop.txt"], [phone, mac, "phone.txt"]]) {
      const content = `QA attachment ${name}\nUnicode: café ✓\n`;
      const source = join(output, name);
      await writeFile(source, content);
      await send(sender, `File from ${name}`, source);
      const downloadButton = button(receiver, `Download ${name}`);
      await downloadButton.waitFor();
      const downloadEvent = receiver.waitForEvent("download");
      await downloadButton.click();
      const download = await downloadEvent;
      assert.equal(download.suggestedFilename(), name);
      assert.equal(await readFile(await download.path(), "utf8"), content);
    }
  });
  await check("Phone edits desktop Drop; desktop deletes it; both converge", async () => {
    const item = article(phone, "Desktop heading");
    await item.getByRole("button", { name: "Edit", exact: true }).tap();
    const editor = phone.getByRole("form", { name: "Edit Drop", exact: true });
    await editor.getByLabel("Edit message", { exact: true }).fill("Edited on phone");
    await button(editor, "Save changes").tap();
    await article(mac, "Edited on phone").waitFor();
    await settled(phone);
    await article(mac, "Edited on phone").getByRole("button", { name: "Delete", exact: true }).click();
    await article(phone, "Edited on phone").waitFor({ state: "detached" });
    await settled(mac);
  });
  await check("Quick Drop sends once and remains visible in both timelines after reload", async () => {
    await nav(phone, "Quick Drop");
    await send(phone, "Quick capture");
    await nav(phone, "Drops");
    await article(mac, "Quick capture").waitFor();
    await phone.reload();
    await article(phone, "Quick capture").waitFor();
    assert.equal(await article(phone, "Quick capture").count(), 1);
    assert.equal(await article(mac, "Quick capture").count(), 1);
  });
  await check("Favorite creation, edit, folder creation/color, move and combined filters", async () => {
    await article(mac, "Phone message").getByRole("button", { name: "Add to Favorites" }).click();
    await settled(mac);
    await Promise.all([nav(mac, "Favorites"), nav(phone, "Favorites")]);
    await article(phone, "Phone message").waitFor();
    await article(mac, "Phone message").getByRole("button", { name: "Edit", exact: true }).click();
    await mac.getByLabel("Title (optional)", { exact: true }).fill("QA Favorite");
    await mac.locator('textarea[name="text"]').fill("Favorite content needle");
    await button(mac, "Save").click();
    await textVisible(mac, "Favorite updated.");
    await settled(mac);
    await button(mac, "New folder").click();
    await mac.getByLabel("Folder name", { exact: true }).fill("QA folder");
    await mac.getByLabel("Use a folder color", { exact: true }).check();
    await mac.getByLabel("Folder color", { exact: true }).fill("#123456");
    await button(mac, "Save").click();
    await textVisible(mac, "Folder created.");
    await settled(mac);
    await article(mac, "QA Favorite").getByRole("button", { name: "Move", exact: true }).click();
    await mac.locator("form select").selectOption({ label: "QA folder" });
    await mac.locator("form").getByRole("button", { name: "Move Favorite", exact: true }).click();
    await textVisible(mac, "Favorite moved.");
    await settled(mac);
    await button(phone, "QA folder").tap();
    await phone.getByLabel("Filter by title", { exact: true }).fill("qa fav");
    await phone.getByLabel("Filter by content", { exact: true }).fill("needle");
    await phone.locator(".favorites-filters select").selectOption("newest");
    assert.equal(await phone.locator("article").count(), 1);
    await phone.getByLabel("Filter by content", { exact: true }).fill("absent");
    await textVisible(phone, "No matching Favorites");
    await phone.getByLabel("Filter by content", { exact: true }).fill("needle");
    await article(phone, "QA Favorite").waitFor();
    await article(phone, "QA Favorite").getByRole("button", { name: "Copy text" }).tap();
    assert.equal(await phone.evaluate(() => navigator.clipboard.readText()), "Favorite content needle");
  });
  await check("Folder rename/delete unfiles without deleting Drop; remove Favorite preserves original", async () => {
    await Promise.all([nav(mac, "Favorites"), nav(phone, "Favorites")]);
    await button(mac, "QA folder").click();
    await button(mac, "Manage folder").click();
    await mac.getByLabel("Folder name", { exact: true }).fill("Renamed folder");
    await button(mac, "Save").click();
    await button(phone, "Renamed folder").waitFor();
    await button(mac, "Manage folder").click();
    await button(mac, "Delete folder").click();
    await textVisible(mac, "Folder deleted. Its Drops were kept and unfiled.");
    await button(mac, "Uncategorized").click();
    await article(mac, "QA Favorite").getByRole("button", { name: "Remove Favorite" }).click();
    await textVisible(mac, "Favorite removed. The original Drop is still in Drops.");
    await settled(mac);
    await Promise.all([nav(mac, "Drops"), nav(phone, "Drops")]);
    await article(phone, "Favorite content needle").waitFor();
    assert.equal(await article(mac, "Favorite content needle").count(), 1);
  });
  await check("Offline queued text/file survives reload and reconnects without duplicates", async () => {
    await settled(phone);
    await phone.evaluate(() => navigator.serviceWorker.ready);
    await phone.reload();
    await settled(phone);
    await mobile.setOffline(true);
    await phone.waitForFunction(() => !navigator.onLine);
    const source = join(output, "queued.txt");
    await writeFile(source, "queued file bytes\n");
    await send(phone, "Offline queued text");
    await send(phone, "Offline queued file", source);
    await phone.reload();
    await article(phone, "Offline queued text").waitFor();
    await article(phone, "Offline queued file").waitFor();
    await send(mac, "Desktop while phone offline");
    await mobile.setOffline(false);
    await Promise.all([settled(mac), settled(phone)]);
    await article(mac, "Offline queued text").waitFor();
    await article(mac, "Offline queued file").waitFor();
    await article(phone, "Desktop while phone offline").waitFor();
    for (const page of [mac, phone]) {
      await page.reload();
      await settled(page);
      for (const text of ["Offline queued text", "Offline queued file", "Desktop while phone offline"]) {
        assert.equal(await article(page, text).count(), 1);
      }
    }
    const downloadEvent = mac.waitForEvent("download");
    await button(mac, "Download queued.txt").click();
    assert.equal(await readFile(await (await downloadEvent).path(), "utf8"), "queued file bytes\n");
  });
  await check("Storage statistics equal live UI data and attachment bytes; refresh works", async () => {
    await nav(mac, "Drops");
    await settled(mac);
    const drops = await mac.locator("article").count();
    await nav(mac, "Settings");
    await mac.getByRole("definition").first().waitFor();
    const stats = await mac.evaluate(() => Object.fromEntries(
      [...document.querySelectorAll(".storage-stats > div")].map(el => [
        el.querySelector("dt").textContent, el.querySelector("dd").textContent
      ])
    ));
    assert.equal(Number(stats.Drops), drops);
    assert.equal(stats.Folders, "0");
    assert.equal(stats.Favorites, "0");
    assert.equal(stats.Attachments, "3");
    assert.equal(stats["Staged uploads"], "0");
    const expectedBytes = (await Promise.all(["desktop.txt", "phone.txt", "queued.txt"].map(name =>
      readFile(join(output, name))))).reduce((sum, bytes) => sum + bytes.length, 0);
    assert.equal(Number(stats["Attachment size"].replace(/\D/g, "")), expectedBytes);
    await button(mac, "Refresh statistics").click();
    await mac.getByRole("definition").first().waitFor();
  });
  await check("Responsive overflow on every route, narrow phone and long content", async () => {
    await nav(mac, "Drops");
    await nav(phone, "Drops");
    await send(mac, `Overflow ${"x".repeat(400)}\n\n\`\`\`\n${"code".repeat(200)}\n\`\`\``);
    await article(phone, "Overflow").waitFor();
    const overflow = [];
    async function checkRoutes(page) {
      for (const name of ["Drops", "Favorites", "Quick Drop", "Settings"]) {
        await nav(page, name);
        const geometry = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth, innerWidth
        }));
        if (geometry.scrollWidth > page.viewportSize().width || geometry.innerWidth > page.viewportSize().width) {
          overflow.push({ route: name, viewport: page.viewportSize(), ...geometry });
        }
      }
    }
    await checkRoutes(mac);
    await checkRoutes(phone);
    await phone.setViewportSize({ width: 320, height: 568 });
    await checkRoutes(phone);
    assert.deepEqual(overflow, []);
  });
  await check("Desktop keyboard skip link and focus target", async () => {
    await mac.reload();
    await mac.keyboard.press("Tab");
    assert.equal(await mac.evaluate(() => document.activeElement?.textContent), "Skip to content");
    await mac.keyboard.press("Enter");
    assert.equal(await mac.evaluate(() => document.activeElement?.id), "main-content");
  });
  await check("Mobile bottom navigation is touch-accessible while scrolled through content", async () => {
    await phone.setViewportSize({ width: 390, height: 844 });
    await nav(phone, "Drops");
    const scrollY = await phone.evaluate(() => {
      const maxScroll = document.documentElement.scrollHeight - innerHeight;
      window.scrollTo(0, maxScroll / 2);
      return window.scrollY;
    });
    assert.ok(scrollY > 0, "The timeline must be scrolled before tapping the navigation");
    const link = phone.getByRole("navigation").getByRole("link", { name: "Quick Drop", exact: true });
    const hit = await link.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const target = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return { reachable: el.contains(target), target: target?.outerHTML, rect: rect.toJSON(), width: innerWidth };
    });
    assert.equal(hit.reachable, true, JSON.stringify(hit));
    await link.tap();
    await phone.getByRole("heading", { name: "Quick Drop", exact: true, level: 1 }).waitFor();
  });
  await check("An open editor cannot replace a competing edit at the same revision", async () => {
    await Promise.all([nav(mac, "Drops"), nav(phone, "Drops")]);
    await send(mac, "Concurrent editor base");
    await article(phone, "Concurrent editor base").waitFor();
    await mobile.setOffline(true);
    await phone.waitForFunction(() => !navigator.onLine);
    await article(phone, "Concurrent editor base").getByRole("button", { name: "Edit", exact: true }).tap();
    await phone.getByLabel("Edit message", { exact: true }).fill("Offline edit at revision two");
    await button(phone, "Save changes").tap();
    await article(phone, "Offline edit at revision two").getByRole("button", { name: "Edit", exact: true }).tap();
    await phone.getByLabel("Edit message", { exact: true }).fill("Keep this unsaved draft");
    await article(mac, "Concurrent editor base").getByRole("button", { name: "Edit", exact: true }).click();
    await mac.getByLabel("Edit message", { exact: true }).fill("Competing edit at revision two");
    const committed = mac.waitForResponse((response) => response.url().endsWith("/api/v1/mutations") &&
      response.request().method() === "POST");
    await button(mac, "Save changes").click();
    const response = await committed;
    assert.equal(response.status(), 200, await response.text());
    const result = await response.json();
    assert.equal(result.change.entities[0].rev, 2);
    assert.equal(result.change.entities[0].data.text, "Competing edit at revision two");
    await mobile.setOffline(false);
    await textVisible(phone, "This Drop changed while you were editing. Copy your draft, then cancel and reopen the latest version.");
    await phone.waitForFunction(() => document.querySelector('[aria-label="Edits that need attention"]'));
    assert.equal(await button(phone, "Save changes").isDisabled(), true);
    assert.equal(await phone.getByLabel("Edit message", { exact: true }).inputValue(), "Keep this unsaved draft");
    await button(phone, "Cancel").tap();
    await article(phone, "Competing edit at revision two").waitFor();
  });
  await check("Retrying a disk-full draft lets an unrelated edit send", async () => {
    const endpoint = "**/api/v1/mutations";
    await phone.route(endpoint, (route) => route.fulfill({
      status: 507, json: { error: { code: "storage_full", message: "Test disk full.", retryable: false, details: {} } }
    }));
    await send(phone, "Retryable draft");
    await textVisible(phone, "Test disk full.");
    await send(phone, "Unrelated queued edit");
    const failure = phone.getByRole("region", { name: "Edits that need attention" }).locator("details").filter({ hasText: "Retryable draft" });
    await failure.locator("summary").tap();
    assert.equal(await button(failure, "Save as new").count(), 0);
    await phone.unroute(endpoint);
    await button(failure, "Retry").tap();
    await article(mac, "Retryable draft").waitFor();
    await article(mac, "Unrelated queued edit").waitFor();
  });
  await check("Removing an unavailable folder preserves the authoritative Drop content", async () => {
    await send(mac, "Keep the authoritative content");
    await article(phone, "Keep the authoritative content").getByRole("button", { name: "Edit", exact: true }).tap();
    const endpoint = "**/api/v1/mutations";
    await phone.route(endpoint, (route) => route.fulfill({
      status: 409, json: { error: { code: "folder_missing", message: "Test unavailable folder.", retryable: false, details: {} } }
    }));
    await phone.getByLabel("Edit message", { exact: true }).fill("Old content in a failed draft");
    await button(phone, "Save changes").tap();
    await textVisible(phone, "Test unavailable folder.");
    const failure = phone.getByRole("region", { name: "Edits that need attention" }).locator("details").filter({ hasText: "Old content in a failed draft" });
    await failure.locator("summary").tap();
    await phone.unroute(endpoint);
    await button(failure, "Save without a folder").tap();
    await failure.waitFor({ state: "detached" });
    assert.equal(await article(mac, "Keep the authoritative content").count(), 1);
    assert.equal(await article(mac, "Old content in a failed draft").count(), 0);
  });
  await check("Markdown displays raw HTML and unsupported links without loading external subresources", async () => {
    const requests = [];
    const external = "https://example.invalid/drop-qa-marker";
    const trackRequest = (request) => {
      if (request.url() === external) requests.push(request.url());
    };
    phone.on("request", trackRequest);
    try {
      await send(mac, `Markdown safety marker\n\n<img src="${external}">\n\n![inline image](${external})\n\n[Email link](mailto:drop@example.invalid)`);
      const item = article(phone, "Markdown safety marker");
      await item.getByText(`<img src="${external}">`, { exact: false }).waitFor();
      assert.equal(await item.locator("img").count(), 0);
      assert.equal(await item.getByRole("link", { name: "Email link" }).count(), 0);
      assert.deepEqual(requests, []);
    } finally {
      phone.off("request", trackRequest);
    }
  });
  await check("PWA manifest, active service worker, shell offline and API excluded from cache", async () => {
    await mobile.setOffline(false);
    await nav(phone, "Settings");
    await textVisible(phone, "Install DROP");
    const pwa = await phone.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      const link = document.querySelector('link[rel="manifest"]');
      const manifest = await (await fetch(link.href)).json();
      const cached = [];
      const cacheNames = await caches.keys();
      for (const name of cacheNames) {
        for (const request of await (await caches.open(name)).keys()) cached.push(request.url);
      }
      return { manifest, active: registration.active?.state, controlled: Boolean(navigator.serviceWorker.controller), cacheNames, cached };
    });
    assert.equal(pwa.manifest.display, "standalone");
    assert.ok(pwa.manifest.icons.length >= 2);
    assert.equal(pwa.active, "activated");
    assert.equal(pwa.controlled, true);
    assert.ok(!pwa.cacheNames.includes("drop-app-shell-qa-pre-csp"));
    assert.ok(pwa.cached.length > 0);
    assert.ok(pwa.cached.every(url => !new URL(url).pathname.startsWith("/api/")));
    await mobile.setOffline(true);
    const offlinePage = await phone.reload();
    assert.match(offlinePage.headers()["content-security-policy"], /frame-ancestors 'none'/);
    await textVisible(phone, "Install DROP");
    await textVisible(phone, "You’re offline. Reconnect to view storage statistics.");
    await mobile.setOffline(false);
  });
  await check("No uncaught browser runtime errors", async () => assert.deepEqual(errors, []));
} finally {
  const report = {
    generatedAt: new Date().toISOString(),
    browser: browser.version(),
    mode: "Built frontend/server; loopback HTTP with development origin validation, not production HTTPS deployment",
    output,
    results,
    errors
  };
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  await Promise.all([mac.screenshot({ path: join(output, "desktop-final.png"), fullPage: true }),
    phone.screenshot({ path: join(output, "mobile-final.png"), fullPage: true })]).catch(() => {});
  await browser.close();
  await app.close();
  console.log(`Report: ${join(output, "report.json")}`);
  if (results.some(result => result.status === "FAIL")) process.exitCode = 1;
}
