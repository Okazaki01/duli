export type Asset = {
  id: string;
  name: string;
  category: string;
  space: string;
  owner_id?: string;
  subject?: string;
  exam_year?: number;
  tags: string[];
  source_type: string;
  source_ref?: string;
  rights: string;
  revision: number;
  favorite: boolean;
  review: string;
  deleted_at?: string | null;
  state: string;
};

export type Version = {
  protected?:boolean;
  id: string;
  seq: number;
  filename: string;
  size_bytes: number;
  mime: string;
  sha256: string;
  state: string;
  source_ref?: string;
  source_type?: string;
};

export type Detail = {
  processing?: {
    version_id: string;
    reason: string;
    state: string;
    at: string;
  }[];
  relations?: { kind: string; target: string }[];
  asset: Asset;
  versions: Version[];
  history: { at: string; action: string }[];
};

export type Job = {
  key: string;
  name: string;
  progress: number;
  retrySafe?:boolean;
  message: string;
  id?: string;
  resumeKey?: string;
  file: File;
  target?: Asset;
  /** Account active when selected; only kept in memory. */
  accountId?: string;
  status: "ready" | "running" | "done" | "failed";
};

export const labels: Record<string, string> = {
  document: "文档",
  presentation: "演示文稿",
  sheet: "表格",
  image: "图片",
  audio: "音频",
  video: "视频",
  knowledge: "知识资产",
  question: "题目资产",
  ai: "AI 生成",
  archive: "压缩包",
};

export const formatSize = (n: number) =>
  n < 1024 * 1024
    ? Math.ceil(n / 1024) + " KB"
    : (n / (1024 * 1024)).toFixed(1) + " MB";
