// Naivecoin-PQ tutorial: navigation, table of contents, search, theme, code helpers.
// Plain JS, no dependencies. Every page includes this file with `defer`.
(function () {
    'use strict';

    // Single source of truth for the chapter list (sidebar, prev/next, search).
    var CHAPTERS = [
        { file: 'index.html', num: '', title: 'Introduction' },
        { file: '01-blockchain.html', num: '1', title: 'Blocks and the chain' },
        { file: '02-proof-of-work.html', num: '2', title: 'Proof of work' },
        { file: '03-transactions.html', num: '3', title: 'Transactions and UTXOs' },
        { file: '04-hybrid-signatures.html', num: '4', title: 'Hybrid post-quantum signatures' },
        { file: '05-wallet.html', num: '5', title: 'The wallet' },
        { file: '06-transaction-pool.html', num: '6', title: 'Transaction pool' },
        { file: '07-p2p-network.html', num: '7', title: 'P2P network and sync' },
        { file: '08-costs.html', num: '8', title: 'Measuring the cost' },
        { file: '09-migration-lessons.html', num: '9', title: 'Migration lessons' },
        { file: '10-running-and-testing.html', num: '10', title: 'Running and testing' },
        { file: 'glossary.html', num: 'A', title: 'Glossary' },
    ];

    var page = document.body.getAttribute('data-page') || 'index.html';
    var current = CHAPTERS.findIndex(function (c) { return c.file === page; });
    var article = document.querySelector('article');

    var el = function (tag, attrs, children) {
        var node = document.createElement(tag);
        Object.keys(attrs || {}).forEach(function (k) {
            if (k === 'text') { node.textContent = attrs[k]; } else { node.setAttribute(k, attrs[k]); }
        });
        (children || []).forEach(function (c) { if (c) { node.appendChild(c); } });
        return node;
    };

    var slugify = function (s) {
        return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'section';
    };

    // ---- Theme ---------------------------------------------------------------------------
    var themeButton = document.getElementById('theme-toggle');
    var isDark = function () {
        var t = document.documentElement.getAttribute('data-theme');
        if (t) { return t === 'dark'; }
        return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    };
    var paintThemeButton = function () {
        if (themeButton) {
            themeButton.textContent = isDark() ? '☀' : '☾';
            themeButton.setAttribute('aria-label', isDark() ? 'Switch to light theme' : 'Switch to dark theme');
        }
    };
    if (themeButton) {
        themeButton.addEventListener('click', function () {
            var next = isDark() ? 'light' : 'dark';
            document.documentElement.setAttribute('data-theme', next);
            try { localStorage.setItem('theme', next); } catch (e) { /* private mode */ }
            paintThemeButton();
        });
    }
    paintThemeButton();

    // ---- Headings: ids + anchor links -----------------------------------------------------
    var headings = article ? Array.prototype.slice.call(article.querySelectorAll('h2, h3')) : [];
    var used = {};
    headings.forEach(function (h) {
        h.setAttribute('data-title', h.textContent.trim());
        if (!h.id) {
            var id = slugify(h.textContent), n = 2;
            while (used[id] || document.getElementById(id)) { id = slugify(h.textContent) + '-' + n++; }
            h.id = id;
        }
        used[h.id] = true;
        var a = el('a', { href: '#' + h.id, class: 'anchor', 'aria-label': 'Link to this section', text: '#' });
        h.appendChild(a);
    });
    var headingText = function (h) { return h.getAttribute('data-title') || h.textContent; };

    // ---- Visited chapters (localStorage) ---------------------------------------------------
    var visited = {};
    try { visited = JSON.parse(localStorage.getItem('visited') || '{}'); } catch (e) { visited = {}; }
    visited[page] = true;
    try { localStorage.setItem('visited', JSON.stringify(visited)); } catch (e) { /* ignore */ }

    // ---- Sidebar ---------------------------------------------------------------------------
    var sidebar = document.getElementById('sidebar');
    if (sidebar) {
        var list = el('ol', { class: 'chapters' });
        CHAPTERS.forEach(function (c, i) {
            var link = el('a', { href: c.file }, [
                el('span', { class: 'num', text: c.num || '◆' }),
                el('span', { class: 'title', text: c.title }),
                visited[c.file] && i !== current ? el('span', { class: 'seen', title: 'visited', text: '✓' }) : null,
            ]);
            var item = el('li', { class: i === current ? 'current' : '' }, [link]);
            if (i === current) {
                link.setAttribute('aria-current', 'page');
                var sub = el('ol', { class: 'sections' });
                headings.filter(function (h) { return h.tagName === 'H2'; }).forEach(function (h) {
                    sub.appendChild(el('li', {}, [el('a', { href: '#' + h.id, 'data-target': h.id, text: headingText(h) })]));
                });
                if (sub.children.length) { item.appendChild(sub); }
            }
            list.appendChild(item);
        });
        sidebar.appendChild(el('p', { class: 'sidebar-label', text: 'Tutorial' }));
        sidebar.appendChild(list);
        var done = CHAPTERS.filter(function (c) { return visited[c.file]; }).length;
        sidebar.appendChild(el('p', { class: 'sidebar-progress', text: done + ' of ' + CHAPTERS.length + ' pages visited' }));
    }

    // ---- On-this-page TOC -------------------------------------------------------------------
    var toc = document.getElementById('toc');
    if (toc && headings.length > 1) {
        var tl = el('ol', {});
        headings.forEach(function (h) {
            tl.appendChild(el('li', { class: h.tagName === 'H3' ? 'sub' : '' },
                [el('a', { href: '#' + h.id, 'data-target': h.id, text: headingText(h) })]));
        });
        toc.appendChild(el('p', { class: 'toc-label', text: 'On this page' }));
        toc.appendChild(tl);
    }

    // ---- Scrollspy: highlight the section being read -----------------------------------------
    var spyLinks = Array.prototype.slice.call(document.querySelectorAll('#toc a[data-target], #sidebar a[data-target]'));
    var setActive = function (id) {
        spyLinks.forEach(function (a) { a.classList.toggle('active', a.getAttribute('data-target') === id); });
    };
    var onScroll = function () {
        var y = window.scrollY + 120, active = headings.length ? headings[0].id : null;
        headings.forEach(function (h) { if (h.offsetTop <= y) { active = h.id; } });
        if (active) { setActive(active); }
        var bar = document.getElementById('progress');
        if (bar) {
            var max = document.documentElement.scrollHeight - window.innerHeight;
            bar.style.width = (max > 0 ? Math.min(100, (window.scrollY / max) * 100) : 100) + '%';
        }
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();

    // ---- Prev / next pager ---------------------------------------------------------------
    var pager = document.getElementById('pager');
    var prev = current > 0 ? CHAPTERS[current - 1] : null;
    var next = current >= 0 && current < CHAPTERS.length - 1 ? CHAPTERS[current + 1] : null;
    var label = function (c) { return (c.num ? (/^\d+$/.test(c.num) ? 'Chapter ' : 'Appendix ') + c.num + ': ' : '') + c.title; };
    if (pager) {
        if (prev) {
            pager.appendChild(el('a', { class: 'prev', href: prev.file, rel: 'prev' },
                [el('span', { class: 'dir', text: '← Previous' }), el('span', { class: 'name', text: label(prev) })]));
        }
        if (next) {
            pager.appendChild(el('a', { class: 'next', href: next.file, rel: 'next' },
                [el('span', { class: 'dir', text: 'Next →' }), el('span', { class: 'name', text: label(next) })]));
        }
    }

    // ---- Mobile drawer ---------------------------------------------------------------------
    var menu = document.getElementById('menu-toggle');
    var closeMenu = function () { document.body.classList.remove('menu-open'); if (menu) { menu.setAttribute('aria-expanded', 'false'); } };
    if (menu) {
        menu.addEventListener('click', function () {
            var open = document.body.classList.toggle('menu-open');
            menu.setAttribute('aria-expanded', open ? 'true' : 'false');
        });
    }
    if (sidebar) { sidebar.addEventListener('click', function (e) { if (e.target.closest('a')) { closeMenu(); } }); }

    // ---- Code blocks: syntax highlighting + copy button --------------------------------------
    var KEYWORDS = /^(const|let|var|function|return|if|else|for|while|of|in|new|class|interface|export|import|from|as|async|await|throw|try|catch|typeof|instanceof|true|false|null|undefined|break|continue|switch|case|default|public|readonly|private|enum|type|this)$/;
    var escapeHtml = function (s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); };
    var highlight = function (code, lang) {
        var rules = lang === 'bash'
            ? [['com', /^#[^\n]*/], ['str', /^'[^']*'|^"(?:\\.|[^"\\])*"/], ['kw', /^(curl|npm|npx|node|git|cd|export|gh)\b/]]
            : [['com', /^\/\/[^\n]*|^\/\*[\s\S]*?\*\//], ['str', /^'(?:\\.|[^'\\])*'|^"(?:\\.|[^"\\])*"|^`(?:\\.|[^`\\])*`/],
               ['num', /^\b\d[\d_]*(\.\d+)?\b/], ['word', /^[A-Za-z_$][\w$]*/]];
        var out = '', i = 0;
        while (i < code.length) {
            var rest = code.slice(i), matched = false;
            for (var r = 0; r < rules.length; r++) {
                var m = rules[r][1].exec(rest);
                if (m && m[0].length) {
                    var cls = rules[r][0], text = m[0];
                    if (cls === 'word') { cls = KEYWORDS.test(text) ? 'kw' : (/^[A-Z]/.test(text) ? 'type' : ''); }
                    out += cls ? '<span class="tok-' + cls + '">' + escapeHtml(text) + '</span>' : escapeHtml(text);
                    i += text.length;
                    matched = true;
                    break;
                }
            }
            if (!matched) { out += escapeHtml(code[i]); i++; }
        }
        return out;
    };
    Array.prototype.slice.call(document.querySelectorAll('pre > code')).forEach(function (code) {
        var lang = code.getAttribute('data-lang') || 'ts';
        if (lang !== 'text' && lang !== 'json') { code.innerHTML = highlight(code.textContent, lang); }
        var pre = code.parentNode;
        var btn = el('button', { class: 'copy', type: 'button', text: 'Copy', 'aria-label': 'Copy code' });
        btn.addEventListener('click', function () {
            var done = function () { btn.textContent = 'Copied'; setTimeout(function () { btn.textContent = 'Copy'; }, 1200); };
            if (navigator.clipboard) { navigator.clipboard.writeText(code.textContent).then(done, function () {}); }
        });
        pre.appendChild(btn);
    });

    // ---- Search (fetches every page once, then searches section by section) ----------------
    var input = document.getElementById('search');
    var results = document.getElementById('search-results');
    var index = null, loading = null, selected = -1;

    var buildIndex = function () {
        if (loading) { return loading; }
        var parser = new DOMParser();
        loading = Promise.all(CHAPTERS.map(function (c) {
            return fetch(c.file).then(function (r) { return r.text(); }).then(function (html) {
                var doc = parser.parseFromString(html, 'text/html');
                var art = doc.querySelector('article');
                if (!art) { return []; }
                var entries = [], cur = { chapter: c, heading: c.title, id: '', text: '' };
                Array.prototype.forEach.call(art.querySelectorAll('h1, h2, h3, p, li, td, figcaption, pre'), function (node) {
                    if (/^H[23]$/.test(node.tagName)) {
                        entries.push(cur);
                        cur = { chapter: c, heading: node.textContent.trim(), id: node.id || slugify(node.textContent), text: '' };
                    } else {
                        cur.text += ' ' + node.textContent.replace(/\s+/g, ' ');
                    }
                });
                entries.push(cur);
                return entries;
            });
        })).then(function (all) { index = [].concat.apply([], all); return index; });
        return loading;
    };

    var snippet = function (text, term) {
        var at = text.toLowerCase().indexOf(term);
        var start = Math.max(0, at - 50);
        var s = (start > 0 ? '…' : '') + text.slice(start, start + 150).trim() + '…';
        return escapeHtml(s).replace(new RegExp('(' + term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'ig'), '<mark>$1</mark>');
    };

    var render = function (query) {
        var terms = query.toLowerCase().split(/\s+/).filter(Boolean);
        results.innerHTML = '';
        selected = -1;
        if (!terms.length) { results.hidden = true; return; }
        var hits = index.map(function (e) {
            var hay = (e.heading + ' ' + e.text).toLowerCase(), score = 0;
            for (var t = 0; t < terms.length; t++) {
                if (hay.indexOf(terms[t]) < 0) { return null; }
                score += e.heading.toLowerCase().indexOf(terms[t]) >= 0 ? 5 : 1;
            }
            return { e: e, score: score };
        }).filter(Boolean).sort(function (a, b) { return b.score - a.score; }).slice(0, 12);
        if (!hits.length) {
            results.appendChild(el('p', { class: 'empty', text: 'No results for “' + query + '”' }));
        }
        hits.forEach(function (h) {
            var a = el('a', { href: h.e.chapter.file + (h.e.id ? '#' + h.e.id : '') });
            a.innerHTML = '<span class="where">' + escapeHtml(label(h.e.chapter)) + '</span>' +
                '<span class="what">' + escapeHtml(h.e.heading) + '</span>' +
                '<span class="snip">' + snippet(h.e.text || h.e.heading, terms[0]) + '</span>';
            results.appendChild(a);
        });
        results.hidden = false;
    };

    var moveSelection = function (delta) {
        var links = results.querySelectorAll('a');
        if (!links.length) { return; }
        selected = (selected + delta + links.length) % links.length;
        Array.prototype.forEach.call(links, function (a, i) { a.classList.toggle('selected', i === selected); });
        links[selected].scrollIntoView({ block: 'nearest' });
    };

    if (input && results) {
        results.hidden = true;
        input.addEventListener('focus', function () { buildIndex().catch(function () {}); });
        input.addEventListener('input', function () {
            var q = input.value.trim();
            buildIndex().then(function () { if (input.value.trim() === q) { render(q); } }, function () {
                results.innerHTML = '<p class="empty">Search needs the site to be served over http(s), e.g. GitHub Pages or <code>npx serve docs</code>.</p>';
                results.hidden = false;
            });
        });
        input.addEventListener('keydown', function (e) {
            if (e.key === 'ArrowDown') { e.preventDefault(); moveSelection(1); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); moveSelection(-1); }
            else if (e.key === 'Enter') {
                var links = results.querySelectorAll('a');
                var target = links[selected >= 0 ? selected : 0];
                if (target) { window.location.href = target.getAttribute('href'); }
            } else if (e.key === 'Escape') { input.value = ''; results.hidden = true; input.blur(); }
        });
        document.addEventListener('click', function (e) {
            if (!e.target.closest('.search')) { results.hidden = true; }
        });
    }

    // ---- Keyboard: "/" search, ← → chapters ------------------------------------------------
    document.addEventListener('keydown', function (e) {
        var typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement && document.activeElement.tagName);
        if (typing || e.altKey || e.ctrlKey || e.metaKey) { return; }
        if (e.key === '/' && input) { e.preventDefault(); input.focus(); }
        else if (e.key === 'ArrowLeft' && prev) { window.location.href = prev.file; }
        else if (e.key === 'ArrowRight' && next) { window.location.href = next.file; }
        else if (e.key === 'Escape') { closeMenu(); }
    });
})();
