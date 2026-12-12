import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { request } from "../../api/request";
import { ApiResponseError } from "../../api/responseError";
import ProjectTasks, { type ProjectTasksProps } from "./ProjectTasks";

vi.mock("../../api/request", () => ({ request: vi.fn() }));
const api = vi.mocked(request);
const base = "/project-workbench/projects";
const pathA = base + "/a/tasks";
const pathB = base + "/b/tasks";

const original = {
  id: "task-one",
  instruction: "整理研究清单",
  expert_id: "ops-engineer",
  status: "failed",
  run_id: "run-first",
  attempt: 1,
  thread_id: "thread-original",
  queued_at: 1,
};
const retry = {
  ...original,
  status: "queued",
  run_id: "run-second",
  attempt: 2,
};
const before = {
  ...original,
  id: "earlier",
  instruction: "先前的任务",
};
const run = {
  id: "run-first",
  attempt: 1,
  actor: "pilot-owner",
  retry_of: null,
  status: "failed",
  queued_at: 1,
  started_at: 1,
  finished_at: 2,
  result: null,
  error: "execution_failed",
};
const detail = {
  ...original,
  author: "pilot-owner",
  can_operate: true,
  attachments: [],
  delivery: null,
  runs: [run],
};
const updated = {
  ...detail,
  ...retry,
  runs: [
    {
      ...run,
      id: retry.run_id,
      status: "queued",
      attempt: 2,
      retry_of: run.id,
      started_at: null,
      finished_at: null,
      error: null,
    },
    run,
  ],
};
const defaults: ProjectTasksProps = {
  projectId: "a",
  onSelectTask: () => {},
  onOpenAssets: () => {},
};

function tasks(props: Partial<ProjectTasksProps> = {}) {
  return (
    <MemoryRouter>
      <ProjectTasks {...defaults} {...props} />
    </MemoryRouter>
  );
}

beforeEach(() => {
  api.mockReset();
});

