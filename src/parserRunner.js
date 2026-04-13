import { existsSync } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { files, pythonBin, projectRoot } from './config.js';

const execFileAsync = promisify(execFile);

async function canAccessFile(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function buildPythonCandidates() {
  const candidates = [];
  const seen = new Set();
  const addCandidate = async (command, args = []) => {
    if (!command || seen.has(`${command} ${args.join(' ')}`)) {
      return;
    }

    if (path.isAbsolute(command) && !(await canAccessFile(command))) {
      return;
    }

    seen.add(`${command} ${args.join(' ')}`);
    candidates.push({ command, args });
  };

  await addCandidate(pythonBin);

  if (process.platform === 'win32') {
    await addCandidate(path.join(projectRoot, 'venv', 'Scripts', 'python.exe'));
    await addCandidate(path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python310', 'python.exe'));
    await addCandidate('py');
    await addCandidate('python');
  } else {
    await addCandidate(path.join(projectRoot, 'venv', 'bin', 'python'));
    await addCandidate('python3');
    await addCandidate('python');
  }

  return candidates;
}

function parseParserStdout(stdout) {
  try {
    const parsed = JSON.parse(stdout);
    return {
      genshin: typeof parsed.genshin === 'string' ? parsed.genshin : '',
      hsr: typeof parsed.hsr === 'string' ? parsed.hsr : '',
      zzz: typeof parsed.zzz === 'string' ? parsed.zzz : '',
    };
  } catch (error) {
    throw new Error(`Parser returned invalid JSON: ${error.message}`);
  }
}

export async function runParserScript() {
  if (!existsSync(files.parserScript)) {
    throw new Error(`Python parser script not found: ${files.parserScript}`);
  }

  const candidates = await buildPythonCandidates();
  const failures = [];

  for (const candidate of candidates) {
    try {
      const { stdout, stderr } = await execFileAsync(
        candidate.command,
        [...candidate.args, files.parserScript],
        { maxBuffer: 1024 * 1024 * 4 },
      );

      if (stderr?.trim()) {
        for (const line of stderr.split(/\r?\n/u).map((entry) => entry.trim()).filter(Boolean)) {
          if (line.startsWith('[WARN]')) {
            console.warn(`[parser warn via ${candidate.command}] ${line}`);
            continue;
          }

          console.warn(`[parser stderr via ${candidate.command}] ${line}`);
        }
      }

      const payload = parseParserStdout(stdout);
      return {
        ...payload,
        runner: candidate.command,
      };
    } catch (error) {
      failures.push(`${candidate.command}: ${error.code || error.message}`);
    }
  }

  throw new Error(`Unable to start Python parser. Tried: ${failures.join(' | ')}`);
}
