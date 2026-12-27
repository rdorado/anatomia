/**
 * Electron main process for Anatomia.
 * Launches the local Python backend server, exposes hardened IPC handlers
 * for native OBJ/MTL saving, and manages the desktop application window.
 */

const { app, BrowserWindow, dialog, ipcMain, Menu, shell } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');

let mainWindow = null;
let pythonProc = null;
let backendUrl = null;
let isQuitting = false;

function getPythonCommand() {
  if (process.env.ANATOMIA_PYTHON) {
    return process.env.ANATOMIA_PYTHON;
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

function getBackendScriptPath() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'python_backend', 'server.py');
  }
  return path.join(__dirname, '..', 'python_backend', 'server.py');
}

function startPythonBackend() {
  return new Promise((resolve, reject) => {
    const scriptPath = getBackendScriptPath();
    const dataDir = path.join(app.getPath('userData'), 'data');
    const pythonCmd = getPythonCommand();

    const child = spawn(
      pythonCmd,
      ['-u', scriptPath, '--host', '127.0.0.1', '--port', '0', '--data-dir', dataDir],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONUNBUFFERED: '1' },
      }
    );

    pythonProc = child;
    let stdoutBuf = '';
    let settled = false;

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('Timed out waiting for Python backend to start.'));
      }
    }, 15000);

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const line of lines) {
        const match = /^ANATOMIA_SERVER_READY\s+port=(\d+)\s*$/.exec(line.trim());
        if (match && !settled) {
          settled = true;
          clearTimeout(timeout);
          const url = `http://127.0.0.1:${match[1]}`;
          backendUrl = url;
          resolve(url);
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      process.stderr.write(`[python-backend] ${chunk.toString('utf8')}`);
    });

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(new Error(`Failed to launch Python (${pythonCmd}): ${err.message}`));
      }
    });

    child.on('exit', (code, signal) => {
      pythonProc = null;
      backendUrl = null;
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(new Error(`Python backend exited early (code=${code}, signal=${signal}).`));
      } else if (!isQuitting && mainWindow) {
        dialog.showErrorBox(
          'Backend Stopped',
          `The Python sculpting backend stopped unexpectedly (code ${code ?? 'unknown'}). Please restart Anatomia.`
        );
      }
    });
  });
}

function stopPythonBackend() {
  if (!pythonProc) return;
  const proc = pythonProc;
  pythonProc = null;
  try {
    proc.kill('SIGTERM');
  } catch {
    // Process already exited
  }
}

function buildAppMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
        ]
      : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'Open Data Folder',
          click: () => {
            const dataDir = path.join(app.getPath('userData'), 'data');
            shell.openPath(dataDir).catch(() => {});
          },
        },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function registerIpcHandlers() {
  ipcMain.handle('anatomia:get-backend-url', () => backendUrl);

  ipcMain.handle('anatomia:get-app-info', () => ({
    isElectron: true,
    version: app.getVersion(),
    platform: process.platform,
    dataDir: path.join(app.getPath('userData'), 'data'),
  }));

  ipcMain.handle('anatomia:save-export-files', async (_event, payload) => {
    if (!payload || typeof payload !== 'object') {
      return { canceled: true };
    }
    const rawFilename =
      typeof payload.filename === 'string' && payload.filename.trim()
        ? path.basename(payload.filename.trim())
        : 'anatomia-character.obj';
    const objContent = typeof payload.objContent === 'string' ? payload.objContent : '';
    const mtlContent = typeof payload.mtlContent === 'string' ? payload.mtlContent : null;

    if (!objContent) {
      throw new Error('Export content is empty.');
    }

    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Export Wavefront OBJ',
      defaultPath: path.join(app.getPath('documents'), rawFilename),
      filters: [{ name: 'Wavefront OBJ', extensions: ['obj'] }],
    });

    if (result.canceled || !result.filePath) {
      return { canceled: true };
    }

    const targetObjPath = result.filePath.toLowerCase().endsWith('.obj')
      ? result.filePath
      : `${result.filePath}.obj`;

    await fs.writeFile(targetObjPath, objContent, 'utf8');

    let savedMtlPath = null;
    if (mtlContent) {
      savedMtlPath = targetObjPath.replace(/\.obj$/i, '.mtl');
      await fs.writeFile(savedMtlPath, mtlContent, 'utf8');
    }

    return {
      canceled: false,
      objPath: targetObjPath,
      mtlPath: savedMtlPath,
    };
  });

  ipcMain.handle('anatomia:reveal-file', async (_event, filePath) => {
    if (typeof filePath !== 'string' || !filePath.trim()) {
      return false;
    }
    shell.showItemInFolder(path.resolve(filePath));
    return true;
  });
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: '#141518',
    title: 'Anatomia — 3D Face Mesh Generator',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    await mainWindow.loadURL(devServerUrl);
  } else {
    const indexHtml = path.join(__dirname, '..', 'dist', 'index.html');
    await mainWindow.loadFile(indexHtml);
  }
}

app.whenReady().then(async () => {
  buildAppMenu();
  registerIpcHandlers();

  try {
    await startPythonBackend();
    await createWindow();
  } catch (err) {
    dialog.showErrorBox(
      'Anatomia Startup Error',
      err instanceof Error ? err.message : String(err)
    );
    app.quit();
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow().catch(() => {});
    }
  });
});

app.on('before-quit', () => {
  isQuitting = true;
  stopPythonBackend();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
