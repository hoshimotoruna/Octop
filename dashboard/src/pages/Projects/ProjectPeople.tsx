import {
  Alert,
  Button,
  Empty,
  Form,
  Input,
  List,
  Modal,
  Select,
  Space,
  Spin,
  Tabs,
  Tag,
  Typography,
} from "antd";
import { useEffect, useRef, useState } from "react";
import { request } from "../../api/request";
import { ApiResponseError } from "../../api/responseError";

type Copy = (zh: string, en: string) => string;
type State = "pending" | "accepted" | "declined" | "revoked";
export type Friend = {
  id: string;
  username: string;
  available: boolean;
  direction: "sent" | "received";
  status: State;
};
type Incoming = { id: string; project_name: string; inviter: string };
type Invite = { id: string; username: string; status: State };
const base = "/project-workbench";
export const friendsPath = base + "/friends";
const inboxPath = base + "/invitations";
export const maxFriendBatch = 16;

export function friendOptions(friends: Friend[], existing: string[] = []) {
  return friends
    .filter(
      (item) =>
        item.available &&
        item.status === "accepted" &&
        !existing.includes(item.username),
    )
    .map(({ id, username }) => ({ value: id, label: username }));
}

export function contactError(error: unknown, copy: Copy) {
  if (error instanceof ApiResponseError) {
    if (error.message === "contact_not_found") {
      return copy(
        "找不到该用户、好友或邀请，或你已无权访问。",
        "This user, friend or invitation is unavailable.",
      );
    }
    if (error.message === "contact_self")
      return copy("不能添加自己。", "You cannot add yourself.");
    if (error.message === "invitation_conflict") {
      return copy(
        "这条申请或邀请已经处理，请刷新。",
        "This request or invitation has already been resolved.",
      );
    }
  }
  return copy(
    "操作未完成，请刷新后重试。",
    "The action did not complete. Refresh and retry.",
  );
}

function statusLabel(status: State, copy: Copy) {
  return {
    pending: copy("待确认", "Pending"),
    accepted: copy("已接受", "Accepted"),
    declined: copy("已拒绝", "Declined"),
    revoked: copy("已撤回", "Revoked"),
  }[status];
}

function useLoad<T>(path: string, refresh: number) {
  const [result, setResult] = useState<{ data?: T; error?: boolean }>({});
  useEffect(() => {
    const ctrl = new AbortController();
    void request<T>(path, { signal: ctrl.signal }).then(
      (data) => {
        if (!ctrl.signal.aborted) setResult({ data });
      },
      () => {
        if (!ctrl.signal.aborted) setResult({ error: true });
      },
    );
    return () => ctrl.abort();
  }, [path, refresh]);
  return result;
}

function useWrite() {
  const ctrl = useRef<AbortController | null>(null);
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    const controller = new AbortController();
    ctrl.current = controller;
    return () => controller.abort();
  }, []);
  const run = async <T,>(
    path: string,
    data: object | null,
    done: (result: T) => void,
  ) => {
    const signal = ctrl.current?.signal;
    if (!signal || signal.aborted || running.current) return;
    running.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const result = await request<T>(path, {
        method: data ? "POST" : "DELETE",
        body: data ? JSON.stringify(data) : undefined,
        signal,
      });
      if (!signal.aborted) done(result);
    } catch (failure) {
      if (!signal.aborted) setError(failure);
    } finally {
      running.current = false;
      if (!signal.aborted) setBusy(false);
    }
  };
  return { run, busy, error };
}

