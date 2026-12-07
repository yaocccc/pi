#!/usr/bin/env python3
"""Linux PTY acceptance, standard library only; all prompts go to a fake process.

python3 pi-goui/script/test-ui.py [--binary PATH] [--real-pi /path/to/pi]
A binary is built under a temporary directory if --binary is omitted.
"""
import argparse
import base64
import codecs
import fcntl
import json
import os
import pathlib
import re
import select
import signal
import struct
import subprocess
import tempfile
import zlib
import termios
import time
import unicodedata

ROOT = pathlib.Path(__file__).resolve().parents[1]


class Screen:
    """Small VT screen sufficient for Bubble Tea cursor/erase/SGR output."""
    def __init__(self, width, height):
        self.resize(width, height)
        self.pending = ''
        self.decoder = codecs.getincrementaldecoder('utf-8')('replace')

    def resize(self, width, height):
        self.w, self.h = width, height
        self.cells = [[' '] * width for _ in range(height)]
        self.x = self.y = 0
        self.wrap = True
        self.wrap_pending = False
        self.scroll_top, self.scroll_bottom = 0, height - 1

    def linefeed(self):
        self.wrap_pending = False
        if self.y == self.scroll_bottom:
            self.cells.pop(self.scroll_top)
            self.cells.insert(self.scroll_bottom, [' '] * self.w)
        else:
            self.y = min(self.h - 1, self.y + 1)

    def feed(self, data):
        s = self.pending + self.decoder.decode(data)
        self.pending = ''
        i = 0
        while i < len(s):
            c = s[i]
            if c == '\x1b':
                if i + 1 >= len(s):
                    break
                if s[i + 1] == '[':
                    match = re.match(r'\x1b\[([0-?]*)([ -/]*)([@-~])', s[i:])
                    if not match:
                        break
                    params, _, final = match.groups()
                    if params == '?7' and final in 'hl':
                        self.wrap = final == 'h'
                        self.wrap_pending = False
                    if final in 'HfABCDGd': self.wrap_pending = False
                    if not params.startswith(('?', '>', '<', '=')):
                        nums = [int(n) if n else 0 for n in params.split(';')]
                        n = nums[0] or 1
                        if final in 'Hf':
                            self.y = min(self.h - 1, n - 1)
                            self.x = min(self.w - 1, (nums[1] or 1) - 1) if len(nums) > 1 else 0
                        elif final == 'A': self.y = max(0, self.y - n)
                        elif final == 'B': self.y = min(self.h - 1, self.y + n)
                        elif final == 'C': self.x = min(self.w - 1, self.x + n)
                        elif final == 'D': self.x = max(0, self.x - n)
                        elif final == 'G': self.x = min(self.w - 1, n - 1)
                        elif final == 'd': self.y = min(self.h - 1, n - 1)
                        elif final == 'r':
                            self.scroll_top = min(self.h - 1, n - 1)
                            self.scroll_bottom = min(self.h - 1, (nums[1] or self.h) - 1) if len(nums)>1 else self.h - 1
                            self.x = self.y = 0
                            self.wrap_pending = False
                        elif final in 'ST':
                            for _ in range(min(n, self.scroll_bottom-self.scroll_top+1)):
                                if final == 'S':
                                    self.cells.pop(self.scroll_top); self.cells.insert(self.scroll_bottom, [' '] * self.w)
                                else:
                                    self.cells.pop(self.scroll_bottom); self.cells.insert(self.scroll_top, [' '] * self.w)
                        elif final == 'J':
                            if nums[0] in (2, 3): self.cells = [[' '] * self.w for _ in range(self.h)]
                            elif nums[0] == 0:
                                self.cells[self.y][self.x:] = [' '] * (self.w - self.x)
                                for row in range(self.y + 1, self.h): self.cells[row] = [' '] * self.w
                        elif final == 'K':
                            a, b = (0, self.w) if nums[0] == 2 else ((0, self.x + 1) if nums[0] == 1 else (self.x, self.w))
                            self.cells[self.y][a:b] = [' '] * (b - a)
                        elif final == 'X': self.cells[self.y][self.x:min(self.w, self.x+n)] = [' '] * min(n, self.w-self.x)
                    i += match.end()
                    continue
                if s[i + 1] == 'M':  # Reverse index (one row up, scroll at top margin)
                    self.wrap_pending = False
                    if self.y == self.scroll_top:
                        self.cells.pop(self.scroll_bottom); self.cells.insert(self.scroll_top, [' '] * self.w)
                    else:
                        self.y = max(0, self.y - 1)
                    i += 2
                    continue
                if s[i + 1] in ']P_':
                    end = re.search(r'\x07|\x1b\\', s[i + 2:])
                    if not end: break
                    i += 2 + end.end()
                    continue
                i += 2
                continue
            if c == '\r': self.x = 0; self.wrap_pending = False
            elif c == '\n': self.linefeed()
            elif c == '\b': self.x = max(0, self.x - 1); self.wrap_pending = False
            elif c == '\t': self.x = min(self.w-1, (self.x//8+1)*8); self.wrap_pending = False
            elif c >= ' ' and not unicodedata.combining(c):
                width = 2 if unicodedata.east_asian_width(c) in 'WF' else 1
                if self.wrap_pending and self.wrap: self.x = 0; self.linefeed()
                self.cells[self.y][self.x] = c
                if width == 2 and self.x + 1 < self.w: self.cells[self.y][self.x + 1] = ''
                end = self.x + width
                self.x = min(self.w-1, end)
                self.wrap_pending = end >= self.w and self.wrap
            i += 1
        self.pending = s[i:]

    @property
    def text(self):
        return '\n'.join(''.join(row) for row in self.cells)


def alive(pid):
    try: os.kill(pid, 0); return True
    except ProcessLookupError: return False


class Harness:
    def __init__(self, binary, root, env=None):
        self.root = root
        self.master, self.slave = os.openpty()
        self.original = termios.tcgetattr(self.slave)
        self.screen = Screen(132, 36)
        self.raw = bytearray()
        self.resize(132, 36)
        self.env = os.environ.copy()
        self.env.update(PI_OFFLINE='1', HOME=str(root / 'home'), PI_CODING_AGENT_DIR=str(root / 'agent'),
                        PI_BIN=str(ROOT / 'tests/fake_rpc.py'), GOUI_TEST_DIR=str(root),
                        TERM='xterm-256color', COLORTERM='truecolor')
        for name in ('ENV', 'BASH_ENV', 'ZDOTDIR'): self.env.pop(name, None)  # Shell tabs read only the fake HOME.
        self.env.update(env or {})
        for name in ('home', 'agent', 'cwd'): (root / name).mkdir()
        (root / 'agent/keybindings.json').write_text('{"app.session.resume":["ctrl+y"]}')
        self.settings = json.dumps({
            'defaultProvider': 'test', 'defaultModel': 'fixture-model', 'defaultThinkingLevel': 'medium',
            'enabledModels': ['test/fixture-model']})
        (root / 'agent/settings.json').write_text(self.settings)
        (root / 'agent/models.json').write_text(json.dumps({'providers': {'test': {'models': [
            {'id': model, 'thinkingLevelMap': {'low': 'low', 'medium': 'medium', 'high': 'high'}}
            for model in ('fixture-model', 'fixture-second')]}}}))
        # Private fake clipboard/viewer: never contact the user's desktop.
        helpers=root/'helpers'; helpers.mkdir()
        def chunk(kind, data):
            return struct.pack('!I',len(data))+kind+data+struct.pack('!I',zlib.crc32(kind+data))
        png=b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('!IIBBBBB',1,1,8,2,0,0,0))+chunk(b'IDAT',zlib.compress(b'\x00\xff\x00\x00'))+chunk(b'IEND',b'')
        (root/'fixture.png').write_bytes(png)
        (helpers/'wl-paste').write_text('#!/usr/bin/env python3\nimport os,pathlib,sys\nsys.stdout.buffer.write((pathlib.Path(os.environ["GOUI_TEST_DIR"])/"fixture.png").read_bytes())\n')
        (helpers/'xdg-open').write_text('#!/usr/bin/env python3\nimport os,pathlib,sys,json,base64\np=pathlib.Path(sys.argv[1])\nwith (pathlib.Path(os.environ["GOUI_TEST_DIR"])/"opened-images.jsonl").open("a") as f: f.write(json.dumps({"path":str(p),"data":base64.b64encode(p.read_bytes()).decode()})+"\\n")\n')
        for helper in helpers.iterdir(): helper.chmod(0o755)
        self.env.update(PATH=str(helpers)+os.pathsep+self.env.get('PATH',''),WAYLAND_DISPLAY='fixture')
        self.p = subprocess.Popen([str(binary), '--share=false', '--no-session', '--cwd', str(root / 'cwd')], env=self.env,
                                  stdin=self.slave, stdout=self.slave, stderr=self.slave, start_new_session=True)

    def resize(self, width, height):
        fcntl.ioctl(self.slave, termios.TIOCSWINSZ, struct.pack('HHHH', height, width, 0, 0))
        self.screen.resize(width, height)
        if hasattr(self, 'p'): os.kill(self.p.pid, signal.SIGWINCH)

    def pump(self, seconds=.12):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            readable, _, _ = select.select([self.master], [], [], max(0, end-time.monotonic()))
            if readable:
                try: data = os.read(self.master, 65536)
                except OSError: break
                if not data: break
                self.raw.extend(data); self.screen.feed(data)
                if b'\x1b[6n' in data: os.write(self.master, b'\x1b[1;1R')
                if b'\x1b[c' in data: os.write(self.master, b'\x1b[?1;2c')
                if b'\x1b[?u' in data: os.write(self.master, b'\x1b[?1u')

    def send(self, data):
        os.write(self.master, data.encode() if isinstance(data, str) else data)
        self.pump()

    def wait(self, predicate, description, timeout=6):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            self.pump()
            if predicate(): return
            if self.p.poll() is not None: break
        raise AssertionError(description + '\nSCREEN:\n' + self.screen.text)

    def visible(self, text): self.wait(lambda: text in self.screen.text, 'Expected visible: ' + text)
    def cell(self, text, last=False):
        indices = range(len(self.screen.cells))
        for y in reversed(indices) if last else indices:
            row = self.screen.cells[y]
            for x in range(len(row)):
                if ''.join(row[x:]).startswith(text): return x, y
        raise AssertionError('visible text not found: ' + text + '\n' + self.screen.text)

    def click(self, text):
        x,y=self.cell(text)
        self.send(f'\x1b[<0;{x+1};{y+1}M\x1b[<0;{x+1};{y+1}m')

    def drag(self, text):
        x,y=self.cell(text)
        width=sum(0 if unicodedata.combining(c) else 2 if unicodedata.east_asian_width(c) in 'WF' else 1 for c in text)
        self.send(f'\x1b[<0;{x+1};{y+1}M\x1b[<32;{x+width};{y+1}M\x1b[<0;{x+width};{y+1}m')

    def wire(self):
        path = self.root / 'wire.jsonl'
        if not path.exists(): return []
        return [json.loads(line) for line in path.read_text().splitlines() if line]
    def pids(self): return [r['pid'] for r in self.wire() if r['kind'] == 'start']
    def commands(self, typ, pid=None):
        return [r for r in self.wire() if r['kind']=='command' and r['command']['type']==typ and (pid is None or r['pid']==pid)]
    def control(self, pid, event):
        with (self.root / f'control-{pid}.jsonl').open('a') as f: f.write(json.dumps(event)+'\n')
        self.pump()
    def slash(self, command): self.send(command + ' '); self.send(b'\r')

    def close(self):
        if self.p.poll() is None:
            self.p.terminate()
            try: self.p.wait(7)
            except subprocess.TimeoutExpired: self.p.kill(); self.p.wait()
        for pid in self.pids():
            if alive(pid):
                try: os.killpg(pid, signal.SIGKILL)
                except ProcessLookupError: pass
        os.close(self.master); os.close(self.slave)


def sidebar_text(h, sidebar_x, y):
    """Sidebar content from its divider on, without the divider or card gutter."""
    return ''.join(h.screen.cells[y])[max(0, sidebar_x-2):].strip(' │▎')


def new_row(h, sidebar_x):
    """The + New session row: it divides history from open instances."""
    h.wait(lambda: any('+ New session' in sidebar_text(h, sidebar_x, y) for y in range(h.screen.h)), 'missing + New session row')
    return next(y for y in range(h.screen.h) if '+ New session' in sidebar_text(h, sidebar_x, y))


def new_row_more(h, sidebar_x):
    """⋯ on the New session row is hidden at rest and while hovering the label;
    only a pointer near the row's right end shows it, and hover alone never
    opens a menu or turns the row into + >_. Returns the row and ⋯'s column."""
    y = new_row(h, sidebar_x)
    # The project selector's trailing ⌄ marks the sidebar content's right edge.
    right = ''.join(h.screen.cells[0]).rindex('⌄')
    row = lambda: sidebar_text(h, sidebar_x, y)
    h.send(f'\x1b[<35;{sidebar_x+3};{h.screen.h}M')  # Park the pointer off the row.
    h.wait(lambda: row().endswith('+ New session'), 'New session row must not show ⋯ at rest')
    h.send(f'\x1b[<35;{sidebar_x+3};{y+1}M'); h.pump(.3)
    assert row().endswith('+ New session') and '>_' not in h.screen.text, f'hovering the label must not show ⋯: {row()!r}'
    h.send(f'\x1b[<35;{right+1};{y+1}M')
    h.wait(lambda: ''.join(h.screen.cells[y])[right] == '⋯', 'pointer near the right end must show ⋯')
    h.pump(.3)
    assert '>_' not in h.screen.text, 'hovering ⋯ must neither open the menu nor show + >_'
    return y, right


def open_new_menu(h, sidebar_x):
    """Click ⋯ and return the menu item's cell; the menu is on another row."""
    y, right = new_row_more(h, sidebar_x)
    h.send(f'\x1b[<0;{right+1};{y+1}M\x1b[<0;{right+1};{y+1}m')
    h.wait(lambda: '+ >_' in h.screen.text, 'clicking ⋯ must open a menu with + >_')
    mx, my = h.cell('+ >_')
    assert my != y and '>_' not in ''.join(h.screen.cells[y]), 'the menu must open on its own rows, not replace the New session row'
    assert abs(my - y) <= 3, f'menu at row {my} is not next to ⋯ on row {y}'
    assert '>_ terminal' not in h.screen.text, 'opening the menu must not start a terminal'
    return mx, my


def terminal_acceptance(h):
    """⋯ → + >_ on the New session row opens a real shell listed with open instances."""
    h.visible('Set up a project'); h.send(b'\x1b'); h.visible('󰉖 cwd')
    sidebar_x, _ = h.cell('󰉖 cwd')
    park = lambda: h.send(f'\x1b[<35;{sidebar_x+3};{h.screen.h}M')
    # Esc and an outside click both dismiss the menu without starting a shell.
    open_new_menu(h, sidebar_x); h.send(b'\x1b')
    h.wait(lambda: '+ >_' not in h.screen.text, 'Esc must close the menu')
    open_new_menu(h, sidebar_x)
    h.send(f'\x1b[<0;{sidebar_x+3};{h.screen.h}M\x1b[<0;{sidebar_x+3};{h.screen.h}m')
    h.wait(lambda: '+ >_' not in h.screen.text, 'an outside click must close the menu')
    h.pump(.3)
    assert '>_ terminal' not in h.screen.text and not h.pids(), 'a dismissed menu started a terminal or Pi'
    mx, my = open_new_menu(h, sidebar_x)
    h.send(f'\x1b[<0;{mx+3};{my+1}M\x1b[<0;{mx+3};{my+1}m'); park()
    h.visible('>_ terminal')
    assert '+ >_' not in h.screen.text, 'the menu must close after choosing its item'
    cwd = str(h.root/'cwd')
    def card():
        header = next(y for y in range(h.screen.h) if '>_ terminal' in sidebar_text(h, sidebar_x, y))
        return header, sidebar_text(h, sidebar_x, header+1)
    h.wait(lambda: card()[1].startswith('sh · '), 'running shell card')
    header, name = card()
    assert header > new_row(h, sidebar_x), 'Terminal must be listed with open instances'
    expected = 'sh · ' + cwd  # SHELL=/bin/sh; the cwd lies outside the fake HOME.
    assert name == expected or name.endswith('…') and expected.startswith(name[:-1]), f'terminal card {name!r}, want {expected!r}'
    pane = lambda: '\n'.join(''.join(row)[:max(0, sidebar_x-4)] for row in h.screen.cells)
    h.wait(lambda: '$' in pane(), 'shell prompt visible')
    h.send('echo PID_$$; pwd\r')
    h.wait(lambda: re.search(r'PID_(\d+)', pane()) and cwd in pane(), 'shell runs in the project directory')
    shell_pid = int(re.search(r'PID_(\d+)', pane()).group(1))
    assert alive(shell_pid)
    # Output produced while a session is current stays in the terminal tab.
    h.send('sleep 1; echo LATE_$((5+5))\r')
    # The New session label still opens a New session.
    y = new_row(h, sidebar_x)
    h.send(f'\x1b[<0;{sidebar_x+3};{y+1}M\x1b[<0;{sidebar_x+3};{y+1}m'); park()
    h.visible('Message pi'); h.send('CHAT_ONLY_DRAFT'); h.pump(1.5)
    assert 'LATE_10' not in h.screen.text and 'PID_' not in pane(), 'terminal output leaked into the session'
    header, _ = card()
    h.send(f'\x1b[<0;{h.screen.w-6};{header+2}M\x1b[<0;{h.screen.w-6};{header+2}m')
    h.wait(lambda: 'LATE_10' in pane() and 'PID_' in pane(), 'terminal screen kept across switches')
    assert 'CHAT_ONLY_DRAFT' not in pane(), 'session draft reached the shell'
    h.send('echo AGAIN_$((1+1))\r'); h.wait(lambda: 'AGAIN_2' in pane(), 'shell accepts input after switching back')
    assert not h.pids() and not list((h.root/'agent').rglob('*.jsonl')), 'Terminal started Pi or wrote a session'
    # The live shell is closed from its card at once, without confirmation.
    header, _ = card(); x = h.screen.w-3
    h.send(f'\x1b[<35;{x+1};{header+1}M'); h.wait(lambda: '关闭' in ''.join(h.screen.cells[header]), 'close action on terminal card')
    h.send(f'\x1b[<0;{x+1};{header+1}M\x1b[<0;{x+1};{header+1}m')
    h.wait(lambda: '>_ terminal' not in h.screen.text, 'terminal card removed')
    assert 'Close this' not in h.screen.text, 'closing a terminal must not ask for confirmation'
    h.wait(lambda: not alive(shell_pid), 'shell survived closing its tab', timeout=4)
    h.visible('CHAT_ONLY_DRAFT')
    assert 'sh · ' not in h.screen.text and not list((h.root/'agent').rglob('*.jsonl')), 'Terminal entered history'
    print('PASS fake PTY: New session row hover ⋯, click menu + >_, Esc/outside dismiss, real shell tab, project cwd, session switching, background output isolation, immediate close')


def acceptance(h):
    h.visible('Set up a project'); h.visible('Enter / Esc: create project'); h.send(b'\x1b')
    h.visible('󰉖 cwd'); h.visible('󰉖')
    assert 'SESSIONS' not in h.screen.text
    assert 'Ready' not in h.screen.text
    assert 'WORKSPACE' not in h.screen.text and '+ Chat' not in h.screen.text, 'The removed toolbar reappeared'
    sidebar_x, project_y = h.cell('󰉖 cwd')
    new_row(h, sidebar_x)
    sidebar = '\n'.join(''.join(row[max(0,sidebar_x-2):]) for row in h.screen.cells)
    assert project_y == 0, 'The project selector must lead the sidebar without padding'
    assert not re.search(r'│\s+(CTX|Mode|Weekly|Codex|Claude)\s', sidebar), 'Context, Mode and plan usage must not be in the sidebar'
    assert not any(label in h.screen.text for label in ('FILES', 'GIT STATUS', 'THEMES', 'PLUGINS')), 'Unexpected sidebar section'
    assert not h.pids(), 'startup must not create a session'
    h.visible('fixture-model(medium)')
    h.send(b'\x1b[Z'); h.visible('high')  # Shift+Tab: local thinking cycle

    # The picker has no key legend; its thinking row identifies it on screen.
    picker = lambda: re.search(r'│ Thinking +\S', h.screen.text)
    def choose_second_model():
        h.send(b'\x0c'); h.wait(picker, 'model picker opens')
        assert 'fixture-second' not in h.screen.text, 'enabledModels scope was ignored'
        h.send(b'\t'); h.visible('fixture-second')  # Full local list, not an RPC request.
        h.click('fixture-second'); h.send(b'\x1b')
        h.visible('fixture-second')  # Selection is displayed in the composer.

    choose_second_model()
    h.send(b'\x10'); h.visible('fixture-model')  # Ctrl+P: cycle within enabledModels
    choose_second_model()
    h.slash('/thinking low'); h.visible('low')
    assert not h.pids() and not list(h.root.rglob('*.jsonl')), 'cold settings wrote a session or started Pi'
    assert (h.root / 'agent/settings.json').read_text() == h.settings, 'cold settings overwrote shared defaults'
    h.send('first-real-message\r')
    h.wait(lambda: len(h.commands('prompt')) == 1, 'first prompt must start a writer and send once')
    first, = h.pids()
    commands = [r['command'] for r in h.wire() if r['kind'] == 'command' and r['pid'] == first]
    prompt, = [c for c in commands if c['type'] == 'prompt']
    assert prompt['message'] == 'first-real-message', prompt
    before_prompt = commands[:commands.index(prompt)]
    for lookup, setting, field, expected in (
            ('get_available_models', 'set_model', 'modelId', 'fixture-second'),
            ('get_available_thinking_levels', 'set_thinking_level', 'level', 'low')):
        settings = [c for c in before_prompt if c['type'] == setting]
        assert [c[field] for c in settings] == [expected], f'{setting} did not apply the latest draft choice before prompt: {settings}'
        assert any(c['type'] == lookup for c in before_prompt[:before_prompt.index(settings[0])]), f'{setting} was not validated'
    h.wait(lambda: any(r['kind'] == 'settings_at_prompt' for r in h.wire()), 'fixture observed first prompt')
    applied, = [r for r in h.wire() if r['kind'] == 'settings_at_prompt']
    assert (applied['pid'], applied['provider'], applied['model'], applied['thinking']) == (first, 'test', 'fixture-second', 'low'), applied
    h.visible('0.1% 200/200K')
    sidebar_x, _ = h.cell('󰉖 cwd')
    h.click('󰉖 cwd'); h.visible('+ Add Project…')
    assert abs(h.cell('+ Add Project…')[0] - sidebar_x) < 10, 'Project picker must stay in sidebar'
    h.click('+ Add Project…'); h.visible('Name')
    assert abs(h.cell('Name')[0] - sidebar_x) < 10, 'Project form must stay in sidebar'
    assert '› Name' not in h.screen.text
    h.visible('Path')
    h.click('+ Add'); h.visible('required')
    h.send('Demo'); h.send(b'\t'); h.visible('Demo')
    assert '› Path' not in h.screen.text
    h.click('Close')
    h.wait(lambda: 'Tab: next · Esc: close' not in h.screen.text, 'Back closes the project form')
    project_file = h.root / 'home/.pi/projects.json'
    assert [p['name'] for p in json.loads(project_file.read_text())] == ['cwd'], 'Close must not save a project'
    h.click('󰉖 cwd'); h.click('+ Add Project…'); h.visible('Name')
    h.send('Demo'); h.click('+ Add'); h.visible('󰉖 Demo'); h.click('󰉖 Demo'); h.visible('+ Add Project…')
    x,y=h.cell('+ Add Project…'); h.send(f'\x1b[<35;{x+1};{y-2}M')
    x,y=h.cell('⋯'); h.send(f'\x1b[<35;{x+1};{y+1}M'); assert '重命名' not in h.screen.text
    h.click('⋯'); h.visible('置顶'); h.visible('重命名'); h.click('删除'); h.visible('删除项目？')
    h.send(b'\x1b[A'); h.send(b'\r'); h.visible('󰉖 cwd')
    assert [p['name'] for p in json.loads(project_file.read_text())] == ['cwd'] and (h.root / 'cwd').is_dir()
    lookups = lambda: tuple(len(h.commands(op, first)) for op in ('get_available_models', 'get_available_thinking_levels'))
    before = lookups()
    x,y=h.cell('fixture-second', last=True); h.send(f'\x1b[<35;{x+1};{y+1}M')
    h.pump(.3)
    assert not picker() and lookups() == before, 'Hover must not open or query the picker'
    h.send(f'\x1b[<0;{x+1};{y+1}M\x1b[<0;{x+1};{y+1}m')
    h.wait(lambda: lookups()[0] > before[0], 'click loads available models')
    h.visible('fixture-model'); h.click('fixture-model')
    h.wait(lambda: len(h.commands('set_model',first))==2, 'model popup selection reaches RPC')
    assert h.commands('set_model',first)[-1]['command']['modelId']=='fixture-model'
    h.send(b'\x1b'); h.visible('Message pi')
    h.wait(lambda: re.search(r'0\.1% 200/200K · (\S+ \S+ · )?fixture-model\(low\)', h.screen.text), 'context usage precedes the branch and model in the footer')
    h.click('fixture-model(low)')
    h.wait(lambda: re.search(r'│ Thinking +low ▾ │', h.screen.text), 'live thinking setting is ready')
    x,y=h.cell('Thinking')
    h.send(f'\x1b[<65;{x+1};{y+1}M')  # wheel down over the row: next level
    h.visible('fixture-model(medium)')
    h.wait(lambda: re.search(r'│ Thinking +medium ▾ │', h.screen.text), 'wheel step applied')
    h.click('Thinking'); h.wait(lambda: re.search(r'│ > medium │', h.screen.text), 'thinking dropdown opens on click')
    h.click('  high '); h.visible('fixture-model(high)')
    assert [c['command']['level'] for c in h.commands('set_thinking_level',first)] == ['low','medium','high']
    h.send(b'\x1b'); h.send('\x1b[<35;1;1M')
    h.send(b'\x1b[1;5H'); h.visible('PRECOMPACTION_USER_MARKER'); h.visible('PRECOMPACTION_ASSISTANT_MARKER')
    h.send(b'\x1b[1;5F'); h.visible('POSTCOMPACTION_MARKER')
    assert 'TOOL_DEEP_LINE' not in h.screen.text, 'Tool output must begin collapsed'
    h.send(b'\x1b[1;5H'); h.visible('2 calls'); h.click('2 calls')
    h.visible('fixture.txt'); assert 'TOOL_DEEP_LINE' not in h.screen.text, 'Group expansion must leave individual results folded'
    h.click('fixture.txt'); h.visible('TOOL_DEEP_LINE'); h.visible('╭─ read')
    h.drag('COPY_ME 中文')
    h.wait(lambda:any(base64.b64decode(value).decode('utf-8')=='COPY_ME 中文' for value in re.findall(rb'\x1b\]52;c;([A-Za-z0-9+/=]+)(?:\x07|\x1b\\)',bytes(h.raw))), 'Unicode mouse selection OSC52 copy')
    h.visible('Latest')
    assert re.search(r'\d+/\d+\s+\[↓ Latest\]',h.screen.text), 'Missing message ordinal before Latest'
    h.click('Latest'); h.visible('POSTCOMPACTION_MARKER')
    assert 'Latest' not in h.screen.text, 'Latest button must hide at bottom'
    h.send(b'\x1b[1;5H'); h.visible('PRECOMPACTION_USER_MARKER')
    assert 'HIDDEN_COMPACTION_BODY' not in h.screen.text, 'Compaction body must not be dumped into transcript'
    h.send(b'\x1b[1;5H'); h.visible('TOOL_DEEP_LINE')
    h.send(b'\x14'); h.pump(); assert 'THINKING_VISIBLE_MARKER' not in h.screen.text
    h.send(b'\x14'); h.visible('THINKING_VISIBLE_MARKER')
    assert not h.commands('cycle_thinking_level'), 'Ctrl+T must toggle, not cycle'
    h.send(b'\x1b[Z'); h.wait(lambda: len(h.commands('cycle_thinking_level'))==1, 'Shift+Tab must cycle thinking')
    h.send(b'\x0c'); h.wait(picker, 'model picker opens'); h.send(b'\x1b')
    h.wait(lambda: not picker(), 'model popup cancellation')
    h.send('line-one'); h.send(b'\x0a'); h.visible('line-one'); h.send('line-two'); h.visible('line-two')
    first_x,first_y=h.cell('line-one'); second_x,second_y=h.cell('line-two')
    assert second_y==first_y+1, 'Ctrl+J must add exactly one visible input row'
    main_edge = sidebar_x - 3  # Project icon is two cells inside the sidebar.
    assert h.screen.cells[first_y][main_edge]=='│' and h.screen.cells[second_y][main_edge]=='│', 'Input must align with main-area right edge'
    h.send(b'\x1b[13;2u'); h.send('line-three'); h.visible('line-one'); h.visible('line-three')
    assert len(h.commands('prompt')) == 1, 'Ctrl+J / Shift+Enter must not submit'
    h.send(b'\r'); h.wait(lambda: len(h.commands('prompt'))==2, 'Enter should submit fake prompt')
    assert h.commands('prompt')[-1]['command']['message']=='line-one\nline-two\nline-three'
    h.send('你照这个图改 '); h.send(b'\x16'); h.visible('[image1]')
    h.send('，然后参考这个图 '); h.send(b'\x16'); h.visible('[image2]'); h.send(b'\r')
    h.wait(lambda: len(h.commands('prompt'))==3, 'inline images not submitted')
    image_prompt=h.commands('prompt')[-1]['command']
    assert image_prompt['message']=='你照这个图改 [image1]，然后参考这个图 [image2]'
    assert len(image_prompt['images'])==2
    h.visible(image_prompt['message']); h.click('[image1]')
    opened=h.root/'opened-images.jsonl'
    h.wait(lambda: opened.exists() and bool(opened.read_text().strip()), 'saved image click did not launch fake viewer')
    previews=[json.loads(line) for line in opened.read_text().splitlines()]
    assert len(previews)==1 and base64.b64decode(previews[0]['data'])==(h.root/'fixture.png').read_bytes()
    h.slash('/new'); h.pump(.2); assert len(h.pids())==1, '/new should only open the composer'
    session_files = set(h.root.rglob('*.jsonl'))
    h.slash('/thinking low'); h.visible('low')
    assert len(h.pids()) == 1 and set(h.root.rglob('*.jsonl')) == session_files, 'second cold tab wrote a session'
    h.send('second-real-message\r'); h.wait(lambda: len(h.pids()) == 2, 'second prompt starts its own writer')
    second = h.pids()[1]; assert second != first
    h.wait(lambda: len(h.commands('prompt', second)) == 1, 'second writer submitted its first prompt')
    assert h.commands('prompt', second)[0]['command']['message'] == 'second-real-message'
    h.visible(f'Fixture-{second}'); h.send('DRAFT_SECOND_MARKER')
    h.send(b'\x19'); h.visible('Sessions'); h.send(b'\r'); h.visible(f'Fixture-{first}')
    h.control(second, {'type':'message_end','message':{'role':'user','content':[{'type':'text','text':'BACKGROUND_REQUEST_MARKER'}],'timestamp':8999}})
    h.control(second, {'type':'agent_start'})
    h.control(second, {'type':'message_end','message':{'role':'assistant','content':[{'type':'text','text':'BACKGROUND_FINISHED_MARKER'}],'timestamp':9000}})
    h.control(second, {'type':'agent_settled'})
    assert alive(first) and alive(second), 'Switching must not terminate background sessions'
    assert 'BACKGROUND_FINISHED_MARKER' not in h.screen.text, 'Background messages leaked into active session'
    h.wait(lambda: any(f'Fixture-{first}' in sidebar_text(h, sidebar_x, y) for y in range(project_y+1, new_row(h, sidebar_x))), 'History must stay above New session')
    assert not any(len(t) >= 10 and set(t) == {'─'} for t in (sidebar_text(h, sidebar_x, y) for y in range(h.screen.h))), 'No divider between history and open instances'
    new_y=new_row(h, sidebar_x)
    def open_session_row(name):
        return next((i for i, cells in enumerate(h.screen.cells) if i > new_y and name in ''.join(cells)[sidebar_x-4:]), None)
    h.wait(lambda: open_session_row(f'Fixture-{second}') is not None, 'Open session must appear below New session')
    y=open_session_row(f'Fixture-{second}')
    h.wait(lambda: 'done' in ''.join(h.screen.cells[y-1])[sidebar_x-4:], 'Completion status must appear directly above the background session title')
    x=h.screen.w-3
    h.send(f'\x1b[<35;{x+1};{y+1}M')
    h.pump(.2)
    assert '关闭' in ''.join(h.screen.cells[y-1]) and '关闭' not in ''.join(h.screen.cells[y]), 'Close action must appear only on the card header'
    h.send(f'\x1b[<0;{x+1};{y+1}M\x1b[<0;{x+1};{y+1}m')
    h.visible('DRAFT_SECOND_MARKER'); h.send(b'\x1b[1;5F'); h.visible('BACKGROUND_FINISHED_MARKER')
    h.control(first, {'type':'extension_ui_request','id':'confirm-first','method':'confirm','title':'CONFIRM_FIRST','message':'Confirm from background'})
    assert 'CONFIRM_FIRST' not in h.screen.text, 'Background dialog stole focus'
    h.send(b'\x1b[1;5A'); h.visible('CONFIRM_FIRST'); h.send(b'\x1b[B'); h.send(b'\r')
    h.wait(lambda: any(r['command'].get('id')=='confirm-first' for r in h.commands('extension_ui_response',first)), 'Confirm response missing')
    responses = h.commands('extension_ui_response',first)
    assert responses[-1]['command'].get('confirmed') is True
    for method, value in [('select','Choice B'),('input','typed input'),('editor','edited text')]:
        request_id = method+'-first'
        e = {'type':'extension_ui_request','id':request_id,'method':method,'title':method.upper()+'_FIRST'}
        if method=='select': e['options']=['Choice A','Choice B']
        h.control(first,e); h.visible(method.upper()+'_FIRST')
        if method=='select': h.send(b'\x1b[B')
        else: h.send(value)
        h.send(b'\r')
        h.wait(lambda: any(r['command'].get('id')==request_id for r in h.commands('extension_ui_response',first)), method+' response missing')
        result = [r for r in h.commands('extension_ui_response',first) if r['command'].get('id')==request_id][-1]
        assert result['command'].get('value')==value, result
    assert not h.commands('extension_ui_response',second), 'Responses sent to wrong session'
    for width in (80,60,132):
        h.resize(width,36); h.pump(.4); h.visible('Message pi')
        assert ' π ' not in h.screen.text, 'Removed top-left session header reappeared'
        if width<96: assert '󰉖 cwd' not in h.screen.text, 'Narrow layout should hide sidebar'
    # The history tooltip can cover the status gutter after rows move.
    h.send(b'\x1b[<35;1;1M')
    h.control(second, {'type':'agent_start'})
    h.visible(f'Fixture-{second}')
    h.send(b'\x04')
    h.visible('DRAFT_SECOND_MARKER')
    assert h.p.poll() is None and alive(second), 'Ctrl+D closed a background session'
    h.send(b'\x04'); h.visible('Close this session?'); h.send(b'\x1b')
    h.visible('DRAFT_SECOND_MARKER')
    h.control(second, {'type':'agent_settled'})
    h.send(b'\x04'); h.visible('Close this session?'); h.send(b'\x1b[B\r'); h.wait(lambda: h.p.poll() is not None,'Ctrl+D did not exit',timeout=9)
    assert h.p.returncode == 0, h.p.returncode
    h.wait(lambda: not any(alive(pid) for pid in h.pids()), 'RPC children survived quit',timeout=4)
    assert b'\x1b[?1049l' in h.raw, 'Alternate screen not restored'
    assert termios.tcgetattr(h.slave)==h.original, 'TTY settings not restored'
    assert all(not pathlib.Path(p['path']).exists() for p in previews), 'preview temporary file leaked'
    assert all(r['home']==str(h.root/'home') for r in h.wire() if r['kind']=='start')
    assert sum(r['command']['message'] == 'first-real-message' for r in h.commands('prompt')) == 1
    print('PASS fake PTY: cold settings and first prompt, native keys, full history, grouped/framed tools, mouse copy, latest button, parallel sessions, scoped dialogs, resize, cleanup')


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--binary',type=pathlib.Path)
    parser.add_argument('--real-pi',type=pathlib.Path)
    parser.add_argument('--real-only',action='store_true',help='Run only the read-only real RPC smoke (requires --real-pi)')
    args=parser.parse_args()
    if args.real_only and not args.real_pi: parser.error('--real-only requires --real-pi')
    with tempfile.TemporaryDirectory(prefix='pi-goui-acceptance-') as tmp:
        root=pathlib.Path(tmp); binary=args.binary.resolve() if args.binary else root/'pi-goui'
        if not args.binary: subprocess.run(['go','build','-o',str(binary),'./cmd/pi-goui'],cwd=ROOT,check=True)
        if not args.real_only:
            sandbox=root/'fake';sandbox.mkdir();h=Harness(binary,sandbox)
            try: acceptance(h)
            except BaseException:
                tail=[dict(pid=r['pid'],kind=r['kind'],type=r.get('command',r.get('event',{})).get('type')) for r in h.wire()[-16:]]
                print('Wire tail:',json.dumps(tail,ensure_ascii=False));raise
            finally: h.close()
            sandbox=root/'terminal';sandbox.mkdir()
            env={'SHELL':'/bin/sh'}
            h=Harness(binary,sandbox,env)
            try: terminal_acceptance(h)
            finally: h.close()
        if args.real_pi:
            real=root/'real';real.mkdir();(real/'agent').mkdir();(real/'home').mkdir()
            env=os.environ.copy();env.update(HOME=str(real/'home'),PI_CODING_AGENT_DIR=str(real/'agent'),PI_BIN=str(ROOT/'tests/real_rpc_guard.py'),GOUI_REAL_PI=str(args.real_pi.resolve()),GOUI_REAL_LOG=str(real/'wire.jsonl'))
            result=subprocess.run([str(binary),'--cwd',str(real),'--check'],env=env,text=True,capture_output=True,timeout=25)
            assert result.returncode==0,(result.stdout,result.stderr)
            assert 'RPC OK' in result.stdout
            wire=[json.loads(line) for line in (real/'wire.jsonl').read_text().splitlines()]
            assert wire and all(r['allowed'] for r in wire)
            assert not list((real/'agent').glob('sessions/**/*.jsonl'))
            print('PASS real RPC whitelist:',result.stdout.strip())

if __name__=='__main__':main()
