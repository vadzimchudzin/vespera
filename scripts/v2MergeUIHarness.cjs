'use strict';
const path = require('node:path');


// The portable isolated runner passes Electron and optional Playwright module paths.
async function withDesktop(callback) {
  const executablePath = process.argv[2];

  const cwd = process.env.VESPERA_LAB_SOURCE;
  const profile = process.env.VESPERA_LAB_PROFILE;
  if (!cwd || !profile || !path.isAbsolute(executablePath)) {
    throw new Error('Use the lab run script and pass an absolute Electron binary path.');
  }
  const { _electron } = require(process.argv[3] || 'playwright');
  const app = await _electron.launch({ executablePath, cwd,
    args: ['--no-sandbox', '--disable-gpu', `--user-data-dir=${path.join(profile, 'desktop')}`, cwd],
    timeout: 20000,
  });
  try {
    const page = await app.firstWindow();
    await page.waitForFunction(() => typeof window.vespera?.snapshot === 'function');
    console.log(`Electron ${await app.evaluate(() => process.versions.electron)}`);
    return await callback({ app, page, profile });
  } finally {
    await app.close();
  }
}
module.exports = { withDesktop };
