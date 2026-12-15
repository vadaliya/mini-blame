import { execFile } from 'child_process';
import * as path from 'path';

export interface CommitInfo {
    hash: string;
    author: string;
    email: string;
    time: number;
    summary: string;
    filename?: string;
}

export interface LineBlame {
    commitHash: string;
    originalLineNumber: number;
    finalLineNumber: number;
    filename?: string;
}

export interface FileBlameCache {
    commits: Map<string, CommitInfo>;
    lines: LineBlame[];
}

export interface FullCommitMetadata {
    hash: string;
    parentHash: string;
    author: string;
    email: string;
    relDate: string;
    fullDate: string;
    subject: string;
    bodyLines: string[];
}

export type RemoteProvider = 'github' | 'gitlab' | 'bitbucket' | 'unknown';

export interface RemoteInfo {
    base: string;
    provider: RemoteProvider;
}

const MAX_CACHE_SIZE = 500;
const gitRootCache = new Map<string, string | null>();
const remoteCache = new Map<string, RemoteInfo | null>();
export const commitMetadataCache = new Map<string, FullCommitMetadata>();

/**
 * Inserts into a Map while keeping its size bounded (FIFO eviction).
 */
export function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V, maxSize = MAX_CACHE_SIZE): void {
    if (cache.has(key)) {
        cache.delete(key);
    } else if (cache.size >= maxSize) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) {
            cache.delete(oldestKey);
        }
    }
    cache.set(key, value);
}

/**
 * Clears cached repository roots and remote URLs.
 */
export function clearRepoCaches(): void {
    gitRootCache.clear();
    remoteCache.clear();
}

/**
 * Executes a git command safely without invoking a shell.
 */
export function execGit(args: string[], options: { cwd: string; input?: string }): Promise<string> {
    return new Promise((resolve, reject) => {
        const child = execFile(
            'git',
            args,
            { cwd: options.cwd, maxBuffer: 100 * 1024 * 1024 },
            (error, stdout) => {
                if (error) {
                    reject(error);
                } else {
                    resolve(stdout);
                }
            }
        );

        if (options.input !== undefined && child.stdin) {
            child.stdin.on('error', () => {
                // Ignore EPIPE if git exits early
            });
            child.stdin.end(options.input, 'utf8');
        }
    });
}

/**
 * Finds the Git repository root (main or submodule) for a given file, cached by directory.
 */
export async function getGitRoot(filePath: string): Promise<string | undefined> {
    const fileDir = path.dirname(filePath);
    if (gitRootCache.has(fileDir)) {
        const cached = gitRootCache.get(fileDir);
        return cached ?? undefined;
    }

    try {
        const gitRoot = (await execGit(['rev-parse', '--show-toplevel'], { cwd: fileDir })).trim();
        const resolved = path.resolve(gitRoot);
        setBoundedCache(gitRootCache, fileDir, resolved);
        return resolved;
    } catch {
        setBoundedCache(gitRootCache, fileDir, null);
        return undefined;
    }
}

/**
 * Parses `git blame --porcelain` output for an entire file.
 */
export function parsePorcelainBlame(output: string): FileBlameCache {
    const lines = output.split(/\r?\n/);
    const commits = new Map<string, CommitInfo>();
    const lineBlames: LineBlame[] = [];

    let i = 0;
    while (i < lines.length) {
        const headerLine = lines[i];
        if (!headerLine) {
            i++;
            continue;
        }

        const match = headerLine.match(/^([0-9a-f]{40})\s+(\d+)\s+(\d+)(?:\s+(\d+))?/);
        if (!match) {
            i++;
            continue;
        }

        const hash = match[1];
        const originalLineNumber = parseInt(match[2], 10);
        const finalLineNumber = parseInt(match[3], 10);

        if (!commits.has(hash)) {
            commits.set(hash, {
                hash,
                author: 'Unknown',
                email: '',
                time: 0,
                summary: ''
            });
        }

        const commitInfo = commits.get(hash)!;

        i++;
        while (i < lines.length) {
            const line = lines[i];
            if (line.startsWith('\t')) {
                i++;
                break;
            }

            if (line.startsWith('author ')) {
                commitInfo.author = line.substring(7).trim();
            } else if (line.startsWith('author-mail ')) {
                commitInfo.email = line.substring(12).trim().replace(/^<|>$/g, '');
            } else if (line.startsWith('author-time ')) {
                commitInfo.time = parseInt(line.substring(12).trim(), 10);
            } else if (line.startsWith('summary ')) {
                commitInfo.summary = line.substring(8).trim();
            } else if (line.startsWith('filename ')) {
                commitInfo.filename = line.substring(9).trim();
            }

            if (/^([0-9a-f]{40})\s+(\d+)/.test(line)) {
                break;
            }
            i++;
        }

        lineBlames[finalLineNumber] = {
            commitHash: hash,
            originalLineNumber,
            finalLineNumber,
            filename: commitInfo.filename
        };
    }

    return { commits, lines: lineBlames };
}

