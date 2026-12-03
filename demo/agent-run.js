// A real agent run, no human: headless Claude Code with only the tondavo MCP gets "broken on my phone"
// and has to find and fix the planted bug. Headless Chrome poses as the iPhone (iPhone UA and platform,
// no Notification, as in an iPhone Safari tab). Works on a copy of demo/; costs one Claude Code run (~$0.30).
//   node demo/agent-run.js
// 2026-12-02: fixed it in 40 s, 11 turns, $0.29 (logs -> the one-line fix -> checked on the phone).
const path = require('path'), fs = require('fs'), os = require('os');
const { spawn, execFileSync } = require('child_process');
const REPO = path.join(__dirname, '..');
const { waitFor, launchHeadlessChrome } = require(REPO + '/test/helpers');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tondavo-agent-'));
for (const f of ['index.html', 'app.js', 'server.js']) fs.copyFileSync(path.join(__dirname, f), path.join(work, f));
fs.writeFileSync(path.join(work, '.mcp.json'), JSON.stringify({ mcpServers: { tondavo: { command: process.execPath, args: [REPO + '/bin/tondavo.js', 'mcp'] } } }));
execFileSync('git', ['init', '-q'], { cwd: work });
execFileSync('git', ['add', '-A'], { cwd: work });
execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'planted'], { cwd: work });
const T = (...a) => execFileSync(process.execPath, [REPO + '/bin/tondavo.js', ...a], { cwd: work, encoding: 'utf8' });
(async () => {
  const app = spawn(process.execPath, [path.join(work, 'server.js'), '8201'], { stdio: 'ignore' });
  let out = '';
  const cli = spawn(process.execPath, [REPO + '/bin/tondavo.js', '8201', '--lan'], { cwd: work, stdio: ['ignore', 'pipe', 'pipe'] });
  cli.stdout.on('data', (c) => { out += c; }); cli.stderr.on('data', (c) => { out += c; });
  const chrome = await launchHeadlessChrome(fs.mkdtempSync(path.join(os.tmpdir(), 'agentchrome-')));
  try {
    await waitFor(() => fs.existsSync(path.join(work, '.tondavo', 'session.json')), 15000);
    const s = JSON.parse(fs.readFileSync(path.join(work, '.tondavo', 'session.json'), 'utf8'));
    await chrome.cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
    await chrome.cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await chrome.cdp('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1', platform: 'iPhone' });
    await chrome.cdp('Page.enable'); // addScriptToEvaluateOnNewDocument does nothing without it
    await chrome.cdp('Page.addScriptToEvaluateOnNewDocument', { source: 'delete window.Notification;' }); // iPhone Safari tab: no Notification
    await chrome.cdp('Page.navigate', { url: `http://127.0.0.1:${s.bridgePort}/__tondavo/open?k=${s.roomSecret}` });
    await waitFor(() => { try { return T('eval', 'document.title').length > 0; } catch { return false; } }, 20000, 500);
    console.log('PHONE BEFORE:', T('eval', 'document.body.innerText.slice(0, 200)').trim());
    const t0 = Date.now();
    const claude = spawn(process.env.CLAUDE_BIN || 'claude', ['-p', 'The meetups page is broken on my phone. Fix it.',
      '--mcp-config', path.join(work, '.mcp.json'), '--strict-mcp-config',
      '--allowedTools', 'mcp__tondavo', 'Read', 'Edit', 'Write', 'Glob', 'Grep',
      '--output-format', 'stream-json', '--verbose'], { cwd: work, stdio: ['ignore', 'pipe', 'pipe'] });
    const tx = fs.createWriteStream(path.join(work, 'transcript.jsonl'));
    claude.stdout.pipe(tx); claude.stderr.pipe(tx);
    const code = await new Promise((r) => claude.on('exit', r));
    console.log(`CLAUDE EXIT ${code} after ${Math.round((Date.now() - t0) / 1000)} s`);
    await new Promise((r) => setTimeout(r, 3000));
    console.log('PHONE AFTER:', T('eval', 'document.body.innerText.slice(0, 300)').trim());
    console.log(`Transcript: ${work}/transcript.jsonl\nDIFF:\n` + execFileSync('git', ['diff'], { cwd: work, encoding: 'utf8' }));
  } catch (e) { console.log('DRIVER FAILED', e.message, '\n', out); }
  finally { await chrome.close(); cli.kill(); app.kill(); }
})();