export function PeopleDialog({
  copy,
  onClose,
  onChanged,
  onJoined,
}: {
  copy: Copy;
  onClose: () => void;
  onChanged: () => void;
  onJoined: (id: string) => void;
}) {
  const [name, setName] = useState("");
  const [version, setVersion] = useState(0);
  const friends = useLoad<Friend[]>(friendsPath, version);
  const inbox = useLoad<Incoming[]>(inboxPath, version);
  const { run, busy, error } = useWrite();
  const refresh = () => setVersion((value) => value + 1);
  const changed = () => {
    refresh();
    onChanged();
  };

  return (
    <Modal
      open
      title={copy("好友与邀请", "Friends and invitations")}
      onCancel={() => {
        if (!busy) onClose();
      }}
      footer={null}
      keyboard={!busy}
      maskClosable={!busy}
      closable={!busy}
    >
      <Button size="small" onClick={refresh} disabled={busy}>
        {copy("刷新", "Refresh")}
      </Button>
      {(friends.error || inbox.error || Boolean(error)) && (
        <Alert type="error" showIcon message={contactError(error, copy)} />
      )}
      <Tabs
        items={[
          {
            key: "friends",
            label: copy("好友", "Friends"),
            children: (
              <Space direction="vertical" style={{ width: "100%" }}>
                <Form
                  layout="vertical"
                  onFinish={() => {
                    if (name.trim())
                      void run<Friend>(
                        friendsPath,
                        { username: name.trim() },
                        () => {
                          setName("");
                          changed();
                        },
                      );
                  }}
                >
                  <Form.Item
                    label={copy(
                      "好友的完整 Octop 用户名",
                      "Friend’s exact Octop username",
                    )}
                    htmlFor="workbench-friend-name"
                  >
                    <Input
                      id="workbench-friend-name"
                      maxLength={64}
                      value={name}
                      disabled={busy}
                      onChange={(event) => setName(event.target.value)}
                    />
                  </Form.Item>
                  <Button
                    type="primary"
                    htmlType="submit"
                    disabled={!name.trim() || busy}
                  >
                    {copy("发送好友申请", "Send friend request")}
                  </Button>
                </Form>
                {friends.data ? (
                  <List
                    dataSource={friends.data}
                    locale={{
                      emptyText: copy(
                        "还没有好友或申请。",
                        "No friends or requests yet.",
                      ),
                    }}
                    renderItem={(friend) => (
                      <List.Item>
                        <Space wrap>
                          <strong>{friend.username}</strong>
                          <Tag>
                            {friend.status === "accepted"
                              ? copy("已是好友", "Friends")
                              : friend.status === "pending" &&
                                friend.direction === "sent"
                              ? copy("待对方确认", "Awaiting their reply")
                              : statusLabel(friend.status, copy)}
                          </Tag>
                          {friend.direction === "received" &&
                            friend.status === "pending" && (
                              <>
                                <Button
                                  size="small"
                                  disabled={busy}
                                  onClick={() =>
                                    void run<Friend>(
                                      friendsPath +
                                        "/" +
                                        friend.id +
                                        "/respond",
                                      { accept: true },
                                      changed,
                                    )
                                  }
                                >
                                  {copy("接受好友", "Accept friend")}
                                </Button>
                                <Button
                                  size="small"
                                  disabled={busy}
                                  onClick={() =>
                                    void run<Friend>(
                                      friendsPath +
                                        "/" +
                                        friend.id +
                                        "/respond",
                                      { accept: false },
                                      changed,
                                    )
                                  }
                                >
                                  {copy("拒绝好友", "Decline friend")}
                                </Button>
                              </>
                            )}
                        </Space>
                      </List.Item>
                    )}
                  />
                ) : (
                  !friends.error && <Spin size="small" />
                )}
              </Space>
            ),
          },
          {
            key: "invites",
            label: copy("入群邀请", "Group invitations"),
            children: (
              <>
                <Typography.Paragraph type="secondary">
                  {copy(
                    "接受后，你可以查看该项目已有的讨论、任务和文件。",
                    "After accepting, you can view the project’s existing discussions, tasks and files.",
                  )}
                </Typography.Paragraph>
                {inbox.data ? (
                  <List
                    dataSource={inbox.data}
                    locale={{
                      emptyText: copy(
                        "没有待处理的邀请。",
                        "No pending invitations.",
                      ),
                    }}
                    renderItem={(invite) => (
                      <List.Item>
                        <Space wrap>
                          <strong>{invite.project_name}</strong>
                          <span>
                            {copy("邀请人：", "Invited by: ")}
                            {invite.inviter}
                          </span>
                          <Button
                            type="primary"
                            size="small"
                            disabled={busy}
                            onClick={() =>
                              void run<{ project_id: string }>(
                                inboxPath + "/" + invite.id + "/respond",
                                { accept: true },
                                (result) => {
                                  changed();
                                  onJoined(result.project_id);
                                },
                              )
                            }
                          >
                            {copy("接受并入群", "Accept and join")}
                          </Button>
                          <Button
                            size="small"
                            disabled={busy}
                            onClick={() =>
                              void run(
                                inboxPath + "/" + invite.id + "/respond",
                                { accept: false },
                                changed,
                              )
                            }
                          >
                            {copy("拒绝邀请", "Decline invitation")}
                          </Button>
                        </Space>
                      </List.Item>
                    )}
                  />
                ) : (
                  !inbox.error && <Spin size="small" />
                )}
              </>
            ),
          },
        ]}
      />
    </Modal>
  );
}

