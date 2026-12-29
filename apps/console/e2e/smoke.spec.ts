import { expect, test } from "@playwright/test";

const email = process.env.IH_E2E_EMAIL ?? "owner@example.com";
const password = process.env.IH_E2E_PASSWORD ?? "";
const replacement = "smoke-password-1234";

test("operate a tenant: login, team, project, key shown once, usage empty", async ({ page }) => {
  await page.goto("/login");
  await page.locator("#login-email").fill(email);
  await page.locator("#login-password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();

  await expect(page.getByRole("heading", { name: "Change your password" })).toBeVisible();
  await page.locator("#current-password").fill(password);
  await page.locator("#new-password").fill(replacement);
  await page.getByRole("button", { name: "Save password" }).click();

  await expect(page.getByRole("heading", { name: "Get started" })).toBeVisible();
  await page.getByRole("link", { name: "Teams", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Teams" })).toBeVisible();
  await page.getByRole("button", { name: "Create team" }).click();
  const teamDialog = page.getByRole("dialog");
  await expect(teamDialog).toBeVisible();
  await teamDialog.getByLabel("Name").fill("Smoke team");
  await teamDialog.getByLabel("Slug").fill("smoke-team");
  await teamDialog.getByRole("button", { name: "Create team" }).click();
  await expect(page.getByRole("cell", { name: "Smoke team" })).toBeVisible();

  await page.getByRole("link", { name: "Projects", exact: true }).click();
  await page.getByLabel("Team").click();
  await page.getByRole("option", { name: "Smoke team", exact: true }).click();
  await page.getByRole("button", { name: "Create project" }).click();
  const projectDialog = page.getByRole("dialog");
  await expect(projectDialog).toBeVisible();
  await projectDialog.getByLabel("Name").fill("Smoke project");
  await projectDialog.getByLabel("Slug").fill("smoke-project");
  await projectDialog.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("cell", { name: "Smoke project" })).toBeVisible();

  await page.getByRole("link", { name: "API keys", exact: true }).click();
  await page.getByLabel("Project").click();
  await page.getByRole("option", { name: "Smoke team / Smoke project" }).click();
  await page.getByRole("button", { name: "Issue key" }).click();

  const form = page.getByRole("dialog");
  await expect(form).toBeVisible();
  await form.getByLabel("Name").fill("smoke-key");
  await form.getByRole("button", { name: "Issue key" }).click();

  const dialog = page.getByRole("dialog").filter({ hasText: "Copy this key now" });
  await expect(dialog).toBeVisible();
  const token = (await dialog.locator("code").innerText()).trim();
  expect(token).toMatch(/^ihk_test_/);

  await dialog.getByRole("button", { name: "I have copied it" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(token);

  await page.reload();
  await expect(page.locator("body")).not.toContainText(token);
  const stored = await page.evaluate(() =>
    JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }),
  );
  expect(stored).not.toContain(token);

  await page.getByRole("link", { name: "Analytics", exact: true }).click();
  await expect(page.getByText("No traffic in this range.")).toBeVisible();
  await expect(page.getByText("Something went wrong")).toHaveCount(0);
});
