const fs = require('node:fs');
const path = require('node:path');

function algoPythonCommand(root, configured = process.env.ALGO_TRADER_PYTHON, platform = process.platform) {
    const windowsPath = typeof configured === 'string' && (/^[a-z]:[\\/]/i.test(configured) || configured.startsWith('\\\\'));
    if (configured && !(platform !== 'win32' && windowsPath)) return { executable: configured, prefixArgs: [] };
    const windows = platform === 'win32';
    const virtualenvPython = path.join(root, '.venv', windows ? 'Scripts' : 'bin', windows ? 'python.exe' : 'python');
    if (fs.existsSync(virtualenvPython)) return { executable: virtualenvPython, prefixArgs: [] };
    return { executable: 'poetry', prefixArgs: ['run', 'python'] };
}

module.exports = { algoPythonCommand };
