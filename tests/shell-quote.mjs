import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';

// File names pasted into a terminal must reach the shell as one inert word:
// no raw escape, newline or line-editing bytes, and the exact name after parsing.
const compiled = await build({ entryPoints: ['web/shell-quote.ts'], bundle: true, format: 'esm', platform: 'node', write: false });
const { shellQuote } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
assert.equal(shellQuote('/tmp/plain name'), `'/tmp/plain name'`);
assert.equal(shellQuote(`/tmp/it's`), `'/tmp/it'\\''s'`);
const names = [
    '/tmp/a\x1b[201~\x15touch /tmp/tuxee-pwned\n',
    '/tmp/new\nline', '/tmp/cr\rreturn', '/tmp/tab\there', '/tmp/bell\x07', '/tmp/del\x7f', '/tmp/c1\u0085\u009b31m',
    `/tmp/quote'\x01\\back\\x41`, '/tmp/$(id)`id`\x03', '/tmp/ünï\x1bcode ✓', '/tmp/\\', `/tmp/'\n'`,
];
const shells = ['bash', 'zsh'].filter(shell => spawnSync(shell, ['-c', 'true']).status === 0);
assert.ok(shells.includes('bash'), 'bash is required');
for (const name of names) {
    const quoted = shellQuote(name);
    assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(quoted), `control characters left in ${JSON.stringify(quoted)}`);
    for (const shell of shells) {
        const result = spawnSync(shell, ['-c', `printf %s ${quoted}`], { env: { PATH: process.env.PATH, LC_ALL: 'C.UTF-8' } });
        assert.equal(result.status, 0, result.stderr.toString());
        assert.deepEqual(result.stdout, Buffer.from(name), `${shell} parsed ${JSON.stringify(quoted)} differently`);
    }
}
// POSIX sh without ANSI-C quoting gets a wrong name, never a command.
const literal = spawnSync('sh', ['-c', `printf %s ${shellQuote(names[0])}; test ! -e /tmp/tuxee-pwned`]);
assert.equal(literal.status, 0);
console.log(`Shell quoting: ${names.length} hostile names stay one inert word in ${shells.join(' and ')}.`);