/**
 * Fetches and caches commit metadata using NUL-delimited git show output.
 */
export async function getCommitMetadata(commitHash: string, gitRoot: string): Promise<FullCommitMetadata> {
    const cached = commitMetadataCache.get(commitHash);
    if (cached) {
        return cached;
    }

    const metadataRaw = await execGit(
        ['show', '-s', '--format=%P%x00%an%x00%ae%x00%ar%x00%ad%x00%s%x00%b', '--date=format:%B %d, %Y %I:%M %p', commitHash],
        { cwd: gitRoot }
    );

    const parts = metadataRaw.split('\x00');
    const parentHash = (parts[0] || '').trim().split(' ')[0] || commitHash;
    const author = (parts[1] || 'Unknown').trim();
    const email = (parts[2] || '').trim();
    let relDate = (parts[3] || '').trim();
    const fullDate = (parts[4] || '').trim().replace(/ 0(\d:)/, ' $1');
    const subject = (parts[5] || '').trim();
    const bodyLines = (parts[6] || '').split(/\r?\n/).filter(l => l.trim() !== '');

    if (relDate === '1 year ago') {
        relDate = '12 months ago';
    }

    const metadata: FullCommitMetadata = {
        hash: commitHash,
        parentHash,
        author,
        email,
        relDate,
        fullDate,
        subject,
        bodyLines
    };

    setBoundedCache(commitMetadataCache, commitHash, metadata);
    return metadata;
}

/**
 * Extracts the diff lines (deletions + added line) for a specific 1-indexed line in a unified=0 diff.
 */
export function extractLineDiff(diffOutput: string, targetLine: number): string[] {
    const diffLines = diffOutput.split(/\r?\n/);
    const result: string[] = [];

    for (let i = 0; i < diffLines.length; i++) {
        const match = diffLines[i].match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
        if (!match) {
            continue;
        }

        const hunkNewStart = parseInt(match[1], 10);
        const hunkNewLen = parseInt(match[2] !== undefined ? match[2] : '1', 10);

        if (targetLine >= hunkNewStart && targetLine < hunkNewStart + hunkNewLen) {
            let currentNew = hunkNewStart;
            let tempDeletions: string[] = [];

            for (let j = i + 1; j < diffLines.length && !diffLines[j].startsWith('@@'); j++) {
                const dLine = diffLines[j];
                if (dLine.startsWith('diff --git')) {
                    break;
                }
                if (dLine.startsWith('-')) {
                    tempDeletions.push(dLine);
                } else if (dLine.startsWith('+')) {
                    if (currentNew === targetLine) {
                        result.push(...tempDeletions);
                        result.push(dLine);
                        break;
                    }
                    currentNew++;
                    tempDeletions = [];
                }
            }
            break;
        }
    }

    return result;
}

/**
 * Formats a Unix timestamp (seconds) into a human-readable relative string.
 */
export function formatRelativeDate(unixSeconds: number, nowMs = Date.now()): string {
    if (!unixSeconds || unixSeconds <= 0) {
        return '';
    }
    const diffDays = Math.floor((nowMs - unixSeconds * 1000) / 86400000);
    if (diffDays > 365) {
        const years = Math.floor(diffDays / 365);
        const months = Math.floor((diffDays % 365) / 30);
        return `${years} year${years > 1 ? 's' : ''}${months > 0 ? `, ${months} month${months > 1 ? 's' : ''}` : ''} ago`;
    }
    if (diffDays > 30) {
        const months = Math.floor(diffDays / 30);
        return `${months} month${months > 1 ? 's' : ''} ago`;
    }
    if (diffDays === 1) {
        return '1 day ago';
    }
    return diffDays > 0 ? `${diffDays} days ago` : 'Recently';
}

