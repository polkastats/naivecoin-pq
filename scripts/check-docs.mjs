// Checks the HTML tutorial in docs/: every internal link points at an existing page and anchor, and every
// GitHub link into this repository points at a file or folder that exists. Run: node scripts/check-docs.mjs
// Heading ids are computed exactly like docs/assets/site.js does at runtime.
import fs from 'node:fs';
import path from 'node:path';

const DOCS = 'docs';
const REPO = 'https://github.com/polkastats/naivecoin-pq/';

const decode = (s) => s.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'section';

const pages = fs.readdirSync(DOCS).filter((f) => f.endsWith('.html'));
const anchors = {};
for (const page of pages) {
    const html = fs.readFileSync(path.join(DOCS, page), 'utf8');
    const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
    const article = html.slice(html.indexOf('<article>'), html.indexOf('</article>'));
    const used = new Set();
    for (const m of article.matchAll(/<h([23])((?:\s[^>]*)?)>([\s\S]*?)<\/h\1>/g)) {
        const explicit = /\sid="([^"]+)"/.exec(m[2]);
        let id = explicit ? explicit[1] : null;
        if (!id) {
            const base = slugify(decode(m[3]).trim());
            id = base;
            let n = 2;
            while (used.has(id) || ids.has(id)) { id = base + '-' + n++; }
            ids.add(id);
        }
        used.add(id);
    }
    anchors[page] = ids;
}

let problems = 0, checked = 0;
const report = (page, msg) => { console.log(`${page}: ${msg}`); problems++; };
for (const page of pages) {
    const html = fs.readFileSync(path.join(DOCS, page), 'utf8');
    for (const [, href] of html.matchAll(/\s(?:href|src)="([^"]+)"/g)) {
        checked++;
        if (href.startsWith(REPO)) {
            const m = /^https:\/\/github\.com\/polkastats\/naivecoin-pq\/(?:blob|tree)\/master\/(.+)$/.exec(href);
            if (m && !fs.existsSync(m[1])) { report(page, `GitHub link to missing path: ${m[1]}`); }
            continue;
        }
        if (/^(https?:|mailto:)/.test(href)) { continue; }
        const [file, hash] = href.split('#');
        const target = file === '' ? page : file;
        if (!fs.existsSync(path.join(DOCS, target))) { report(page, `broken link: ${href}`); continue; }
        if (hash && target.endsWith('.html') && !anchors[target].has(hash)) { report(page, `missing anchor: ${href}`); }
    }
}
console.log(`${pages.length} pages, ${checked} links checked, ${problems} problem(s)`);
process.exit(problems ? 1 : 0);
