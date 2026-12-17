// Ported from brittain-code@fa01d50fe707a9f72dfbad3550a56fe60effa14b:tools.js
'use strict';

// run_command and the destructive-command classifier.
// Pruned: the command sandbox wrapper (sandboxing is not in v1), run_project_check,
// and the process-management tools.

const { spawn } = require('child_process');
const { truncate } = require('./files');

// ---------- destructive-command classifier (Tier 2) ----------
// Commands matching these patterns ALWAYS require user approval, even when
// AUTO-APPROVE is on. File tools are fenced to the project directory, but the
// shell is not — this is the gate on the one unfenced door.
const DESTRUCTIVE_COMMAND_PATTERNS = [
  /\brm\b[^|;&]*\s-\w*[rf]/,                    // rm with -r or -f anywhere
  /\bsudo\b/,
  /\bgit\s+push\b.*(--force|-f\b)/,             // force push
  /\bgit\s+push\b/,                              // any push touches a remote
  /\bgit\s+reset\s+--hard\b/,
  /\bgit\s+clean\b/,
  /\bgit\s+checkout\s+\.\B/,                     // discard all working changes
  /\bchmod\b\s+-\w*R/,
  /\bchown\b/,
  /\b(curl|wget)\b[^|;&]*\|\s*(ba|z|da)?sh\b/,   // pipe a download into a shell
  /\bmkfs\b|\bdiskutil\b|\bdd\s+if=/,
  /\b(shutdown|reboot|halt)\b/,
  // CLI addition: a --yes replay used lsof | xargs kill on port 3000 and
  // stopped a process outside its project. Every process stop needs a human.
  /\b(?:kill|killall|pkill)\b/,
  /\bfuser\b[^|;&]*\s-k\b/,
  /\bkill(all)?\b\s+-9\s+-1\b/,
  /\blaunchctl\b|\bcrontab\b/,
  /\bnpm\s+(publish|unpublish)\b/,
  />\s*\/(?:etc|usr|bin|sbin|System|Library)\//,  // redirect into system paths
  // /dev is a system path, but the standard sinks are how ordinary read-only
  // commands silence noise (`2>/dev/null`) — flagging those made every such
  // command look destructive. Real device writes (`> /dev/disk0`) still match.
  />\s*\/dev\/(?!null\b|stdout\b|stderr\b|tty\b|fd\/)/,
  /\b(?:mv|cp|rm|rmdir|touch|tee)\b[^|;&]*\s(?:\/(?!tmp\/)|~\/(?!$))/, // mutate absolute/home paths outside the project
];

// Windows-native equivalents — cmd.exe and PowerShell spell all of the above
// differently, and a classifier tuned only for Unix syntax would give a false
// sense of safety on win32 (the one platform where run_command uses these).
const DESTRUCTIVE_COMMAND_PATTERNS_WIN = [
  /\bdel\b[^&|]*\/[sf]/i,                          // del /s or /f (recursive/force)
  /\bRemove-Item\b[^&|]*-Recurse/i,
  /\brd\b[^&|]*\/s/i,                                // rmdir /s
  /\bFormat-Volume\b|\bformat\b\s+[a-z]:/i,
  /\bDiskpart\b/i,
  /\bStop-Computer\b|\bRestart-Computer\b|\bshutdown\b\s+\/[rs]/i,
  /\bStop-Process\b[^&|]*-Force|\btaskkill\b[^&|]*\/f/i,
  /\b(?:Stop-Process|taskkill)\b/i,
  /\bSet-ExecutionPolicy\b/i,
  /\bnet\s+user\b|\bnet\s+localgroup\b/i,
  /\bicacls\b[^&|]*\/grant/i,
  /\bReg\s+(delete|add)\b/i,
  /\bSchtasks\b[^&|]*\/(create|delete)/i,
  /(?:iwr|Invoke-WebRequest|curl)\b[^&|]*\|\s*(?:iex|Invoke-Expression)/i, // pipe a download into execution
  /\bgit\s+push\b.*(--force|-f\b)/i,
  /\bgit\s+push\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\b/i,
  /\bnpm\s+(publish|unpublish)\b/i,
];

