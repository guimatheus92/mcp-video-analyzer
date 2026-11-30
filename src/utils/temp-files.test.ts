import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import type * as NodeFsPromises from 'node:fs/promises';
import { rm } from 'node:fs/promises';
import type * as NodeOs from 'node:os';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REPO_ROOT } from '../../test/helpers/index.js';
import {
  cleanupTempDir,
  createTempDir,
  getTempFilePath,
  persistentCacheDir,
  pruneTempDir,
  withTempDir,
} from './temp-files.js';

// cacheRoot() branches on homedir() + process.platform + env; stub all three so
// every branch is covered on every host instead of only the runner's own.
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof NodeOs>()),
  homedir: vi.fn(() => '/home/u'),
}));

// Real rm by default; a test swaps in a failing one for the paths it chooses.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFsPromises>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

const CLEANUP_FAILED =
  'Temporary files could not be removed; cleanup will be retried when the server exits.\n';

const realFs = await vi.importActual<typeof NodeFsPromises>('node:fs/promises');

/** Make `rm` reject with EBUSY for paths matching `match`; everything else is really removed. */
function failRmFor(match: (path: string) => boolean): void {
  vi.mocked(rm).mockImplementation(async (path, opts) => {
    if (match(String(path))) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return realFs.rm(path, opts);
  });
}

const dirsToClean: string[] = [];

afterEach(async () => {
  vi.mocked(rm).mockImplementation(realFs.rm);
  vi.restoreAllMocks();
  for (const dir of dirsToClean) {
    await cleanupTempDir(dir).catch(() => undefined);
  }
  dirsToClean.length = 0;
});

describe('createTempDir', () => {
  it('creates a directory on disk', async () => {
    const dir = await createTempDir();
    dirsToClean.push(dir);

    expect(existsSync(dir)).toBe(true);
  });

  it('creates directories with the given prefix', async () => {
    const dir = await createTempDir('test-prefix-');
    dirsToClean.push(dir);

    expect(dir).toContain('test-prefix-');
  });
});

describe('cleanupTempDir', () => {
  it('removes the directory and its contents', async () => {
    const dir = await createTempDir();
    const filePath = join(dir, 'test.txt');
    writeFileSync(filePath, 'hello');

    expect(existsSync(filePath)).toBe(true);

    await cleanupTempDir(dir);

    expect(existsSync(dir)).toBe(false);
  });

  it('on a failed rm: rejects and writes one fixed, path-free stderr line', async () => {
    const dir = await createTempDir();
    dirsToClean.push(dir);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    failRmFor((p) => p === dir);

    await expect(cleanupTempDir(dir)).rejects.toThrow('busy');
    expect(stderr.mock.calls).toEqual([[CLEANUP_FAILED]]);
    expect(existsSync(dir)).toBe(true);
  });

  it('writes nothing to stderr when removal succeeds', async () => {
    const dir = await createTempDir();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    await cleanupTempDir(dir);
    expect(stderr).not.toHaveBeenCalled();
    expect(existsSync(dir)).toBe(false);
  });

  it('does not throw on double cleanup', async () => {
    const dir = await createTempDir();
    await cleanupTempDir(dir);
    await expect(cleanupTempDir(dir)).resolves.toBeUndefined();
  });
});

