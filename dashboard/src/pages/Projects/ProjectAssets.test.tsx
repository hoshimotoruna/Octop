import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  request,
  requestBlobWithHeaders,
  requestUpload,
} from "../../api/request";
import { ApiResponseError } from "../../api/responseError";
import type {
  ProjectArtifact,
  ProjectFile,
  ProjectFileVersion,
} from "../../api/modules/projectAssets";
import ProjectAssets from "./ProjectAssets";

vi.mock("../../api/request", () => ({
  request: vi.fn(),
  requestBlobWithHeaders: vi.fn(),
  requestUpload: vi.fn(),
}));

const rest = vi.mocked(request);
const uploads = vi.mocked(requestUpload);
const downloads = vi.mocked(requestBlobWithHeaders);
const base = "/project-workbench/projects/";
const firstVersion: ProjectFileVersion = {
  id: "input-v1",
  version: 1,
  author_id: "11",
  created_at: 1750000200,
  size: 14,
  digest: "digest-one",
  is_text: true,
};
const secondVersion = {
  ...firstVersion,
  id: "input-v2",
  digest: "digest-two",
  version: 2,
};
const input: ProjectFile = {
  id: "input-file",
  name: "资料.txt",
  versions: [firstVersion],
};
const pending: ProjectArtifact = {
  id: "artifact-id",
  run_id: "run-id",
  version_id: "artifact-version",
  name: "检查清单.csv",
  task_id: "source-task",
  message_id: "source-message",
  thread_id: "source-thread",
  author_id: "11",
  created_at: 1750000200,
  size: 320,
  attempt: 2,
  review_state: "pending",
  reviewer_id: null,
  reviewed_at: null,
  review_note: null,
  checks: [
    { code: "file_exists", passed: true },
    { code: "csv_headers", passed: true },
  ],
};

function renderPanel(
  projectId = "test-a",
  role: "owner" | "member" = "owner",
  selectedArtifactId?: string,
) {
  const page = (id: string) => (
    <MemoryRouter>
      <ProjectAssets
        projectId={id}
        role={role}
        selectedArtifactId={selectedArtifactId}
      />
    </MemoryRouter>
  );
  const view = render(page(projectId));
  return { ...view, changeProject: (id: string) => view.rerender(page(id)) };
}

function seed(files: ProjectFile[] = [], artifacts: ProjectArtifact[] = []) {
  rest.mockImplementation(async (path) => {
    if (path === base + "test-a/files") return files;
    if (path === base + "test-a/artifacts") return artifacts;
    throw new Error(path);
  });
}

const computedStyle = window.getComputedStyle.bind(window);
let restoreStyle = () => {};
beforeEach(() => {
  rest.mockReset();
  uploads.mockReset();
  downloads.mockReset();
  const spy = vi
    .spyOn(window, "getComputedStyle")
    .mockImplementation((element) => computedStyle(element));
  restoreStyle = () => {
    spy.mockRestore();
  };
});
afterEach(() => {
  restoreStyle();
});

