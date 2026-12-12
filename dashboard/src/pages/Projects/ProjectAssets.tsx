import {
  Alert,
  Button,
  Card,
  Empty,
  Input,
  Modal,
  Space,
  Spin,
  Tag,
  Typography,
} from "antd";
import { Download, RefreshCw, Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import {
  downloadProjectVersion,
  getProjectArtifacts,
  getProjectFiles,
  projectVersionFilename,
  reviewProjectArtifact,
  uploadProjectFile,
  type ArtifactCheck,
  type ProjectArtifact,
  type ProjectFile,
} from "../../api/modules/projectAssets";
import { ApiResponseError } from "../../api/responseError";
import styles from "./ProjectAssets.module.css";

type Props = {
  projectId: string;
  role: "owner" | "member";
  selectedArtifactId?: string | null;
  onUseArtifact?: (artifact: ProjectArtifact) => void;
};
type Locale = "zh" | "en";
type Local = (zh: string, en: string) => string;
type Data = { files: ProjectFile[]; artifacts: ProjectArtifact[] };
type Review = {
  artifactId: string;
  name: string;
  accept: boolean;
  note: string;
};
type Busy = "upload" | "download" | "review";
const uploadLimit = 2 * 1024 * 1024;

function errorText(error: unknown, local: Local) {
  if (error instanceof ApiResponseError) {
    switch (error.message) {
      case "file_too_large":
        return local(
          "单个版本不能超过 2 MiB。",
          "Each version is limited to 2 MiB.",
        );
      case "empty_file":
        return local("不能上传空文件。", "Empty files cannot be uploaded.");
      case "invalid_filename":
        return local(
          "文件名不符合要求，请重命名后再试。",
          "Rename the invalid file before trying again.",
        );
      case "storage_limit":
        return local(
          "项目资料和成果容量已满。",
          "This project reached its file and artifact limit.",
        );
      case "already_reviewed":
        return local(
          "此成果已经验收或退回，不能更改结论。",
          "This artifact has already been reviewed; its decision cannot be changed.",
        );
      case "checks_failed":
        return local(
          "成果未通过检查，不能验收。",
          "This artifact failed its checks and cannot be approved.",
        );
    }
    if (error.status === 401 || error.status === 403 || error.status === 404) {
      return local(
        "资料或成果不存在，或你没有权限。",
        "The file or artifact is unavailable, or you don't have access.",
      );
    }
    if (error.status === 409) {
      return local(
        "结果已变更，请刷新后重试。",
        "The result changed. Refresh and try again.",
      );
    }
  }
  return local(
    "暂时无法完成操作，请重试。",
    "The operation could not be completed. Try again.",
  );
}

function dateTime(unixSeconds: number, locale: Locale) {
  return new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(unixSeconds * 1000));
}

function bytes(size: number) {
  return size < 1024 ? size + " B" : (size / 1024).toFixed(1) + " KiB";
}

function checkText(check: ArtifactCheck, local: Local) {
  if (check.reason === "invalid_csv")
    return local(
      "CSV 表头无效，或各行列数不一致。",
      "Invalid CSV header or inconsistent row width.",
    );
  if (check.missing?.length)
    return (
      local("缺少 CSV 表头：", "Missing CSV headers: ") +
      check.missing.join(", ")
    );
  if (check.code === "file_exists")
    return local("文件存在", "Output file exists");
  if (check.code === "csv_headers") return local("CSV 表头", "CSV headers");
  return local("成果格式检查", "Output validation");
}

function reviewStatus(state: ProjectArtifact["review_state"], local: Local) {
  switch (state) {
    case "accepted":
      return <Tag color="success">{local("已验收", "Approved")}</Tag>;
    case "rejected":
      return <Tag color="error">{local("已退回", "Returned")}</Tag>;
    case "pending":
      return <Tag color="processing">{local("待验收", "Awaiting review")}</Tag>;
  }
}

function FilePicker({
  label,
  disabled,
  onFile,
}: {
  label: string;
  disabled: boolean;
  onFile: (file: File) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        aria-label={label}
        className={styles.fileInput}
        disabled={disabled}
        tabIndex={-1}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) onFile(file);
        }}
      />
      <Button
        icon={<Upload size={15} />}
        disabled={disabled}
        onClick={() => input.current?.click()}
      >
        {label}
      </Button>
    </>
  );
}