/**
 * Parses a git remote URL into a web base URL and provider type.
 */
export function parseRemoteUrl(
    remoteUrl: string,
    customHosts: Record<string, RemoteProvider> = {}
): RemoteInfo | null {
    let cleanUrl = remoteUrl.trim();
    if (!cleanUrl) {
        return null;
    }
    if (cleanUrl.endsWith('.git')) {
        cleanUrl = cleanUrl.substring(0, cleanUrl.length - 4);
    }

    let base = '';
    let host = '';
    let provider: RemoteProvider = 'unknown';

    const sshMatch = cleanUrl.match(/^git@([^:]+):(.+)$/);
    if (sshMatch) {
        host = sshMatch[1].toLowerCase();
        base = `https://${sshMatch[1]}/${sshMatch[2]}`;
    } else {
        const sshProtoMatch = cleanUrl.match(/^ssh:\/\/(?:[^@]+@)?([^/:]+)(?::\d+)?\/(.+)$/);
        if (sshProtoMatch) {
            host = sshProtoMatch[1].toLowerCase();
            base = `https://${sshProtoMatch[1]}/${sshProtoMatch[2]}`;
        } else {
            const httpMatch = cleanUrl.match(/^https?:\/\/(?:[^@\n]+@)?([^/\n]+)\/(.+)$/);
            if (httpMatch) {
                host = httpMatch[1].toLowerCase();
                base = `https://${httpMatch[1]}/${httpMatch[2]}`;
            } else {
                base = cleanUrl;
            }
        }
    }

    if (host && customHosts[host]) {
        provider = customHosts[host];
    } else if (host.includes('github.com') || base.includes('github.com')) {
        provider = 'github';
    } else if (host.includes('gitlab.com') || base.includes('gitlab.com')) {
        provider = 'gitlab';
    } else if (host.includes('bitbucket.org') || base.includes('bitbucket.org')) {
        provider = 'bitbucket';
    }

    return { base, provider };
}

/**
 * Resolves the Git remote origin URL and parses it into a base web URL and provider.
 */
export async function getRemoteInfo(
    gitRoot: string,
    customHosts: Record<string, RemoteProvider> = {}
): Promise<RemoteInfo | null> {
    const cacheKey = `${gitRoot}:${JSON.stringify(customHosts)}`;
    if (remoteCache.has(cacheKey)) {
        return remoteCache.get(cacheKey)!;
    }
    try {
        const remoteUrl = await execGit(['remote', 'get-url', 'origin'], { cwd: gitRoot });
        const info = parseRemoteUrl(remoteUrl, customHosts);
        setBoundedCache(remoteCache, cacheKey, info);
        return info;
    } catch {
        setBoundedCache(remoteCache, cacheKey, null);
        return null;
    }
}

/**
 * Constructs URLs for viewing commits, files, and pull requests on the web dashboard.
 */
export async function getWebLinks(
    gitRoot: string,
    hash: string,
    relPath: string,
    prNumber?: string,
    customHosts: Record<string, RemoteProvider> = {}
): Promise<{ commitUrl?: string; fileUrl?: string; prUrl?: string }> {
    const remoteInfo = await getRemoteInfo(gitRoot, customHosts);
    if (!remoteInfo) {
        return {};
    }

    const { base, provider } = remoteInfo;
    const links: { commitUrl?: string; fileUrl?: string; prUrl?: string } = {};

    if (provider === 'github') {
        links.commitUrl = `${base}/commit/${hash}`;
        links.fileUrl = `${base}/blob/${hash}/${relPath}`;
        if (prNumber) {
            links.prUrl = `${base}/pull/${prNumber}`;
        }
    } else if (provider === 'gitlab') {
        links.commitUrl = `${base}/-/commit/${hash}`;
        links.fileUrl = `${base}/-/blob/${hash}/${relPath}`;
        if (prNumber) {
            links.prUrl = `${base}/-/merge_requests/${prNumber}`;
        }
    } else if (provider === 'bitbucket') {
        links.commitUrl = `${base}/commits/${hash}`;
        links.fileUrl = `${base}/src/${hash}/${relPath}`;
        if (prNumber) {
            links.prUrl = `${base}/pull-requests/${prNumber}`;
        }
    }
    return links;
}
