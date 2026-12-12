import { request, requestBlobWithHeaders, requestUpload } from "../request";

export type ProjectFileVersion = {
  id: string;
  version: number;
  author_id: string;
  created_at: number;
  size: number;
  digest: string;
  is_text: boolean;
};

export type ProjectFile = {
  id: string;
  name: string;
  versions: ProjectFileVersion[];
};

export type ArtifactCheck = {
  code: string;
  passed: boolean;
  reason?: string;
  missing?: string[];
};

export type ProjectArtifact = {
  id: string;
  run_id: string;
  version_id: string;
  name: string;
  size: number;
  created_at: number;
  author_id: string;
  task_id: string;
  message_id: string;
  thread_id: string;
  attempt: number;
  checks: ArtifactCheck[];
  review_state: "pending" | "accepted" | "rejected";
  reviewer_id: string | null;
  reviewed_at: number | null;
  review_note: string | null;
};

const path = (projectId: string) =>
  "/project-workbench/projects/" + encodeURIComponent(projectId);

export function getProjectFiles(projectId: string, signal?: AbortSignal) {
  return request<ProjectFile[]>(path(projectId) + "/files", { signal });
}

export function getProjectArtifacts(projectId: string, signal?: AbortSignal) {
  return request<ProjectArtifact[]>(path(projectId) + "/artifacts", { signal });
}

export function uploadProjectFile(
  projectId: string,
  file: File,
  fileId: string | undefined,
  signal?: AbortSignal,
) {
  const data = new FormData();
  data.append("file", file);
  const suffix = fileId ? "/" + encodeURIComponent(fileId) + "/versions" : "";
  return requestUpload<ProjectFileVersion & { name: string; file_id: string }>(
    path(projectId) + "/files" + suffix,
    data,
    { signal },
  );
}

export function reviewProjectArtifact(
  projectId: string,
  artifactId: string,
  accept: boolean,
  note: string,
  signal?: AbortSignal,
) {
  return request<ProjectArtifact>(
    path(projectId) +
      "/artifacts/" +
      encodeURIComponent(artifactId) +
      "/review",
    { method: "POST", body: JSON.stringify({ accept, note }), signal },
  );
}

function safeFilename(value: string | undefined) {
  const name = value?.trim();
  return name &&
    name !== "." &&
    name !== ".." &&
    !/[/\\]/.test(name) &&
    !Array.from(name).some((character) => {
      const point = character.charCodeAt(0);
      return point < 32 || point === 127;
    })
    ? name
    : undefined;
}

function attachmentFilename(headers: Headers) {
  const disposition = headers.get("Content-Disposition");
  const value = disposition?.match(/(?:^|;)\s*filename\*=UTF-8''([^;]+)/i)?.[1];
  if (!value) return undefined;
  try {
    return safeFilename(decodeURIComponent(value.trim()));
  } catch {
    return undefined;
  }
}

export function projectVersionFilename(name: string, version: number) {
  const extension = name.lastIndexOf(".");
  return extension > 0
    ? name.slice(0, extension) + "-v" + version + name.slice(extension)
    : name + "-v" + version;
}

/** File bytes never leave the current browser/session for download. */
export async function downloadProjectVersion(
  projectId: string,
  versionId: string,
  fallbackName: string,
  signal?: AbortSignal,
) {
  const { blob, headers } = await requestBlobWithHeaders(
    path(projectId) +
      "/file-versions/" +
      encodeURIComponent(versionId) +
      "/download",
    { signal },
  );
  if (signal?.aborted) return;
  // Force an attachment even when a reverse proxy supplies an inline MIME type.
  const localUrl = URL.createObjectURL(
    new Blob([blob], { type: "application/octet-stream" }),
  );
  const anchor = document.createElement("a");
  anchor.href = localUrl;
  anchor.download =
    attachmentFilename(headers) ?? safeFilename(fallbackName) ?? "download";
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(localUrl), 1000);
  }
}
