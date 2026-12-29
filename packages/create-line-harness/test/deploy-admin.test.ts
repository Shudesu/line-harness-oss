import { beforeEach, expect, it, vi } from "vitest";
import * as p from "@clack/prompts";
import { wrangler, WranglerError } from "../src/lib/wrangler.js";
import { deployAdmin } from "../src/steps/deploy-admin.js";

vi.mock("@clack/prompts", () => ({
  spinner: vi.fn(() => ({ start: vi.fn(), stop: vi.fn() })),
  log: { info: vi.fn(), success: vi.fn(), warn: vi.fn() },
}));
vi.mock("../src/lib/wrangler.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/lib/wrangler.js")>(),
  wrangler: vi.fn(),
}));

const options = {
  repoDir: process.cwd(),
  workerUrl: "https://worker.example",
  projectName: "test-admin",
  adminFiles: new Map([["index.html", Buffer.from("<html></html>")]]),
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(wrangler).mockReset().mockResolvedValue("");
});

it("deploys the release bundle to the branch configured for Pages production", async () => {
  await deployAdmin(options);

  expect(wrangler).toHaveBeenNthCalledWith(1, [
    "pages", "project", "create", "test-admin", "--production-branch", "main",
  ]);
  expect(wrangler).toHaveBeenNthCalledWith(2, [
    "pages", "deploy", expect.any(String), "--project-name", "test-admin",
    "--branch", "main", "--commit-dirty=true",
  ], { cwd: undefined, tty: true });
});

it.each([
  new WranglerError("wrangler pages failed", "A project with this name already exists."),
  new WranglerError("A project with this name ALREADY EXISTS.", ""),
])("continues deployment when the Pages project already exists: %s", async (error) => {
  vi.mocked(wrangler).mockRejectedValueOnce(error);

  await deployAdmin(options);

  expect(wrangler).toHaveBeenNthCalledWith(2, expect.arrayContaining(["pages", "deploy"]),
    { cwd: undefined, tty: true });
  expect(vi.mocked(p.spinner).mock.results[1].value.stop)
    .toHaveBeenCalledWith("Pages プロジェクト準備完了");
});

it.each([
  new WranglerError("wrangler pages failed", "Could not detect a directory containing static files"),
  new WranglerError("wrangler pages failed", "Permission denied"),
  new WranglerError("wrangler pages failed", "Network connection failed"),
  new WranglerError("wrangler pages failed", "Unknown argument: production-branch"),
  new Error("Unexpected failure"),
  new Error("Local file already exists"),
])("stops before deployment and preserves an unexpected creation error: %s", async (error) => {
  vi.mocked(wrangler).mockRejectedValueOnce(error);

  await expect(deployAdmin(options)).rejects.toBe(error);

  expect(wrangler).toHaveBeenCalledTimes(1);
  const projectSpinner = vi.mocked(p.spinner).mock.results[1].value;
  expect(projectSpinner.stop).toHaveBeenCalledWith("Pages プロジェクト作成失敗");
  expect(projectSpinner.stop).not.toHaveBeenCalledWith("Pages プロジェクト準備完了");
  expect(p.log.info).not.toHaveBeenCalled();
  expect(p.log.success).not.toHaveBeenCalled();
});

it("retries authentication errors with a TTY before deploying", async () => {
  vi.mocked(wrangler).mockRejectedValueOnce(new WranglerError("wrangler pages failed", "Authentication error"));

  await deployAdmin(options);

  expect(wrangler).toHaveBeenNthCalledWith(2, [
    "pages", "project", "create", "test-admin", "--production-branch", "main",
  ], { tty: true });
  expect(wrangler).toHaveBeenNthCalledWith(3, expect.arrayContaining(["pages", "deploy"]),
    { cwd: undefined, tty: true });
});

it("does not report readiness or deploy when the authentication retry fails", async () => {
  const retryError = new WranglerError("wrangler pages failed", "Permission denied");
  vi.mocked(wrangler)
    .mockRejectedValueOnce(new WranglerError("wrangler pages failed", "Authentication error"))
    .mockRejectedValueOnce(retryError);

  await expect(deployAdmin(options)).rejects.toBe(retryError);

  expect(wrangler).toHaveBeenCalledTimes(2);
  expect(vi.mocked(p.spinner).mock.results[1].value.stop)
    .not.toHaveBeenCalledWith("Pages プロジェクト準備完了");
  expect(p.log.info).not.toHaveBeenCalled();
});
