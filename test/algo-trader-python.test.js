const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { algoPythonCommand } = require('../server/algo-trader/python');

test('Algo API calls use the installed project virtualenv after setup completes', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openstock-algo-python-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const python = path.join(root, '.venv', 'bin', 'python');
    fs.mkdirSync(path.dirname(python), { recursive: true });
    fs.writeFileSync(python, '');

    assert.deepEqual(algoPythonCommand(root, '', 'linux'), { executable: python, prefixArgs: [] });
});

test('Algo API calls honor an explicit interpreter and fall back to Poetry before setup', () => {
    assert.deepEqual(algoPythonCommand('/unused', '/custom/python'), { executable: '/custom/python', prefixArgs: [] });
    assert.deepEqual(algoPythonCommand('/unused', '', 'linux'), { executable: 'poetry', prefixArgs: ['run', 'python'] });
    assert.deepEqual(algoPythonCommand('/unused', 'C:\\Python\\python.exe', 'linux'), { executable: 'poetry', prefixArgs: ['run', 'python'] });
});
