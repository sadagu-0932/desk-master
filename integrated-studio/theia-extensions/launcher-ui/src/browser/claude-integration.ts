import { inject, injectable } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { StatusBar, StatusBarAlignment } from '@theia/core/lib/browser/status-bar/status-bar';
import { QuickInputService, QuickPickItem } from '@theia/core/lib/browser/quick-input';
import { TabBarToolbarContribution, TabBarToolbarRegistry } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { Widget } from '@theia/core/lib/browser/widgets';
import { Command, CommandContribution, CommandRegistry, CommandService } from '@theia/core/lib/common/command';
import { MessageService } from '@theia/core/lib/common/message-service';
import { PreferenceService, PreferenceScope } from '@theia/core/lib/common/preferences';
import { ChatService } from '@theia/ai-chat/lib/common/chat-service';
import { TerminalService } from '@theia/terminal/lib/browser/base/terminal-service';
import { InstanceManager } from 'integrated-studio-launcher-core/lib/browser';
import { ClaudeAuthStatus, LauncherService, TaskCommandIds, WorkMode } from 'integrated-studio-launcher-core/lib/common';

const CATEGORY = '통합 작업실';
const CHAT_VIEW_ID = 'chat-view-widget';
const CHAT_TOGGLE = 'aiChat:toggle';
const SDK_PATH_PREF = 'ai-features.claudeCode.executablePath';
const DEFAULT_AGENT_PREF = 'ai-features.chat.defaultChatAgent';

const MODES: { id: WorkMode; label: string; detail: string }[] = [
    { id: 'datapack', label: '데이터팩', detail: 'datapacks/ 안만 수정 · 셸 명령 금지' },
    { id: 'mod', label: 'Fabric 모드', detail: 'mods-src/ 안만 수정 · ./gradlew build 만 허용' },
    { id: 'resourcepack', label: '리소스팩', detail: 'resourcepacks/ 안만 수정 · 원본 대신 "Claude 제안" 새 파일' },
    { id: 'plugin', label: 'Paper 플러그인', detail: 'plugins-src/ 안만 수정 · ./gradlew build 만 허용' },
];

export namespace ClaudeCommands {
    export const OPEN: Command = { id: 'studio.claude.open', category: CATEGORY, label: 'Claude 패널 열기' };
    export const APPLY_RELOAD: Command = { id: TaskCommandIds.CLAUDE_APPLY_RELOAD, category: CATEGORY, label: 'Claude 변경 적용 후 /reload', iconClass: 'codicon codicon-check-all' };
    export const WORK_MODE: Command = { id: TaskCommandIds.CLAUDE_WORK_MODE, category: CATEGORY, label: 'Claude 작업 종류 바꾸기' };
    export const LOGIN: Command = { id: 'studio.claude.login', category: CATEGORY, label: 'Claude 로그인' };
    export const LOGOUT: Command = { id: 'studio.claude.logout', category: CATEGORY, label: 'Claude 로그아웃' };
    export const AUTH_STATUS: Command = { id: 'studio.claude.authStatus', category: CATEGORY, label: 'Claude 로그인 상태 확인' };
}

/**
 * Claude 패널(@theia/ai-claude-code) 연동.
 * - 작업 디렉터리: Theia가 작업 공간 첫 루트를 쓰므로 "작업실에서 열기"로 인스턴스 폴더를 열면 그 폴더가 된다.
 * - 작업 종류 칩: 인스턴스의 .claude/settings.json(허용 도구)과 .claude/studio-mode.md(추가 지시)를 바꾼다.
 */
@injectable()
export class ClaudeIntegration implements FrontendApplicationContribution, CommandContribution, TabBarToolbarContribution {
    @inject(InstanceManager) protected readonly manager: InstanceManager;
    @inject(LauncherService) protected readonly launcher: LauncherService;
    @inject(PreferenceService) protected readonly preferences: PreferenceService;
    @inject(StatusBar) protected readonly statusBar: StatusBar;
    @inject(QuickInputService) protected readonly quickInput: QuickInputService;
    @inject(CommandService) protected readonly commands: CommandService;
    @inject(MessageService) protected readonly messages: MessageService;
    @inject(ChatService) protected readonly chat: ChatService;
    @inject(TerminalService) protected readonly terminals: TerminalService;

    protected sdkFound: boolean | undefined;
    protected auth: ClaudeAuthStatus | undefined;

