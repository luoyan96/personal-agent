export type LearningLocalFile = {
  relativePath: string;
  status: "synced" | "excerpt" | "unreadable" | "waiting";
  reason?: string;
  revision?: string;
};

export type LearningLocalSource = {
  id: string;
  name: string;
  status: "waiting" | "scanning" | "ready" | "failed" | "offline" | "limited" | "revoking";
  lastScan?: string;
  message?: string;
  files: (LearningLocalFile & { id: string })[];
};

export type LibraryLearningBridge = {
  list: () => Promise<LearningLocalSource[]>;
  pick: () => Promise<string | null>;
  refresh: (id: string) => Promise<void>;
  revoke: (id: string) => Promise<void>;
  reveal: (sourceId: string, fileId: string, revision?: string) => Promise<void>;
};
