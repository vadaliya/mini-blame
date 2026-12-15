import * as assert from 'assert';
import {
    extractLineDiff,
    formatRelativeDate,
    parsePorcelainBlame,
    parseRemoteUrl
} from '../git.js';
import {
    escapeHtml,
    renderDiffToHtml
} from '../webview.js';

suite('Mini Blame Unit Tests', () => {
    test('parsePorcelainBlame parses single and grouped lines', () => {
        const hash1 = 'a'.repeat(40);
        const hash2 = 'b'.repeat(40);
        const sample = [
            `${hash1} 1 1 2`,
            'author Alice',
            'author-mail <alice@example.com>',
            'author-time 1700000000',
            'summary Initial commit ✨',
            'filename src/app.ts',
            '\tconst x = 1;',
            `${hash1} 2 2`,
            '\tconst y = 2;',
            `${hash2} 5 3 1`,
            'author Bob',
            'author-mail <bob@example.com>',
            'author-time 1700000100',
            'summary Update line',
            'filename src/app.ts',
            '\tconst z = 3;'
        ].join('\n');

        const result = parsePorcelainBlame(sample);
        assert.strictEqual(result.commits.size, 2);
        assert.strictEqual(result.commits.get(hash1)?.author, 'Alice');
        assert.strictEqual(result.commits.get(hash1)?.email, 'alice@example.com');
        assert.strictEqual(result.commits.get(hash1)?.summary, 'Initial commit ✨');
        assert.strictEqual(result.lines[1]?.commitHash, hash1);
        assert.strictEqual(result.lines[2]?.commitHash, hash1);
        assert.strictEqual(result.lines[3]?.commitHash, hash2);
        assert.strictEqual(result.lines[3]?.originalLineNumber, 5);
    });

    test('parseRemoteUrl supports SSH, HTTPS, and custom hosts', () => {
        assert.deepStrictEqual(
            parseRemoteUrl('git@github.com:user/repo.git'),
            { base: 'https://github.com/user/repo', provider: 'github' }
        );
        assert.deepStrictEqual(
            parseRemoteUrl('https://gitlab.com/org/proj.git'),
            { base: 'https://gitlab.com/org/proj', provider: 'gitlab' }
        );
        assert.deepStrictEqual(
            parseRemoteUrl('https://bitbucket.org/team/repo.git'),
            { base: 'https://bitbucket.org/team/repo', provider: 'bitbucket' }
        );
        assert.deepStrictEqual(
            parseRemoteUrl('git@git.company.com:team/app.git', { 'git.company.com': 'gitlab' }),
            { base: 'https://git.company.com/team/app', provider: 'gitlab' }
        );
    });

    test('extractLineDiff extracts deletions and target added line', () => {
        const diff = [
            'diff --git a/file.ts b/file.ts',
            'index 111..222 100644',
            '--- a/file.ts',
            '+++ b/file.ts',
            '@@ -10,2 +10,2 @@',
            '-const oldA = 1;',
            '+const newA = 1;',
            '-const oldB = 2;',
            '+const newB = 2;'
        ].join('\n');

        assert.deepStrictEqual(extractLineDiff(diff, 11), [
            '-const oldB = 2;',
            '+const newB = 2;'
        ]);
    });

    test('formatRelativeDate formats days, months, and years', () => {
        const now = 1700000000 * 1000;
        assert.strictEqual(formatRelativeDate(1700000000, now), 'Recently');
        assert.strictEqual(formatRelativeDate(1700000000 - 86400, now), '1 day ago');
        assert.strictEqual(formatRelativeDate(1700000000 - 5 * 86400, now), '5 days ago');
        assert.strictEqual(formatRelativeDate(1700000000 - 65 * 86400, now), '2 months ago');
    });

    test('escapeHtml and renderDiffToHtml sanitize HTML', () => {
        assert.strictEqual(escapeHtml(`<script>"'&`), '&lt;script&gt;&quot;&#039;&amp;');
        const html = renderDiffToHtml('@@ -1 +1 @@\n-old\n+<script>alert(1)</script>');
        assert.ok(html.includes('class="diff-line diff-hunk"'));
        assert.ok(html.includes('class="diff-line diff-del"'));
        assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    });
});
