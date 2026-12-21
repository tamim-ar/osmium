import { contextBridge, ipcRenderer } from 'electron';

export interface OsmiumDesktopApi {
  readonly isDesktop: true;
  selectFolder(): Promise<string | null>;
  discoverRepos(rootDir: string, maxDepth?: number): Promise<Array<{ name: string; path: string; hasGitDir: boolean }>>;
  openExternal(url: string): Promise<boolean>;
  getInfo(): Promise<{ platform: string; arch: string; apiUrl: string; engineUrl: string; version: string }>;
}

const api: OsmiumDesktopApi = {
  isDesktop: true,
  selectFolder: () => ipcRenderer.invoke('osmium:select-folder'),
  discoverRepos: (rootDir: string, maxDepth?: number) => {
    if (typeof rootDir !== 'string' || rootDir.trim().length === 0) {
      return Promise.reject(new Error('rootDir must be a non-empty string.'));
    }
    const depth = typeof maxDepth === 'number' && Number.isInteger(maxDepth) && maxDepth >= 0 && maxDepth <= 5 ? maxDepth : 3;
    return ipcRenderer.invoke('osmium:discover-repos', { rootDir: rootDir.trim(), maxDepth: depth });
  },
  openExternal: (url: string) => {
    if (typeof url !== 'string') return Promise.resolve(false);
    return ipcRenderer.invoke('osmium:open-external', url);
  },
  getInfo: () => ipcRenderer.invoke('osmium:get-info'),
};

contextBridge.exposeInMainWorld('osmiumDesktop', api);
