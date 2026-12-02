import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { build as viteBuild } from 'vite';
import {
  deployPvpContracts,
  ENV_LOCAL_PATH,
  FileBackup,
  PVP_BROADCAST_PATH,
  REPO_ROOT,
  RPS_BROADCAST_PATH,
  startAnvil,
  type AnvilInstance,
  type DeployedPvp,
} from './chain.ts';
import { startE2eDatabase, truncatePvpTables, type E2eDatabase } from './db.ts';
import { startE2eHttpServer, type StartedHttpServer } from './http.ts';

export interface WorkerHandle {
  child: ChildProcess;
  logs: string[];
  stop: () => Promise<void>;
}

export class E2eHarness {
  private db: E2eDatabase | null = null;
  private anvil: AnvilInstance | null = null;
  private deployed: DeployedPvp | null = null;
  private http: StartedHttpServer | null = null;
  private browser: Browser | null = null;
  private builtEnvSignature: string | null = null;
  private workerBuilt = false;
  private activeWorkers = new Set<WorkerHandle>();
  private customCleanups = new Set<() => Promise<void> | void>();
  private broadcastBackup: FileBackup | null = null;
  private skipBuild = false;
  private teardownPromise: Promise<void> | null = null;

  setSkipBuild(val: boolean): void {
    this.skipBuild = val;
  }

  trackCleanup(fn: () => Promise<void> | void): () => void {
    this.customCleanups.add(fn);
    return () => {
      this.customCleanups.delete(fn);
    };
  }

  async ensureDb(): Promise<E2eDatabase> {
    if (!this.db) {
      this.db = await startE2eDatabase();
    }
    return this.db;
  }

  async ensureAnvil(): Promise<AnvilInstance> {
    if (!this.anvil) {
      this.anvil = await startAnvil();
    }
    return this.anvil;
  }

  async ensureDeployed(fresh = false): Promise<{ anvil: AnvilInstance; deployed: DeployedPvp }> {
    const anvil = await this.ensureAnvil();
    if (!this.deployed || fresh) {
      if (!this.broadcastBackup) {
        this.broadcastBackup = new FileBackup([PVP_BROADCAST_PATH, RPS_BROADCAST_PATH]);
      }
      this.deployed = deployPvpContracts(anvil.rpcUrl);
      this.builtEnvSignature = null;
    }
    return { anvil, deployed: this.deployed };
  }

  async redeployFresh(): Promise<{ anvil: AnvilInstance; deployed: DeployedPvp }> {
    const anvil = await this.ensureAnvil();
    if (!this.broadcastBackup) {
      this.broadcastBackup = new FileBackup([PVP_BROADCAST_PATH, RPS_BROADCAST_PATH]);
    }
    this.deployed = deployPvpContracts(anvil.rpcUrl);
    this.builtEnvSignature = null;
    return { anvil, deployed: this.deployed };
  }

  async ensureBuiltWeb(opts?: {
    chainId?: number;
    rpcUrl?: string;
    escrow?: string;
    usdc?: string;
  }): Promise<string> {
    const distWeb = join(REPO_ROOT, 'dist/web');
    const chainId = String(opts?.chainId ?? this.deployed?.chainId ?? 31337);
    const rpcUrl = opts?.rpcUrl ?? this.anvil?.rpcUrl ?? 'http://127.0.0.1:8545';
    const escrow = opts?.escrow ?? this.deployed?.escrow ?? '';
    const usdc = opts?.usdc ?? this.deployed?.usdc ?? '';
    const sig = `${chainId}|${rpcUrl}|${escrow}|${usdc}`;

    if (this.skipBuild && existsSync(join(distWeb, 'pvp.html'))) {
      return distWeb;
    }
    if (this.builtEnvSignature === sig && existsSync(join(distWeb, 'pvp.html'))) {
      return distWeb;
    }

    const envBackup = new FileBackup([ENV_LOCAL_PATH]);
    const prevEnv: Record<string, string | undefined> = {
      VITE_PVP_CHAIN_ID: process.env.VITE_PVP_CHAIN_ID,
      VITE_PVP_RPC_URL: process.env.VITE_PVP_RPC_URL,
      VITE_PVP_ESCROW_ADDRESS: process.env.VITE_PVP_ESCROW_ADDRESS,
      VITE_PVP_USDC_ADDRESS: process.env.VITE_PVP_USDC_ADDRESS,
    };

    try {
      process.env.VITE_PVP_CHAIN_ID = chainId;
      process.env.VITE_PVP_RPC_URL = rpcUrl;
      process.env.VITE_PVP_ESCROW_ADDRESS = escrow;
      process.env.VITE_PVP_USDC_ADDRESS = usdc;
      await viteBuild({
        configFile: join(REPO_ROOT, 'vite.config.ts'),
        logLevel: 'silent',
      });
      this.builtEnvSignature = sig;
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      envBackup.restore();
    }
    return distWeb;
  }