function AssetsPanel({
  projectId,
  role,
  selectedArtifactId,
  onUseArtifact,
}: Props) {
  const { i18n } = useTranslation();
  const locale = i18n.language?.toLowerCase().startsWith("zh") ? "zh" : "en";
  const local: Local = (zh, en) => (locale === "zh" ? zh : en);
  const [version, setVersion] = useState(0);
  const [data, setData] = useState<Data>();
  const [readError, setReadError] = useState<unknown>();
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [review, setReview] = useState<Review>();
  const [busy, setBusy] = useState<Busy>();
  const writes = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  const artifactNodes = useRef(new Map<string, HTMLElement>());
  const focused = useRef<string | null>(null);
  const refresh = () => setVersion((value) => value + 1);

  useEffect(() => {
    const controller = new AbortController();
    writes.current = controller;
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    Promise.all([
      getProjectFiles(projectId, ctrl.signal),
      getProjectArtifacts(projectId, ctrl.signal),
    ])
      .then(([files, artifacts]) => {
        if (!ctrl.signal.aborted) {
          setData({ files, artifacts });
          setReadError(undefined);
        }
      })
      .catch((error: unknown) => {
        if (!ctrl.signal.aborted) {
          // Never retain project material when its permission check failed.
          setData(undefined);
          setReadError(error);
        }
      });
    return () => ctrl.abort();
  }, [projectId, version]);

  useEffect(() => {
    if (!selectedArtifactId) {
      focused.current = null;
      return;
    }
    if (!data?.artifacts.some(({ id }) => id === selectedArtifactId)) return;
    if (focused.current === selectedArtifactId) return;
    const node = artifactNodes.current.get(selectedArtifactId);
    if (node) {
      focused.current = selectedArtifactId;
      node.scrollIntoView?.({ block: "nearest" });
      node.focus({ preventScroll: true });
    }
  }, [data, selectedArtifactId]);

  async function perform(
    kind: Busy,
    operation: (signal: AbortSignal) => Promise<void>,
  ) {
    const signal = writes.current?.signal;
    if (!signal || signal.aborted || inFlight.current) return;
    inFlight.current = true;
    setBusy(kind);
    setActionError("");
    setNotice("");
    try {
      await operation(signal);
    } catch (error) {
      if (!signal.aborted) {
        setActionError(errorText(error, local));
        if (
          error instanceof ApiResponseError &&
          [401, 403, 404, 409].includes(error.status)
        ) {
          if ([401, 403, 404].includes(error.status)) {
            setData(undefined);
            setReview(undefined);
          }
          refresh();
        }
      }
    } finally {
      inFlight.current = false;
      if (!signal.aborted) setBusy(undefined);
    }
  }

  function upload(file: File, fileId?: string) {
    if (inFlight.current) return;
    if (file.size > uploadLimit || file.size === 0) {
      setNotice("");
      setActionError(
        file.size === 0
          ? local("不能上传空文件。", "Empty files cannot be uploaded.")
          : local(
              "单个版本不能超过 2 MiB。",
              "Each version is limited to 2 MiB.",
            ),
      );
      return;
    }
    void perform("upload", async (signal) => {
      await uploadProjectFile(projectId, file, fileId, signal);
      if (signal.aborted) return;
      setNotice(local("资料版本已保存。", "File version saved."));
      refresh();
    });
  }

  function download(versionId: string, name: string) {
    void perform("download", (signal) =>
      downloadProjectVersion(projectId, versionId, name, signal),
    );
  }

  function saveReview() {
    if (!review || !reviewAllowed) return;
    void perform("review", async (signal) => {
      const saved = await reviewProjectArtifact(
        projectId,
        review.artifactId,
        review.accept,
        review.note.trim(),
        signal,
      );
      if (signal.aborted) return;
      setReview(undefined);
      setData(
        (old) =>
          old && {
            ...old,
            artifacts: old.artifacts.map((artifact) =>
              artifact.id === saved.id ? saved : artifact,
            ),
          },
      );
      setNotice(
        review.accept
          ? local("成果已验收。", "Artifact approved.")
          : local("成果已退回。", "Artifact returned."),
      );
      refresh();
    });
  }

  const openReview = (artifact: ProjectArtifact, accept: boolean) => {
    setActionError("");
    setReview({
      artifactId: artifact.id,
      name: artifact.name,
      accept,
      note: "",
    });
  };
  const currentReview = data?.artifacts.find(
    (artifact) => artifact.id === review?.artifactId,
  );
  const reviewAllowed =
    role === "owner" &&
    currentReview?.review_state === "pending" &&
    (!review?.accept || currentReview.checks.every((check) => check.passed));

  return (
    <div className={styles.panel}>
      <div className={styles.toolbar}>
        <Button
          icon={<RefreshCw size={15} />}
          disabled={Boolean(busy)}
          onClick={refresh}
        >
          {local("刷新资料和成果", "Refresh files and artifacts")}
        </Button>
      </div>
      {Boolean(readError) && (
        <Alert type="error" showIcon message={errorText(readError, local)} />
      )}
      {!review && actionError && (
        <Alert type="error" showIcon message={actionError} />
      )}
      {notice && <Alert type="success" showIcon message={notice} />}
      {!data && !readError && <Spin />}
      {data && (
        <>
          <section
            aria-label={local("项目资料", "Project files")}
            className={styles.section}
          >
            <div className={styles.heading}>
              <Typography.Title level={4}>
                {local("项目资料", "Project files")}
              </Typography.Title>
              <FilePicker
                label={local("上传项目文件", "Upload project file")}
                disabled={Boolean(busy)}
                onFile={(file) => upload(file)}
              />
            </div>
            <Typography.Text type="secondary">
              {local(
                "每个版本最多 2 MiB。上传新版本不会覆盖旧版本，已派发的任务仍引用原版本。",
                "Maximum 2 MiB per version. New versions do not overwrite older versions or change prior task references.",
              )}
            </Typography.Text>
            {data.files.length === 0 && (
              <Empty
                description={local("还没有项目文件", "No project files yet")}
              />
            )}
            {data.files.map((file) => (
              <Card key={file.id} size="small" className={styles.assetCard}>
                <div className={styles.heading}>
                  <Typography.Text strong className={styles.break}>
                    {file.name}
                  </Typography.Text>
                  <FilePicker
                    label={
                      local("上传新版本：", "Upload new version: ") + file.name
                    }
                    disabled={Boolean(busy)}
                    onFile={(value) => upload(value, file.id)}
                  />
                </div>
                <ul className={styles.versions}>
                  {file.versions.map((revision) => (
                    <li key={revision.id} className={styles.version}>
                      <Space size={[8, 6]} wrap>
                        <Tag>v{revision.version}</Tag>
                        <Typography.Text type="secondary">
                          {bytes(revision.size)} ·{" "}
                          {dateTime(revision.created_at, locale)}
                        </Typography.Text>
                        <Typography.Text type="secondary">
                          {revision.is_text
                            ? local("可用于派单", "Available for assignment")
                            : local("仅下载", "Download only")}
                        </Typography.Text>
                      </Space>
                      <Button
                        icon={<Download size={15} />}
                        size="small"
                        disabled={Boolean(busy)}
                        aria-label={
                          local("下载 ", "Download ") +
                          file.name +
                          " · v" +
                          revision.version
                        }
                        onClick={() =>
                          download(
                            revision.id,
                            projectVersionFilename(file.name, revision.version),
                          )
                        }
                      >
                        {local("下载 v", "Download v") + revision.version}
                      </Button>
                    </li>
                  ))}
                </ul>
              </Card>
            ))}
          </section>
          <section
            aria-label={local("项目成果", "Project artifacts")}
            className={styles.section}
          >
            <Typography.Title level={4}>
              {local("项目成果", "Project artifacts")}
            </Typography.Title>
            {selectedArtifactId &&
              !data.artifacts.some(({ id }) => id === selectedArtifactId) && (
                <Alert
                  type="warning"
                  showIcon
                  message={local(
                    "在当前项目中找不到该成果。",
                    "This artifact is unavailable in the current project.",
                  )}
                />
              )}
            {data.artifacts.length === 0 && (
              <Empty
                description={local(
                  "还没有归档成果",
                  "No archived artifacts yet",
                )}
              />
            )}
            {data.artifacts.map((artifact) => {
              const selected = artifact.id === selectedArtifactId;
              const taskParams = new URLSearchParams({
                project: projectId,
                view: "tasks",
                task: artifact.task_id,
              });
              const threadParams = new URLSearchParams({
                project: projectId,
                thread: artifact.thread_id,
              });
              return (
                <article
                  key={artifact.id}
                  tabIndex={-1}
                  aria-label={local("成果：", "Artifact: ") + artifact.name}
                  ref={(node) => {
                    if (node) artifactNodes.current.set(artifact.id, node);
                    else artifactNodes.current.delete(artifact.id);
                  }}
                  className={selected ? styles.selected : undefined}
                >
                  <Card size="small" className={styles.assetCard}>
                    <div className={styles.heading}>
                      <Space size={[8, 6]} wrap>
                        <Typography.Text strong className={styles.break}>
                          {artifact.name}
                        </Typography.Text>
                        {reviewStatus(artifact.review_state, local)}
                      </Space>
                      <Button
                        icon={<Download size={15} />}
                        size="small"
                        disabled={Boolean(busy)}
                        onClick={() =>
                          download(artifact.version_id, artifact.name)
                        }
                      >
                        {local("下载成果", "Download artifact")}
                      </Button>
                    </div>
                    <Space size={[12, 6]} wrap>
                      <Typography.Text type="secondary">
                        {bytes(artifact.size)} ·{" "}
                        {dateTime(artifact.created_at, locale)}
                      </Typography.Text>
                      <Link to={"/projects?" + taskParams.toString()}>
                        {local(
                          "查看任务 · 第 " + artifact.attempt + " 次执行",
                          "View task · Run " + artifact.attempt,
                        )}
                      </Link>
                      <Link to={"/projects?" + threadParams.toString()}>
                        {local("原讨论串", "Original discussion")}
                      </Link>
                      {onUseArtifact &&
                        artifact.review_state === "accepted" && (
                          <Button
                            type="link"
                            size="small"
                            onClick={() => onUseArtifact(artifact)}
                          >
                            {local("用于后续派单", "Use in a follow-up task")}
                          </Button>
                        )}
                    </Space>
                    {artifact.checks.length > 0 && (
                      <ul className={styles.checks}>
                        {artifact.checks.map((check, index) => (
                          <li key={check.code + index}>
                            <Tag color={check.passed ? "success" : "error"}>
                              {check.passed
                                ? local("通过", "Passed")
                                : local("未通过", "Failed")}
                            </Tag>
                            <Typography.Text>
                              {checkText(check, local)}
                            </Typography.Text>
                          </li>
                        ))}
                      </ul>
                    )}
                    {artifact.review_note && (
                      <Typography.Paragraph className={styles.note}>
                        {local("验收备注：", "Review note: ")}
                        {artifact.review_note}
                      </Typography.Paragraph>
                    )}
                    {artifact.reviewed_at != null && (
                      <Typography.Text type="secondary">
                        {local("验收时间：", "Reviewed: ")}
                        {dateTime(artifact.reviewed_at, locale)}
                      </Typography.Text>
                    )}
                    {role === "owner" &&
                      artifact.review_state === "pending" && (
                        <Space size={[8, 8]} wrap>
                          <Button
                            type="primary"
                            disabled={
                              Boolean(busy) ||
                              !artifact.checks.every((check) => check.passed)
                            }
                            onClick={() => openReview(artifact, true)}
                          >
                            {local("通过验收", "Approve artifact")}
                          </Button>
                          <Button
                            danger
                            disabled={Boolean(busy)}
                            onClick={() => openReview(artifact, false)}
                          >
                            {local("退回成果", "Return artifact")}
                          </Button>
                        </Space>
                      )}
                  </Card>
                </article>
              );
            })}
          </section>
        </>
      )}
      <Modal
        open={Boolean(review) && role === "owner"}
        title={
          review?.accept
            ? local("通过验收", "Approve artifact")
            : local("退回成果", "Return artifact")
        }
        onCancel={() => {
          if (!inFlight.current) setReview(undefined);
        }}
        onOk={saveReview}
        okText={local("保存验收", "Save review")}
        cancelText={local("取消", "Cancel")}
        confirmLoading={busy === "review"}
        okButtonProps={{ disabled: !reviewAllowed }}
        closable={busy !== "review"}
        maskClosable={busy !== "review"}
        keyboard={busy !== "review"}
      >
        <Typography.Paragraph className={styles.break}>
          {review?.name}
        </Typography.Paragraph>
        <label htmlFor="project-asset-review-note">
          {local("验收备注（可选）", "Review note (optional)")}
        </label>
        <Input.TextArea
          id="project-asset-review-note"
          aria-label={local("验收备注", "Review note")}
          rows={3}
          maxLength={600}
          value={review?.note ?? ""}
          disabled={busy === "review"}
          onChange={(event) => {
            const note = event.target.value;
            setReview((old) => old && { ...old, note });
          }}
        />
        {actionError && (
          <Alert
            type="error"
            showIcon
            message={actionError}
            className={styles.modalError}
          />
        )}
      </Modal>
    </div>
  );
}

/** Changing projects drops all file state, dialogs, and pending requests. */
export default function ProjectAssets(props: Props) {
  return <AssetsPanel key={props.projectId} {...props} />;
}
