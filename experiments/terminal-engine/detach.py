"""Generate a disposable, timing-only candidate overlay for upgrade.sh."""
import json
from pathlib import Path
import sys

out = Path(sys.argv[1]).resolve()
replace = {}


def instrument(path, start, phases):
    source = Path(path).resolve()
    prefix, suffix = source.read_text().split(start, 1)
    code = prefix + start + '\nphaseStart := time.Now()\n'
    for name, end in phases:
        part, suffix = suffix.split(end, 1)
        code += part + end + '\n'
        code += f'println("phase {name}", time.Since(phaseStart).Microseconds())\nphaseStart = time.Now()\n'
    dest = out / source.name
    dest.write_text(code + suffix)
    replace[str(source)] = str(dest)


instrument('cmd/tuxee/main.go', '\n\tstopUpdates()\n\t<-updatesDone', [
    ('close', 'app.Close()'), ('http', '\n\t}'), ('manager', 'terminals.Detach()')])
instrument('internal/terminal/retained.go', 'func (m *Manager) detachSession(s *Session) {', [
    ('lock', 's.mu.Lock()'), ('retain', 's.detached = true'), ('archive', 's.checkpointLocked()'),
    ('display', 's.Display.Detach()'), ('client', 's.keeper.Close()'), ('reader', '<-s.readDone'),
    ('job', '<-s.exited'), ('engine', 's.engine.Close()')])
instrument('internal/terminal/archive.go', 'func (s *Session) checkpointLocked() {', [
    ('capture', 'record, data, err := s.captureArchiveLocked()'), ('worker', 's.archiveSaved = true\n\t}')])
(out / 'overlay.json').write_text(json.dumps({'Replace': replace}))