    async onStart(): Promise<void> {
        this.manager.onDidChange(() => this.updateStatus());
        await this.preferences.ready;
        if (!this.preferences.get<string>(SDK_PATH_PREF)) {
            const cli = await this.launcher.bundledClaudeSdkCli();
            this.sdkFound = !!cli;
            if (cli) {
                await this.preferences.set(SDK_PATH_PREF, cli, PreferenceScope.User);
            }
        } else {
            this.sdkFound = true;
        }
        if (!this.preferences.get<string>(DEFAULT_AGENT_PREF)) {
            await this.preferences.set(DEFAULT_AGENT_PREF, 'ClaudeCode', PreferenceScope.User);
        }
        this.updateStatus();
        this.refreshAuth(false).catch(() => undefined);   // 켤 때 한 번: 로그인 안 돼 있으면 상태 표시줄에 '로그인 필요'
    }

    /** claude auth status --json (앱에 든 Claude Code CLI). quiet=false 면 결과를 알림으로 */
    protected async refreshAuth(show: boolean): Promise<ClaudeAuthStatus> {
        const st = await this.launcher.claudeAuthStatus();
        this.auth = st;
        this.updateStatus();
        if (show) {
            if (st.loggedIn) {
                this.messages.info(`Claude 에 로그인돼 있습니다${st.detail ? ` (${st.detail})` : ''}.`);
            } else if (!st.cli) {
                this.messages.warn(st.error ?? 'Claude Code CLI 를 찾지 못했습니다.');
            } else {
                const login = '로그인';
                if (await this.messages.warn(`Claude 에 로그인돼 있지 않습니다.${st.error ? ` (${st.error})` : ''}`, login) === login) {
                    await this.login();
                }
            }
        }
        return st;
    }

    /**
     * 로그인(사용자 요청 2026-11-29 "클로드 로그인창 연결되도록, CLI 쓰게"): 앱에 든 Claude Code CLI 의 `claude auth login` 을
     * 앱 안 터미널에서 실행 — 브라우저에서 로그인하거나 터미널에 코드를 붙여 넣는다. 로그인 정보는 Claude 패널(Agent SDK)이 쓰는 것과 같은 곳.
     * 터미널이 닫히면 상태를 다시 확인한다.
     */
    protected async login(): Promise<void> {
        const cli = await this.launcher.claudeCli();
        if (!cli) {
            this.messages.warn('앱에 들어 있는 Claude Code CLI 를 찾지 못했습니다. 앱을 다시 설치해 주세요.');
            return;
        }
        const term = await this.terminals.newTerminal({
            title: 'Claude 로그인', shellPath: cli, shellArgs: ['auth', 'login'], destroyTermOnClose: true, useServerTitle: false,
        });
        await term.start();
        this.terminals.open(term, { mode: 'activate' });
        this.messages.info('터미널의 안내를 따라 브라우저에서 로그인해 주세요(코드를 붙여 넣으라고 하면 터미널에 붙여 넣기). 끝나면 터미널을 닫아도 됩니다.');
        const poll = window.setInterval(() => {
            this.refreshAuth(false).then(st => {
                if (st.loggedIn) {
                    window.clearInterval(poll);
                    this.messages.info(`Claude 에 로그인했습니다${st.detail ? ` (${st.detail})` : ''}. Claude 패널에서 바로 쓸 수 있습니다.`);
                }
            }).catch(() => undefined);
        }, 4000);
        term.onTerminalDidClose(() => {
            window.clearInterval(poll);
            this.refreshAuth(false).catch(() => undefined);
        });
        window.setTimeout(() => window.clearInterval(poll), 15 * 60_000);
    }

    protected async logout(): Promise<void> {
        const cli = await this.launcher.claudeCli();
        if (!cli) {
            return;
        }
        const term = await this.terminals.newTerminal({
            title: 'Claude 로그아웃', shellPath: cli, shellArgs: ['auth', 'logout'], destroyTermOnClose: true, useServerTitle: false,
        });
        await term.start();
        this.terminals.open(term, { mode: 'reveal' });
        term.onTerminalDidClose(() => this.refreshAuth(false).catch(() => undefined));
        window.setTimeout(() => this.refreshAuth(false).catch(() => undefined), 3000);
    }

    protected modeOf(id: WorkMode | undefined) {
        return MODES.find(m => m.id === id) ?? MODES[0];
    }

    protected updateStatus(): void {
        const inst = this.manager.workspaceInstance;
        const mode = this.modeOf(inst?.workMode);
        const needLogin = this.auth?.cli && !this.auth.loggedIn;
        this.statusBar.setElement('studio-claude', {
            text: this.sdkFound === false ? '$(warning) Claude: SDK 없음'
                : needLogin ? '$(account) Claude: 로그인 필요' : `$(sparkle) Claude: ${inst ? mode.label : '대기 중'}`,
            tooltip: this.sdkFound === false
                ? 'Claude Agent SDK를 찾지 못했습니다. npm install 을 다시 실행하거나 설정에서 경로를 지정하세요.'
                : needLogin ? '클릭해서 Claude 에 로그인(앱 안 터미널에서 claude auth login)'
                    : (inst ? `작업 폴더: ${inst.path}\n클릭해서 작업 종류 바꾸기` : '인스턴스를 작업실에서 열면 그 폴더에서 Claude가 작업합니다.')
                    + (this.auth?.loggedIn ? `\nClaude 로그인됨${this.auth.detail ? `: ${this.auth.detail}` : ''}` : ''),
            alignment: StatusBarAlignment.RIGHT,
            priority: 200,
            command: needLogin ? ClaudeCommands.LOGIN.id : inst ? ClaudeCommands.WORK_MODE.id : ClaudeCommands.OPEN.id,
        });
    }

