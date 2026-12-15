import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import {
    FileBlameCache,
    RemoteProvider,
    clearRepoCaches,
    commitMetadataCache,
    execGit,
    extractLineDiff,
    formatRelativeDate,
    getCommitMetadata,
    getGitRoot,
    getWebLinks,
    parsePorcelainBlame,
    setBoundedCache
} from './git.js';
import {
    ChangedFileEntry,
    LineCommitHistoryView,
    buildCommitDetailsHtml,
    buildLineHistoryHtml,
    renderDiffToHtml
} from './webview.js';

const GIT_SCHEME = 'mini-blame-git';
const blamePromiseCache = new Map<string, Promise<FileBlameCache>>();
const hoverMarkdownCache = new Map<string, vscode.MarkdownString>();

function getConfig() {
    return vscode.workspace.getConfiguration('mini-blame');
}

function getBlameCache(
    document: vscode.TextDocument,
    gitRoot: string,
    ignoreWs: boolean
): Promise<FileBlameCache> {
    const filePath = document.fileName;
    const cacheKey = `${filePath}:${ignoreWs}`;
    let promise = blamePromiseCache.get(cacheKey);
    if (!promise) {
        promise = (async () => {
            const relPath = path.relative(gitRoot, filePath).replace(/\\/g, '/');
            const args = ['blame', '-l'];
            if (ignoreWs) {
                args.push('-w');
            }
            args.push('--porcelain');
            if (document.isDirty) {
                args.push('--contents', '-', '--', relPath);
                const blameRaw = await execGit(args, { cwd: gitRoot, input: document.getText() });
                return parsePorcelainBlame(blameRaw);
            }
            args.push('--', relPath);
            const blameRaw = await execGit(args, { cwd: gitRoot });
            return parsePorcelainBlame(blameRaw);
        })().catch(err => {
            blamePromiseCache.delete(cacheKey);
            throw err;
        });
        blamePromiseCache.set(cacheKey, promise);
    }
    return promise;
}

function invalidateFileCaches(filePath: string): void {
    blamePromiseCache.delete(`${filePath}:true`);
    blamePromiseCache.delete(`${filePath}:false`);
    for (const key of hoverMarkdownCache.keys()) {
        if (key.endsWith(`:${filePath}`)) {
            hoverMarkdownCache.delete(key);
        }
    }
}

/**
 * Virtual document provider for read-only Git file revisions (replaces temp files on disk).
 */
class GitContentProvider implements vscode.TextDocumentContentProvider {
    async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
        const params = new URLSearchParams(uri.query);
        const gitRoot = params.get('root');
        const hash = params.get('hash');
        const relPath = params.get('path');
        if (!gitRoot || !hash || !relPath) {
            return '';
        }
        try {
            return await execGit(['show', `${hash}:${relPath}`], { cwd: gitRoot });
        } catch {
            return '';
        }
    }
}

function buildGitUri(gitRoot: string, hash: string, relPath: string, fileName: string): vscode.Uri {
    const query = new URLSearchParams({
        root: gitRoot,
        hash,
        path: relPath
    }).toString();
    return vscode.Uri.from({
        scheme: GIT_SCHEME,
        path: `/${hash.substring(0, 7)}_${fileName}`,
        query
    });
}

/**
 * Builds the compiled hover MarkdownString for a specific file, line, and commit.
 */