describe('persistentCacheDir', () => {
  // cacheRoot() has more branches than any one host executes: CI is ubuntu +
  // windows, so the darwin branch would otherwise run on ZERO machines, and the
  // security-relevant no-home fallback on none at all. Stub the inputs instead
  // of asserting a property of whichever branch the runner happened to pick —
  // the previous ambient assertion also went red in any HOME-less container,
  // for a fallback temp-files.ts documents as deliberate.
  const realPlatform = process.platform;
  const setPlatform = (value: string) =>
    Object.defineProperty(process, 'platform', { value, configurable: true });

  afterEach(() => {
    setPlatform(realPlatform);
    vi.unstubAllEnvs();
    vi.mocked(homedir).mockReturnValue('/home/u');
  });

  it.each([
    ['linux', '/home/u', join('/home/u', '.cache')],
    ['darwin', '/Users/u', join('/Users/u', 'Library', 'Caches')],
    ['win32', '/home/u', join('/home/u', 'AppData', 'Local')],
  ])('resolves the per-user cache dir on %s', (platform, home, expectedRoot) => {
    setPlatform(platform);
    vi.mocked(homedir).mockReturnValue(home);
    vi.stubEnv('MCP_CACHE_DIR', '');
    vi.stubEnv('XDG_CACHE_HOME', '');
    vi.stubEnv('LOCALAPPDATA', '');

    expect(persistentCacheDir('tessdata')).toBe(
      join(expectedRoot, 'mcp-video-analyzer', 'tessdata'),
    );
  });

  it('honours an absolute MCP_CACHE_DIR over everything else', () => {
    setPlatform('linux');
    vi.stubEnv('MCP_CACHE_DIR', '/opt/cache');
    vi.stubEnv('XDG_CACHE_HOME', '/xdg');
    expect(persistentCacheDir('tessdata')).toBe(
      join('/opt/cache', 'mcp-video-analyzer', 'tessdata'),
    );
  });

  it('honours an absolute XDG_CACHE_HOME on linux', () => {
    setPlatform('linux');
    vi.stubEnv('MCP_CACHE_DIR', '');
    vi.stubEnv('XDG_CACHE_HOME', '/xdg');
    expect(persistentCacheDir('tessdata')).toBe(join('/xdg', 'mcp-video-analyzer', 'tessdata'));
  });

  it.each(['MCP_CACHE_DIR', 'XDG_CACHE_HOME'])(
    'ignores a relative %s rather than resolving it against the cwd',
    (name) => {
      // The XDG spec requires a non-absolute value to be ignored, and a relative
      // root would put tessdata + frames under whatever dir the CLI was launched
      // from — the npx-pollutes-the-project-dir bug cachePath exists to prevent.
      setPlatform('linux');
      vi.stubEnv('MCP_CACHE_DIR', '');
      vi.stubEnv('XDG_CACHE_HOME', '');
      vi.stubEnv(name, '.cache');

      const dir = persistentCacheDir('tessdata');
      expect(isAbsolute(dir)).toBe(true);
      expect(dir).toBe(join('/home/u', '.cache', 'mcp-video-analyzer', 'tessdata'));
    },
  );

  it.each([
    ['an empty home', ''],
    ['a home of "/"', '/'],
  ])('falls back to a uid-keyed temp dir for %s', (_label, home) => {
    // Deliberate last resort, pinned so nobody "fixes" it into a cwd write or a
    // throw. It is uid-keyed rather than a fixed name so two users on one host
    // cannot collide — MCP_CACHE_DIR is the documented way out.
    setPlatform('linux');
    vi.stubEnv('MCP_CACHE_DIR', '');
    vi.stubEnv('XDG_CACHE_HOME', '');
    vi.mocked(homedir).mockReturnValue(home);

    const dir = persistentCacheDir('tessdata');
    expect(dir.startsWith(tmpdir())).toBe(true);
    expect(dir).toContain('mcp-cache-u');
  });

  it('survives homedir() throwing, which is what it does with no passwd entry', () => {
    // os.homedir() raises ERR_SYSTEM_ERROR rather than returning '' when $HOME
    // is unset and the uid has no passwd entry — the exact container shape the
    // fallback is for, so it must not escape as an exception.
    setPlatform('linux');
    vi.stubEnv('MCP_CACHE_DIR', '');
    vi.stubEnv('XDG_CACHE_HOME', '');
    vi.mocked(homedir).mockImplementation(() => {
      throw new Error('ERR_SYSTEM_ERROR: uv_os_homedir returned ENOENT');
    });

    expect(() => persistentCacheDir('tessdata')).not.toThrow();
    expect(persistentCacheDir('tessdata')).toContain('mcp-cache-u');
  });

  it('appends segments under one shared root', () => {
    expect(persistentCacheDir('a', 'b')).toBe(join(persistentCacheDir('a'), 'b'));
  });
});

describe('getTempFilePath', () => {
  it('returns a path inside the temp dir', async () => {
    const dir = await createTempDir();
    dirsToClean.push(dir);

    const filePath = getTempFilePath(dir, 'frame_001.jpg');
    expect(filePath).toBe(join(dir, 'frame_001.jpg'));
  });
});