  async ensureBuiltWorker(): Promise<string> {
    const workerOut = join(REPO_ROOT, 'dist/chain-worker.mjs');
    if (this.skipBuild && existsSync(workerOut)) {
      return workerOut;
    }
    if (!this.workerBuilt || !existsSync(workerOut)) {
      execFileSync(
        process.execPath,
        [
          join(REPO_ROOT, 'node_modules/esbuild/bin/esbuild'),
          join(REPO_ROOT, 'src/chain-worker.ts'),
          '--bundle',
          '--platform=node',
          '--format=esm',
          `--outfile=${workerOut}`,
          '--external:pg',
          '--sourcemap',
          '--banner:js=import { createRequire } from \'node:module\'; const require = createRequire(import.meta.url);',
        ],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      this.workerBuilt = true;
    }
    return workerOut;
  }

  async ensureBuiltServer(): Promise<string> {
    const serverOut = join(REPO_ROOT, 'dist/server.mjs');
    if (this.skipBuild && existsSync(serverOut)) {
      return serverOut;
    }
    if (!existsSync(serverOut)) {
      execFileSync(
        process.execPath,
        [
          join(REPO_ROOT, 'node_modules/esbuild/bin/esbuild'),
          join(REPO_ROOT, 'src/index.ts'),
          '--bundle',
          '--platform=node',
          '--format=esm',
          `--outfile=${serverOut}`,
          '--packages=external',
          '--sourcemap',
        ],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
    }
    return serverOut;
  }

  async ensureHttp(opts?: {
    withStatic?: boolean;
    rpsRpcUrl?: string;
    pvpRpcUrl?: string;
  }): Promise<StartedHttpServer> {
    if (this.http) {
      await this.http.close();
      this.http = null;
    }
    const db = await this.ensureDb();
    const staticDir = opts?.withStatic ? await this.ensureBuiltWeb() : undefined;
    this.http = await startE2eHttpServer(db, {
      ...(staticDir ? { staticDir } : {}),
      ...(opts?.rpsRpcUrl ? { rpsRpcUrl: opts.rpsRpcUrl } : {}),
      ...(opts?.pvpRpcUrl ? { pvpRpcUrl: opts.pvpRpcUrl } : {}),
    });
    return this.http;
  }

  async ensureBrowser(): Promise<Browser> {
    if (!this.browser) {
      this.browser = await chromium.launch({ headless: true });
    }
    return this.browser;
  }

  async startWorker(opts: {
    databaseUrl?: string;
    chainId?: number;
    rpcUrl?: string;
    escrowAddress?: string;
    usdcAddress?: string;
    submitterKey: string;
    pollMs?: number;
    startBlock?: number;
    envOverrides?: Record<string, string | undefined>;
  }): Promise<WorkerHandle> {
    const workerPath = await this.ensureBuiltWorker();
    const db = await this.ensureDb();
    const anvil = await this.ensureAnvil();
    const deployed = this.deployed ?? (await this.ensureDeployed()).deployed;

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PVP_DATABASE_URL: opts.databaseUrl ?? db.pvpUrl,
      PVP_CHAIN_ID: String(opts.chainId ?? deployed.chainId),
      PVP_RPC_URL: opts.rpcUrl ?? anvil.rpcUrl,
      PVP_ESCROW_ADDRESS: opts.escrowAddress ?? deployed.escrow,
      PVP_USDC_ADDRESS: opts.usdcAddress ?? deployed.usdc,
      PVP_SUBMITTER_KEY: opts.submitterKey,
      PVP_WORKER_POLL_MS: String(opts.pollMs ?? 200),
      PVP_START_BLOCK: String(opts.startBlock ?? 0),
    };
    if (opts.envOverrides) {
      for (const [k, v] of Object.entries(opts.envOverrides)) {
        if (v === undefined) delete childEnv[k];
        else childEnv[k] = v;
      }
    }

    const child = spawn(process.execPath, [workerPath], {
      cwd: REPO_ROOT,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const logs: string[] = [];
    child.stdout?.on('data', (chunk: Buffer) => logs.push(chunk.toString('utf8')));
    child.stderr?.on('data', (chunk: Buffer) => logs.push(chunk.toString('utf8')));

    const handle: WorkerHandle = {
      child,
      logs,
      stop: async () => {
        this.activeWorkers.delete(handle);
        if (child.exitCode !== null || child.killed) return;
        child.kill('SIGTERM');
        await new Promise<void>((resolveStop) => {
          const timer = setTimeout(() => {
            if (child.exitCode === null) child.kill('SIGKILL');
            resolveStop();
          }, 4000);
          child.once('exit', () => {
            clearTimeout(timer);
            resolveStop();
          });
        });
      },
    };
    this.activeWorkers.add(handle);
    return handle;
  }

  async stopAllWorkers(): Promise<void> {
    for (const w of Array.from(this.activeWorkers)) {
      await w.stop();
    }
  }

  async resetPvpDb(): Promise<void> {
    if (this.db) {
      await truncatePvpTables(this.db.pvpPool);
    }
  }

  async teardown(): Promise<void> {
    if (this.teardownPromise) return this.teardownPromise;
    this.teardownPromise = (async () => {
      for (const cleanup of Array.from(this.customCleanups).reverse()) {
        try {
          await cleanup();
        } catch {
          // Best-effort cleanup during teardown.
        }
      }
      this.customCleanups.clear();
      await this.stopAllWorkers();
      if (this.http) {
        await this.http.close().catch(() => undefined);
        this.http = null;
      }
      if (this.browser) {
        await this.browser.close().catch(() => undefined);
        this.browser = null;
      }
      if (this.anvil) {
        await this.anvil.stop().catch(() => undefined);
        this.anvil = null;
      }
      if (this.db) {
        await this.db.stop().catch(() => undefined);
        this.db = null;
      }
      if (this.broadcastBackup) {
        this.broadcastBackup.restore();
        this.broadcastBackup = null;
      }
    })();
    try {
      await this.teardownPromise;
    } finally {
      this.teardownPromise = null;
    }
  }
}

export const harness = new E2eHarness();