export function ProjectInvitations({
  copy,
  projectId,
  memberNames,
  peopleVersion,
  onRefreshMembers,
}: {
  copy: Copy;
  projectId: string;
  memberNames: string[];
  peopleVersion: number;
  onRefreshMembers: () => void;
}) {
  const [selection, setSelection] = useState<string[]>([]);
  const [version, setVersion] = useState(0);
  const path =
    base + "/projects/" + encodeURIComponent(projectId) + "/invitations";
  const friends = useLoad<Friend[]>(friendsPath, peopleVersion);
  const invitations = useLoad<Invite[]>(path, version);
  const { run, busy, error } = useWrite();
  const refresh = () => setVersion((value) => value + 1);
  const options = friendOptions(friends.data ?? [], [
    ...memberNames,
    ...(invitations.data ?? []).map((item) => item.username),
  ]);

  return (
    <section aria-label={copy("项目入群邀请", "Project invitations")}>
      <Space wrap>
        <Select
          mode="multiple"
          showSearch
          optionFilterProp="label"
          aria-label={copy("选择要邀请的好友", "Select friends to invite")}
          placeholder={copy("选择好友", "Choose friends")}
          notFoundContent={
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={copy("没有可邀请的好友", "No eligible friends")}
            />
          }
          style={{ minWidth: 190 }}
          disabled={busy || !friends.data || !invitations.data}
          maxCount={maxFriendBatch}
          value={selection}
          onChange={setSelection}
          options={options}
        />
        <Button
          disabled={busy || !selection.length || !invitations.data}
          onClick={() =>
            void run<Invite[]>(path, { friend_ids: selection }, () => {
              setSelection([]);
              refresh();
            })
          }
        >
          {copy("发送入群邀请", "Send group invitation")}
        </Button>
        <Button
          type="text"
          size="small"
          onClick={() => {
            refresh();
            onRefreshMembers();
          }}
          disabled={busy}
        >
          {copy("刷新邀请", "Refresh invitations")}
        </Button>
      </Space>
      {(friends.error || invitations.error || Boolean(error)) && (
        <Alert type="error" showIcon message={contactError(error, copy)} />
      )}
      {invitations.data?.map((item) => (
        <div key={item.id}>
          <Space wrap>
            <span>{item.username}</span>
            <Tag>{statusLabel(item.status, copy)}</Tag>
            {item.status === "pending" && (
              <Button
                type="text"
                size="small"
                disabled={busy}
                onClick={() => void run(path + "/" + item.id, null, refresh)}
              >
                {copy("撤回邀请", "Revoke invitation")}
              </Button>
            )}
          </Space>
        </div>
      ))}
    </section>
  );
}
