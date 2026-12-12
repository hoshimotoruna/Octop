import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { request } from "../../api/request";
import { ApiResponseError } from "../../api/responseError";
import ProjectGroups from "./ProjectGroups";

vi.mock("../../api/request", () => ({ request: vi.fn() }));

const api = vi.mocked(request);
const root = "/project-workbench/projects";
const a = { id: "a", name: "验收 A", role: "owner" };
const b = { id: "b", name: "验收 B", role: "member" };
const details = (project: typeof a) => ({
  ...project,
  expert_ids: ["ops-engineer"],
  members: [{ username: "pilot-owner", role: "owner" }],
});

function CurrentLocation() {
  return <output data-testid="location">{useLocation().search}</output>;
}

function open(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <CurrentLocation />
      <Routes>
        <Route path="/projects" element={<ProjectGroups />} />
      </Routes>
    </MemoryRouter>,
  );
}

const computedStyle = window.getComputedStyle.bind(window);
let restoreStyle = () => {};
beforeEach(() => {
  api.mockReset();
  // jsdom doesn't implement pseudo-element style reads used by Antd's
  // modal scrollbar measurement. A normal element read is enough here.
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

describe("native Octop project groups", () => {
  it("asks the user to choose an existing group rather than showing an empty account", async () => {
    api.mockImplementation(async (path) => {
      if (path === root) return [a];
      throw new Error(path);
    });
    open("/projects");
    expect(await screen.findByText("选择一个群聊开始。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: a.name })).toBeInTheDocument();
    expect(api).not.toHaveBeenCalledWith(root + "/a", expect.anything());
  });

  it("creates a group from the sidebar shortcut and opens the existing project route", async () => {
    api.mockImplementation(async (path, options) => {
      if (path === root && options?.method === "POST") {
        expect(JSON.parse(String(options.body))).toEqual({
          name: a.name,
          expert_ids: [],
        });
        return a;
      }
      if (path === root) return [];
      if (path === root + "/a") return details(a);
      if (path === root + "/a/threads" || path === "/experts") return [];
      throw new Error(path);
    });
    const user = userEvent.setup();
    open("/projects?new=1");
    await user.type(
      await screen.findByRole("textbox", { name: "群聊名称" }),
      a.name,
    );
    await user.click(screen.getByRole("button", { name: "创建群聊" }));
    expect(
      await screen.findByRole("heading", { name: a.name }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent("?project=a");
  });

  it("retries an unchanged message with the same key and opens its returned thread", async () => {
    const body = "@ops-engineer 给出验收清单";
    const posted: string[] = [];
    api.mockImplementation(async (path, options) => {
      if (path === root) return [a];
      if (path === root + "/a") return details(a);
      if (path === root + "/a/threads" && options?.method === "POST") {
        const json = JSON.parse(String(options.body));
        expect(json.body).toBe(body);
        posted.push(json.request_id);
        if (posted.length === 1) throw new Error("Lost response");
        return { thread_id: "discussion-1" };
      }
      if (path === root + "/a/threads" || path === "/experts") return [];
      if (path === root + "/a/threads/discussion-1")
        return [
          {
            id: "discussion-1",
            body,
            author: "pilot-owner",
            created_at: 1,
            expert_id: "ops-engineer",
            status: "succeeded",
            result: "第一项：先准备测试环境。",
          },
        ];
      throw new Error(path);
    });
    const user = userEvent.setup();
    open("/projects?project=a");
    await user.type(await screen.findByRole("textbox", { name: "消息" }), body);
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(
      await screen.findByText("暂时无法完成，请重试。"),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(
      await screen.findByText("第一项：先准备测试环境。"),
    ).toBeInTheDocument();
    expect(screen.getByText("已完成")).toBeInTheDocument();
    expect(posted).toHaveLength(2);
    expect(posted[0]).toMatch(/^[a-f0-9]{32}$/);
    expect(posted[1]).toBe(posted[0]);
    expect(screen.getByTestId("location")).toHaveTextContent(
      "?project=a&thread=discussion-1",
    );
  });

  it("does not display a late response from an earlier group after switching", async () => {
    let completeOldRead!: (result: unknown) => void;
    const oldRead = new Promise((resolve) => {
      completeOldRead = resolve;
    });
    api.mockImplementation(async (path) => {
      if (path === root) return [a, b];
      if (path === root + "/a") return oldRead;
      if (path === root + "/b") return details(b);
      if (path === root + "/b/threads" || path === "/experts") return [];
      throw new Error(path);
    });
    const user = userEvent.setup();
    open("/projects?project=a");
    await waitFor(() =>
      expect(api).toHaveBeenCalledWith(root + "/a", expect.anything()),
    );
    await user.click(await screen.findByRole("button", { name: b.name }));
    expect(
      await screen.findByRole("heading", { name: b.name }),
    ).toBeInTheDocument();
    await act(async () => completeOldRead(details(a)));
    expect(screen.getByRole("heading", { name: b.name })).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: a.name }),
    ).not.toBeInTheDocument();
  });

  it("shows no content for an outsider following a group's deep link", async () => {
    api.mockImplementation(async (path) => {
      if (path === root) return [];
      if (path === root + "/a") throw new ApiResponseError(404, null, null);
      throw new Error(path);
    });
    open("/projects?project=a&thread=private");
    expect(
      await screen.findByText("群聊或讨论不存在，或你没有访问权限。"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("textbox", { name: "消息" }),
    ).not.toBeInTheDocument();
    expect(api).not.toHaveBeenCalledWith(
      root + "/a/threads/private",
      expect.anything(),
    );
  });
});
