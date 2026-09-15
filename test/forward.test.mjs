import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdbForward, AdbForwardError } from '../dist/index.js';

function recorder(result = { code: 0, stdout: '', stderr: '' }) {
    const calls = [];
    const run = async (command, args) => {
        calls.push([command, ...args]);
        return typeof result === 'function' ? result(args) : result;
    };
    return { calls, run };
}

test('start forwards the port for the serial and stop removes it once', async () => {
    const { calls, run } = recorder();
    const forward = new AdbForward('adb', 9637, 'QV770340J7', run);
    await forward.start();
    await forward.stop();
    await forward.stop();
    assert.deepEqual(calls, [
        ['adb', '-s', 'QV770340J7', 'forward', 'tcp:9637', 'tcp:9637'],
        ['adb', '-s', 'QV770340J7', 'forward', '--remove', 'tcp:9637']
    ]);
});

test('without a serial the -s flag is omitted and stop is a no-op before start', async () => {
    const { calls, run } = recorder();
    const forward = new AdbForward('adb', 9700, undefined, run);
    await forward.stop();
    await forward.start();
    assert.deepEqual(calls, [['adb', 'forward', 'tcp:9700', 'tcp:9700']]);
});

test('adb failures become readable errors with a hint', async () => {
    const several = new AdbForward('adb', 9637, undefined, async () => ({ code: 1, stdout: '', stderr: 'adb: more than one device/emulator' }));
    await assert.rejects(several.start(), error => error instanceof AdbForwardError && /--serial/.test(error.message));
    const none = new AdbForward('adb', 9637, 'X', async () => ({ code: 1, stdout: '', stderr: "adb: device 'X' not found" }));
    await assert.rejects(none.start(), error => /USB debugging/.test(error.message));
    const unauthorized = new AdbForward('adb', 9637, undefined, async () => ({ code: 1, stdout: '', stderr: 'error: device unauthorized.' }));
    await assert.rejects(unauthorized.start(), error => /authorized/.test(error.message));
});

test('a missing adb executable is reported with the path', async () => {
    const missing = new AdbForward('C:/nowhere/adb.exe', 9637, undefined, async () => {
        throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    });
    await assert.rejects(missing.start(), error => error instanceof AdbForwardError && /C:\/nowhere\/adb.exe/.test(error.message) && /not found/.test(error.message));
});

test('stop swallows adb errors after a successful start', async () => {
    let started = false;
    const forward = new AdbForward('adb', 9637, undefined, async args => {
        if (args.includes('--remove')) {
            throw new Error('adb went away');
        }
        started = true;
        return { code: 0, stdout: '', stderr: '' };
    });
    await forward.start();
    assert.equal(started, true);
    await forward.stop();
});