describe("native project files and artifact review", () => {
  it("uploads the first file and appends a second version without hiding v1", async () => {
    const files: ProjectFile[] = [];
    seed(files);
    uploads.mockImplementation(async (path, data, options) => {
      expect(options?.headers).toBeUndefined();
      const file = data.get("file");
      expect(file).toBeInstanceOf(File);
      if (path === base + "test-a/files") {
        expect((file as File).name).toBe(input.name);
        files.push(input);
        return firstVersion;
      }
      expect(path).toBe(base + "test-a/files/input-file/versions");
      files[0] = { ...input, versions: [secondVersion, firstVersion] };
      return secondVersion;
    });
    const user = userEvent.setup();
    renderPanel();
    await user.upload(
      await screen.findByLabelText("上传项目文件"),
      new File(["old"], input.name, { type: "text/plain" }),
    );
    expect(
      await screen.findByRole("button", { name: "下载 资料.txt · v1" }),
    ).toBeInTheDocument();
    await user.upload(
      screen.getByLabelText("上传新版本：资料.txt"),
      new File(["new"], input.name, { type: "text/plain" }),
    );
    expect(
      await screen.findByRole("button", { name: "下载 资料.txt · v2" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "下载 资料.txt · v1" }),
    ).toBeInTheDocument();
    expect(uploads).toHaveBeenCalledTimes(2);
  });

  it("focuses a selected output without saving and only reviews after explicit confirmation", async () => {
    let output = pending;
    rest.mockImplementation(async (path, options) => {
      if (path === base + "test-a/files") return [];
      if (path === base + "test-a/artifacts") return [output];
      expect(path).toBe(base + "test-a/artifacts/artifact-id/review");
      expect(options?.method).toBe("POST");
      expect(JSON.parse(String(options?.body))).toEqual({
        accept: true,
        note: "验收通过，无缺项",
      });
      output = {
        ...pending,
        review_state: "accepted",
        reviewer_id: "11",
        review_note: "验收通过，无缺项",
        reviewed_at: 1750000300,
      };
      return output;
    });
    const user = userEvent.setup();
    renderPanel("test-a", "owner", pending.id);
    const article = await screen.findByRole("article", {
      name: "成果：检查清单.csv",
    });
    await waitFor(() => expect(article).toHaveFocus());
    expect(
      within(article).getByRole("link", { name: "查看任务 · 第 2 次执行" }),
    ).toHaveAttribute(
      "href",
      "/projects?project=test-a&view=tasks&task=source-task",
    );
    expect(
      within(article).getByRole("link", { name: "原讨论串" }),
    ).toHaveAttribute("href", "/projects?project=test-a&thread=source-thread");
    expect(
      rest.mock.calls.every(([, options]) => options?.method !== "POST"),
    ).toBe(true);
    await user.click(within(article).getByRole("button", { name: "通过验收" }));
    await user.type(
      await screen.findByRole("textbox", { name: "验收备注" }),
      "验收通过，无缺项",
    );
    expect(
      rest.mock.calls.every(([, options]) => options?.method !== "POST"),
    ).toBe(true);
    await user.click(screen.getByRole("button", { name: "保存验收" }));
    expect(await within(article).findByText("已验收")).toBeInTheDocument();
    expect(
      within(article).getByText("验收备注：验收通过，无缺项"),
    ).toBeInTheDocument();
  });

  it("disables approving a failed case but allows returning it with a note", async () => {
    const invalid: ProjectArtifact = {
      ...pending,
      checks: [{ code: "csv_headers", passed: false, missing: ["status"] }],
    };
    let output = invalid;
    rest.mockImplementation(async (path, options) => {
      if (path === base + "test-a/files") return [];
      if (path === base + "test-a/artifacts") return [output];
      expect(path).toBe(base + "test-a/artifacts/artifact-id/review");
      expect(JSON.parse(String(options?.body))).toEqual({
        accept: false,
        note: "请补状态列",
      });
      output = {
        ...invalid,
        review_state: "rejected",
        review_note: "请补状态列",
      };
      return output;
    });
    const user = userEvent.setup();
    renderPanel();
    expect(
      await screen.findByText("缺少 CSV 表头：status"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "通过验收" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "退回成果" }));
    await user.type(
      await screen.findByRole("textbox", { name: "验收备注" }),
      "请补状态列",
    );
    await user.click(screen.getByRole("button", { name: "保存验收" }));
    expect(await screen.findByText("已退回")).toBeInTheDocument();
  });

  it("handles denied scope and does not show an earlier project's late response", async () => {
    let reply!: (files: ProjectFile[]) => void;
    const oldRead = new Promise<ProjectFile[]>((resolve) => {
      reply = resolve;
    });
    rest.mockImplementation(async (path) => {
      if (path === base + "test-a/files") return oldRead;
      if (path === base + "test-a/artifacts") return [pending];
      if (path.startsWith(base + "test-b/"))
        throw new ApiResponseError(404, { message: "not_found" }, null);
      throw new Error(path);
    });
    const page = renderPanel("test-a", "owner", pending.id);
    page.changeProject("test-b");
    expect(
      await screen.findByText("资料或成果不存在，或你没有权限。"),
    ).toBeInTheDocument();
    await act(async () => reply([input]));
    expect(screen.queryByText(pending.name)).not.toBeInTheDocument();
    expect(screen.queryByText(input.name)).not.toBeInTheDocument();
    expect(
      rest.mock.calls.every(([, options]) => options?.method !== "POST"),
    ).toBe(true);
  });

  it("limits review controls to owners and downloads the exact pinned version privately", async () => {
    seed([input], [pending]);
    downloads.mockResolvedValue({
      blob: new Blob(["body"], { type: "text/html" }),
      headers: new Headers({
        "Content-Disposition":
          "attachment; filename*=UTF-8''%E8%B5%84%E6%96%99-v1.txt",
      }),
    });
    const blobURL = vi.fn(() => "blob:local-attachment");
    const revokeURL = vi.fn();
    const createProp = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
    const revokeProp = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: blobURL,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeURL,
    });
    const clicked: { name: string; href: string }[] = [];
    const anchor = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) {
        clicked.push({ name: this.download, href: this.href });
      });
    try {
      const user = userEvent.setup();
      renderPanel("test-a", "member");
      expect(await screen.findByText("待验收")).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "通过验收" }),
      ).not.toBeInTheDocument();
      await user.click(
        screen.getByRole("button", { name: "下载 资料.txt · v1" }),
      );
      await waitFor(() =>
        expect(clicked).toEqual([
          { name: "资料-v1.txt", href: "blob:local-attachment" },
        ]),
      );
      expect(downloads).toHaveBeenCalledWith(
        base + "test-a/file-versions/input-v1/download",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(blobURL).toHaveBeenCalledWith(
        expect.objectContaining({ type: "application/octet-stream" }),
      );
      await waitFor(
        () => expect(revokeURL).toHaveBeenCalledWith("blob:local-attachment"),
        { timeout: 2000 },
      );
    } finally {
      anchor.mockRestore();
      if (createProp) Object.defineProperty(URL, "createObjectURL", createProp);
      else Reflect.deleteProperty(URL, "createObjectURL");
      if (revokeProp) Object.defineProperty(URL, "revokeObjectURL", revokeProp);
      else Reflect.deleteProperty(URL, "revokeObjectURL");
    }
  });
});
