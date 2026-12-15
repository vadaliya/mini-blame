import * as crypto from 'crypto';

export interface ChangedFileEntry {
    status: string;
    file: string;
}

export interface LineCommitHistoryView {
    hash: string;
    author: string;
    email: string;
    date: string;
    subject: string;
    diffHtml: string;
}

/**
 * Generates a cryptographic nonce for Content-Security-Policy script tags.
 */
export function getNonce(): string {
    return crypto.randomBytes(16).toString('base64');
}

/**
 * Escapes characters for safe HTML text and attribute content.
 */
export function escapeHtml(unsafe: string): string {
    return unsafe
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

/**
 * Parses and renders Git patch/diff to syntax-colored HTML.
 */
export function renderDiffToHtml(diffText: string): string {
    const lines = diffText.split(/\r?\n/);
    const filteredLines = lines.filter(line => {
        if (line.startsWith('diff --git')) { return false; }
        if (line.startsWith('index ')) { return false; }
        if (line.startsWith('new file ')) { return false; }
        if (line.startsWith('deleted file ')) { return false; }
        if (line.startsWith('similarity ')) { return false; }
        if (line.startsWith('rename ')) { return false; }
        if (line.startsWith('--- ') || line.startsWith('+++ ')) { return false; }
        if (line.startsWith('old mode ') || line.startsWith('new mode ')) { return false; }
        return true;
    });

    return filteredLines.map(line => {
        if (line.startsWith('+') && !line.startsWith('+++')) {
            return `<div class="diff-line diff-add">${escapeHtml(line)}</div>`;
        } else if (line.startsWith('-') && !line.startsWith('---')) {
            return `<div class="diff-line diff-del">${escapeHtml(line)}</div>`;
        } else if (line.startsWith('@@')) {
            return `<div class="diff-line diff-hunk">${escapeHtml(line)}</div>`;
        } else {
            return `<div class="diff-line">${escapeHtml(line)}</div>`;
        }
    }).join('');
}

/**
 * Safely serializes JSON for embedding inside a <script> tag.
 */
function safeJsonForScript(data: unknown): string {
    return JSON.stringify(data).replace(/</g, '\\u003c');
}

export function buildCommitDetailsHtml(params: {
    commitHash: string;
    subject: string;
    author: string;
    email: string;
    date: string;
    body: string;
    files: ChangedFileEntry[];
}): string {
    const nonce = getNonce();
    const { commitHash, subject, author, email, date, body, files } = params;

    const fileListHtml = files.map(entry => {
        const badgeClass = entry.status.charAt(0);
        return `
            <li class="file-item" data-file="${escapeHtml(entry.file)}">
                <span class="status-badge status-${escapeHtml(badgeClass)}">${escapeHtml(entry.status)}</span>
                <span class="file-name">${escapeHtml(entry.file)}</span>
            </li>
        `;
    }).join('');

    return `<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
    <style>
        body {
            font-family: var(--vscode-font-family, 'Segoe UI', sans-serif);
            background-color: var(--vscode-editor-background);
            color: var(--vscode-editor-foreground);
            margin: 0;
            padding: 20px;
            display: flex;
            flex-direction: column;
            height: 100vh;
            box-sizing: border-box;
        }
        .header {
            border-bottom: 1px solid var(--vscode-widget-border);
            padding-bottom: 15px;
            margin-bottom: 15px;
        }
        .title {
            font-size: 1.4em;
            font-weight: bold;
            margin: 0 0 10px 0;
            color: var(--vscode-textLink-activeForeground);
        }
        .meta-row {
            display: flex;
            gap: 20px;
            font-size: 0.9em;
            color: var(--vscode-descriptionForeground);
            margin-bottom: 8px;
        }
        .container {
            display: flex;
            flex: 1;
            gap: 20px;
            min-height: 0;
        }
        .sidebar {
            flex: 1;
            max-width: 320px;
            display: flex;
            flex-direction: column;
            gap: 15px;
            min-height: 0;
        }
        .main-panel {
            flex: 2;
            display: flex;
            flex-direction: column;
            min-height: 0;
            border: 1px solid var(--vscode-widget-border);
            border-radius: 4px;
            background-color: var(--vscode-textCodeBlock-background);
        }
        .section-title {
            font-size: 1em;
            font-weight: bold;
            border-bottom: 1px solid var(--vscode-widget-border);
            padding: 8px 12px;
            margin: 0;
            background-color: var(--vscode-editorWidget-background);
        }
        .scrollable {
            overflow: auto;
            flex: 1;
            padding: 12px;
        }
        .commit-body {
            white-space: pre-wrap;
            font-size: 0.9em;
            line-height: 1.4;
            font-family: var(--vscode-font-family, sans-serif);
        }
        .file-list {
            list-style: none;
            padding: 0;
            margin: 0;
            font-family: var(--vscode-editor-font-family, monospace);
            font-size: 0.85em;
        }
        .file-item {
            display: flex;
            align-items: center;
            gap: 8px;
            padding: 6px 8px;
            cursor: pointer;
            border-radius: 4px;
            transition: background-color 0.12s ease;
        }
        .file-item:hover {
            background-color: var(--vscode-list-hoverBackground);
        }
        .file-item.active {
            background-color: var(--vscode-list-activeSelectionBackground);
            color: var(--vscode-list-activeSelectionForeground);
        }
        .file-name {
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .status-badge {
            font-weight: bold;
            font-size: 0.75em;
            padding: 2px 6px;
            border-radius: 3px;
            min-width: 15px;
            text-align: center;
        }
        .status-M { background-color: rgba(230, 162, 44, 0.2); color: #e6a23c; }
        .status-A { background-color: rgba(103, 194, 58, 0.2); color: #67c23a; }
        .status-D { background-color: rgba(245, 108, 108, 0.2); color: #f56c6c; }
        .status-R { background-color: rgba(64, 158, 255, 0.2); color: #409eff; }
        .diff-container {
            font-family: var(--vscode-editor-font-family, monospace);
            font-size: 11.5px;
            white-space: pre-wrap;
            margin: 0;
            line-height: 1.5;
        }
        .diff-line {
            padding: 1px 8px;
            min-height: 16px;
        }
        .diff-add {
            background-color: rgba(103, 194, 58, 0.12);
            color: #4ec9b0;
        }
        .diff-del {
            background-color: rgba(245, 108, 108, 0.12);
            color: #f44747;
        }
        .diff-hunk {
            background-color: rgba(0, 122, 204, 0.12);
            color: #85c5ec;
            font-weight: bold;
        }
    </style>
</head>
<body>
    <div class="header">
        <div class="title">${escapeHtml(subject)}</div>
        <div class="meta-row">
            <div><strong>Author:</strong> ${escapeHtml(author)} (${escapeHtml(email)})</div>
            <div><strong>Date:</strong> ${escapeHtml(date)}</div>
        </div>
        <div class="meta-row">
            <div><strong>Commit:</strong> ${escapeHtml(commitHash)}</div>
        </div>
    </div>
    <div class="container">
        <div class="sidebar">
            <div class="main-panel">
                <div class="section-title">Message Body</div>
                <div class="scrollable">
                    <div class="commit-body">${escapeHtml(body || 'No description provided.')}</div>
                </div>
            </div>
            <div class="main-panel">
                <div class="section-title">Files Changed</div>
                <div class="scrollable">
                    <ul class="file-list" id="file-list">
                        ${fileListHtml || '<li class="file-empty" style="padding: 6px 8px;">No files changed.</li>'}
                    </ul>
                </div>
            </div>
        </div>
        <div class="main-panel">
            <div class="section-title" id="diff-title">File Diff</div>
            <div class="scrollable">
                <div class="diff-container" id="diff-viewport"></div>
            </div>
        </div>
    </div>

    <script nonce="${nonce}">
        const vscode = acquireVsCodeApi();
        let currentLoadingFile = null;

        function selectFile(file) {
            document.querySelectorAll('.file-item').forEach(item => {
                if (item.getAttribute('data-file') === file) {
                    item.classList.add('active');
                } else {
                    item.classList.remove('active');
                }
            });

            document.getElementById('diff-title').textContent = "File Diff: " + file;
            const viewport = document.getElementById('diff-viewport');
            viewport.innerHTML = '<div style="padding: 20px; color: var(--vscode-descriptionForeground);">Loading diff...</div>';
            currentLoadingFile = file;

            vscode.postMessage({
                command: 'fetchDiff',
                file: file
            });
        }

        document.getElementById('file-list').addEventListener('click', (event) => {
            const item = event.target.closest('.file-item');
            if (!item) { return; }
            const file = item.getAttribute('data-file');
            if (file) {
                selectFile(file);
            }
        });

        window.addEventListener('message', event => {
            const message = event.data;
            if (message.command === 'diffLoaded') {
                if (message.file === currentLoadingFile) {
                    const viewport = document.getElementById('diff-viewport');
                    viewport.innerHTML = message.diffHtml || '<div style="padding: 20px; color: var(--vscode-descriptionForeground);">No diff available for this file.</div>';
                }
            } else if (message.command === 'diffFailed') {
                if (message.file === currentLoadingFile) {
                    const viewport = document.getElementById('diff-viewport');
                    const errDiv = document.createElement('div');
                    errDiv.style.padding = '20px';
                    errDiv.style.color = 'var(--vscode-errorForeground)';
                    errDiv.textContent = 'Failed to load diff: ' + (message.error || 'Unknown error');
                    viewport.innerHTML = '';
                    viewport.appendChild(errDiv);
                }
            }
        });

        window.addEventListener('DOMContentLoaded', () => {
            const firstItem = document.querySelector('.file-item');
            if (firstItem) {
                const firstFile = firstItem.getAttribute('data-file');
                if (firstFile) {
                    selectFile(firstFile);
                }
            } else {
                document.getElementById('diff-viewport').innerHTML = '<div style="padding: 20px; color: var(--vscode-descriptionForeground);">No files changed in this commit.</div>';
            }
        });
    </script>
</body>
</html>`;
}

export function buildLineHistoryHtml(params: {
    fileName: string;
    lineNumber: number;
    commits: LineCommitHistoryView[];
}): string {
    const nonce = getNonce();
    const { fileName, lineNumber, commits } = params;

    const timelineHtml = commits.map((commit, index) => {
        const isFirst = index === 0;
        const authorInitials = commit.author
            .split(' ')
            .filter(Boolean)
            .map(n => n[0])
            .join('')
            .substring(0, 2)
            .toUpperCase() || '?';

        return `
            <div class="timeline-item ${isFirst ? 'active' : ''}" data-hash="${escapeHtml(commit.hash)}">
                <div class="timeline-marker">
                    <div class="timeline-dot">${escapeHtml(authorInitials)}</div>
                    <div class="timeline-line"></div>
                </div>
                <div class="timeline-content">
                    <div class="commit-subject">${escapeHtml(commit.subject)}</div>
                    <div class="commit-meta-small">
                        <span class="commit-author">${escapeHtml(commit.author)}</span>
                        <span class="commit-date">${escapeHtml(commit.date)}</span>
                    </div>
                    <div class="commit-hash-badge">${escapeHtml(commit.hash.substring(0, 7))}</div>
                </div>
            </div>
        `;
    }).join('');

    return `<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
    <style>
        body {
            font-family: var(--vscode-font-family, 'Segoe UI', sans-serif);
            background-color: var(--vscode-editor-background);
            color: var(--vscode-editor-foreground);
            margin: 0;
            padding: 20px;
            display: flex;
            flex-direction: column;
            height: 100vh;
            box-sizing: border-box;
        }
        .header {
            border-bottom: 1px solid var(--vscode-widget-border);
            padding-bottom: 12px;
            margin-bottom: 16px;
        }
        .title {
            font-size: 1.3em;
            font-weight: bold;
            margin: 0 0 4px 0;
            color: var(--vscode-textLink-activeForeground);
        }
        .subtitle {
            font-size: 0.9em;
            color: var(--vscode-descriptionForeground);
        }
        .container {
            display: flex;
            flex: 1;
            gap: 20px;
            min-height: 0;
        }
        .sidebar {
            flex: 1;
            max-width: 380px;
            display: flex;
            flex-direction: column;
            border: 1px solid var(--vscode-widget-border);
            border-radius: 6px;
            background-color: var(--vscode-sideBar-background);
            min-height: 0;
        }
        .sidebar-title {
            font-size: 0.9em;
            font-weight: bold;
            border-bottom: 1px solid var(--vscode-widget-border);
            padding: 10px 14px;
            margin: 0;
            background-color: var(--vscode-editorWidget-background);
            color: var(--vscode-descriptionForeground);
            letter-spacing: 0.5px;
            text-transform: uppercase;
        }
        .timeline-container {
            overflow-y: auto;
            flex: 1;
            padding: 16px 10px;
        }
        .timeline-item {
            display: flex;
            cursor: pointer;
            position: relative;
            padding-bottom: 16px;
            transition: all 0.15s ease;
        }
        .timeline-item:last-child {
            padding-bottom: 0;
        }
        .timeline-item:last-child .timeline-line {
            display: none;
        }
        .timeline-marker {
            display: flex;
            flex-direction: column;
            align-items: center;
            margin-right: 12px;
            position: relative;
        }
        .timeline-dot {
            width: 24px;
            height: 24px;
            border-radius: 50%;
            background-color: var(--vscode-button-secondaryBackground);
            color: var(--vscode-button-secondaryForeground);
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 8.5px;
            font-weight: bold;
            z-index: 2;
            border: 2px solid var(--vscode-sideBar-background);
            transition: all 0.15s ease;
        }
        .timeline-line {
            width: 2px;
            flex: 1;
            background-color: var(--vscode-widget-border);
            z-index: 1;
        }
        .timeline-content {
            flex: 1;
            padding: 6px 12px;
            background-color: var(--vscode-textCodeBlock-background);
            border-radius: 6px;
            border: 1px solid transparent;
            transition: all 0.15s ease;
            position: relative;
            display: flex;
            flex-direction: column;
            gap: 4px;
        }
        .timeline-item:hover .timeline-content {
            background-color: var(--vscode-list-hoverBackground);
            border-color: var(--vscode-widget-border);
        }
        .timeline-item.active .timeline-content {
            background-color: var(--vscode-list-activeSelectionBackground);
            color: var(--vscode-list-activeSelectionForeground);
            border-color: var(--vscode-focusBorder);
            box-shadow: 0 2px 8px rgba(0,0,0,0.15);
        }
        .timeline-item.active .timeline-dot {
            background-color: var(--vscode-button-background);
            color: var(--vscode-button-foreground);
            transform: scale(1.1);
        }
        .commit-subject {
            font-size: 0.9em;
            font-weight: 600;
            line-height: 1.3;
            display: -webkit-box;
            -webkit-line-clamp: 2;
            -webkit-box-orient: vertical;
            overflow: hidden;
        }
        .commit-meta-small {
            display: flex;
            justify-content: space-between;
            font-size: 0.8em;
            color: var(--vscode-descriptionForeground);
            gap: 8px;
        }
        .timeline-item.active .commit-meta-small {
            color: inherit;
            opacity: 0.85;
        }
        .commit-hash-badge {
            position: absolute;
            top: 6px;
            right: 8px;
            font-size: 8px;
            font-family: monospace;
            background-color: rgba(128,128,128,0.15);
            padding: 2px 4px;
            border-radius: 3px;
            color: var(--vscode-descriptionForeground);
        }
        .timeline-item.active .commit-hash-badge {
            background-color: rgba(255,255,255,0.15);
            color: inherit;
        }
        .main-panel {
            flex: 2;
            display: flex;
            flex-direction: column;
            border: 1px solid var(--vscode-widget-border);
            border-radius: 6px;
            background-color: var(--vscode-editor-background);
            min-height: 0;
        }
        .detail-header {
            padding: 16px;
            border-bottom: 1px solid var(--vscode-widget-border);
            background-color: var(--vscode-editorWidget-background);
            display: flex;
            flex-direction: column;
            gap: 12px;
        }
        .detail-subject {
            font-size: 1.15em;
            font-weight: bold;
            margin: 0;
        }
        .detail-meta-grid {
            display: grid;
            grid-template-columns: auto 1fr;
            gap: 6px 16px;
            font-size: 0.85em;
            color: var(--vscode-descriptionForeground);
        }
        .detail-meta-label {
            font-weight: bold;
        }
        .action-bar {
            display: flex;
            gap: 10px;
            margin-top: 4px;
        }
        .action-btn {
            background-color: var(--vscode-button-background);
            color: var(--vscode-button-foreground);
            border: none;
            padding: 6px 12px;
            font-size: 0.85em;
            font-weight: 500;
            border-radius: 4px;
            cursor: pointer;
            display: inline-flex;
            align-items: center;
            gap: 6px;
            transition: background-color 0.15s ease;
        }
        .action-btn:hover {
            background-color: var(--vscode-button-hoverBackground);
        }
        .action-btn.secondary {
            background-color: var(--vscode-button-secondaryBackground);
            color: var(--vscode-button-secondaryForeground);
        }
        .action-btn.secondary:hover {
            background-color: var(--vscode-button-secondaryHoverBackground);
        }
        .detail-diff-panel {
            flex: 1;
            display: flex;
            flex-direction: column;
            min-height: 0;
        }
        .detail-diff-title {
            font-size: 0.85em;
            font-weight: bold;
            padding: 8px 16px;
            margin: 0;
            border-bottom: 1px solid var(--vscode-widget-border);
            background-color: var(--vscode-editorWidget-background);
            color: var(--vscode-descriptionForeground);
        }
        .scrollable {
            overflow: auto;
            flex: 1;
            padding: 16px;
        }
        .diff-container {
            font-family: var(--vscode-editor-font-family, monospace);
            font-size: 11.5px;
            white-space: pre-wrap;
            margin: 0;
            line-height: 1.5;
        }
        .diff-line {
            padding: 1px 8px;
            min-height: 16px;
        }
        .diff-add {
            background-color: rgba(103, 194, 58, 0.12);
            color: #4ec9b0;
        }
        .diff-del {
            background-color: rgba(245, 108, 108, 0.12);
            color: #f44747;
        }
        .diff-hunk {
            background-color: rgba(0, 122, 204, 0.12);
            color: #85c5ec;
            font-weight: bold;
        }
    </style>
</head>
<body>
    <div class="header">
        <div class="title">Line History</div>
        <div class="subtitle">Traced history for <strong>${escapeHtml(fileName)}</strong> • Line ${lineNumber}</div>
    </div>

    <div class="container">
        <div class="sidebar">
            <div class="sidebar-title">Commits Modifying Line</div>
            <div class="timeline-container" id="timeline-container">
                ${timelineHtml}
            </div>
        </div>

        <div class="main-panel">
            <div class="detail-header">
                <div class="detail-subject" id="detail-subject"></div>
                <div class="detail-meta-grid">
                    <span class="detail-meta-label">Author:</span>
                    <span id="detail-author"></span>
                    <span class="detail-meta-label">Date:</span>
                    <span id="detail-date"></span>
                    <span class="detail-meta-label">Commit:</span>
                    <span id="detail-hash" style="font-family: monospace;"></span>
                </div>
                <div class="action-bar">
                    <button class="action-btn" id="btn-commit-details">
                        <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
                            <path d="M8 1a7 7 0 100 14A7 7 0 008 1zm0 13a6 6 0 110-12 6 6 0 010 12z"/>
                            <path d="M7 6h2v6H7zm0-2h2v1.5H7z"/>
                        </svg>
                        Show Commit Details
                    </button>
                    <button class="action-btn secondary" id="btn-copy-sha">
                        <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
                            <path d="M4 2h8v2H4V2zm10 4v9H2V6h12zm-1 1H3v7h10V7zM5 11h6v1H5v-1zm0-2h6v1H5V9z"/>
                        </svg>
                        Copy SHA
                    </button>
                </div>
            </div>

            <div class="detail-diff-panel">
                <div class="detail-diff-title">Line Diff</div>
                <div class="scrollable">
                    <div class="diff-container" id="diff-viewport"></div>
                </div>
            </div>
        </div>
    </div>

    <script nonce="${nonce}">
        const vscode = acquireVsCodeApi();
        const commits = ${safeJsonForScript(commits)};
        let selectedHash = null;

        function selectCommit(hash) {
            selectedHash = hash;

            document.querySelectorAll('.timeline-item').forEach(item => {
                if (item.getAttribute('data-hash') === hash) {
                    item.classList.add('active');
                } else {
                    item.classList.remove('active');
                }
            });

            const commit = commits.find(c => c.hash === hash);
            if (commit) {
                document.getElementById('detail-subject').textContent = commit.subject;
                document.getElementById('detail-author').textContent = commit.author + " (" + commit.email + ")";
                document.getElementById('detail-date').textContent = commit.date;
                document.getElementById('detail-hash').textContent = commit.hash;

                const viewport = document.getElementById('diff-viewport');
                viewport.innerHTML = commit.diffHtml || '<div style="padding: 20px; color: var(--vscode-descriptionForeground);">No diff content.</div>';
            }
        }

        document.getElementById('timeline-container').addEventListener('click', (event) => {
            const item = event.target.closest('.timeline-item');
            if (!item) { return; }
            const hash = item.getAttribute('data-hash');
            if (hash) {
                selectCommit(hash);
            }
        });

        document.getElementById('btn-commit-details').addEventListener('click', () => {
            if (selectedHash) {
                vscode.postMessage({ command: 'showCommitDetails', hash: selectedHash });
            }
        });

        document.getElementById('btn-copy-sha').addEventListener('click', () => {
            if (selectedHash) {
                vscode.postMessage({ command: 'copySHA', hash: selectedHash });
            }
        });

        window.addEventListener('DOMContentLoaded', () => {
            if (commits.length > 0) {
                selectCommit(commits[0].hash);
            }
        });
    </script>
</body>
</html>`;
}
