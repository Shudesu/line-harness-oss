import { expect, it, vi } from "vitest";
import { wrangler } from "../src/lib/wrangler.js";
import { deployAdmin } from "../src/steps/deploy-admin.js";

vi.mock("@clack/prompts", () => ({
  spinner: () => ({ start: vi.fn(), stop: vi.fn() }),
  log: { info: vi.fn(), success: vi.fn(), warn: vi.fn() },
}));
vi.mock("../src/lib/wrangler.js", () => ({ wrangler: vi.fn().mockResolvedValue("") }));

it("deploys the release bundle to the branch configured for Pages production", async () => {
  await deployAdmin({
    repoDir: process.cwd(),
    workerUrl: "https://worker.example",
    projectName: "test-admin",
    adminFiles: new Map([["index.html", Buffer.from("<html></html>")]]),
  });

  expect(wrangler).toHaveBeenNthCalledWith(1, [
    "pages", "project", "create", "test-admin", "--production-branch", "main",
  ]);
  expect(wrangler).toHaveBeenNthCalledWith(2, [
    "pages", "deploy", expect.any(String), "--project-name", "test-admin",
    "--branch", "main", "--commit-dirty=true",
  ], { cwd: undefined, tty: true });
});