    registerCommands(registry: CommandRegistry): void {
        registry.registerCommand(ClaudeCommands.OPEN, {
            execute: async () => {
                if (!this.manager.workspaceInstance) {
                    this.messages.info('Claude는 열려 있는 작업 공간 폴더에서 작업합니다. 인스턴스를 "작업실에서 열기"로 먼저 여는 것을 권장합니다.');
                }
                await this.commands.executeCommand(CHAT_TOGGLE);
            }
        });
        registry.registerCommand(ClaudeCommands.WORK_MODE, { execute: () => this.pickMode() });
        registry.registerCommand(ClaudeCommands.LOGIN, { execute: () => this.login() });
        registry.registerCommand(ClaudeCommands.LOGOUT, { execute: () => this.logout() });
        registry.registerCommand(ClaudeCommands.AUTH_STATUS, { execute: () => this.refreshAuth(true) });
        registry.registerCommand(ClaudeCommands.APPLY_RELOAD, {
            execute: () => this.applyAndReload(),
            isVisible: (w?: Widget) => !w || w.id === CHAT_VIEW_ID,
        });
    }

    registerToolbarItems(registry: TabBarToolbarRegistry): void {
        registry.registerItem({
            id: 'studio.claude.login.toolbar',
            command: ClaudeCommands.LOGIN.id,
            text: '$(account) 로그인',
            tooltip: 'Claude 로그인(앱에 든 Claude Code CLI 로)',
            isVisible: (w: Widget) => w.id === CHAT_VIEW_ID && !!this.auth?.cli && !this.auth.loggedIn,
            priority: -1,
        });
        registry.registerItem({
            id: 'studio.claude.workMode.toolbar',
            command: ClaudeCommands.WORK_MODE.id,
            text: '$(layers) 작업 종류',
            tooltip: '작업 종류: 데이터팩 / Fabric 모드 / 리소스팩',
            isVisible: (w: Widget) => w.id === CHAT_VIEW_ID,
            priority: 0,
        });
        registry.registerItem({
            id: 'studio.claude.applyReload.toolbar',
            command: ClaudeCommands.APPLY_RELOAD.id,
            text: '$(check-all) 적용 후 /reload',
            tooltip: 'Claude 변경 사항을 모두 적용하고 게임에 /reload 보내기',
            isVisible: (w: Widget) => w.id === CHAT_VIEW_ID,
            priority: 1,
        });
    }

    protected async pickMode(): Promise<void> {
        const inst = this.manager.workspaceInstance;
        if (!inst) {
            this.messages.info('작업 종류는 인스턴스를 작업실에서 연 뒤에 바꿀 수 있습니다.');
            return;
        }
        const items = MODES.map(m => ({ label: m.label, description: m.detail, id: m.id, picked: m.id === inst.workMode }));
        const picked = await this.quickInput.showQuickPick<QuickPickItem & { id: WorkMode }>(items, {
            placeholder: `지금: ${this.modeOf(inst.workMode).label} — Claude가 수정할 수 있는 범위`,
        });
        if (picked) {
            await this.manager.setWorkMode(inst.id, picked.id);
            this.messages.info(`Claude 작업 종류: ${picked.label}. 새 대화부터 적용됩니다.`);
        }
    }

    /** 대기 중인 변경 묶음(change set)을 모두 적용하고 게임에 /reload 를 보낸다 */
    protected async applyAndReload(): Promise<void> {
        const session = this.chat.getActiveSession();
        let applied = 0;
        if (session) {
            for (const el of session.model.changeSet.getElements()) {
                if (el.state === 'pending' && el.apply) {
                    await el.apply();
                    applied++;
                }
            }
        }
        const inst = this.manager.current;
        if (inst) {
            this.manager.log(inst.id, `Claude 변경 ${applied}개 적용`, 'info', 'studio');
        }
        const workMode = this.manager.workspaceInstance?.workMode;
        if (workMode === 'resourcepack') {
            await this.commands.executeCommand(TaskCommandIds.RESOURCEPACK_APPLY);
        } else {
            await this.commands.executeCommand(TaskCommandIds.GAME_RELOAD);
        }
    }
}