async function getHoverMarkdown(
    filePath: string,
    currentLineNumber: number,
    originalLineNumber: number,
    gitRoot: string,
    commitHash: string,
    blameRelPath: string
): Promise<vscode.MarkdownString> {
    const isUncommitted = commitHash.startsWith('00000000');
    const cacheKey = `${commitHash}:${currentLineNumber}:${originalLineNumber}:${filePath}`;

    if (!isUncommitted) {
        const cached = hoverMarkdownCache.get(cacheKey);
        if (cached) {
            return cached;
        }
    }

    const config = getConfig();
    const ignoreWs = config.get<boolean>('ignoreWhitespace', false);
    const customHosts = config.get<Record<string, RemoteProvider>>('customHosts', {});

    const md = new vscode.MarkdownString('', true);
    md.supportHtml = true;
    md.supportThemeIcons = true;
    md.isTrusted = true;

    if (isUncommitted) {
        let fullDate = 'Recently';
        try {
            const stats = await fs.promises.stat(filePath);
            fullDate = stats.mtime.toLocaleString('en-US', {
                month: 'short',
                day: 'numeric',
                year: 'numeric',
                hour: 'numeric',
                minute: '2-digit',
                hour12: true
            });
        } catch {
            // File may not exist on disk yet
        }

        let targetLineDiff: string[] = [];
        try {
            const diffArgs = ['diff'];
            if (ignoreWs) {
                diffArgs.push('-w');
            }
            diffArgs.push('--unified=0', 'HEAD', '--', blameRelPath);
            const diffOutput = await execGit(diffArgs, { cwd: gitRoot });
            targetLineDiff = extractLineDiff(diffOutput, originalLineNumber);
        } catch {
            // Ignore diff errors on untracked/new files
        }

        let prevHashFull = '';
        let prevShortHash = '';
        let prevAuthor = 'Unknown';
        let prevDateStr = '';
        let prevFullDate = '';
        let prevSummary = '';
        let prevBranch = 'Unknown';
        let prevParentHash = '0000000';
        let prevDiffText = '';

        try {
            const blameArgs = ['blame', '-p'];
            if (ignoreWs) {
                blameArgs.push('-w');
            }
            blameArgs.push('-L', `${originalLineNumber},${originalLineNumber}`, 'HEAD', '--', blameRelPath);
            const prevBlameOutputRaw = await execGit(blameArgs, { cwd: gitRoot });
            const prevBlameOutput = prevBlameOutputRaw.split(/\r?\n/);
            const prevBlameMatch = prevBlameOutput[0]?.match(/^([0-9a-f]{40})\s+(\d+)\s+\d+(?:\s+\d+)?/);

            if (prevBlameMatch) {
                prevHashFull = prevBlameMatch[1];
                const prevLineNumber = parseInt(prevBlameMatch[2], 10);
                prevShortHash = prevHashFull.substring(0, 7);

                let prevTime = 0;
                for (const pLine of prevBlameOutput) {
                    if (pLine.startsWith('author ')) {
                        prevAuthor = pLine.substring(7).trim();
                    } else if (pLine.startsWith('author-time ')) {
                        prevTime = parseInt(pLine.substring(12).trim(), 10);
                    } else if (pLine.startsWith('summary ')) {
                        prevSummary = pLine.substring(8).trim();
                    }
                }

                if (prevTime > 0) {
                    prevDateStr = formatRelativeDate(prevTime);
                    prevFullDate = new Date(prevTime * 1000).toLocaleString('en-US', {
                        month: 'short',
                        day: 'numeric',
                        year: 'numeric',
                        hour: 'numeric',
                        minute: '2-digit',
                        hour12: true
                    });
                }

                try {
                    const parentsRaw = await execGit(['log', '-1', '--pretty=%P', prevHashFull], { cwd: gitRoot });
                    const parents = parentsRaw.trim().split(' ');
                    prevParentHash = parents[0] ? parents[0].substring(0, 7) : '0000000';
                } catch {
                    // Initial commit
                }

                try {
                    let branchOut = (await execGit(['name-rev', '--name-only', '--exclude=tags/*', prevHashFull], { cwd: gitRoot })).trim();
                    branchOut = branchOut.replace(/^remotes\/[^/]+\//, '');
                    prevBranch = branchOut.split(/[~^]/)[0] || 'Unknown';
                } catch {
                    // Ignore
                }

                try {
                    const showArgs = ['show'];
                    if (ignoreWs) {
                        showArgs.push('-w');
                    }
                    showArgs.push(prevHashFull, '--unified=0', '--', blameRelPath);
                    const prevShowOutputRaw = await execGit(showArgs, { cwd: gitRoot });
                    const finalDiffLines = extractLineDiff(prevShowOutputRaw, prevLineNumber);
                    prevDiffText = finalDiffLines.length > 0 ? finalDiffLines.join('\n') : 'No direct code changes detected.';
                } catch {
                    // Ignore
                }
            }
        } catch {
            // Line may not exist in HEAD
        }

        let headHash = 'HEAD';
        let workingTreeHash = '0000000';
        let branchName = 'Unknown';
        try {
            headHash = (await execGit(['rev-parse', '--short', 'HEAD'], { cwd: gitRoot })).trim();
            workingTreeHash = (await execGit(['hash-object', filePath], { cwd: gitRoot })).trim().substring(0, 7);
            const bName = (await execGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: gitRoot })).trim();
            if (bName && bName !== 'HEAD') {
                branchName = bName;
            }
        } catch {
            // Ignore
        }

        md.appendMarkdown(`$(account) **You**, &nbsp;&nbsp; Just now *(${fullDate})*\n\n`);
        md.appendMarkdown(`**Uncommitted changes**\n\n`);

        const topActionLinks: string[] = [];
        topActionLinks.push(`$(repo) Working Tree`);

        const topDiffArgs = encodeURIComponent(JSON.stringify([filePath, '0000000000000000000000000000000000000000', headHash]));
        topActionLinks.push(`[$(git-compare)](command:mini-blame.openDiff?${topDiffArgs} "Open changes with previous revision")`);

        if (branchName && branchName !== 'Unknown') {
            const topBranchArgs = encodeURIComponent(JSON.stringify([branchName, 'Branch Name']));
            topActionLinks.push(`[$(git-branch) ${branchName}](command:mini-blame.copyText?${topBranchArgs} "Copy Branch Name")`);
        }

        const topMoreArgs = encodeURIComponent(JSON.stringify([filePath, '0000000000000000000000000000000000000000', originalLineNumber]));
        topActionLinks.push(`[$(ellipsis)](command:mini-blame.moreActions?${topMoreArgs} "Show more actions")`);

        md.appendMarkdown(topActionLinks.join(' &nbsp;|&nbsp; ') + '\n\n');

        const codeDiff = targetLineDiff.length > 0 ? targetLineDiff.join('\n') : 'No direct code changes detected.';
        md.appendCodeblock(codeDiff, 'diff');

        const headCopyArgs = encodeURIComponent(JSON.stringify([headHash, 'HEAD SHA']));
        const wtCopyArgs = encodeURIComponent(JSON.stringify([workingTreeHash, 'Working Tree SHA']));
        md.appendMarkdown(`\nChanges &nbsp;[$(git-commit) ${headHash.substring(0, 7)}](command:mini-blame.copyText?${headCopyArgs} "Copy HEAD SHA") ⟷ [$(git-commit) ${workingTreeHash.substring(0, 7)}](command:mini-blame.copyText?${wtCopyArgs} "Copy Working Tree SHA")\n`);

        if (prevShortHash) {
            md.appendMarkdown(`\n---\n\n**Previous changes**\n\n`);
            md.appendMarkdown(`$(account) **${prevAuthor}** &nbsp;&nbsp; $(history) ${prevDateStr} *(${prevFullDate})*\n\n`);
            md.appendMarkdown(`${prevSummary}\n\n`);

            const prevActionLinks: string[] = [];
            const prevShaArgs = encodeURIComponent(JSON.stringify([prevHashFull, 'Commit SHA']));
            prevActionLinks.push(`$(git-commit) [${prevShortHash}](command:mini-blame.copyText?${prevShaArgs} "Copy Commit SHA")`);

            const prevDiffArgs = encodeURIComponent(JSON.stringify([filePath, prevHashFull, prevParentHash]));
            prevActionLinks.push(`[$(git-compare)](command:mini-blame.openDiff?${prevDiffArgs} "Open changes with previous revision")`);

            if (prevBranch && prevBranch !== 'Unknown') {
                const prevBranchArgs = encodeURIComponent(JSON.stringify([prevBranch, 'Branch Name']));
                prevActionLinks.push(`[$(git-branch) ${prevBranch}](command:mini-blame.copyText?${prevBranchArgs} "Copy Branch Name")`);
            }

            const relPath = path.relative(gitRoot, filePath).replace(/\\/g, '/');
            const webLinks = await getWebLinks(gitRoot, prevHashFull, relPath, prevSummary.match(/#(\d+)/)?.[1], customHosts);
            if (webLinks.commitUrl) {
                prevActionLinks.push(`[$(globe) Web Commit](${webLinks.commitUrl} "View Commit on Web")`);
            }

            const prevMoreArgs = encodeURIComponent(JSON.stringify([filePath, prevHashFull, originalLineNumber]));
            prevActionLinks.push(`[$(ellipsis)](command:mini-blame.moreActions?${prevMoreArgs} "Show more actions")`);

            md.appendMarkdown(prevActionLinks.join(' &nbsp;|&nbsp; ') + '\n\n');
            md.appendCodeblock(prevDiffText || 'No diff available.', 'diff');

            const prevFooterParentArgs = encodeURIComponent(JSON.stringify([prevParentHash, 'Parent SHA']));
            md.appendMarkdown(`\nChanges &nbsp;[$(git-commit) ${prevParentHash.substring(0, 7)}](command:mini-blame.copyText?${prevFooterParentArgs} "Copy Parent SHA") ⟷ [$(git-commit) ${prevShortHash}](command:mini-blame.copyText?${prevShaArgs} "Copy Commit SHA")`);
        }
    } else {
        const metadata = await getCommitMetadata(commitHash, gitRoot);
        const { parentHash, author, email, relDate, fullDate, subject, bodyLines } = metadata;

        let displaySubject = subject;
        let extraDetails = bodyLines;

        if (subject.includes('->')) {
            const parts = subject.split('->').map((p: string) => p.trim());
            displaySubject = parts[0];
            extraDetails = [...parts.slice(1), ...extraDetails];
        }

        let branchName = '';
        try {
            const nameRevRaw = (await execGit(['name-rev', '--name-only', '--exclude=tags/*', commitHash], { cwd: gitRoot })).trim();
            if (nameRevRaw && !nameRevRaw.includes('undefined')) {
                branchName = nameRevRaw.replace(/^remotes\/[^/]+\//, '').split(/[~^]/)[0];
            }
        } catch {
            // Ignore
        }

        const fullMessage = subject + '\n' + bodyLines.join('\n');
        const prMatch = fullMessage.match(/#(\d+)/);
        const prNumber = prMatch ? prMatch[0] : '';
        const rawPrNumberOnly = prMatch ? prMatch[1] : undefined;

        const showArgs = ['show'];
        if (ignoreWs) {
            showArgs.push('-w');
        }
        showArgs.push('--unified=0', commitHash, '--', blameRelPath);
        const diffOutput = await execGit(showArgs, { cwd: gitRoot });
        const targetLineDiff = extractLineDiff(diffOutput, originalLineNumber);

        md.appendMarkdown(`$(account) [**${author}**](mailto:${email} "Email ${author} (${email})") &nbsp; $(history) ${relDate}&nbsp;(${fullDate})\n\n`);
        md.appendMarkdown(`${displaySubject}\n\n`);

        if (extraDetails.length > 0) {
            md.appendMarkdown(`${extraDetails.map((d: string) => `&nbsp;&nbsp;&nbsp;&nbsp;$(chevron-right) ${d}`).join('  \n')}\n\n`);
        }

        md.appendMarkdown(`--- \n`);

        const actionLinks: string[] = [];
        const detailsArgs = encodeURIComponent(JSON.stringify([commitHash, filePath]));
        const shaArgs = encodeURIComponent(JSON.stringify([commitHash, 'Commit SHA']));

        actionLinks.push(`$(git-commit) [${commitHash.substring(0, 7)}](command:mini-blame.showCommitDetails?${detailsArgs} "Show Commit Details") [$(copy)](command:mini-blame.copyText?${shaArgs} "Copy Commit SHA")`);

        const diffArgs = encodeURIComponent(JSON.stringify([filePath, commitHash, parentHash]));
        actionLinks.push(`[$(git-compare)](command:mini-blame.openDiff?${diffArgs} "Open changes with previous revision")`);

        if (branchName) {
            const branchArgs = encodeURIComponent(JSON.stringify([branchName, 'Branch Name']));
            actionLinks.push(`[$(git-branch) ${branchName}](command:mini-blame.copyText?${branchArgs} "Copy Branch Name")`);
        }

        if (prNumber) {
            const prArgs = encodeURIComponent(JSON.stringify([prNumber, 'PR Number']));
            actionLinks.push(`[$(git-pull-request) PR ${prNumber}](command:mini-blame.copyText?${prArgs} "Copy PR Number")`);
        }

        const webLinks = await getWebLinks(gitRoot, commitHash, blameRelPath, rawPrNumberOnly, customHosts);
        if (webLinks.commitUrl) {
            actionLinks.push(`[$(globe) Web Commit](${webLinks.commitUrl} "View Commit on Web")`);
        }

        const moreArgs = encodeURIComponent(JSON.stringify([filePath, commitHash, currentLineNumber]));
        actionLinks.push(`[$(ellipsis)](command:mini-blame.moreActions?${moreArgs} "Show more actions")`);

        md.appendMarkdown(actionLinks.join(' &nbsp;| &nbsp;') + '\n\n');

        const codeDiff = targetLineDiff.length > 0 ? targetLineDiff.join('\n') : 'No direct code changes detected.';
        md.appendCodeblock(codeDiff, 'diff');

        const parentArgs = encodeURIComponent(JSON.stringify([parentHash, 'Parent SHA']));
        md.appendMarkdown(`\nChanges &nbsp;[$(git-commit) ${parentHash.substring(0, 7)}](command:mini-blame.copyText?${parentArgs} "Copy Parent SHA") ⟷ [$(git-commit) ${commitHash.substring(0, 7)}](command:mini-blame.copyText?${shaArgs} "Copy Commit SHA")`);

        setBoundedCache(hoverMarkdownCache, cacheKey, md);
    }

    return md;
}

export function activate(context: vscode.ExtensionContext) {
    const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    context.subscriptions.push(statusBarItem);

    let currentStatusAction: { filePath: string; commitHash: string; lineNumber: number } | undefined;

    const decorationType = vscode.window.createTextEditorDecorationType({
        after: {
            margin: '0 0 0 3em',
            color: new vscode.ThemeColor('editorGhostText.foreground'),
            fontStyle: 'italic'
        }
    });
    context.subscriptions.push(decorationType);

    // Virtual document provider for Git revisions
    context.subscriptions.push(
        vscode.workspace.registerTextDocumentContentProvider(GIT_SCHEME, new GitContentProvider())
    );

    // Hover provider
    context.subscriptions.push(
        vscode.languages.registerHoverProvider({ scheme: 'file' }, {
            async provideHover(document, position, token) {
                const gitRoot = await getGitRoot(document.fileName);
                if (!gitRoot || token.isCancellationRequested) {
                    return undefined;
                }

                try {
                    const ignoreWs = getConfig().get<boolean>('ignoreWhitespace', false);
                    const cache = await getBlameCache(document, gitRoot, ignoreWs);
                    if (token.isCancellationRequested) {
                        return undefined;
                    }

                    const currentLineNumber = position.line + 1;
                    const lineBlame = cache.lines[currentLineNumber];
                    if (!lineBlame) {
                        return undefined;
                    }

                    const relPath = path.relative(gitRoot, document.fileName).replace(/\\/g, '/');
                    const blameRelPath = lineBlame.filename || relPath;

                    const md = await getHoverMarkdown(
                        document.fileName,
                        currentLineNumber,
                        lineBlame.originalLineNumber,
                        gitRoot,
                        lineBlame.commitHash,
                        blameRelPath
                    );
                    if (token.isCancellationRequested) {
                        return undefined;
                    }

                    const range = new vscode.Range(position.line, 0, position.line, document.lineAt(position.line).text.length);
                    return new vscode.Hover(md, range);
                } catch {
                    return undefined;
                }
            }
        })
    );

    let debounceTimer: NodeJS.Timeout | undefined;
    let updateCounter = 0;

    async function updateDecoration(editor: vscode.TextEditor) {
        const requestId = ++updateCounter;
        const enabled = getConfig().get<boolean>('enabled', true);
        if (!enabled) {
            editor.setDecorations(decorationType, []);
            statusBarItem.hide();
            return;
        }

        if (editor.document.uri.scheme !== 'file') {
            statusBarItem.hide();
            return;
        }

        const line = editor.selection.active.line;
        const currentLineNumber = line + 1;
        const filePath = editor.document.fileName;

        const gitRoot = await getGitRoot(filePath);
        if (!gitRoot) {
            statusBarItem.hide();
            return;
        }

        try {
            const ignoreWs = getConfig().get<boolean>('ignoreWhitespace', false);
            const cache = await getBlameCache(editor.document, gitRoot, ignoreWs);

            // Abort if cursor/editor moved while git blame was running
            if (
                requestId !== updateCounter ||
                editor !== vscode.window.activeTextEditor ||
                editor.selection.active.line !== line
            ) {
                return;
            }

            const lineBlame = cache.lines[currentLineNumber];
            if (!lineBlame) {
                editor.setDecorations(decorationType, []);
                statusBarItem.hide();
                return;
            }

            const commitHash = lineBlame.commitHash;
            const lineEnd = editor.document.lineAt(line).text.length;
            const range = new vscode.Range(line, lineEnd, line, lineEnd);

            currentStatusAction = { filePath, commitHash, lineNumber: currentLineNumber };
            statusBarItem.command = 'mini-blame.statusBarAction';

            if (commitHash.startsWith('00000000')) {
                editor.setDecorations(decorationType, [{
                    range,
                    renderOptions: { after: { contentText: ' You, Just now • Uncommitted changes' } }
                }]);

                statusBarItem.text = '$(git-commit) You, Just now';
                statusBarItem.tooltip = 'Uncommitted changes (click for actions)';
                statusBarItem.show();
                return;
            }

            const metadata = await getCommitMetadata(commitHash, gitRoot);

            if (
                requestId !== updateCounter ||
                editor !== vscode.window.activeTextEditor ||
                editor.selection.active.line !== line
            ) {
                return;
            }

            const config = getConfig();
            const formatTemplate = config.get<string>('annotationFormat', '${author}, ${relDate} • ${subject}');
            const maxLen = config.get<number>('maxAnnotationLength', 80);

            const annotationText = formatTemplate
                .replace(/\${author}/g, metadata.author)
                .replace(/\${email}/g, metadata.email)
                .replace(/\${relDate}/g, metadata.relDate)
                .replace(/\${fullDate}/g, metadata.fullDate)
                .replace(/\${subject}/g, metadata.subject)
                .replace(/\${hash}/g, commitHash.substring(0, 7));

            const truncated = annotationText.length > maxLen
                ? `${annotationText.substring(0, maxLen)}...`
                : annotationText;

            editor.setDecorations(decorationType, [{
                range,
                renderOptions: { after: { contentText: ` ${truncated}` } }
            }]);

            statusBarItem.text = `$(git-commit) ${metadata.author}, ${metadata.relDate}`;
            statusBarItem.tooltip = `${metadata.subject} (click for actions)`;
            statusBarItem.show();
        } catch {
            if (requestId === updateCounter) {
                editor.setDecorations(decorationType, []);
                statusBarItem.hide();
            }
        }
    }

    if (vscode.window.activeTextEditor) {
        updateDecoration(vscode.window.activeTextEditor);
    }

    context.subscriptions.push(
        vscode.window.onDidChangeActiveTextEditor(editor => {
            if (debounceTimer) {
                clearTimeout(debounceTimer);
            }
            if (editor) {
                updateDecoration(editor);
            } else {
                statusBarItem.hide();
            }
        }),

        vscode.window.onDidChangeTextEditorSelection(e => {
            if (debounceTimer) {
                clearTimeout(debounceTimer);
            }

            e.textEditor.setDecorations(decorationType, []);
            statusBarItem.hide();

            const delay = getConfig().get<number>('debounceDelay', 200);
            debounceTimer = setTimeout(() => {
                updateDecoration(e.textEditor);
            }, delay);
        }),

        vscode.workspace.onDidChangeTextDocument(e => {
            invalidateFileCaches(e.document.fileName);

            const editor = vscode.window.activeTextEditor;
            if (editor && e.document === editor.document) {
                editor.setDecorations(decorationType, []);
                statusBarItem.hide();

                if (debounceTimer) {
                    clearTimeout(debounceTimer);
                }

                const delay = getConfig().get<number>('debounceDelay', 200);
                debounceTimer = setTimeout(() => {
                    updateDecoration(editor);
                }, delay);
            }
        }),

        vscode.workspace.onDidSaveTextDocument(document => {
            invalidateFileCaches(document.fileName);
            const editor = vscode.window.activeTextEditor;
            if (editor && editor.document === document) {
                updateDecoration(editor);
            }
        }),

        vscode.workspace.onDidCloseTextDocument(document => {
            invalidateFileCaches(document.fileName);
        }),

        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('mini-blame')) {
                blamePromiseCache.clear();
                hoverMarkdownCache.clear();
                commitMetadataCache.clear();
                clearRepoCaches();
                if (vscode.window.activeTextEditor) {
                    updateDecoration(vscode.window.activeTextEditor);
                }
            }
        }),

        vscode.workspace.onDidChangeWorkspaceFolders(() => {
            clearRepoCaches();
        }),

        {
            dispose: () => {
                if (debounceTimer) {
                    clearTimeout(debounceTimer);
                }
            }
        }
    );

    // --- COMMAND REGISTRATIONS ---

    context.subscriptions.push(
        vscode.commands.registerCommand('mini-blame.toggle', async () => {
            const config = getConfig();
            const current = config.get<boolean>('enabled', true);
            await config.update('enabled', !current, vscode.ConfigurationTarget.Global);
            vscode.window.showInformationMessage(`Mini Blame inline annotations ${!current ? 'enabled' : 'disabled'}.`);
        }),

        vscode.commands.registerCommand('mini-blame.statusBarAction', () => {
            if (currentStatusAction) {
                vscode.commands.executeCommand(
                    'mini-blame.moreActions',
                    currentStatusAction.filePath,
                    currentStatusAction.commitHash,
                    currentStatusAction.lineNumber
                );
            }
        }),

        vscode.commands.registerCommand('mini-blame.copyText', async (textToCopy: string, textType: string) => {
            await vscode.env.clipboard.writeText(textToCopy);
            const label = textType || 'Text';
            vscode.window.showInformationMessage(`${label} copied: ${textToCopy}`);
        }),

        vscode.commands.registerCommand('mini-blame.openDiff', async (filePath: string, currentHash: string, parentHash: string) => {
            const gitRoot = await getGitRoot(filePath);
            if (!gitRoot) {
                return;
            }
            try {
                const relPath = path.relative(gitRoot, filePath).replace(/\\/g, '/');
                const fileName = path.basename(filePath);
                const leftUri = buildGitUri(gitRoot, parentHash, relPath, fileName);

                const isUncommitted = currentHash.startsWith('00000000');
                const rightUri = isUncommitted
                    ? vscode.Uri.file(filePath)
                    : buildGitUri(gitRoot, currentHash, relPath, fileName);

                const rightLabel = isUncommitted ? 'Working Tree' : currentHash.substring(0, 7);
                await vscode.commands.executeCommand(
                    'vscode.diff',
                    leftUri,
                    rightUri,
                    `${fileName} (${parentHash.substring(0, 7)} ⟷ ${rightLabel})`
                );
            } catch (error: unknown) {
                const msg = error instanceof Error ? error.message : String(error);
                vscode.window.showErrorMessage(`Error: ${msg}`);
            }
        }),

        vscode.commands.registerCommand('mini-blame.openOldFile', async (filePath: string, commitHash: string) => {
            const gitRoot = await getGitRoot(filePath);
            if (!gitRoot) {
                return;
            }
            try {
                const relPath = path.relative(gitRoot, filePath).replace(/\\/g, '/');
                const uri = buildGitUri(gitRoot, commitHash, relPath, path.basename(filePath));
                const document = await vscode.workspace.openTextDocument(uri);
                await vscode.window.showTextDocument(document, { preview: false });
            } catch (error: unknown) {
                const msg = error instanceof Error ? error.message : String(error);
                vscode.window.showErrorMessage(`Could not extract old file: ${msg}`);
            }
        }),

        vscode.commands.registerCommand('mini-blame.moreActions', async (filePath: string, commitHash: string, lineNumber: number) => {
            const gitRoot = await getGitRoot(filePath);
            if (!gitRoot) {
                return;
            }

            const isUncommitted = commitHash.startsWith('00000000');
            const options = [
                { label: '$(history) Show Line History', action: 'history' },
                { label: '$(history) Blame Prior to Commit', action: 'walkback' },
                ...(isUncommitted ? [] : [
                    { label: '$(file) Open File at Commit', action: 'openOldFile' },
                    { label: '$(git-compare) Compare with Working Tree', action: 'compareWorking' },
                    { label: '$(copy) Copy Commit Message', action: 'copyMessage' },
                    { label: '$(git-branch) Create Branch at Commit...', action: 'createBranch' },
                    { label: '$(tag) Create Tag at Commit...', action: 'createTag' }
                ])
            ];

            const choice = await vscode.window.showQuickPick(options, { placeHolder: 'Select an action' });
            if (!choice) {
                return;
            }

            if (choice.action === 'history') {
                vscode.commands.executeCommand('mini-blame.showLineHistory', filePath, lineNumber);
            } else if (choice.action === 'openOldFile') {
                vscode.commands.executeCommand('mini-blame.openOldFile', filePath, commitHash);
            } else if (choice.action === 'compareWorking') {
                await compareWithWorking(gitRoot, commitHash, filePath);
            } else if (choice.action === 'copyMessage') {
                await copyCommitMessage(gitRoot, commitHash);
            } else if (choice.action === 'createBranch') {
                await createBranchAtCommit(gitRoot, commitHash);
            } else if (choice.action === 'createTag') {
                await createTagAtCommit(gitRoot, commitHash);
            } else if (choice.action === 'walkback') {
                try {
                    let parentHash = '';
                    if (isUncommitted) {
                        parentHash = 'HEAD';
                    } else {
                        const parentsRaw = await execGit(['log', '-1', '--pretty=%P', commitHash], { cwd: gitRoot });
                        parentHash = parentsRaw.trim().split(' ')[0];
                    }

                    if (!parentHash) {
                        vscode.window.showErrorMessage('This is the initial commit (no parent exists).');
                        return;
                    }

                    const relPath = path.relative(gitRoot, filePath).replace(/\\/g, '/');
                    let targetPath = filePath;
                    let wasAdded = false;

                    if (!isUncommitted) {
                        try {
                            const diffTreeOut = await execGit(['diff-tree', '--no-commit-id', '--name-status', '-r', '-M', commitHash], { cwd: gitRoot });
                            const diffTreeLines = diffTreeOut.trim().split(/\r?\n/);
                            for (const dLine of diffTreeLines) {
                                const parts = dLine.split('\t');
                                if (parts.length >= 3 && parts[0].startsWith('R')) {
                                    if (parts[2] === relPath) {
                                        targetPath = path.resolve(gitRoot, parts[1]);
                                        break;
                                    }
                                } else if (parts.length >= 2 && parts[0] === 'A') {
                                    if (parts[1] === relPath) {
                                        wasAdded = true;
                                        break;
                                    }
                                }
                            }
                        } catch {
                            // Fallback
                        }
                    }

                    if (wasAdded) {
                        vscode.window.showInformationMessage(`This file was newly created/added in commit ${commitHash.substring(0, 7)}. No prior history exists.`);
                        return;
                    }

                    const targetRelPath = path.relative(gitRoot, targetPath).replace(/\\/g, '/');
                    try {
                        await execGit(['cat-file', '-e', `${parentHash}:${targetRelPath}`], { cwd: gitRoot });
                    } catch {
                        vscode.window.showInformationMessage(`File did not exist in commit ${parentHash.substring(0, 7)}. No prior history exists.`);
                        return;
                    }

                    const ignoreWs = getConfig().get<boolean>('ignoreWhitespace', false);
                    const blameArgs = ['blame', '-l'];
                    if (ignoreWs) {
                        blameArgs.push('-w');
                    }
                    blameArgs.push('-L', `${lineNumber},${lineNumber}`, '--porcelain', parentHash, '--', targetRelPath);
                    const blameOutputRaw = await execGit(blameArgs, { cwd: gitRoot });
                    const lines = blameOutputRaw.split(/\r?\n/);
                    const match = lines[0]?.match(/^([0-9a-f]{40})\s+(\d+)\s+\d+(?:\s+\d+)?/);

                    if (!match) {
                        vscode.window.showErrorMessage('Could not find blame history for this line.');
                        return;
                    }

                    const ancestorHash = match[1];
                    const ancestorLineNumber = parseInt(match[2], 10);

                    if (ancestorHash.startsWith('00000000')) {
                        vscode.window.showInformationMessage('Uncommitted changes detected at revision.');
                        return;
                    }

                    const metaRaw = await execGit(['show', '-s', '--format=%an%x00%ar%x00%s', ancestorHash], { cwd: gitRoot });
                    const metaParts = metaRaw.split('\x00');
                    const author = (metaParts[0] || 'Unknown').trim();
                    const relDate = (metaParts[1] || '').trim();
                    const subject = (metaParts[2] || '').trim();

                    const ancestorOptions = [
                        { label: '$(history) Show Line History', action: 'history', detail: 'Show full evolution of this line' },
                        { label: '$(git-compare) Open Commit Diff', action: 'diff' },
                        { label: '$(info) View Commit Details', action: 'details' },
                        { label: '$(file) Open File at Commit', action: 'openOldFile' },
                        { label: '$(history) Blame Prior to Commit', action: 'walkback' },
                        { label: '$(git-compare) Compare with Working Tree', action: 'compareWorking' },
                        { label: '$(copy) Copy Commit Message', action: 'copyMessage' },
                        { label: '$(git-branch) Create Branch at Commit...', action: 'createBranch' },
                        { label: '$(tag) Create Tag at Commit...', action: 'createTag' }
                    ];

                    const selection = await vscode.window.showQuickPick(ancestorOptions, {
                        placeHolder: `${author}, ${relDate} • ${subject}`
                    });

                    if (selection?.action === 'history') {
                        vscode.commands.executeCommand('mini-blame.showLineHistory', targetPath, ancestorLineNumber);
                    } else if (selection?.action === 'diff') {
                        const parentsOfAncestorRaw = await execGit(['log', '-1', '--pretty=%P', ancestorHash], { cwd: gitRoot });
                        const parentOfAncestor = parentsOfAncestorRaw.trim().split(' ')[0] || ancestorHash;
                        vscode.commands.executeCommand('mini-blame.openDiff', targetPath, ancestorHash, parentOfAncestor);
                    } else if (selection?.action === 'details') {
                        vscode.commands.executeCommand('mini-blame.showCommitDetails', ancestorHash, targetPath);
                    } else if (selection?.action === 'openOldFile') {
                        vscode.commands.executeCommand('mini-blame.openOldFile', targetPath, ancestorHash);
                    } else if (selection?.action === 'compareWorking') {
                        await compareWithWorking(gitRoot, ancestorHash, targetPath);
                    } else if (selection?.action === 'copyMessage') {
                        await copyCommitMessage(gitRoot, ancestorHash);
                    } else if (selection?.action === 'createBranch') {
                        await createBranchAtCommit(gitRoot, ancestorHash);
                    } else if (selection?.action === 'createTag') {
                        await createTagAtCommit(gitRoot, ancestorHash);
                    } else if (selection?.action === 'walkback') {
                        vscode.commands.executeCommand('mini-blame.moreActions', targetPath, ancestorHash, ancestorLineNumber);
                    }
                } catch (err: unknown) {
                    const msg = err instanceof Error ? err.message : String(err);
                    vscode.window.showErrorMessage(`History Walkback failed: ${msg}`);
                }
            }
        }),

        vscode.commands.registerCommand('mini-blame.showCommitDetails', async (commitHash: string, filePath: string) => {
            const gitRoot = await getGitRoot(filePath);
            if (!gitRoot) {
                return;
            }

            try {
                const showOutput = await execGit(
                    ['show', '-s', '--format=%an%x00%ae%x00%ad%x00%s%x00%b', '--date=format:%B %d, %Y %I:%M %p', commitHash],
                    { cwd: gitRoot }
                );
                const parts = showOutput.split('\x00');
                const author = (parts[0] || 'Unknown').trim();
                const email = (parts[1] || '').trim();
                const date = (parts[2] || '').trim();
                const subject = (parts[3] || '').trim();
                const body = (parts[4] || '').trim();

                const filesOutput = await execGit(['diff-tree', '--no-commit-id', '--name-status', '-r', '-M', commitHash], { cwd: gitRoot });
                const files: ChangedFileEntry[] = filesOutput
                    .trim()
                    .split(/\r?\n/)
                    .filter(l => l.trim() !== '')
                    .map(fileLine => {
                        const cols = fileLine.split('\t');
                        const status = cols[0] || 'M';
                        const file = cols.length >= 3 && status.startsWith('R') ? cols[2] : (cols[1] || '');
                        return { status, file };
                    })
                    .filter(entry => entry.file !== '');

                const panel = vscode.window.createWebviewPanel(
                    'commitDetails',
                    `Commit Details: ${commitHash.substring(0, 7)}`,
                    vscode.ViewColumn.One,
                    { enableScripts: true }
                );

                const msgDisposable = panel.webview.onDidReceiveMessage(async message => {
                    if (message.command === 'fetchDiff' && typeof message.file === 'string') {
                        try {
                            const ignoreWs = getConfig().get<boolean>('ignoreWhitespace', false);
                            const showArgs = ['show'];
                            if (ignoreWs) {
                                showArgs.push('-w');
                            }
                            showArgs.push(commitHash, '--', message.file);
                            const diffOutput = await execGit(showArgs, { cwd: gitRoot });

                            const gitIndex = diffOutput.indexOf('diff --git');
                            const cleanDiff = gitIndex !== -1 ? diffOutput.substring(gitIndex) : diffOutput;

                            const diffHtml = renderDiffToHtml(cleanDiff);
                            panel.webview.postMessage({ command: 'diffLoaded', file: message.file, diffHtml });
                        } catch (error: unknown) {
                            const msg = error instanceof Error ? error.message : String(error);
                            panel.webview.postMessage({ command: 'diffFailed', file: message.file, error: msg });
                        }
                    }
                });

                panel.onDidDispose(() => {
                    msgDisposable.dispose();
                });

                panel.webview.html = buildCommitDetailsHtml({
                    commitHash,
                    subject,
                    author,
                    email,
                    date,
                    body,
                    files
                });
            } catch (error: unknown) {
                const msg = error instanceof Error ? error.message : String(error);
                vscode.window.showErrorMessage(`Failed to show commit details: ${msg}`);
            }
        }),

        vscode.commands.registerCommand('mini-blame.showLineHistory', async (filePath: string, lineNumber: number) => {
            const gitRoot = await getGitRoot(filePath);
            if (!gitRoot) {
                return;
            }

            try {
                const relPath = path.relative(gitRoot, filePath).replace(/\\/g, '/');
                const config = getConfig();
                const ignoreWs = config.get<boolean>('ignoreWhitespace', false);
                const historyLimit = config.get<number>('lineHistoryLimit', 50);

                const logOutput = await vscode.window.withProgress(
                    {
                        location: vscode.ProgressLocation.Notification,
                        title: `Loading line history for ${path.basename(filePath)}:${lineNumber}...`,
                        cancellable: false
                    },
                    async () => {
                        const logArgs = ['log'];
                        if (ignoreWs) {
                            logArgs.push('-w');
                        }
                        logArgs.push(
                            '-n',
                            String(historyLimit),
                            '--pretty=format:%H%x00%an%x00%ae%x00%ad%x00%s',
                            '-L',
                            `${lineNumber},${lineNumber}:${relPath}`
                        );
                        return execGit(logArgs, { cwd: gitRoot });
                    }
                );

                const rawLines = logOutput.split(/\r?\n/);
                interface LineCommitHistory {
                    hash: string;
                    author: string;
                    email: string;
                    date: string;
                    subject: string;
                    diff: string;
                }
                const commits: LineCommitHistory[] = [];
                let currentCommit: LineCommitHistory | null = null;
                let currentDiffLines: string[] = [];

                for (const line of rawLines) {
                    if (/^[0-9a-f]{40}\x00/i.test(line)) {
                        const parts = line.split('\x00');
                        if (currentCommit) {
                            currentCommit.diff = currentDiffLines.join('\n');
                            commits.push(currentCommit);
                        }
                        currentCommit = {
                            hash: parts[0],
                            author: parts[1] || 'Unknown',
                            email: parts[2] || '',
                            date: parts[3] || '',
                            subject: parts[4] || '',
                            diff: ''
                        };
                        currentDiffLines = [];
                    } else if (currentCommit) {
                        currentDiffLines.push(line);
                    }
                }
                if (currentCommit) {
                    currentCommit.diff = currentDiffLines.join('\n');
                    commits.push(currentCommit);
                }

                if (commits.length === 0) {
                    vscode.window.showInformationMessage(`No commit history found for line ${lineNumber} in ${path.basename(filePath)}.`);
                    return;
                }

                const panel = vscode.window.createWebviewPanel(
                    'lineHistory',
                    `Line History: ${path.basename(filePath)} (L${lineNumber})`,
                    vscode.ViewColumn.One,
                    { enableScripts: true }
                );

                const msgDisposable = panel.webview.onDidReceiveMessage(async message => {
                    if (message.command === 'showCommitDetails') {
                        vscode.commands.executeCommand('mini-blame.showCommitDetails', message.hash, filePath);
                    } else if (message.command === 'copySHA' && typeof message.hash === 'string') {
                        await vscode.env.clipboard.writeText(message.hash);
                        vscode.window.showInformationMessage(`Copied Commit SHA: ${message.hash.substring(0, 7)}`);
                    }
                });

                panel.onDidDispose(() => {
                    msgDisposable.dispose();
                });

                const commitsData: LineCommitHistoryView[] = commits.map(c => ({
                    hash: c.hash,
                    author: c.author,
                    email: c.email,
                    date: c.date,
                    subject: c.subject,
                    diffHtml: renderDiffToHtml(c.diff)
                }));

                panel.webview.html = buildLineHistoryHtml({
                    fileName: path.basename(filePath),
                    lineNumber,
                    commits: commitsData
                });
            } catch (error: unknown) {
                const msg = error instanceof Error ? error.message : String(error);
                vscode.window.showErrorMessage(`Failed to retrieve line history: ${msg}`);
            }
        })
    );
}

