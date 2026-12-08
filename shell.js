/* Linux practice shell: everything runs in memory inside the visitor's browser. */
(function (root) {
  'use strict';

  function createShell(ME = 'student') {
    let now = () => new Date();
    const dir = (owner = ME, mode = 0o755) => ({ type: 'dir', mode, owner, group: owner, mtime: now(), children: Object.create(null) });
    const file = (data = '', owner = ME, mode = 0o664) => ({ type: 'file', mode, owner, group: owner, mtime: now(), data });

    const fs = dir('root');
    const add = (parent, name, node) => (parent.children[name] = node);
    const home = add(fs, 'home', dir('root'));
    const me = add(home, ME, dir(ME, 0o750));
    const docs = add(me, 'Documents', dir());
    add(me, 'Downloads', dir());
    add(docs, 'main.txt', file('Hello from main.txt\nLinux is fun.\n'));
    add(docs, 'kiosk.png', file('\x89PNG (pretend this is a picture)\n'));
    add(me, '.bashrc', file('# hidden file: only "ls -a" shows it\n'));
    add(me, 'notes.txt', file('apple\nbanana\ncherry\n'));
    const etc = add(fs, 'etc', dir('root'));
    add(etc, 'os-release', file('PRETTY_NAME="Pratuai Linux 1.0 (practice)"\nNAME="Pratuai"\nID=pratuai\nID_LIKE=ubuntu\nVERSION_ID="1.0"\n', 'root', 0o644));
    add(etc, 'hostname', file('pratuai\n', 'root', 0o644));
    add(fs, 'tmp', dir('root', 0o777));
    add(fs, 'root', dir('root', 0o700));

    const users = Object.assign(Object.create(null), {
      root: { uid: 0, home: '/root', password: true },
      [ME]: { uid: 1000, home: '/home/' + ME, password: true },
    });
    let user = ME;
    let cwd = '/home/' + ME;
    let oldCwd = cwd;
    let stack = []; // users to return to on "exit"
    let sudoActive = false;
    const history = [];
    const services = Object.assign(Object.create(null), { ssh: 'active', nginx: 'inactive', cron: 'active' });
    let procs = [
      [1, 'root', 0.0, 0.3, '/sbin/init'],
      [412, 'root', 0.0, 0.2, '/usr/sbin/cron -f'],
      [530, 'root', 0.1, 0.4, 'sshd: /usr/sbin/sshd -D'],
      [1201, ME, 0.0, 0.2, '-bash'],
      [1450, ME, 12.4, 8.1, 'firefox'],
      [1502, ME, 3.2, 4.0, 'code'],
      [1666, ME, 45.0, 1.1, 'python3 loop.py'],
    ];

    let tty = false;
    let delay = 0; // set by slow commands so the screen prints line by line
    // colour markers: 1 blue, 3 green, 4 red, 5 gold
    const paint2 = (code, text) => (tty ? String.fromCharCode(code) + text + '\x02' : text);
    const paint = (name, node) => (tty && node.type === 'dir' ? `\x01${name}\x02` : tty && node.mode & 0o111 ? `\x03${name}\x02` : name);
    const actor = () => (sudoActive ? 'root' : user);
    const isRoot = () => actor() === 'root';
    class Fail extends Error {}
    const fail = (m) => { throw new Fail(m); };

    /* ---------- paths and permissions ---------- */
    function abs(p) {
      const h = users[user].home;
      if (p === '~' || p.startsWith('~/')) p = h + p.slice(1);
      const parts = (p.startsWith('/') ? p : cwd + '/' + p).split('/');
      const out = [];
      for (const s of parts) {
        if (!s || s === '.') continue;
        if (s === '..') out.pop(); else out.push(s);
      }
      return '/' + out.join('/');
    }
    // bit: 4 read, 2 write, 1 execute
    function can(node, bit) {
      if (isRoot()) return true;
      const shift = node.owner === actor() ? 6 : node.group === actor() ? 3 : 0;
      return ((node.mode >> shift) & bit) === bit;
    }
    function lookup(path, cmd) {
      let node = fs;
      for (const part of abs(path).split('/').filter(Boolean)) {
        if (node.type !== 'dir') return null;
        if (!can(node, 1)) fail(`${cmd}: ${path}: Permission denied`);
        node = node.children[part];
        if (!node) return null;
      }
      return node;
    }
    const missing = (p, cmd) => (cmd === 'ls' ? `ls: cannot access '${p}'` : cmd === 'cd' ? `bash: cd: ${p}` : `${cmd}: ${p}`) + ': No such file or directory';
    const need = (p, cmd) => lookup(p, cmd) || fail(missing(p, cmd));
    function parentOf(path, cmd) {
      const a = abs(path);
      if (a === '/') fail(`${cmd}: cannot operate on '/'`);
      const i = a.lastIndexOf('/');
      const p = lookup(a.slice(0, i) || '/', cmd);
      if (!p || p.type !== 'dir') fail(`${cmd}: ${path}: No such file or directory`);
      return [p, a.slice(i + 1)];
    }
    function writable(parent, path, cmd) {
      if (!can(parent, 2)) fail(`${cmd}: ${path}: Permission denied`);
    }
    function readFile(path, cmd) {
      const n = need(path, cmd);
      if (n.type === 'dir') fail(`${cmd}: ${path}: Is a directory`);
      if (!can(n, 4)) fail(`${cmd}: ${path}: Permission denied`);
      return n.data;
    }
    function writeFile(path, data, append, cmd = 'bash') {
      const [p, name] = parentOf(path, cmd);
      let n = p.children[name];
      if (n) {
        if (n.type === 'dir') fail(`${cmd}: ${path}: Is a directory`);
        if (!can(n, 2)) fail(`${cmd}: ${path}: Permission denied`);
        n.data = append ? n.data + data : data;
        n.mtime = now();
      } else {
        writable(p, path, cmd);
        p.children[name] = file(data, actor());
      }
    }
    function clone(n, owner) {
      const c = { ...n, owner, group: owner, mtime: now() };
      if (n.type === 'dir') {
        c.children = Object.create(null);
        for (const k in n.children) c.children[k] = clone(n.children[k], owner);
      }
      return c;
    }
    function walk(node, path, fn) {
      fn(node, path);
      if (node.type === 'dir' && can(node, 5)) {
        for (const k of Object.keys(node.children).sort()) walk(node.children[k], path.replace(/\/$/, '') + '/' + k, fn);
      }
    }
    const sizeOf = (n) => (n.type === 'file' ? n.data.length : 4096);

    /* ---------- formatting ---------- */
    const rwx = (m) => [6, 3, 0].map((s) => ((m >> s) & 4 ? 'r' : '-') + ((m >> s) & 2 ? 'w' : '-') + ((m >> s) & 1 ? 'x' : '-')).join('');
    const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const stamp = (d) => `${month[d.getMonth()]} ${String(d.getDate()).padStart(2)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const lines = (s) => s.replace(/\n$/, '').split('\n');
    const nl = (s) => (s && !s.endsWith('\n') ? s + '\n' : s);

    function flags(args) {
      const f = new Set();
      const rest = [];
      for (const a of args) {
        if (a.length > 1 && a[0] === '-') for (const c of a.replace(/^-+/, '')) f.add(c);
        else rest.push(a);
      }
      return [f, rest];
    }
    const operand = (rest, cmd) => (rest.length ? rest : fail(`${cmd}: missing operand\nTry: man ${cmd}`));
    const rootOnly = (cmd) => {
      if (isRoot()) return;
      if (cmd === 'systemctl') fail('Failed to start unit: Interactive authentication required.');
      fail(`${cmd}: Permission denied.` + (/^user/.test(cmd) ? `\n${cmd}: cannot lock /etc/passwd; try again later.` : ''));
    };

    /* ---------- commands ---------- */
    const C = {};
    C.pwd = () => cwd + '\n';
    C.whoami = () => actor() + '\n';
    C.hostname = () => 'pratuai\n';
    C.date = () => now().toString() + '\n';
    C.echo = (a) => (a[0] === '-n' ? a.slice(1).join(' ') : a.join(' ') + '\n');
    C.clear = () => ({ clear: true });
    C.history = () => history.map((h, i) => `${String(i + 1).padStart(5)}  ${h}`).join('\n') + '\n';

    C.cd = ([p]) => {
      const target = p === '-' ? oldCwd : p || users[user].home;
      const n = need(target, 'cd');
      if (n.type !== 'dir') fail(`bash: cd: ${target}: Not a directory`);
      if (!can(n, 1)) fail(`bash: cd: ${target}: Permission denied`);
      oldCwd = cwd;
      cwd = abs(target);
      return '';
    };

    const byName = (a, b) => {
      const key = (n) => (n === '.' ? '\x00' : n === '..' ? '\x00\x00' : n.replace(/^\./, '').toLowerCase());
      return key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
    };
    C.ls = (args) => {
      const [f, rest] = flags(args);
      let targets = rest.length ? rest : ['.'];
      const plain = f.has('d') ? targets : targets.filter((t) => need(t, 'ls').type !== 'dir');
      const folders = targets.filter((t) => !plain.includes(t));
      if (plain.length > 1) {
        const rows = plain.map((t) => C.ls([...args.filter((a) => a[0] === '-' && a.length > 1), t]).replace(/\n$/, ''));
        const joined = nl(rows.join(tty && !f.has('l') ? '  ' : '\n'));
        return folders.length ? joined + '\n' + C.ls([...args.filter((a) => !plain.includes(a))]) : joined;
      }
      return targets.map((t) => {
        const n = need(t, 'ls');
        let items;
        const isDir = n.type === 'dir' && !f.has('d');
        if (isDir) {
          if (!can(n, 4)) fail(`ls: cannot open directory '${t}': Permission denied`);
          items = Object.keys(n.children).filter((k) => f.has('a') || k[0] !== '.').map((k) => [k, n.children[k]]);
          if (f.has('a')) items.push(['.', n], ['..', abs(t) === '/' ? n : need(abs(t + '/..'), 'ls')]);
        } else items = [[t, n]];
        items.sort((a, b) => (f.has('t') && b[1].mtime - a[1].mtime) || byName(a[0], b[0]));
        if (f.has('r')) items.reverse();
        const head = targets.length > 1 ? `${t}:\n` : '';
        if (!f.has('l')) return head + nl(items.map((i) => paint(i[0], i[1])).join(tty && !f.has('1') ? '  ' : '\n'));
        const size = (c) => (f.has('h') && sizeOf(c) >= 1024 ? (sizeOf(c) / 1024).toFixed(1) + 'K' : String(sizeOf(c)));
        const links = (c) => String(c.type === 'dir' ? 2 + Object.values(c.children).filter((x) => x.type === 'dir').length : 1);
        const width = (fn) => Math.max(1, ...items.map(([, c]) => fn(c).length));
        const wl = width(links), wo = width((c) => c.owner), wg = width((c) => c.group), ws = width(size);
        const rows = items.map(([k, c]) => `${c.type === 'dir' ? 'd' : '-'}${rwx(c.mode)} ${links(c).padStart(wl)} ${c.owner.padEnd(wo)} ${c.group.padEnd(wg)} ${size(c).padStart(ws)} ${stamp(c.mtime)} ${paint(k, c)}`);
        const blocks = items.reduce((sum, [, c]) => sum + Math.ceil(sizeOf(c) / 4096) * 4, 0);
        return head + (isDir ? `total ${blocks}\n` : '') + nl(rows.join('\n'));
      }).join('\n');
    };

    C.mkdir = (args) => {
      const [f, rest] = flags(args);
      for (const p of operand(rest, 'mkdir')) {
        if (f.has('p')) {
          let path = '';
          for (const part of abs(p).split('/').filter(Boolean)) {
            path += '/' + part;
            if (!lookup(path, 'mkdir')) C.mkdir([path]);
          }
          continue;
        }
        const [parent, name] = parentOf(p, 'mkdir');
        if (parent.children[name]) fail(`mkdir: cannot create directory '${p}': File exists`);
        writable(parent, p, 'mkdir');
        parent.children[name] = dir(actor(), 0o775);
      }
      return '';
    };

    function remove(path, cmd) {
      const [parent, name] = parentOf(path, cmd);
      writable(parent, path, cmd);
      const a = abs(path);
      if (cwd === a || cwd.startsWith(a + '/')) fail(`${cmd}: ${path}: you are inside this folder (cd .. first)`);
      delete parent.children[name];
    }
    C.rmdir = (args) => {
      for (const p of operand(args, 'rmdir')) {
        const n = need(p, 'rmdir');
        if (n.type !== 'dir') fail(`rmdir: failed to remove '${p}': Not a directory`);
        if (Object.keys(n.children).length) fail(`rmdir: failed to remove '${p}': Directory not empty (use rm -r)`);
        remove(p, 'rmdir');
      }
      return '';
    };
    C.rm = (args) => {
      const [f, rest] = flags(args);
      if (!rest.length && f.has('f')) return '';
      if (f.has('r') && rest.some((p) => abs(p) === '/')) fail("rm: it is dangerous to operate recursively on '/'\nrm: use --no-preserve-root to override this failsafe");
      for (const p of operand(rest, 'rm')) {
        const n = lookup(p, 'rm');
        if (!n) { if (f.has('f')) continue; fail(`rm: cannot remove '${p}': No such file or directory`); }
        if (n.type === 'dir' && !f.has('r') && !f.has('R')) fail(`rm: cannot remove '${p}': Is a directory (use rm -r)`);
        remove(p, 'rm');
      }
      return '';
    };
    C.touch = (args) => {
      for (const p of operand(args, 'touch')) {
        const n = lookup(p, 'touch');
        if (n) n.mtime = now(); else writeFile(p, '', false, 'touch');
      }
      return '';
    };

    function transfer(args, cmd, move) {
      const [f, rest] = flags(args);
      if (rest.length < 2) fail(`${cmd}: usage: ${cmd} SOURCE DESTINATION`);
      const dest = rest[rest.length - 1];
      const sources = rest.slice(0, -1);
      const destNode = lookup(dest, cmd);
      if (sources.length > 1 && (!destNode || destNode.type !== 'dir')) fail(`${cmd}: target '${dest}' is not a directory`);
      for (const s of sources) {
        const n = need(s, cmd);
        if (!move && n.type === 'dir' && !f.has('r')) fail(`cp: -r not specified; omitting directory '${s}'`);
        if (!can(n, 4)) fail(`${cmd}: ${s}: Permission denied`);
        const target = destNode && destNode.type === 'dir' ? abs(dest) + '/' + abs(s).split('/').pop() : abs(dest);
        if (target === abs(s)) fail(`${cmd}: '${s}' and '${dest}' are the same file`);
        if (target.startsWith(abs(s) + '/')) fail(`${cmd}: cannot put '${s}' inside itself`);
        const [parent, name] = parentOf(target, cmd);
        writable(parent, dest, cmd);
        const copy = clone(n, move ? n.owner : actor());
        if (move) remove(s, cmd);
        parent.children[name] = copy;
      }
      return '';
    }
    C.cp = (a) => transfer(a, 'cp', false);
    C.mv = (a) => transfer(a, 'mv', true);

    C.cat = (args, input) => (args.length ? args.map((p) => readFile(p, 'cat')).join('') : input);
    function headTail(args, input, tail) {
      let n = 10;
      const rest = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '-n') n = +args[++i];
        else if (/^-\d+$/.test(args[i])) n = +args[i].slice(1);
        else rest.push(args[i]);
      }
      const text = rest.length ? readFile(rest[0], tail ? 'tail' : 'head') : input;
      if (!text || !n) return '';
      const l = lines(text);
      return (tail ? l.slice(-n) : l.slice(0, n)).join('\n') + '\n';
    }
    C.head = (a, i) => headTail(a, i, false);
    C.tail = (a, i) => headTail(a, i, true);
    C.grep = (args, input) => {
      const [f, rest] = flags(args);
      const [pattern, ...files] = operand(rest, 'grep');
      const text = files.length ? files.map((p) => readFile(p, 'grep')).join('') : input;
      const has = (l) => (f.has('i') ? l.toLowerCase().includes(pattern.toLowerCase()) : l.includes(pattern));
      const hits = text ? lines(text).filter((l) => has(l) !== f.has('v')) : [];
      return nl(hits.join('\n'));
    };
    C.wc = (args, input) => {
      const [f, rest] = flags(args);
      const t = rest.length ? readFile(rest[0], 'wc') : input;
      const l = (t.match(/\n/g) || []).length;
      if (f.has('l')) return l + '\n';
      return `${l} ${(t.match(/\S+/g) || []).length} ${t.length}${rest[0] ? ' ' + rest[0] : ''}\n`;
    };
    C.find = (args) => {
      const start = args[0] && args[0][0] !== '-' ? args[0] : '.';
      const i = args.indexOf('-name');
      const re = i >= 0 ? globRe(args[i + 1] || '') : null;
      const out = [];
      walk(need(start, 'find'), start, (n, p) => { if (!re || re.test(p.split('/').pop())) out.push(p); });
      return nl(out.join('\n'));
    };
    C.locate = (args) => {
      const [, rest] = flags(args);
      const q = operand(rest, 'locate')[0];
      const out = [];
      walk(fs, '/', (n, p) => { if (p.includes(q)) out.push(p); });
      return nl(out.join('\n'));
    };
    C.updatedb = () => { rootOnly('updatedb'); return ''; };

    C.chmod = (args) => {
      const recursive = args[0] === '-R';
      const [mode, ...paths] = recursive ? args.slice(1) : args;
      if (!mode || !paths.length) fail('chmod: usage: chmod 744 FILE   or   chmod +x FILE');
      for (const p of paths) {
        const top = need(p, 'chmod');
        const apply = (n) => {
          if (!isRoot() && n.owner !== actor()) fail(`chmod: changing permissions of '${p}': Operation not permitted`);
          if (/^[0-7]{3}$/.test(mode)) { n.mode = parseInt(mode, 8); return; }
          const m = mode.match(/^([ugoa]*)([+=-])([rwx]*)$/);
          if (!m) fail(`chmod: invalid mode: '${mode}'`);
          const who = !m[1] || m[1].includes('a') ? 'ugo' : m[1];
          const bits = [...m[3]].reduce((s, c) => s | { r: 4, w: 2, x: 1 }[c], 0);
          for (const w of who) {
            const sh = { u: 6, g: 3, o: 0 }[w];
            if (m[2] === '+') n.mode |= bits << sh;
            else if (m[2] === '-') n.mode &= ~(bits << sh);
            else n.mode = (n.mode & ~(7 << sh)) | (bits << sh);
          }
        };
        if (recursive) walk(top, p, apply); else apply(top);
      }
      return '';
    };
    C.chown = (args) => {
      const recursive = args[0] === '-R';
      const [spec, ...paths] = recursive ? args.slice(1) : args;
      if (!spec || !paths.length) fail('chown: usage: sudo chown USER FILE');
      const [owner, group] = spec.split(':');
      for (const u of [owner, group]) if (u && !users[u]) fail(`chown: invalid user: '${u}'`);
      for (const p of paths) {
        const top = need(p, 'chown');
        if (!isRoot()) fail(`chown: changing ownership of '${p}': Operation not permitted (try sudo)`);
        const apply = (n) => { if (owner) n.owner = owner; if (group) n.group = group; };
        if (recursive) walk(top, p, apply); else apply(top);
      }
      return '';
    };

    C.useradd = (args) => {
      const [f, rest] = flags(args);
      rootOnly('useradd');
      const name = operand(rest, 'useradd')[0];
      if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(name)) fail(`useradd: invalid user name '${name}'`);
      if (users[name]) fail(`useradd: user '${name}' already exists`);
      users[name] = { uid: Math.max(...Object.values(users).map((u) => u.uid)) + 1, home: '/home/' + name, password: false };
      if (f.has('m')) home.children[name] = dir(name, 0o750);
      return '';
    };
    C.userdel = (args) => {
      const [f, rest] = flags(args);
      rootOnly('userdel');
      const name = operand(rest, 'userdel')[0];
      if (!users[name]) fail(`userdel: user '${name}' does not exist`);
      if (name === 'root' || name === user || stack.some((s) => s.user === name)) fail(`userdel: user ${name} is currently in use`);
      delete users[name];
      if (f.has('r')) delete home.children[name];
      return '';
    };
    C.passwd = (args) => {
      const name = args[0] || actor();
      if (!users[name]) fail(`passwd: user '${name}' does not exist`);
      if (name !== actor()) rootOnly('passwd');
      users[name].password = true;
      return 'New password: \nRetype new password: \npasswd: password updated successfully\n';
    };
    function become(name, login) {
      if (!users[name]) fail(`su: user ${name} does not exist`);
      if (!isRoot() && !users[name].password) fail(`su: Authentication failure (set one first: sudo passwd ${name})`);
      stack.push({ user, cwd });
      user = name;
      if (login) cwd = lookup(users[name].home, 'su') ? users[name].home : '/';
    }
    C.su = (args) => {
      const login = args[0] === '-';
      become((login ? args[1] : args[0]) || 'root', login);
      return '';
    };
    C.exit = () => {
      const prev = stack.pop();
      if (!prev) return 'This is your practice terminal. Type "reset" to start again.\n';
      user = prev.user;
      cwd = prev.cwd;
      return 'exit\n';
    };
    C.id = ([name = actor()]) => {
      const u = users[name] || fail(`id: '${name}': no such user`);
      return `uid=${u.uid}(${name}) gid=${u.uid}(${name}) groups=${u.uid}(${name})${u.uid === 1000 ? ',27(sudo)' : ''}\n`;
    };
    C.finger = ([name = actor()]) => {
      const u = users[name] || fail(`finger: ${name}: no such user.`);
      return `Login: ${name.padEnd(32)}Name: ${name}\nDirectory: ${u.home.padEnd(28)}Shell: /bin/bash\nOn since ${now().toDateString()} on pts/0 from 192.168.1.10\nNo mail.\nNo Plan.\n`;
    };

    C.uname = (args) => {
      const [f] = flags(args);
      if (f.has('a')) return 'Linux pratuai 6.8.0-practice #1 SMP x86_64 x86_64 x86_64 GNU/Linux\n';
      if (f.has('r')) return '6.8.0-practice\n';
      if (f.has('n')) return 'pratuai\n';
      return 'Linux\n';
    };

    /* ---------- archives ---------- */
    C.tar = (args) => {
      let opts = '';
      let archive = null;
      const names = [];
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (i === 0 || (a[0] === '-' && a.length > 1)) {
          const o = a.replace(/^-/, '');
          opts += o;
          if (o.includes('f')) archive = args[++i];
        } else names.push(a);
      }
      const mode = ['c', 'x', 't', 'r'].filter((m) => opts.includes(m));
      if (mode.length !== 1 || !archive) fail('tar: usage: tar cf out.tar FILES | tar tf out.tar | tar xf out.tar | tar czf out.tar.gz DIR');
      const read = () => {
        const n = need(archive, 'tar');
        if (!n.tar) fail('tar: This does not look like a tar archive');
        return n;
      };
      const pack = (list) => list.map((p) => {
        const clean = (p.startsWith('~') ? abs(p) : p).replace(/\/+$/, '').replace(/^(\.\.?\/|\/)+/, '');
        return [clean || p, clone(need(p, 'tar'), actor())];
      });
      const listing = (entries) => {
        const out = [];
        for (const [name, node] of entries) walk(node, name, (n, p) => out.push(n.type === 'dir' ? p + '/' : p));
        return nl(out.join('\n'));
      };
      const m = mode[0];
      if (m === 'c' || m === 'r') {
        if (!names.length) fail('tar: Cowardly refusing to create an empty archive');
        if (m === 'r' && opts.includes('z')) fail('tar: Cannot update compressed archives');
        const entries = pack(names);
        const old = m === 'r' ? read() : null;
        if (old && old.gz) fail('tar: Cannot update compressed archives');
        const all = old ? old.tar.concat(entries) : entries;
        writeFile(archive, `(tar archive: view it with  tar tf ${archive})\n`, false, 'tar');
        Object.assign(lookup(archive, 'tar'), { tar: all, gz: opts.includes('z') });
        return opts.includes('v') ? listing(entries) : '';
      }
      const n = read();
      if (m === 't') return listing(n.tar);
      for (const [name, node] of n.tar) {
        const parts = name.split('/');
        if (parts.length > 1) C.mkdir(['-p', parts.slice(0, -1).join('/')]);
        const [parent, base] = parentOf(name, 'tar');
        writable(parent, name, 'tar');
        parent.children[base] = clone(node, actor());
      }
      return opts.includes('v') ? listing(n.tar) : '';
    };
    C.gzip = (args) => {
      for (const p of operand(args, 'gzip')) {
        const n = need(p, 'gzip');
        if (n.type === 'dir') fail(`gzip: ${p} is a directory (use tar czf)`);
        if (p.endsWith('.gz')) fail(`gzip: ${p} already has .gz suffix`);
        const [parent, name] = parentOf(p, 'gzip');
        writable(parent, p, 'gzip');
        if (parent.children[name + '.gz']) fail(`gzip: ${p}.gz already exists`);
        parent.children[name + '.gz'] = { ...n, data: '\x1f\x8b(compressed data)\n', packed: n.data };
        delete parent.children[name];
      }
      return '';
    };
    C.gunzip = (args) => {
      for (const p of operand(args, 'gunzip')) {
        const n = need(p, 'gunzip');
        if (!p.endsWith('.gz') || n.packed === undefined) fail(`gunzip: ${p}: not in gzip format`);
        const [parent, name] = parentOf(p, 'gunzip');
        writable(parent, p, 'gunzip');
        const out = name.slice(0, -3);
        if (parent.children[out]) fail(`gunzip: ${out} already exists`);
        const copy = { ...n, data: n.packed };
        delete copy.packed;
        parent.children[out] = copy;
        delete parent.children[name];
      }
      return '';
    };

    /* ---------- network (simulated) ---------- */
    C.ping = (args) => {
      let count = 4;
      let host;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '-c') count = Math.min(+args[++i] || 4, 20);
        else host = args[i];
      }
      if (!host) fail('ping: usage error: Destination address required');
      const times = Array.from({ length: count }, () => 12 + Math.random() * 6);
      let out = `PING ${host} (142.250.183.14) 56(84) bytes of data.\n`;
      times.forEach((t, i) => { out += `64 bytes from 142.250.183.14: icmp_seq=${i + 1} ttl=117 time=${t.toFixed(1)} ms\n`; });
      const avg = times.reduce((a, b) => a + b, 0) / count;
      delay = 700;
      return out + `\n--- ${host} ping statistics ---\n${count} packets transmitted, ${count} received, 0% packet loss, time ${count * 1001}ms\nrtt min/avg/max/mdev = ${Math.min(...times).toFixed(3)}/${avg.toFixed(3)}/${Math.max(...times).toFixed(3)}/1.204 ms\n`;
    };
    C.ifconfig = () => `eth0: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>  mtu 1500
        inet 192.168.1.25  netmask 255.255.255.0  broadcast 192.168.1.255
        inet6 fe80::42:acff:fe11:2  prefixlen 64  scopeid 0x20<link>
        ether 02:42:ac:11:00:02  txqueuelen 1000  (Ethernet)
        RX packets 48213  bytes 52114877 (52.1 MB)
        RX errors 0  dropped 0  overruns 0  frame 0
        TX packets 21904  bytes 3120455 (3.1 MB)
        TX errors 0  dropped 0 overruns 0  carrier 0  collisions 0

lo: flags=73<UP,LOOPBACK,RUNNING>  mtu 65536
        inet 127.0.0.1  netmask 255.0.0.0
        inet6 ::1  prefixlen 128  scopeid 0x10<host>
        loop  txqueuelen 1000  (Local Loopback)
        RX packets 812  bytes 71230 (71.2 KB)
        TX packets 812  bytes 71230 (71.2 KB)

`;
    C.ip = () => `1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN group default qlen 1000
    link/loopback 00:00:00:00:00:00 brd 00:00:00:00:00:00
    inet 127.0.0.1/8 scope host lo
       valid_lft forever preferred_lft forever
2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc fq_codel state UP group default qlen 1000
    link/ether 02:42:ac:11:00:02 brd ff:ff:ff:ff:ff:ff
    inet 192.168.1.25/24 brd 192.168.1.255 scope global dynamic eth0
       valid_lft 85964sec preferred_lft 85964sec
`;
    C.netstat = () => `Active Internet connections (servers and established)
Proto Recv-Q Send-Q Local Address           Foreign Address         State
tcp        0      0 0.0.0.0:22              0.0.0.0:*               LISTEN
tcp        0      0 127.0.0.1:631           0.0.0.0:*               LISTEN
tcp        0      0 192.168.1.25:44822      142.250.183.14:443      ESTABLISHED
udp        0      0 0.0.0.0:68              0.0.0.0:*
`;
    C.ss = () => `Netid State  Recv-Q Send-Q Local Address:Port    Peer Address:Port
udp   UNCONN 0      0            0.0.0.0:68           0.0.0.0:*
tcp   LISTEN 0      128          0.0.0.0:22           0.0.0.0:*
tcp   ESTAB  0      0       192.168.1.25:44822  142.250.183.14:443
`;
    C.ssh = ([target]) => {
      if (!target) fail('ssh: usage: ssh user@server_address');
      return `[simulated] On a real system this opens a secure, encrypted shell on ${target}.\nIt would ask for a password or use your SSH key. Type "exit" there to come back.\n`;
    };
    C.scp = (args) => {
      const [, rest] = flags(args);
      if (rest.length < 2 || !rest.some((r) => r.includes(':'))) fail('scp: usage: scp myfile.txt user@remotehost:/home/dir');
      let size = 1024;
      if (!rest[0].includes(':')) size = readFile(rest[0], 'scp').length;
      return `[simulated] ${rest[0].split('/').pop()}    100%  ${size}B   copied securely to ${rest[1]}\n`;
    };

    /* ---------- processes, services, disks ---------- */
    C.ps = (args) => {
      const all = args.join('').match(/[eax]/);
      if (!all) return '    PID TTY          TIME CMD\n   1201 pts/0    00:00:00 bash\n   2001 pts/0    00:00:00 ps\n';
      return 'UID          PID    PPID  C STIME TTY          TIME CMD\n' + procs.map((p) => `${p[1].padEnd(9)}${String(p[0]).padStart(7)}${String(p[0] === 1 ? 0 : 1).padStart(8)}  0 09:00 ?        00:00:01 ${p[4]}`).join('\n') + '\n';
    };
    C.kill = (args) => {
      const pids = args.filter((a) => a[0] !== '-');
      operand(pids, 'kill');
      for (const a of pids) {
        const p = procs.find((x) => x[0] === +a);
        if (!p) fail(`kill: (${a}) - No such process`);
        if (!isRoot() && p[1] !== actor()) fail(`kill: (${a}) - Operation not permitted`);
        if (p[0] === 1 || p[4] === '-bash') fail(`kill: (${a}) - not allowed in practice mode`);
        procs = procs.filter((x) => x !== p);
      }
      return '';
    };
    function monitor(name = 'top', color = false) {
      const was = tty;
      tty = color;
      const rows = procs.map((p) => [p, p[2] ? Math.max(0, p[2] + (Math.random() - 0.5) * p[2] * 0.3) : 0]).sort((a, b) => b[1] - a[1]);
      const cpu = Math.min(100, rows.reduce((s, r) => s + r[1], 0));
      const mem = procs.reduce((s, p) => s + p[3], 8);
      const clock = now().toTimeString().slice(0, 8);
      let head;
      if (name === 'htop') {
        const bar = (label, v) => `  ${label}[${paint2(3, '|'.repeat(Math.round(v / 4)))}${' '.repeat(25 - Math.round(v / 4))} ${v.toFixed(1).padStart(5)}%]`;
        head = `${bar('CPU', cpu)}   Tasks: ${procs.length}, 1 running\n${bar('Mem', mem)}   Load average: 0.42 0.36 0.31\n${bar('Swp', 0)}   Uptime: 02:14:07\n\n` +
          paint2(3, '    PID USER       PRI  NI  S  CPU%  MEM%   TIME+    Command') + '\n' +
          rows.map(([p, c]) => `${String(p[0]).padStart(7)} ${p[1].padEnd(10).slice(0, 10)}  20   0  S ${c.toFixed(1).padStart(5)} ${p[3].toFixed(1).padStart(5)}  0:0${p[0] % 9}.${10 + (p[0] % 80)}  ${p[4]}`).join('\n') +
          '\n\nF1Help  F3Search  F9Kill  F10Quit';
      } else {
        head = `top - ${clock} up  2:14,  1 user,  load average: 0.42, 0.36, 0.31\nTasks: ${String(procs.length).padStart(3)} total,   1 running, ${String(procs.length - 1).padStart(3)} sleeping,   0 stopped,   0 zombie\n%Cpu(s): ${cpu.toFixed(1).padStart(4)} us,  1.2 sy,  0.0 ni, ${Math.max(0, 98.8 - cpu).toFixed(1).padStart(4)} id\nMiB Mem :   7837.4 total,   ${(7837.4 * (1 - mem / 100)).toFixed(1)} free,   ${(78.374 * mem).toFixed(1)} used\nMiB Swap:   2048.0 total,   2048.0 free,      0.0 used\n\n    PID USER      PR  NI    VIRT    RES S  %CPU  %MEM     TIME+ COMMAND\n` +
          rows.map(([p, c]) => `${String(p[0]).padStart(7)} ${p[1].padEnd(8).slice(0, 8)}  20   0 ${String(p[0] * 97).padStart(7)} ${String(Math.round(p[3] * 7800)).padStart(6)} S ${c.toFixed(1).padStart(5)} ${p[3].toFixed(1).padStart(5)}   0:0${p[0] % 9}.${10 + (p[0] % 80)} ${p[4].split(' ')[0].replace(/^.*\//, '')}`).join('\n');
      }
      tty = was;
      return head;
    }
    C.top = () => ({ monitor: 'top' });
    C.htop = () => ({ monitor: 'htop' });
    C.systemctl = ([action, name]) => {
      if (!action || action === 'list-units') return Object.entries(services).map(([k, v]) => `${(k + '.service').padEnd(16)} loaded ${v}`).join('\n') + '\n';
      const key = (name || '').replace(/\.service$/, '');
      if (!services[key]) fail(`Unit ${name || '(none)'}.service could not be found. Try: ssh, nginx, cron`);
      if (action === 'status') {
        const on = services[key] === 'active';
        const what = { ssh: 'OpenBSD Secure Shell server', nginx: 'A high performance web server', cron: 'Regular background program processing daemon' }[key];
        return `${on ? paint2(3, '●') : '○'} ${key}.service - ${what}\n     Loaded: loaded (/usr/lib/systemd/system/${key}.service; enabled; preset: enabled)\n     Active: ${on ? paint2(3, 'active (running)') + ' since ' + now().toDateString() + '; 2h ago' : 'inactive (dead)'}\n` + (on ? `   Main PID: ${{ ssh: 530, nginx: 2210, cron: 412 }[key]} (${key})\n      Tasks: 1 (limit: 4915)\n     Memory: 2.1M\n` : '');
      }
      if (action === 'is-active') return services[key] + '\n';
      if (['start', 'stop', 'restart'].includes(action)) {
        rootOnly('systemctl');
        services[key] = action === 'stop' ? 'inactive' : 'active';
        return '';
      }
      if (action === 'enable' || action === 'disable') { rootOnly('systemctl'); return `${action}d ${key}.service\n`; }
      fail(`Unknown command verb ${action}.`);
    };
    C.df = (args) => (flags(args)[0].has('h')
      ? 'Filesystem      Size  Used Avail Use% Mounted on\n/dev/sda1        50G   18G   30G  38% /\ntmpfs           3.9G  1.2M  3.9G   1% /tmp\n'
      : 'Filesystem     1K-blocks     Used Available Use% Mounted on\n/dev/sda1       51343840 18874368  31457280  38% /\ntmpfs            4046848     1228   4045620   1% /tmp\n');
    C.du = (args) => {
      const [f, rest] = flags(args);
      const start = rest[0] || '.';
      const total = (n) => {
        let s = 0;
        walk(n, '', (c) => { s += Math.max(4, Math.ceil(sizeOf(c) / 1024)); });
        return f.has('h') ? s + 'K' : String(s);
      };
      const top = need(start, 'du');
      const rows = [];
      if (!f.has('s') && top.type === 'dir') for (const k of Object.keys(top.children).sort()) if (top.children[k].type === 'dir') rows.push(`${total(top.children[k])}\t${start}/${k}`);
      rows.push(`${total(top)}\t${start}`);
      return rows.join('\n') + '\n';
    };

    C.apt = ([action, pkg]) => {
      if (['update', 'upgrade', 'install', 'remove'].includes(action)) {
        if (!isRoot()) fail('E: Could not open lock file /var/lib/apt/lists/lock - open (13: Permission denied)\nE: Unable to lock directory /var/lib/apt/lists/');
        delay = 280;
        const reading = 'Reading package lists... Done\nBuilding dependency tree... Done\nReading state information... Done\n';
        if (action === 'update') return 'Hit:1 http://archive.ubuntu.com/ubuntu noble InRelease\nGet:2 http://security.ubuntu.com/ubuntu noble-security InRelease [126 kB]\nGet:3 http://archive.ubuntu.com/ubuntu noble-updates InRelease [126 kB]\nFetched 252 kB in 1s (210 kB/s)\n' + reading + "3 packages can be upgraded. Run 'apt list --upgradable' to see them.\n";
        if (action === 'upgrade') return reading + 'Calculating upgrade... Done\nThe following packages will be upgraded:\n  curl libssl3 openssl\n3 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.\nSetting up libssl3 ...\nSetting up openssl ...\nSetting up curl ...\n';
        if (!pkg) fail('E: You must give at least one package name');
        if (action === 'remove') return reading + `The following packages will be REMOVED:\n  ${pkg}\n0 upgraded, 0 newly installed, 1 to remove and 0 not upgraded.\nRemoving ${pkg} ...\n`;
        return reading + `The following NEW packages will be installed:\n  ${pkg}\n0 upgraded, 1 newly installed, 0 to remove and 0 not upgraded.\nGet:1 http://archive.ubuntu.com/ubuntu noble/main amd64 ${pkg} [128 kB]\nFetched 128 kB in 0s (512 kB/s)\nUnpacking ${pkg} ...\nSetting up ${pkg} ...\n`;
      }
      return 'apt 2.7.14 (amd64)\nUsage: apt [options] command\n\n  update - update list of available packages\n  upgrade - upgrade the system\n  install - install packages\n  remove - remove packages\n';
    };

    /* ---------- crypto basics ---------- */
    C.sha256sum = (args, input) => {
      if (!args.length) return sha256(input) + '  -\n';
      return args.map((p) => `${sha256(readFile(p, 'sha256sum'))}  ${p}\n`).join('');
    };
    C.base64 = (args, input) => {
      const [f, rest] = flags(args);
      const text = rest.length ? readFile(rest[0], 'base64') : input;
      if (f.has('d')) {
        try { return new TextDecoder().decode(Uint8Array.from(atob(text.replace(/\s/g, '')), (c) => c.charCodeAt(0))); } catch (e) { fail('base64: invalid input'); }
      }
      return btoa(String.fromCharCode(...new TextEncoder().encode(text))) + '\n';
    };

    /* ---------- editors, help ---------- */
    function editor(cmd, [path]) {
      if (!path) fail(`${cmd}: give a file name, e.g. ${cmd} hello.txt`);
      const n = lookup(path, cmd);
      const text = n ? readFile(path, cmd) : '';
      const [parent] = parentOf(path, cmd);
      const readonly = n ? !can(n, 2) : !can(parent, 2);
      const who = sudoActive;
      return {
        editor: {
          name: path, text, isNew: !n, readonly, kind: cmd,
          save(data) {
            const before = sudoActive;
            sudoActive = who;
            try { writeFile(path, nl(data), false, cmd); return null; } catch (e) { return e.message; } finally { sudoActive = before; }
          },
        },
      };
    }
    C.vim = (a) => editor('vim', a);
    C.vi = (a) => editor('vim', a);
    C.nano = (a) => editor('nano', a);

    const MAN = {
      ls: 'list files.  -l long format  -a include hidden  -r reverse  -t sort by time', cd: 'change directory.  cd Documents | cd .. | cd ~',
      pwd: 'print working directory', mkdir: 'make a directory.  -p also makes parents', rmdir: 'remove an EMPTY directory',
      cp: 'copy.  cp a.txt b.txt  |  cp -r folder backup', mv: 'move or rename.  mv old new', rm: 'delete files.  rm -r deletes a folder. No recycle bin!',
      touch: 'create an empty file (or update its time)', cat: 'show file content', vim: 'text editor.  i insert, Esc, :wq save and quit, :q! quit without saving',
      nano: 'simple text editor.  Ctrl+O save, Ctrl+X exit', man: 'show the manual of a command', chmod: 'change permissions.  r=4 w=2 x=1.  chmod 744 file',
      chown: 'change owner.  sudo chown user:group file', sudo: 'run one command as the superuser (root)', su: 'switch user.  su - name,  exit to return',
      apt: 'package manager.  update refreshes the list, upgrade installs newer versions', useradd: 'add a user.  -m creates the home folder', userdel: 'delete a user.  -r removes the home folder',
      passwd: 'set a password', tar: 'archives.  c create, x extract, t list, r append, z gzip, f file name (comes last), v verbose', gzip: 'compress a file', gunzip: 'decompress a .gz file',
      ssh: 'secure remote login.  ssh user@host', scp: 'secure copy over SSH', ping: 'check network connectivity.  -c 4 sends 4 packets', ifconfig: 'show network interfaces (newer: ip a)',
      netstat: 'show network connections (newer: ss)', top: 'live process monitor.  q quits', htop: 'nicer live process monitor.  q quits', ps: 'list processes.  ps -ef shows all', kill: 'stop a process by PID.  kill -9 forces',
      systemctl: 'control services.  systemctl status|start|stop NAME', df: 'disk free space.  -h human readable', du: 'disk usage of files.  -sh gives one total',
      whoami: 'print current user name', finger: 'information about a user', uname: 'kernel information.  -a shows everything', echo: 'print text', locate: 'find files by name', find: 'search a folder.  find . -name "*.txt"',
      grep: 'search for text.  ps -ef | grep python', head: 'first lines of a file', tail: 'last lines of a file', history: 'commands you typed', sha256sum: 'fingerprint (hash) of a file. One changed letter changes the whole hash', base64: 'ENCODE text (not encryption!).  -d decodes',
    };
    const SYNOPSIS = { cd: 'cd [DIR]', pwd: 'pwd', cp: 'cp [OPTION]... SOURCE DEST', mv: 'mv SOURCE DEST', chmod: 'chmod MODE FILE...', chown: 'chown OWNER[:GROUP] FILE...', ssh: 'ssh [user@]hostname', scp: 'scp SOURCE [user@]host:PATH', ping: 'ping [-c COUNT] HOST', kill: 'kill [-SIGNAL] PID...', grep: 'grep [OPTION]... PATTERN [FILE]...', tar: 'tar {c|x|t|r}[zv]f ARCHIVE [FILE]...', sudo: 'sudo COMMAND', echo: 'echo [STRING]...' };
    C.man = ([name]) => {
      if (!name) fail('What manual page do you want?\nFor example, try \'man man\'.');
      if (!Object.prototype.hasOwnProperty.call(MAN, name)) fail(`No manual entry for ${name}`);
      const [summary, ...more] = MAN[name].split(/\s{2,}/);
      const title = `${name.toUpperCase()}(1)`;
      const body = [summary, ...more].map((l) => '       ' + l).join('\n');
      return `${title.padEnd(24)}User Commands${title.padStart(24)}\n\n${paint2(5, 'NAME')}\n       ${name} - ${summary.replace(/\.$/, '')}\n\n${paint2(5, 'SYNOPSIS')}\n       ${(Object.prototype.hasOwnProperty.call(SYNOPSIS, name) && SYNOPSIS[name]) || name + ' [OPTION]... [FILE]...'}\n\n${paint2(5, 'DESCRIPTION')}\n${body}\n\nPratuai Linux 1.0${title.padStart(44)}\n`;
    };
    C.help = () => 'Commands you can try:\n  ' + Object.keys(C).sort().join(' ') + '\n\nman COMMAND explains one. Tab completes, arrow up repeats, "reset" starts over.\n';
    C.reset = () => ({ reset: true });
    C.ll = (a) => C.ls(['-alF'.replace('F', ''), ...a]);
    const textOf = (rest, input, cmd) => (rest.length ? rest.map((p) => readFile(p, cmd)).join('') : input);
    C.sort = (args, input) => {
      const [f, rest] = flags(args);
      const t = textOf(rest, input, 'sort');
      if (!t) return '';
      const l = lines(t).sort(f.has('n') ? (a, b) => parseFloat(a) - parseFloat(b) : undefined);
      return (f.has('r') ? l.reverse() : l).join('\n') + '\n';
    };
    C.uniq = (args, input) => { const t = textOf(args, input, 'uniq'); return t ? lines(t).filter((l, i, a) => l !== a[i - 1]).join('\n') + '\n' : ''; };
    C.less = (args, input) => textOf(args, input, 'less');
    C.more = (args, input) => textOf(args, input, 'more');
    C.which = ([name]) => (name && Object.prototype.hasOwnProperty.call(C, name) && name !== 'cd' ? `/usr/bin/${name}\n` : '');
    C.free = (args) => (flags(args)[0].has('h')
      ? '               total        used        free      shared  buff/cache   available\nMem:           7.7Gi       2.4Gi       3.1Gi       312Mi       2.2Gi       5.0Gi\nSwap:          2.0Gi          0B       2.0Gi\n'
      : '               total        used        free      shared  buff/cache   available\nMem:         8025498     2469888     3250585      319488     2305025     5242880\nSwap:        2097148           0     2097148\n');
    C.uptime = () => ` ${now().toTimeString().slice(0, 8)} up  2:14,  1 user,  load average: 0.42, 0.36, 0.31\n`;
    C.logout = () => (stack.length ? C.exit() : { logout: true });
    C.reboot = () => { rootOnly('reboot'); return { logout: true }; };
    C.shutdown = () => { rootOnly('shutdown'); return { logout: true }; };
    C['ssh-keygen'] = () => {
      const base = users[user].home + '/.ssh';
      if (!lookup(base, 'ssh-keygen')) C.mkdir([base]);
      const random = (n) => btoa(String.fromCharCode(...Array.from({ length: n }, () => Math.floor(Math.random() * 256))));
      writeFile(base + '/id_ed25519', `-----BEGIN OPENSSH PRIVATE KEY-----\n(practice key, not real) ${random(30)}\n-----END OPENSSH PRIVATE KEY-----\n`, false, 'ssh-keygen');
      lookup(base + '/id_ed25519', 'ssh-keygen').mode = 0o600;
      writeFile(base + '/id_ed25519.pub', `ssh-ed25519 ${random(51)} ${actor()}@pratuai\n`, false, 'ssh-keygen');
      return `Generating public/private ed25519 key pair.\nYour identification has been saved in ${base}/id_ed25519\nYour public key has been saved in ${base}/id_ed25519.pub\n`;
    };
    C.cmatrix = () => ({ matrix: true });
    C.hack = () => ({ hack: true });
    C.neofetch = () => {
      const art = ['                     ', '   ██████████        ', '   ██      ████      ', '   ██        ██      ', '   ██      ████      ', '   ██████████        ', '   ██                ', '   ██                ', '   ██                '];
      const cursor = (i) => (i === 8 ? paint2(5, '   ██     ') + paint2(6, '▄▄▄▄▄▄') + '     ' : paint2(5, art[i] || ' '.repeat(21)));
      delay = 90; // draws line by line on screen
      const row = (k, v) => `${paint2(5, k)}: ${v}`;
      const info = [`${paint2(5, actor())}@${paint2(5, 'pratuai')}`, '-'.repeat(actor().length + 8), row('OS', 'Pratuai Linux 1.0 x86_64'), row('Kernel', '6.8.0-practice'), row('Uptime', '2 hours, 14 mins'), row('Packages', '1824 (dpkg)'), row('Shell', 'bash 5.2.21'), row('DE', 'GNOME (dynamic island)'), row('Theme', 'ZorinBrown-Earthy'), row('Memory', '2412MiB / 7837MiB'), '', paint2(4, '███') + paint2(3, '███') + paint2(5, '███') + paint2(1, '███') + '███'];
      return info.map((line, i) => cursor(i) + '  ' + line).join('\n') + '\n';
    };

    /* ---------- parsing ---------- */
    function globRe(g) {
      return new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
    }
    const vars = (text) => text.replace(/\$\{?(USER|HOME|SHELL)\}?/g, (m, v) => ({ USER: user, HOME: users[user].home, SHELL: '/bin/bash' }[v]));
    function tokenize(line) {
      const out = [];
      let word = null;
      let quoted = false;
      const push = () => { if (word !== null) out.push({ w: word, quoted }); word = null; quoted = false; };
      for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (c === '"' || c === "'") {
          const end = line.indexOf(c, i + 1);
          if (end < 0) fail('bash: missing closing quote');
          word = (word || '') + (c === '"' ? vars(line.slice(i + 1, end)) : line.slice(i + 1, end));
          quoted = true;
          i = end;
        } else if (/\s/.test(c)) push();
        else if (c === '#' && word === null) break;
        else if ('|<>;&'.includes(c)) {
          push();
          const two = line[i + 1] === c && c !== ';' && c !== '<';
          out.push({ op: two ? c + c : c });
          if (two) i++;
        } else if (c === '$' && /^\$\{?(USER|HOME|SHELL)\}?/.test(line.slice(i))) {
          const m = line.slice(i).match(/^\$\{?(USER|HOME|SHELL)\}?/)[0];
          word = (word || '') + vars(m);
          i += m.length - 1;
        } else word = (word || '') + c;
      }
      push();
      return out;
    }
    function expand(t) {
      if (t.quoted || !/[*?]/.test(t.w)) return [t.w];
      const i = t.w.lastIndexOf('/');
      const base = i >= 0 ? t.w.slice(0, i + 1) : '';
      const n = lookup(base || '.', 'bash');
      if (!n || n.type !== 'dir') return [t.w];
      const re = globRe(t.w.slice(i + 1));
      const hits = Object.keys(n.children).filter((k) => k[0] !== '.' && re.test(k)).sort().map((k) => base + k);
      return hits.length ? hits : [t.w];
    }

    function call(argv, input) {
      let [cmd, ...args] = argv;
      if (cmd === 'sudo') {
        if (!args.length) fail('usage: sudo COMMAND');
        const before = sudoActive;
        sudoActive = true;
        try {
          if (args[0] === 'su') { const r = C.su(args.slice(1)); return r; }
          return call(args, input);
        } finally { sudoActive = before; }
      }
      if (cmd === 'apt-get') cmd = 'apt';
      if (!Object.prototype.hasOwnProperty.call(C, cmd)) fail(`${cmd}: command not found`);
      if (args.includes('--help')) return C.man([cmd]);
      return C[cmd](args, input);
    }

    function run(line, screen = {}) {
      const result = { out: '', err: '' };
      delay = 0;
      if (!line.trim()) return result;
      if (line.includes('!!')) {
        if (!history.length) { result.err = 'bash: !!: event not found\n'; return result; }
        line = line.split('!!').join(history[history.length - 1]);
        result.expanded = line;
      }
      history.push(line);
      let tokens;
      try { tokens = tokenize(line); } catch (e) { result.err = e.message + '\n'; return result; }
      // split into pipelines joined by ; or &&
      const groups = [{ tokens: [], join: ';' }];
      for (const t of tokens) {
        if (t.op === ';' || t.op === '&&' || t.op === '||') groups.push({ tokens: [], join: t.op });
        else groups[groups.length - 1].tokens.push(t);
      }
      let ok = true;
      for (const g of groups) {
        if (!g.tokens.length || (g.join === '&&' && !ok) || (g.join === '||' && ok)) continue;
        try {
          const stages = [[]];
          for (const t of g.tokens) {
            if (t.op === '|') stages.push([]);
            else if (t.op === '&') fail(`bash: "${t.op}" is not supported in practice mode`);
            else stages[stages.length - 1].push(t);
          }
          let input = '';
          for (let s = 0; s < stages.length; s++) {
            const argv = [];
            let redirect = null;
            const st = stages[s];
            for (let i = 0; i < st.length; i++) {
              if (st[i].op) {
                const target = st[++i];
                if (!target || target.op) fail('bash: syntax error near redirect');
                if (st[i - 1].op === '<') input = readFile(target.w, 'bash');
                else redirect = { path: target.w, append: st[i - 1].op === '>>' };
              } else argv.push(...expand(st[i]));
            }
            if (!argv.length) fail('bash: syntax error');
            tty = !!screen.color && s === stages.length - 1 && !redirect;
            let r = call(argv, input);
            tty = false;
            if (typeof r !== 'string') { Object.assign(result, r); r = ''; }
            if (redirect) { writeFile(redirect.path, r, redirect.append); r = ''; }
            input = r;
          }
          result.out += nl(input);
          if (delay && screen.color && stages.length === 1 && input) result.delay = delay;
          ok = true;
        } catch (e) {
          if (!(e instanceof Fail)) throw e;
          result.err += e.message + '\n';
          ok = false;
        }
      }
      return result;
    }

    function complete(line) {
      const word = line.split(/\s+/).pop();
      let options;
      if (!line.trim()) return { line, options: [] };
      const dirsOnly = /(^|[;&|]\s*)(cd|rmdir)\s+\S*$/.test(line);
      if (!line.slice(0, line.length - word.length).trim()) options = Object.keys(C).filter((c) => c.startsWith(word)).map((c) => c + ' ');
      else {
        const i = word.lastIndexOf('/');
        let n = null;
        try { n = lookup(i >= 0 ? word.slice(0, i + 1) : '.', 'tab'); } catch (e) { /* unreadable */ }
        if (!n || n.type !== 'dir' || !can(n, 4)) return { line, options: [] };
        const pre = word.slice(i + 1);
        options = Object.keys(n.children).filter((k) => k.startsWith(pre) && (pre || k[0] !== '.') && (!dirsOnly || n.children[k].type === 'dir')).map((k) => word.slice(0, i + 1) + k + (n.children[k].type === 'dir' ? '/' : ' '));
      }
      if (!options.length) return { line, options };
      options.sort();
      let common = options[0];
      for (const o of options) while (!o.startsWith(common)) common = common.slice(0, -1);
      return { line: line.slice(0, line.length - word.length) + (common.length > word.length ? common : word), options: options.length > 1 ? options : [] };
    }

    const prompt = () => {
      const h = users[user].home;
      const shown = cwd === h || cwd.startsWith(h + '/') ? '~' + cwd.slice(h.length) : cwd;
      return `${user}@pratuai:${shown}${user === 'root' ? '#' : '$'} `;
    };

    // used by the Files window
    const home_ = () => '/home/' + ME;
    function browse(path) {
      try {
        const n = lookup(path, 'files');
        if (!n) return null;
        if (!can(n, 4)) return { error: 'Permission denied' };
        if (n.type === 'file') return { text: n.data };
        return { items: Object.keys(n.children).filter((k) => k[0] !== '.').sort().map((k) => ({ name: k, dir: n.children[k].type === 'dir' })) };
      } catch (e) { return { error: 'Permission denied' }; }
    }

    return { run, complete, prompt, monitor, history, browse, home: home_() };
  }

  function sha256(text) {
    const primes = [];
    for (let n = 2; primes.length < 64; n++) if (primes.every((p) => n % p)) primes.push(n);
    const frac = (x) => ((x - Math.floor(x)) * 4294967296) >>> 0;
    const K = primes.map((p) => frac(Math.cbrt(p)));
    const H = primes.slice(0, 8).map((p) => frac(Math.sqrt(p)));
    const bytes = [...new TextEncoder().encode(text)];
    const bits = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    for (let i = 7; i >= 0; i--) bytes.push(Math.floor(bits / 2 ** (8 * i)) & 255);
    const rot = (x, n) => (x >>> n) | (x << (32 - n));
    for (let o = 0; o < bytes.length; o += 64) {
      const w = [];
      for (let i = 0; i < 64; i++) {
        if (i < 16) w[i] = (bytes[o + 4 * i] << 24) | (bytes[o + 4 * i + 1] << 16) | (bytes[o + 4 * i + 2] << 8) | bytes[o + 4 * i + 3];
        else {
          const a = w[i - 15], b = w[i - 2];
          w[i] = (w[i - 16] + (rot(a, 7) ^ rot(a, 18) ^ (a >>> 3)) + w[i - 7] + (rot(b, 17) ^ rot(b, 19) ^ (b >>> 10))) | 0;
        }
      }
      let [a, b, c, d, e, f, g, h] = H;
      for (let i = 0; i < 64; i++) {
        const t1 = (h + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
        const t2 = ((rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      [a, b, c, d, e, f, g, h].forEach((v, i) => { H[i] = (H[i] + v) >>> 0; });
    }
    return H.map((v) => (v >>> 0).toString(16).padStart(8, '0')).join('');
  }

  if (typeof module !== 'undefined') module.exports = { createShell };
  else root.createShell = createShell;
})(this);
