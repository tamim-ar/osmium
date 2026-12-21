import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { resolveApiUrl, resolveEngineUrl } from '@nexora/config';
import { discoverLocalRepositories } from './repo-discovery';

const WEB_URL = process.env.OSMIUM_WEB_URL || 'http://127.0.0.1:3000';
const STATIC_INDEX = path.resolve(__dirname, '../../web/out/index.html');

let mainWindow: BrowserWindow | null = null;

function isAllowedExternalUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function registerIpcHandlers(): void {
  ipcMain.handle('osmium:get-info', () => ({
    platform: process.platform,
    arch: process.arch,
    apiUrl: resolveApiUrl(process.env),
    engineUrl: resolveEngineUrl(process.env),
    version: app.getVersion(),
  }));

  ipcMain.handle('osmium:select-folder', async () => {
    const options: Electron.OpenDialogOptions = {
      title: 'Select Repository or Workspace Folder',
      properties: ['openDirectory'],
    };
    const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0] ?? null;
  });

  ipcMain.handle('osmium:discover-repos', (_event, payload: unknown) => {
    if (!payload || typeof payload !== 'object') {
      throw new Error('Invalid discovery request.');
    }
    const { rootDir, maxDepth } = payload as { rootDir?: unknown; maxDepth?: unknown };
    if (typeof rootDir !== 'string' || !rootDir.trim()) {
      throw new Error('rootDir must be a non-empty path.');
    }
    const depth = typeof maxDepth === 'number' && Number.isInteger(maxDepth) && maxDepth >= 0 && maxDepth <= 5 ? maxDepth : 3;
    return discoverLocalRepositories(rootDir, depth);
  });

  ipcMain.handle('osmium:open-external', async (_event, url: unknown) => {
    if (typeof url !== 'string' || !isAllowedExternalUrl(url)) return false;
    await shell.openExternal(url);
    return true;
  });
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    title: 'OSMIUM — Open-source Developer & QA Operations Platform',
    backgroundColor: '#09090b',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  if (process.env.OSMIUM_USE_STATIC === '1' && fs.existsSync(STATIC_INDEX)) {
    void mainWindow.loadFile(STATIC_INDEX);
  } else {
    void mainWindow.loadURL(WEB_URL);
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  registerIpcHandlers();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
