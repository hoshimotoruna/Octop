import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { request } from "../../api/request";
import { ApiResponseError } from "../../api/responseError";
import ProjectGroups from "./ProjectGroups";

vi.mock("../../api/request", () => ({ request: vi.fn() }));

const api = vi.mocked(request);
const root = "/project-workbench/projects";
const groups = root + "?chat_summary=true";
const emptyFeed = { items: [], next_before: null };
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
      if (path === groups) return [a];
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
      if (path === groups) return [];
      if (path === root + "/a") return details(a);
      if (path === root + "/a/feed") return emptyFeed;
      if (
        [
          "/experts",
          "/project-workbench/friends",
          "/project-workbench/team-presets",
        ].includes(path)
      )
        return [];
      throw new Error(path);
    });
    const user = userEvent.setup();
    open("/projects?new=1");
    await user.click(await screen.findByText("自定义群聊", { exact: true }));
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

  it("retries an unchanged explicit dispatch with the same key and displays its result in the feed", async () => {
    const body = "@ops-engineer 给出验收清单";
    const posted: string[] = [];
    api.mockImplementation(async (path, options) => {
      if (path === groups) return [a];
      if (path === root + "/a") return details(a);
      if (path === root + "/a/threads" && options?.method === "POST") {
        const json = JSON.parse(String(options.body));
        expect(json.body).toBe(body);
        expect(json.dispatch).toBe(true);
        posted.push(json.request_id);
        if (posted.length === 1) throw new Error("Lost response");
        return { thread_id: "discussion-1" };
      }
      if (path === "/experts") return [];
      if (path === root + "/a/feed")
        return posted.length < 2
          ? emptyFeed
          : {
              next_before: null,
              items: [
                {
                  id: "discussion-1",
                  body,
                  author: "pilot-owner",
                  created_at: 1,
                  expert_id: "ops-engineer",
                  task_id: "task-1",
                  status: "succeeded",
                  result: "第一项：先准备测试环境。",
                },
              ],
            };
      throw new Error(path);
    });
    const user = userEvent.setup();
    open("/projects?project=a");
    await user.click(await screen.findByRole("button", { name: "@智能体" }));
    await user.click(
      await screen.findByRole("menuitem", { name: "ops-engineer" }),
    );
    const composer = screen.getByRole("textbox", { name: "消息" });
    expect(composer).toHaveValue("@ops-engineer ");
    const send = screen.getByRole("button", { name: "发送", exact: true });
    expect(send).toBeDisabled();
    await user.type(composer, "{End}给出验收清单");
    await user.click(send);
    expect(
      await screen.findByText("暂时无法完成，请重试。"),
    ).toBeInTheDocument();
    expect(composer).toHaveValue("@ops-engineer 给出验收清单");
    await user.click(send);
    expect(
      await screen.findByText("第一项：先准备测试环境。"),
    ).toBeInTheDocument();
    expect(screen.getByText("已完成")).toBeInTheDocument();
    expect(
      screen.getByRole("article", { name: "ops-engineer的回复" }),
    ).toHaveTextContent("第一项：先准备测试环境。");
    expect(posted).toHaveLength(2);
    expect(posted[0]).toMatch(/^[a-f0-9]{32}$/);
    expect(posted[1]).toBe(posted[0]);
    expect(screen.getByTestId("location")).toHaveTextContent("?project=a");
  });

  it("sends typed IDs, quoted mentions and drafts whose chosen prefix was removed as plain messages", async () => {
    const posted: { body: string; dispatch: boolean }[] = [];
    api.mockImplementation(async (path, options) => {
      if (path === groups) return [a];
      if (path === root + "/a") return details(a);
      if (path === root + "/a/feed") return emptyFeed;
      if (path === "/experts")
        return [{ id: "ops-engineer", label: { zh: "资料整理员" } }];
      if (path === root + "/a/threads" && options?.method === "POST") {
        const { body, dispatch } = JSON.parse(String(options.body));
        posted.push({ body, dispatch });
        return { thread_id: "discussion-" + posted.length };
      }
      throw new Error(path);
    });
    const user = userEvent.setup();
    open("/projects?project=a");
    const composer = await screen.findByRole("textbox", { name: "消息" });
    const send = screen.getByRole("button", { name: "发送", exact: true });
    await user.type(composer, "引用上一条：@资料");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    await user.click(send);
    await waitFor(() => expect(composer).toHaveValue(""));

    await user.type(composer, "@ops-engineer 手打也只是消息");
    await user.click(send);
    await waitFor(() => expect(composer).toHaveValue(""));

    await user.type(composer, "@资料");
    await user.keyboard("{ArrowDown}{Enter}");
    expect(composer).toHaveValue("@资料整理员 ");
    await user.clear(composer);
    await user.type(composer, "取消点名后{Enter}");
    await waitFor(() => expect(posted).toHaveLength(3));
    expect(posted).toEqual([
      { body: "引用上一条：@资料", dispatch: false },
      { body: "@ops-engineer 手打也只是消息", dispatch: false },
      { body: "取消点名后", dispatch: false },
    ]);
  });

  it("keeps the existing draft when prepending an agent from the toolbar", async () => {
    api.mockImplementation(async (path, options) => {
      if (path === groups) return [a];
      if (path === root + "/a") return details(a);
      if (path === root + "/a/feed") return emptyFeed;
      if (path === "/experts") return [];
      if (path === root + "/a/threads" && options?.method === "POST")
        return { thread_id: "discussion-1" };
      throw new Error(path);
    });
    const user = userEvent.setup();
    open("/projects?project=a");
    const composer = await screen.findByRole("textbox", { name: "消息" });
    await user.type(composer, "帮我整理清单");
    await user.click(screen.getByRole("button", { name: "@智能体" }));
    await user.click(screen.getByRole("menuitem", { name: "ops-engineer" }));
    expect(composer).toHaveValue("@ops-engineer 帮我整理清单");
    expect(
      screen.getByRole("button", { name: "发送", exact: true }),
    ).toBeEnabled();
  });

  it("updates one agent reply in place and renders tables without loading model-supplied images", async () => {
    let finished = false;
    const row = {
      id: "discussion-1",
      body: "@ops-engineer 对比候选商品",
      author: "pilot-owner",
      mine: true,
      created_at: 1,
      expert_id: "ops-engineer",
      task_id: "task-1",
    };
    api.mockImplementation(async (path) => {
      if (path === groups) return [a];
      if (path === root + "/a") return details(a);
      if (path === "/experts") return [];
      if (path === root + "/a/feed")
        return {
          next_before: null,
          items: [
            finished
              ? {
                  ...row,
                  status: "succeeded",
                  result:
                    "| 商品 | 建议 |\n| --- | --- |\n| A | 优先打样 |\n\n" +
                    "![external](https://example.invalid/tracker.png)",
                }
              : { ...row, status: "running" },
          ],
        };
      throw new Error(path);
    });
    open("/projects?project=a");
    const reply = await screen.findByRole("article", {
      name: "ops-engineer的回复",
    });
    expect(within(reply).getByText("执行中")).toBeInTheDocument();
    expect(
      within(reply).getByRole("button", { name: "查看任务" }),
    ).toBeEnabled();
    finished = true;
    await waitFor(
      () => expect(within(reply).getByText("已完成")).toBeInTheDocument(),
      { timeout: 6000 },
    );
    expect(screen.getByRole("article", { name: "ops-engineer的回复" })).toBe(
      reply,
    );
    expect(
      within(reply).getByRole("cell", { name: "优先打样" }),
    ).toBeInTheDocument();
    expect(within(reply).queryByRole("img")).not.toBeInTheDocument();
    expect(within(reply).queryByText("执行中")).not.toBeInTheDocument();
  }, 10000);

  it("does not display a late response from an earlier group after switching", async () => {
    let completeOldRead!: (result: unknown) => void;
    const oldRead = new Promise((resolve) => {
      completeOldRead = resolve;
    });
    api.mockImplementation(async (path) => {
      if (path === groups) return [a, b];
      if (path === root + "/a") return oldRead;
      if (path === root + "/b") return details(b);
      if (path === root + "/b/feed") return emptyFeed;
      if (path === "/experts") return [];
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
      if (path === groups) return [];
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
