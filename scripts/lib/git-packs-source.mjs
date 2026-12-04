/**
 * CNB git 版本包数据源（与 QuarkShareSource 相同的接口，可直接替换）。
 *
 * 数据源：CNB 仓库 `project-baka86/mai-charts` 的 `packs/<版本包>/<曲目>/maidata.txt`
 * ——这才是谱面数据的权威来源（README：「谱面数据来自 mai-charts（CNB）」），
 * 夸克分享盘只是同一批版本包的镜像分发。2026-11-03 前后夸克下载直链环节
 * 变更（Range 请求 HTTP 412），分享盘路径整体失效，故改为直接读 git 仓库。
 *
 * 实现：partial clone（--filter=blob:none --no-checkout）只拉 tree，
 * sparse checkout 只检出 `packs/**\/maidata.txt`（谱面本体，几十 MB），
 * 音频 / 曲绘 / 视频不落盘。匿名可读（公开仓库），无需任何凭据。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_PACKS_REPO = 'https://cnb.cool/project-baka86/mai-charts.git';

export class GitPacksSource {
  /**
   * @param {{ repo?: string, ref?: string, workDir: string, logger?: (msg: string) => void }} options
   */
  constructor(options = {}) {
    this.mode = 'git';
    this.repo = options.repo ?? process.env.ADX_PACKS_REPO ?? DEFAULT_PACKS_REPO;
    this.ref = options.ref ?? process.env.ADX_PACKS_REF ?? 'main';
    this.workDir = options.workDir;
    this.logger = options.logger ?? (() => {});
    this.maxBuffer = 256 * 1024 * 1024;
    this.readyPromise = null;
    /** @type {Map<string, { path: string, sha: string, size: number }[]> | null} packDir -> 该包全部文件 */
    this.treeByPack = null;
  }

  async git(args, options = {}) {
    const { stdout } = await execFileAsync('git', ['-c', 'core.quotePath=false', ...args], {
      cwd: options.cwd ?? this.workDir,
      maxBuffer: this.maxBuffer,
      encoding: options.encoding ?? 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return stdout;
  }

  ensureReady() {
    if (!this.readyPromise) this.readyPromise = this.prepare();
    return this.readyPromise;
  }

  async prepare() {
    if (!this.workDir) throw new Error('GitPacksSource 缺少 workDir');
    if (!fs.existsSync(path.join(this.workDir, '.git'))) {
      fs.mkdirSync(path.dirname(this.workDir), { recursive: true });
      await execFileAsync(
        'git',
        ['clone', '--filter=blob:none', '--no-checkout', '--depth', '1', '--branch', this.ref, this.repo, this.workDir],
        {
          maxBuffer: this.maxBuffer,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        },
      );
    } else {
      await this.git(['fetch', '--depth', '1', 'origin', this.ref]);
      await this.git(['update-ref', `refs/remotes/origin/${this.ref}`, 'FETCH_HEAD']);
    }
    // 只检出 maidata.txt：checkout 时 git 会把这批 blob 一次性批量补齐
    await this.git(['sparse-checkout', 'init', '--no-cone']);
    await this.git(['sparse-checkout', 'set', 'packs/**/maidata.txt']);
    await this.git(['checkout', '-f', `origin/${this.ref}`]);
    this.logger(`packs 数据源：${this.repo}@${this.ref}（partial clone + sparse checkout）`);
  }

  /** 递归列出 packs/ 下全部文件，按版本包目录分组（结果缓存）。 */
  async tree() {
    await this.ensureReady();
    if (this.treeByPack) return this.treeByPack;
    // 注意：不要用 `ls-tree -l`——partial clone 下它为算 blob 大小会把全部 blob
    // （含 mp3/mp4，十几 GB）逐个从 promisor 拉下来。大小字段对本数据源无用，置 0。
    const out = await this.git(['ls-tree', '-r', '-z', `origin/${this.ref}`, '--', 'packs']);
    /** @type {Map<string, { path: string, sha: string, size: number }[]>} */
    const byPack = new Map();
    for (const record of out.split('\0')) {
      if (!record) continue;
      const tab = record.indexOf('\t');
      if (tab < 0) continue;
      const meta = record.slice(0, tab).trim().split(/\s+/);
      const filePath = record.slice(tab + 1);
      // <mode> <type> <sha>
      if (meta[1] !== 'blob') continue;
      const segments = filePath.split('/');
      if (segments.length < 3 || segments[0] !== 'packs') continue;
      const packDir = segments[1];
      const list = byPack.get(packDir) ?? [];
      list.push({ path: filePath, sha: meta[2], size: 0 });
      byPack.set(packDir, list);
    }
    this.treeByPack = byPack;
    return byPack;
  }

  /** 与 QuarkShareSource.listFiles 对齐：返回版本包文件列表（name 形如 `28. MAGiCAL.zip`）。 */
  async listFiles() {
    const byPack = await this.tree();
    const files = [];
    for (const [packDir, entries] of byPack) {
      const size = entries.reduce((sum, entry) => sum + entry.size, 0);
      files.push({ name: `${packDir}.zip`, size, fid: packDir });
    }
    return files;
  }

  /**
   * 与 QuarkShareSource.readCentralDirectory 对齐：列出包内全部 maidata.txt 条目。
   * entry.name 形如 `<包目录>/<曲目目录>/maidata.txt`（调用方按倒数第二段取曲目目录名）。
   */
  async readCentralDirectory(pack) {
    const byPack = await this.tree();
    const entries = (byPack.get(pack.fid) ?? [])
      .filter((entry) => entry.path.endsWith('/maidata.txt'))
      .map((entry) => ({
        name: entry.path.slice('packs/'.length),
        path: entry.path,
        sha: entry.sha,
      }));
    return { source: this, entries };
  }

  /** 读取一个 maidata 条目（sparse checkout 已落盘；缺失时回退到按 sha 懒加载 blob）。 */
  async readEntry(_source, entry) {
    const localPath = path.join(this.workDir, entry.path);
    try {
      return await fs.promises.readFile(localPath);
    } catch {
      const { stdout } = await execFileAsync('git', ['-c', 'core.quotePath=false', 'cat-file', 'blob', entry.sha], {
        cwd: this.workDir,
        maxBuffer: this.maxBuffer,
        encoding: 'buffer',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
    }
  }
}