describe('withTempDir', () => {
  it('removes the dir after the callback resolves', async () => {
    let seen = '';
    const value = await withTempDir(async (dir) => {
      seen = dir;
      writeFileSync(join(dir, 'frame.jpg'), 'x');
      expect(existsSync(dir)).toBe(true);
      return 42;
    });
    expect(value).toBe(42);
    expect(existsSync(seen)).toBe(false);
  });

  it('removes the dir when the callback throws, and rethrows', async () => {
    let seen = '';
    await expect(
      withTempDir(async (dir) => {
        seen = dir;
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(existsSync(seen)).toBe(false);
  });
});

describe('process-exit sweep', () => {
  // Runs the real module in a child process: the sweep only matters when the
  // process actually ends.
  const MODULE = pathToFileURL(join(REPO_ROOT, 'src', 'utils', 'temp-files.ts')).href;

  interface ChildRun {
    dir: string;
    lines: string[];
    code: number | null;
  }

  /** `body` runs after the module is imported, and must print the temp dir as its first line. */
  function runChild(
    body: string,
    opts: { sigterm?: boolean; prelude?: string } = {},
  ): Promise<ChildRun> {
    const script = `
      ${opts.prelude ?? ''}
      const { createTempDir, withTempDir } = await import(${JSON.stringify(MODULE)});
      const { writeFileSync } = await import('node:fs');
      ${body}
      ${opts.sigterm ? 'setInterval(() => {}, 1000);' : ''}
    `;
    return new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '--eval', script],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
        if (opts.sigterm && stdout.endsWith('\n')) child.kill('SIGTERM');
      });
      child.on('error', reject);
      child.on('close', (code) => {
        const lines = stdout.split('\n').filter(Boolean);
        // An empty `dir` would make the existsSync checks pass vacuously.
        if (!lines[0]?.includes('mcp-video-')) {
          reject(new Error(`child printed no temp dir: ${stderr}`));
        } else resolve({ dir: lines[0], lines, code });
      });
    });
  }

  const LIVE_DIR = `
    const dir = await createTempDir();
    writeFileSync(dir + '/frame.jpg', 'x');
    process.stdout.write(dir + '\\n');
  `;

  it('removes live temp dirs on a normal exit', async () => {
    const { dir } = await runChild(LIVE_DIR);
    expect(existsSync(dir)).toBe(false);
  });

  // Windows has no POSIX signals: `child.kill('SIGTERM')` terminates the
  // process outright and no handler runs, so there is nothing to test there.
  it.skipIf(process.platform === 'win32')(
    'removes live temp dirs on SIGTERM and still exits with 128+15',
    async () => {
      const { dir, code } = await runChild(LIVE_DIR, { sigterm: true });
      expect(existsSync(dir)).toBe(false);
      expect(code).toBe(143);
    },
  );

  it('a dir whose cleanup failed is still removed by the exit sweep', async () => {
    // Every async rm() fails like a held file on Windows; the sync rmSync the
    // exit sweep uses is untouched, so it can still remove the dir.
    const prelude = `
      const { createRequire, syncBuiltinESMExports } = await import('node:module');
      const fsp = createRequire(process.cwd() + '/')('node:fs/promises');
      globalThis.rmCalls = 0;
      fsp.rm = async () => {
        globalThis.rmCalls++;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      };
      syncBuiltinESMExports();
    `;
    const body = `
      const value = await withTempDir(async (dir) => {
        writeFileSync(dir + '/frame.jpg', 'x');
        process.stdout.write(dir + '\\n');
        return 'content-ready';
      });
      process.stdout.write(value + ' ' + globalThis.rmCalls + '\\n');
    `;
    const { dir, lines, code } = await runChild(body, { prelude });
    expect(code).toBe(0);
    expect(lines[1]).toBe('content-ready 1'); // cleanup was attempted, and failed
    expect(existsSync(dir)).toBe(false);
  });
});

describe('pruneTempDir', () => {
  it('keeps only the listed files, including ones in subdirectories', async () => {
    const dir = await createTempDir();
    dirsToClean.push(dir);
    for (const f of ['video.mp4', 'audio.wav', 'scene_001.jpg', 'opt_scene_001.jpg']) {
      writeFileSync(join(dir, f), 'x');
    }
    mkdirSync(join(dir, 'burst-a'));
    writeFileSync(join(dir, 'burst-a', 'keep.jpg'), 'x');
    writeFileSync(join(dir, 'burst-a', 'drop.jpg'), 'x');
    mkdirSync(join(dir, 'empty-sub'));

    await pruneTempDir(dir, [join(dir, 'opt_scene_001.jpg'), join(dir, 'burst-a', 'keep.jpg')]);

    expect(readdirSync(dir).sort()).toEqual(['burst-a', 'opt_scene_001.jpg']);
    expect(readdirSync(join(dir, 'burst-a'))).toEqual(['keep.jpg']);
  });

  it('keeps going past an undeletable file, and warns once on stderr', async () => {
    const dir = await createTempDir();
    dirsToClean.push(dir);
    for (const f of ['a-held.mp4', 'b-video.mp4', 'c-audio.wav', 'keep.jpg']) {
      writeFileSync(join(dir, f), 'x');
    }
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    failRmFor((p) => p.endsWith('a-held.mp4'));

    await expect(pruneTempDir(dir, [join(dir, 'keep.jpg')])).resolves.toBeUndefined();

    expect(readdirSync(dir).sort()).toEqual(['a-held.mp4', 'keep.jpg']);
    expect(stderr.mock.calls).toEqual([[CLEANUP_FAILED]]);
  });

  it('empties the dir when nothing is kept', async () => {
    const dir = await createTempDir();
    dirsToClean.push(dir);
    writeFileSync(join(dir, 'video.mp4'), 'x');

    await pruneTempDir(dir, []);

    expect(existsSync(dir)).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  });
});
