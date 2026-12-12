import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { request } from "../../api/request";
import { ApiResponseError } from "../../api/responseError";
import ProjectSessions from "./ProjectSessions";

vi.mock("../../api/request", () => ({ request: vi.fn() }));
const api = vi.mocked(request);
const summary = {
  id: "session-a",
  thread_id: "discussion-a",
  expert_id: "ops",
  topic: "会话专有资料",
  task_count: 1,
};
const history = {
  ...summary,
  entries: [
    {
      id: "task-a",
      instruction: "核对一份资料",
      status: "succeeded",
      result: "已核对。",
      attempt: 2,
    },
  ],
};
const props = {
  projectId: "project-a",
  sessionId: "session-a",
  enabled: ["ops"],
  expertLabels: { ops: "运营专家" },
  onSelect: vi.fn(),
  onContinue: vi.fn(),
};
const wrap = (overrides: Partial<typeof props> = {}) => (
  <MemoryRouter>
    <ProjectSessions {...props} {...overrides} />
  </MemoryRouter>
);

beforeEach(() => {
  api.mockReset();
  props.onSelect.mockReset();
  props.onContinue.mockReset();
});

describe("native expert sessions", () => {
  it("opens a reply draft with the original project session and never makes a write", async () => {
    api.mockImplementation(async (path) =>
      path.endsWith("/sessions") ? [summary] : history,
    );
    render(wrap());
    expect(await screen.findByText("已核对。", { exact: true })).toBeVisible();
    expect(screen.getByRole("link", { name: "查看原讨论" })).toHaveAttribute(
      "href",
      "/projects?project=project-a&thread=discussion-a",
    );
    expect(screen.getByRole("link", { name: "查看任务" })).toHaveAttribute(
      "href",
      "/projects?project=project-a&view=tasks&task=task-a&thread=discussion-a",
    );
    await userEvent.click(
      screen.getByRole("button", { name: "在原讨论继续派单" }),
    );
    expect(props.onContinue).toHaveBeenCalledWith("discussion-a", "ops");
    expect(api.mock.calls.every(([, options]) => !options?.method)).toBe(true);
  });

  it("drops a late result from the previous project instead of showing it in a denied session", async () => {
    let respond!: (data: typeof history) => void;
    const pending = new Promise<typeof history>((resolve) => {
      respond = resolve;
    });
    api.mockImplementation(async (path) => {
      if (path.includes("/project-a/") && path.endsWith("/session-a"))
        return await pending;
      if (path.includes("/project-a/")) return [summary];
      if (path.endsWith("/sessions")) return [];
      throw new ApiResponseError(404, null, null);
    });
    const view = render(wrap());
    await screen.findByRole("button", { name: /会话专有资料/ });
    view.rerender(wrap({ projectId: "project-b", sessionId: "session-a" }));
    expect(
      await screen.findByText("会话不可用，或你没有访问权限。"),
    ).toBeVisible();
    await act(async () => {
      respond(history);
    });
    expect(screen.queryByText("核对一份资料")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /会话专有资料/ }),
    ).not.toBeInTheDocument();
  });
});
