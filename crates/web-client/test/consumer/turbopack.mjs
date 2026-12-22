import { chromium, webkit } from "@playwright/test";

const [origin, mode] = process.argv.slice(2);

// WebKit gets the classic worker, which cannot find the thread helper of the
// /mt build once an app is bundled, so /mt is checked in Chromium only.
const checks = [
  [chromium, "/", /^synced \d+$/],
  [chromium, "/mt", /^synced \d+ .*inside=\{0, 1\}/],
  [webkit, "/", /^synced \d+$/],
];

for (const [type, route, expected] of checks) {
  const label = `${mode} ${type.name()} ${route}`;
  const browser = await type.launch();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${origin}${route}`);
    await page
      .waitForFunction(
        () => document.querySelector("#status").textContent !== "running",
        null,
        { timeout: 60_000 }
      )
      .catch(() => {});
    const status = await page.textContent("#status");
    if (!expected.test(status)) {
      throw new Error(`${label}: ${status}\n${errors.join("\n")}`);
    }
    console.log(`${label}: ${status}`);
  } finally {
    await browser.close();
  }
}
