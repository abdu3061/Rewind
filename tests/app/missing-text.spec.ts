import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect } from "@playwright/test";
import type { DesktopApi } from "@rewind/contracts";
import { test, launchVerificationApp } from "./fixtures";

test("local recovery assistant investigates two saves, cites both, and only writes a confirmed separate copy", async ({
  profile,
}) => {
  test.setTimeout(90000);
  const folder = path.join(profile, "Documents"),
    target = path.join(profile, "Restored plan.txt");
  mkdirSync(folder);
  const source = path.join(folder, "Festival plan.txt");
  const earlier =
    "Campus film festival\r\nRain venue: Orchard Hall <img src=x>\r\nMeet at 18:00";
  const later = "Campus film festival\r\nMeet at 18:30";
  writeFileSync(
    path.join(profile, "assistant-fixture.json"),
    JSON.stringify({ format: 1, syntheticAssistant: true }),
  );
  const application = await launchVerificationApp(profile);
  try {
    const page = await application.firstWindow();
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true });
    await application.evaluate(
      ({ dialog }, { folder, target }) => {
        dialog.showOpenDialog = async () => ({
          canceled: false,
          filePaths: [folder],
        });
        dialog.showSaveDialog = async () => ({
          canceled: false,
          filePath: target,
        });
      },
      { folder, target },
    );
    await expect(page.getByTestId("session-status")).toHaveText("not started");
    const setup = await page.evaluate(async () => {
      const api = (window as unknown as { rewind: DesktopApi }).rewind;
      return [
        await api.files.selectFolder(),
        await api.files.permission(true),
        await api.sessions.start(),
      ];
    });
    expect(setup.every((r) => r.ok)).toBe(true);
    const count = async () =>
      page.evaluate(async () => {
        const r = await (
          window as unknown as { rewind: DesktopApi }
        ).rewind.content.state();
        return r.ok ? r.value.counts.indexed : -1;
      });
    writeFileSync(source, earlier);
    await expect.poll(count, { timeout: 15000 }).toBe(1);
    await button("End session").click();
    await expect(page.getByTestId("session-status")).toHaveText("ended");
    await button("Start session").click();
    await expect(page.getByTestId("collection-status")).toHaveText(
      "Recording on",
      { timeout: 15000 },
    );
    writeFileSync(source, later);
    await expect.poll(count, { timeout: 15000 }).toBe(2);
    await button("End session").click();
    await expect(page.getByTestId("session-status")).toHaveText("ended");
    expect(
      await page.evaluate(async () => {
        const api = (window as unknown as { rewind: DesktopApi }).rewind;
        return Reflect.apply(api.content.investigate, null, [
          "find",
          { confirmed: true },
        ]);
      }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
    await button("Search").click();
    await button("Find missing text").click();
    const ask = page.getByLabel("Describe the missing text");
    await ask.fill(
      "I accidentally deleted the rain venue from my festival plan. Can you find it?",
    );
    await button("Investigate").click();
    await expect(
      page.getByText(/2 sessions .* 1 file .* 1 comparison/),
    ).toBeVisible();
    await expect(page.locator("blockquote")).toHaveText(
      "Rain venue: Orchard Hall <img src=x>",
    );
    await expect(page.locator("blockquote img")).toHaveCount(0);
    await button("View later version").click();
    await expect(page.locator(".captured-preview")).toHaveText(later);
    await expect(button("Choose recovery copy destination")).toHaveCount(0);
    await button("Review earlier version").click();
    await expect(page.locator(".captured-preview")).toHaveText(earlier);
    await button("Choose recovery copy destination").click();
    await button("Cancel recovery copy").click();
    await expect(button("Confirm save recovery copy")).toHaveCount(0);
    expect(existsSync(target)).toBe(false);
    await button("Choose recovery copy destination").click();
    await button("Confirm save recovery copy").click();
    await expect(
      page.getByText(/Recovery copy saved and verified/),
    ).toBeVisible({ timeout: 20000 });
    expect(readFileSync(target, "utf8")).toBe(earlier);
    expect(readFileSync(source, "utf8")).toBe(later);
    await ask.fill('Find "never saved"');
    await expect(page.locator("blockquote")).toHaveCount(0);
    await button("Investigate").click();
    await expect(page.getByText("No matching change found")).toBeVisible();
    // Only the reviewed file-change metadata goes through the offline Gemini fixture.
    await button("Settings").click();
    await page.getByRole("tab", { name: "Gemini" }).click();
    await button("Configure Gemini key").click();
    await button("Allow cloud questions").click();
    await expect(button("Revoke cloud approval")).toBeVisible();
    await button("Search").click();
    await page.getByLabel("Select observation for Gemini").first().check();
    await page.getByLabel("Question for Gemini").fill("Which file was saved?");
    await button("Prepare local sharing review").click();
    const review = page.getByRole("region", {
      name: "Question sharing review",
    });
    await expect(review).toBeVisible();
    await expect(review).not.toContainText("Orchard");
    await page.getByRole("checkbox", { name: /Share E1:/ }).check();
    await button("Send reviewed question to Gemini").click();
    await page.getByText(/Source 1:/).click();
    await button("Compare this file locally").click();
    await expect(page.getByText("Only Festival plan.txt")).toBeVisible();
    await ask.fill("find Orchard");
    await button("Investigate").click();
    await expect(page.locator("blockquote")).toHaveCount(1);
    await page.evaluate(() =>
      (
        window as unknown as { rewind: DesktopApi }
      ).rewind.storage.deleteHistory({ confirmed: true, includeKept: false }),
    );
    await expect(page.locator("blockquote")).toHaveCount(0);
    await expect(
      page.getByText(/History changed. Investigate again/),
    ).toBeVisible();
  } finally {
    await application.close();
  }
});
