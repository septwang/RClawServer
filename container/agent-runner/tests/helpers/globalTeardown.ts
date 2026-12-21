import fs from 'fs';
import path from 'path';
import os from 'os';

const isDocker = fs.existsSync('/workspace/group');

export default async function globalTeardown(): Promise<void> {
  if (!isDocker) {
    const WORKSPACE = path.join(os.tmpdir(), 'agent-test-workspace');
    const IPC_DIR = path.join(os.tmpdir(), 'agent-test-ipc');

    [WORKSPACE, IPC_DIR].forEach((dir) => {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
}