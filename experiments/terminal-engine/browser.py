"""Run the fresh-view recovery probe with a disposable Linux account."""
import asyncio
import errno
import os
from pathlib import Path
import re
import random
import shutil
import subprocess as sp
import tempfile
import time

async def run_probe(work, env):
    delay = int(os.environ.get('RTT_MS', '0')) / 2000
    rate = int(os.environ.get('DOWN_KIB', '0')) * 1024
    assert 0 <= delay <= 1 and rate >= 0
    port = int(env['TUXEE_TEST_URL'].rsplit(':', 1)[1])

    async def bridge(reader, writer):
        # Pipeline propagation delay, rather than blocking each successive read.
        async def relay(src, dst, bandwidth=0):
            queue = asyncio.Queue(64)

            async def receive():
                due = 0
                while True:
                    block = await src.read(4096)
                    due = max(due, time.monotonic() + delay)
                    if bandwidth:
                        due += len(block) / bandwidth
                    await queue.put((due, block))
                    if not block:
                        return

            async with asyncio.TaskGroup() as group:
                group.create_task(receive())
                while True:
                    due, block = await queue.get()
                    await asyncio.sleep(max(0, due - time.monotonic()))
                    if not block:
                        try:
                            dst.write_eof()
                        except OSError as exc:
                            if exc.errno != errno.ENOTCONN:
                                raise
                        return
                    dst.write(block)
                    await dst.drain()

        upstream = None
        try:
            remote, upstream = await asyncio.open_connection('127.0.0.1', port)
            async with asyncio.TaskGroup() as group:
                group.create_task(relay(reader, upstream))
                group.create_task(relay(remote, writer, rate))
        except* ConnectionError:
            pass  # A disposed page can abandon pending socket writes.
        finally:
            writer.close()
            if upstream:
                upstream.close()

    async with await asyncio.start_server(bridge, '127.0.0.1', 0) as proxy:
        if delay or rate:
            env['TUXEE_TEST_URL'] = f'http://127.0.0.1:{proxy.sockets[0].getsockname()[1]}'
        return await asyncio.to_thread(sp.run, ['node', 'transport.mjs'], cwd=work, env=env,
                                       capture_output=True, timeout=420, text=True)


root = Path.cwd()
lab = root / 'test-results/vt-lab/test-results'
version = os.environ['VERSION']
if version not in ('old', 'new') or os.geteuid() != 0:
    raise SystemExit('Requires root and VERSION=old or new')
source = root if version == 'new' else lab.parent
user = 'txvt' + os.urandom(5).hex()
os.umask(0o022)
with tempfile.TemporaryDirectory(prefix='txvt-') as name:
    work = Path(name)
    work.chmod(0o711)
    shutil.copy(lab / version, work / 'tuxee')
    src = (source / 'tests/terminal-transport.mjs').read_text()
    prefix, rest = src.split('    const page = await context.newPage();', 1)
    cleanup = rest.rsplit('} finally {', 1)[1]
    probe = Path(__file__).with_name('browser.mjs.in').read_text()
    (work / 'transport.mjs').write_text(prefix + probe + '} finally {' + cleanup)
    (work / 'web').symlink_to(source / 'web')
    (work / 'node_modules').symlink_to(root / 'node_modules')
    sp.run(['useradd', '-m', '-d', str(work / 'home'), '-s', '/bin/bash', '-c',
            'Tuxee prototype test', user], check=True)
    try:
        if os.environ.get('ENTROPY') == '1':
            rng = random.Random(1234)
            with (work / 'synthetic').open('x') as stream:
                for i in range(5000):
                    row = ''.join(chr(rng.randrange(33, 127)) for _ in range(68))
                    print(f'DATA_{i:05d}{row}', file=stream)
        with tempfile.TemporaryFile(dir=work) as log:
            proc = sp.Popen(['./tuxee', 'serve', '--http', '--bind', '127.0.0.1:0',
                             '--state', str(work / 'state')], cwd=work, stdout=log, stderr=log)
            try:
                for _ in range(150):
                    match = re.search(rb'listening at (http://127\.0\.0\.1:\d+)', os.pread(log.fileno(), 65536, 0))
                    if match:
                        break
                    time.sleep(.1)
                else:
                    raise RuntimeError('startup failed')
                env = dict(os.environ, TUXEE_TEST_URL=match[1].decode(), TUXEE_TEST_USER=user)
                result = asyncio.run(run_probe(work, env))
                samples = [line for line in result.stdout.splitlines() if line.startswith('SAMPLE ')]
                for line in samples:
                    print(version, line)
                if result.returncode or len(samples) != 5:
                    locations = re.findall(r'transport\.mjs:\d+:\d+', result.stderr)
                    raise RuntimeError(f'browser probe failed: {locations[:6]}')
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=20)
                except sp.TimeoutExpired:
                    proc.kill()
                    proc.wait()
    finally:
        sp.run(['pkill', '-KILL', '-u', user])
        sp.run(['userdel', user], check=True)