async function compareWithWorking(gitRoot: string, commitHash: string, filePath: string) {
    try {
        const relPath = path.relative(gitRoot, filePath).replace(/\\/g, '/');
        const fileName = path.basename(filePath);
        const leftUri = buildGitUri(gitRoot, commitHash, relPath, fileName);
        await vscode.commands.executeCommand(
            'vscode.diff',
            leftUri,
            vscode.Uri.file(filePath),
            `${fileName} (${commitHash.substring(0, 7)} ⟷ Working Tree)`
        );
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Failed to compare with working tree: ${msg}`);
    }
}

async function copyCommitMessage(gitRoot: string, commitHash: string) {
    try {
        const message = await execGit(['show', '-s', '--format=%B', commitHash], { cwd: gitRoot });
        await vscode.env.clipboard.writeText(message.trim());
        vscode.window.showInformationMessage('Copied Commit Message!');
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Failed to copy commit message: ${msg}`);
    }
}

async function createBranchAtCommit(gitRoot: string, commitHash: string) {
    const branchName = await vscode.window.showInputBox({
        prompt: 'Enter name for the new branch',
        placeHolder: 'feature-branch'
    });
    if (branchName) {
        try {
            await execGit(['branch', branchName, commitHash], { cwd: gitRoot });
            vscode.window.showInformationMessage(`Created branch "${branchName}" at ${commitHash.substring(0, 7)}.`);
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(`Failed to create branch: ${msg}`);
        }
    }
}

async function createTagAtCommit(gitRoot: string, commitHash: string) {
    const tagName = await vscode.window.showInputBox({
        prompt: 'Enter name for the new tag',
        placeHolder: 'v1.0.0'
    });
    if (tagName) {
        try {
            await execGit(['tag', tagName, commitHash], { cwd: gitRoot });
            vscode.window.showInformationMessage(`Created tag "${tagName}" at ${commitHash.substring(0, 7)}.`);
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(`Failed to create tag: ${msg}`);
        }
    }
}
