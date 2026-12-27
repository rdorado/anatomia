export interface ElectronSaveExportPayload {
  filename: string;
  objContent: string;
  mtlContent?: string | null;
}

export interface ElectronSaveExportResult {
  canceled: boolean;
  objPath?: string;
  mtlPath?: string | null;
}

export interface ElectronAppInfo {
  isElectron: boolean;
  version: string;
  platform: string;
  dataDir: string;
}

export interface ElectronAPI {
  isElectron: true;
  getBackendUrl: () => Promise<string | null>;
  getAppInfo: () => Promise<ElectronAppInfo>;
  saveExportFiles: (payload: ElectronSaveExportPayload) => Promise<ElectronSaveExportResult>;
  revealFile: (filePath: string) => Promise<boolean>;
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI;
  }
}

export {};
