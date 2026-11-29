import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { fileURLToPath } from 'url';
import { ContainerModule, inject, injectable } from '@theia/core/shared/inversify';
import { ConnectionHandler, RpcConnectionHandler } from '@theia/core/lib/common/messaging';
import { BackendApplicationContribution } from '@theia/core/lib/node/backend-application';
import { ClaudeAuthStatus, LAUNCHER_SERVICE_PATH, LauncherClient, LauncherService, SidecarStatus } from '../common/index.js';
import { SidecarProcess } from './sidecar-process.js';

/** 창(연결)마다 하나. 사이드카 프로세스는 앱 전체에서 하나를 같이 쓴다. */
@injectable()
class LauncherServiceImpl implements LauncherService {
    @inject(SidecarProcess) protected readonly sidecar: SidecarProcess;
    protected client: LauncherClient | undefined;
    protected disposeListener: { dispose(): void } | undefined;

    setClient(client: LauncherClient | undefined): void {
        this.client = client;
        this.disposeListener?.dispose();
        this.disposeListener = client
            ? this.sidecar.onNotification(n => this.client?.onSidecarNotification(n.method, n.params))
            : undefined;
    }

    call<T>(method: string, params?: object): Promise<T> {
        return this.sidecar.call<T>(method, params);
    }

    async status(): Promise<SidecarStatus> {
        try {
            await this.sidecar.call('ping');
        } catch {
            // status()에 오류 메시지가 담긴다
        }
        return this.sidecar.status();
    }

    async bundledClaudeSdkCli(): Promise<string | undefined> {
        // 앱의 node_modules 에서 @anthropic-ai/claude-agent-sdk/sdk.mjs 를 찾는다.
        // Theia는 지정 경로가 있는 폴더의 sdk.mjs 를 불러오므로 sdk.mjs 경로 자체를 넘긴다.
        let dir = path.dirname(fileURLToPath(import.meta.url));
        for (let i = 0; i < 10; i++) {
            const sdk = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs');
            if (fs.existsSync(sdk)) {
                return sdk;
            }
            const parent = path.dirname(dir);
            if (parent === dir) {
                break;
            }
            dir = parent;
        }
        return undefined;
    }

    /**
     * Claude Code CLI 실행 파일: SDK 옆의 플랫폼 패키지 @anthropic-ai/claude-agent-sdk-<os>-<arch>[-musl]/claude(.exe).
     * (SDK 0.3.x 는 네이티브 claude 를 실행한다. 이 CLI 에 `auth login|status|logout` 이 있다 — 로그인 정보는 SDK 가 쓰는 것과 같은 곳)
     */
    async claudeCli(): Promise<string | undefined> {
        const sdk = await this.bundledClaudeSdkCli();
        if (!sdk) {
            return undefined;
        }
        const scope = path.dirname(path.dirname(sdk));          // …/node_modules/@anthropic-ai
        const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
        const os = process.platform === 'win32' ? 'win32' : process.platform;
        for (const suffix of ['', '-musl']) {
            const p = path.join(scope, `claude-agent-sdk-${os}-${process.arch}${suffix}`, exe);
            if (fs.existsSync(p)) {
                return p;
            }
        }
        return undefined;
    }

    async claudeAuthStatus(): Promise<ClaudeAuthStatus> {
        const cli = await this.claudeCli();
        if (!cli) {
            return { cli: false, loggedIn: false, error: '앱에 들어 있는 Claude Code CLI 를 찾지 못했습니다.' };
        }
        return new Promise(resolve => {
            execFile(cli, ['auth', 'status', '--json'], { timeout: 20_000, windowsHide: true, env: { ...process.env, NODE_OPTIONS: '' } },
                (err, stdout, stderr) => {
                    const text = String(stdout ?? '').trim();
                    try {
                        const j = JSON.parse(text.slice(text.indexOf('{')));
                        const who = [j.email ?? j.account?.email ?? j.emailAddress, j.authMethod ?? j.method ?? j.subscriptionType]
                            .filter(Boolean).join(' · ');
                        resolve({ cli: true, loggedIn: !!(j.loggedIn ?? j.logged_in ?? j.authenticated), detail: who || undefined });
                    } catch {
                        resolve({ cli: true, loggedIn: false, error: (String(stderr ?? '') || err?.message || text || '상태를 읽지 못했습니다').slice(0, 300) });
                    }
                });
        });
    }

    dispose(): void {
        this.disposeListener?.dispose();
    }
}

@injectable()
class SidecarLifecycle implements BackendApplicationContribution {
    @inject(SidecarProcess) protected readonly sidecar: SidecarProcess;
    onStop(): void {
        this.sidecar.dispose();
    }
}

export default new ContainerModule(bind => {
    bind(SidecarProcess).toSelf().inSingletonScope();
    bind(SidecarLifecycle).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(SidecarLifecycle);
    bind(LauncherServiceImpl).toSelf();
    bind(ConnectionHandler).toDynamicValue(ctx =>
        new RpcConnectionHandler<LauncherClient>(LAUNCHER_SERVICE_PATH, client => {
            const service = ctx.container.get(LauncherServiceImpl);
            service.setClient(client);
            client.onDidCloseConnection(() => service.dispose());
            return service;
        })
    ).inSingletonScope();
});
