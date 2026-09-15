import { spawn } from 'node:child_process';

export interface CommandResult {
    code: number | null;
    stdout: string;
    stderr: string;
}

/** Runs an executable with arguments; injected in tests. */
export type CommandRunner = (command: string, args: readonly string[]) => Promise<CommandResult>;

export const spawnRunner: CommandRunner = (command, args) =>
    new Promise((resolve, reject) => {
        const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => {
            stdout += String(chunk);
        });
        child.stderr.on('data', chunk => {
            stderr += String(chunk);
        });
        child.on('error', reject);
        child.on('close', code => resolve({ code, stdout, stderr }));
    });

export class AdbForwardError extends Error {}

/**
 * `adb forward tcp:<port> tcp:<port>` for the lifetime of the bridge. `start` fails with a readable
 * message when adb is missing, no device is connected, or several devices are connected without
 * `--serial`; `stop` removes the forward and never throws.
 */
export class AdbForward {
    private active = false;

    constructor(
        private readonly adb: string,
        private readonly port: number,
        private readonly serial: string | undefined,
        private readonly run: CommandRunner = spawnRunner
    ) {}

    get args(): string[] {
        return this.serial ? ['-s', this.serial] : [];
    }

    get spec(): string {
        return `tcp:${this.port}`;
    }

    async start(): Promise<void> {
        let result: CommandResult;
        try {
            result = await this.run(this.adb, [...this.args, 'forward', this.spec, this.spec]);
        } catch (error) {
            throw new AdbForwardError(
                `Cannot run "${this.adb}": ${describe(error)}. Install Android platform-tools and put adb on the PATH, or pass --adb <path>.`
            );
        }
        if (result.code !== 0) {
            const detail = (result.stderr || result.stdout).trim();
            let hint = 'Check "adb devices".';
            if (/more than one device|multiple devices/i.test(detail)) {
                hint = 'Several devices are connected: pass --serial <serial> from "adb devices".';
            } else if (/no devices|device '.*' not found|device not found|not found/i.test(detail)) {
                hint = 'No matching device: connect the phone over USB with USB debugging on and check "adb devices".';
            } else if (/unauthorized/i.test(detail)) {
                hint = 'The phone has not authorized this computer: accept the USB debugging prompt on the phone.';
            }
            throw new AdbForwardError(`adb forward ${this.spec} failed (exit ${result.code}): ${detail || 'no output'}. ${hint}`);
        }
        this.active = true;
    }

    async stop(): Promise<void> {
        if (!this.active) {
            return;
        }
        this.active = false;
        try {
            await this.run(this.adb, [...this.args, 'forward', '--remove', this.spec]);
        } catch {
            // Best effort: a missing adb at shutdown is not worth failing the exit.
        }
    }
}

function describe(error: unknown): string {
    if (error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'ENOENT') {
        return 'not found';
    }
    return error instanceof Error ? error.message : String(error);
}
