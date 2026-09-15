#!/usr/bin/env node
import { createRequire } from 'node:module';
import { Bridge } from './bridge.js';
import { AdbForward, AdbForwardError } from './forward.js';
import { endpointPort, OptionError, parseOptions, USAGE } from './options.js';

const require = createRequire(import.meta.url);
const { version } = require('../package.json') as { version: string };

function log(line: string): void {
    process.stderr.write(`[autojs6-mcp-bridge] ${line}\n`);
}

async function main(): Promise<number> {
    let command;
    try {
        command = parseOptions(process.argv.slice(2), process.env);
    } catch (error) {
        if (error instanceof OptionError) {
            process.stderr.write(`${error.message}\n`);
            return 2;
        }
        throw error;
    }
    if (command.kind === 'help') {
        process.stdout.write(USAGE);
        return 0;
    }
    if (command.kind === 'version') {
        process.stdout.write(`${version}\n`);
        return 0;
    }
    const { options } = command;
    options.warnings.forEach(log);

    const forward = options.forward ? new AdbForward(options.adb, endpointPort(options.url), options.serial) : undefined;
    if (forward) {
        try {
            await forward.start();
            log(`adb forward ${forward.spec} active${options.serial ? ` for ${options.serial}` : ''}`);
        } catch (error) {
            if (error instanceof AdbForwardError) {
                process.stderr.write(`${error.message}\n`);
                return 3;
            }
            throw error;
        }
    }

    const bridge = new Bridge({
        url: options.url,
        token: options.token,
        protocol: options.protocol,
        log,
        headers: { 'User-Agent': `autojs6-mcp-bridge/${version}` }
    });
    let exiting = false;
    const shutdown = async (): Promise<void> => {
        if (exiting) {
            return;
        }
        exiting = true;
        await bridge.close();
        await forward?.stop();
    };
    process.on('SIGINT', () => {
        void shutdown();
    });
    process.on('SIGTERM', () => {
        void shutdown();
    });
    await bridge.start();
    log(`bridging stdio to ${options.url}`);
    await bridge.done;
    await shutdown();
    return 0;
}

main().then(
    code => {
        process.exitCode = code;
    },
    error => {
        process.stderr.write(`[autojs6-mcp-bridge] ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
        process.exitCode = 1;
    }
);