function isDestructiveCommand(command) {
  const c = String(command || '');
  const patterns = process.platform === 'win32' ? DESTRUCTIVE_COMMAND_PATTERNS_WIN : DESTRUCTIVE_COMMAND_PATTERNS;
  return patterns.some((re) => re.test(c));
}

const COMMAND_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 4_000_000;

// CLI addition: commands run with no terminal. The app's children never had
// one; in the CLI they inherited the user's, so `sudo` opened /dev/tty and read
// the password key by key while readline (raw mode, reading the same tty) took
// some of the keys: the password arrived short, the stolen keys were echoed in
// clear and sat in the prompt, one Enter from being sent to the model and saved
// to history. Reported as "the password is cut off after ~6 characters".
// So a command gets its own session (no controlling terminal) and an empty
// stdin: a password prompt fails at once instead of competing for keys, and the
// person runs that command themselves (docs/PLAN.md §1 rule 8).
// exec() cannot do this — it drops `detached` — hence spawn with a shell.
function runShell(command, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const detached = process.platform !== 'win32';
    let child;
    try {
      child = spawn(String(command), { cwd, shell: true, detached, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      resolve({ stdout: '', stderr: error.message, code: null, signal: null, timedOut: false, error });
      return;
    }
    const out = [];
    const err = [];
    let bytes = 0;
    let timedOut = false;
    let overflow = false;
    let settled = false;
    const stop = () => {
      // Its own process group: stop what it started too, not just the shell.
      try { if (detached) process.kill(-child.pid, 'SIGTERM'); else child.kill('SIGTERM'); }
      catch { try { child.kill('SIGTERM'); } catch {} }
    };
    const collect = (chunks) => (chunk) => {
      if (overflow) return;
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) { overflow = true; stop(); return; }
      chunks.push(chunk);
    };
    child.stdout.on('data', collect(out));
    child.stderr.on('data', collect(err));
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    const finish = (code, signal, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8') + (overflow ? `\n(output passed ${MAX_OUTPUT_BYTES / 1_000_000} MB; command stopped)` : ''),
        code, signal, timedOut, error,
      });
    };
    child.on('error', (error) => finish(null, null, error));
    child.on('close', (code, signal) => finish(code, signal, null));
  });
}

// What a program prints when it wanted a terminal to read a password from.
const NEEDS_TERMINAL = /a terminal is required to read the password|no tty present|askpass|\/dev\/tty\b.*(?:Device not configured|No such device or address)|(?:Device not configured|No such device or address).*\/dev\/tty\b|could not read (?:Username|Password)|terminal prompts disabled/i;
const NEEDS_TERMINAL_HINT = '\n(This command asked for a password or a terminal. run_command has neither: never put a password in a command. Ask the user to run it themselves, then continue.)';

function formatOutput(result) {
  let out = '';
  if (result.stdout) out += result.stdout;
  if (result.stderr) out += (out ? '\n--- stderr ---\n' : '') + result.stderr;
  return out;
}

async function runCommand(args, cwd) {
  const result = await runShell(args.command, cwd, COMMAND_TIMEOUT_MS);
  let out = formatOutput(result);
  if (result.error) out += (out ? '\n' : '') + `Error: ${result.error.message}`;
  else if (result.timedOut) out += '\n(command timed out after 60s)';
  else if (result.code !== 0) out += `\n(exit code ${result.code ?? 'signal ' + result.signal})`;
  if (NEEDS_TERMINAL.test(out)) out += NEEDS_TERMINAL_HINT;
  return truncate(out || '(no output)');
}

// CLI addition (/build): the same shell, but the exit status comes back as a
// number instead of a line appended to the output, so a task's Check is judged
// by what the process did, not by parsing text a program could print itself.
async function runCommandStatus(command, cwd, timeoutMs = 120_000) {
  const result = await runShell(command, cwd, timeoutMs);
  const ok = !result.error && !result.timedOut && result.code === 0;
  const code = ok ? 0 : (typeof result.code === 'number' && result.code !== 0 ? result.code : 1);
  return { ok, code, timedOut: result.timedOut, output: truncate(formatOutput(result) || '(no output)') };
}

module.exports = {
  COMMAND_TIMEOUT_MS,
  runCommandStatus,
  isDestructiveCommand,
  handlers: {
    run_command: runCommand,
  },
};