describe("project task timeline", () => {
  it("handles StrictMode and loads older tasks using their project-local cursor", async () => {
    api.mockImplementation(async (path) => {
      if (path === pathA + "?limit=20")
        return { items: [original], next_before: original.id };
      if (path === pathA + "?limit=20&before=" + original.id)
        return { items: [before], next_before: null };
      throw new Error(path);
    });
    const user = userEvent.setup();
    const onSelectTask = vi.fn();
    render(<StrictMode>{tasks({ onSelectTask })}</StrictMode>);

    await user.click(
      await screen.findByRole("button", { name: "加载更多任务" }),
    );
    await user.click(
      await screen.findByRole("button", { name: before.instruction }),
    );
    expect(onSelectTask).toHaveBeenCalledWith(before.id);
    expect(
      screen.getByRole("button", { name: original.instruction }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "加载更多任务" }),
    ).not.toBeInTheDocument();
  });

  it("retries and cancels only the exact visible latest authorized run", async () => {
    let current: typeof detail | typeof updated = detail;
    const selected = pathA + "/" + original.id;
    api.mockImplementation(async (path, options) => {
      if (path === pathA + "?limit=20")
        return { items: [original], next_before: null };
      if (path === selected) return current;
      if (path === selected + "/retry") {
        expect(options?.method).toBe("POST");
        expect(JSON.parse(String(options?.body))).toEqual({ run_id: run.id });
        current = updated;
        return { run_id: retry.run_id };
      }
      if (path === selected + "/cancel") {
        expect(options?.method).toBe("POST");
        expect(JSON.parse(String(options?.body))).toEqual({
          run_id: retry.run_id,
        });
        current = {
          ...updated,
          status: "canceled",
          runs: [{ ...updated.runs[0], status: "canceled" }, run],
        };
        return { run_id: retry.run_id };
      }
      throw new Error(path);
    });

    const user = userEvent.setup();
    render(tasks({ selectedTaskId: original.id }));
    await user.click(await screen.findByRole("button", { name: "重试执行" }));
    expect(await screen.findByText(/重试自第 1 次执行/)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "重试执行" }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "取消排队" }));
    expect(await screen.findByText("已取消排队。")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "取消排队" }),
    ).not.toBeInTheDocument();
  });

  it("archives a succeeded run by id and opens the returned artifact", async () => {
    const selected = pathA + "/" + original.id;
    api.mockImplementation(async (path, options) => {
      if (path === pathA + "?limit=20")
        return { items: [original], next_before: null };
      if (path === selected)
        return {
          ...updated,
          can_operate: false,
          runs: [
            updated.runs[0],
            { ...run, status: "succeeded", result: "结果" },
          ],
        };
      if (path === selected + "/artifacts") {
        expect(options?.method).toBe("POST");
        expect(JSON.parse(String(options?.body))).toEqual({ run_id: run.id });
        return { id: "archived" };
      }
      throw new Error(path);
    });

    const user = userEvent.setup();
    const onOpenAssets = vi.fn();
    render(tasks({ selectedTaskId: original.id, onOpenAssets }));
    await user.click(await screen.findByRole("button", { name: "归档成果" }));
    expect(onOpenAssets).toHaveBeenCalledWith("archived");
    expect(
      screen.queryByRole("button", { name: "取消排队" }),
    ).not.toBeInTheDocument();
  });

  it("links back to the exact original discussion and does not show late cross-project reads", async () => {
    let resolveOld!: (result: object) => void;
    const old = new Promise((resolve) => {
      resolveOld = resolve;
    });
    const selected = "/" + original.id;
    api.mockImplementation(async (path) => {
      if (path === pathA + "?limit=20")
        return { items: [original], next_before: null };
      if (path === pathA + selected) return old;
      if (path === pathB + "?limit=20") return { items: [], next_before: null };
      if (path === pathB + selected)
        return {
          ...detail,
          instruction: "当前项目",
          thread_id: "thread-b",
          can_operate: false,
        };
      throw new Error(path);
    });

    const view = render(tasks({ selectedTaskId: original.id }));
    await waitFor(() =>
      expect(api).toHaveBeenCalledWith(pathA + selected, expect.anything()),
    );
    view.rerender(tasks({ projectId: "b", selectedTaskId: original.id }));
    expect(await screen.findByText("当前项目")).toBeInTheDocument();
    await act(async () => resolveOld(detail));
    expect(screen.queryByText(original.instruction)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "查看原讨论" })).toHaveAttribute(
      "href",
      "/projects?project=b&thread=thread-b",
    );
    expect(
      screen.queryByRole("button", { name: "重试执行" }),
    ).not.toBeInTheDocument();
  });

  it("does not show task data for an inaccessible deep link", async () => {
    api.mockImplementation(async () => {
      throw new ApiResponseError(404, null, null);
    });
    render(tasks({ selectedTaskId: original.id }));
    expect(
      await screen.findByText("项目任务不可见，或你没有访问权限。"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "查看原讨论" }),
    ).not.toBeInTheDocument();
  });

  it("does not open an older project's archive after switching projects", async () => {
    let archived!: (artifact: object) => void;
    const inFlight = new Promise((resolve) => {
      archived = resolve;
    });
    const selected = pathA + "/" + original.id;
    api.mockImplementation(async (path) => {
      if (path === pathA + "?limit=20")
        return { items: [original], next_before: null };
      if (path === pathB + "?limit=20") return { items: [], next_before: null };
      if (path === selected)
        return {
          ...detail,
          runs: [{ ...run, status: "succeeded", result: "结果" }],
        };
      if (path === selected + "/artifacts") return inFlight;
      throw new Error(path);
    });
    const user = userEvent.setup();
    const onOpenAssets = vi.fn();
    const view = render(tasks({ selectedTaskId: original.id, onOpenAssets }));
    await user.click(await screen.findByRole("button", { name: "归档成果" }));
    view.rerender(tasks({ projectId: "b", onOpenAssets }));
    await act(async () => archived({ id: "private-a" }));
    expect(onOpenAssets).not.toHaveBeenCalled();
  });
});
