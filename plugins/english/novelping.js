// NovelScraper source plugin (LNReader plugin format): novelping.com.
// The site Novel Bin moved to (novelarrow.com forwards here too). Lists, search
// and novel details come from its pages; the whole chapter list is one request
// to the site's own chapter archive, the one its novel page loads.
const { fetchApi } = require('@libs/fetch');
const { load } = require('cheerio');
const { NovelStatus } = require('@libs/novelStatus');

const site = 'https://novelping.com/';

const relative = u => (u || '').replace(/^https?:\/\/[^/]+\//, '').replace(/^\//, '');
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = s => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) =>
  e[0] !== '#' ? (ENTITIES[e.toLowerCase()] ?? m)
    : String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)));

async function text(url) {
  const res = await fetchApi(url, { headers: { Referer: site } });
  if (res.status === 429) throw new Error('novelping.com is refusing requests right now (too many); try again later');
  if (!res.ok) throw new Error(`novelping.com answered ${res.status}`);
  return res.text();
}

// Lists carry a thumbnail of each cover under novel_<width>_<height>/ (200x89
// for some visitors, 80x113 for others, phones among them), which a cover tile
// stretches into a blur; the same name under novel/ is the whole cover.
const fullCover = u => (u || undefined) && u.replace(/\/novel_\d+_\d+\//, '/novel/');

function rows($) {
  return $('h3.novel-title a').map((_, el) => {
    const a = $(el);
    const row = a.closest('.row');
    return {
      name: (a.attr('title') || a.text()).trim(),
      path: relative(a.attr('href')),
      cover: fullCover(row.find('img.cover').first().attr('src')),
    };
  }).get().filter(n => n.name && n.path.startsWith('book/'));
}

// The summary comes in paragraphs that sometimes break mid-sentence, before a
// dash: a piece that starts with a dash or a small letter carries on the last.
function summary($) {
  const parts = $('#novel-description-content p').map((_, p) => $(p).text().trim()).get().filter(Boolean);
  if (!parts.length) return $('#novel-description-content').text().trim();
  const joined = [];
  for (const p of parts) {
    if (joined.length && /^[–—-]|^[a-z]/.test(p)) joined[joined.length - 1] += ' ' + p;
    else joined.push(p);
  }
  return joined.join('\n\n');
}

// One entry per chapter in the archive: <li data-chapter-item ...><a href=... title=...>.
const CHAPTER = /<li data-chapter-item[^>]*>\s*(?:<[^a][^>]*>\s*)*<a href="([^"]+)" title="([^"]*)"/g;

class NovelPing {
  id = 'novelscraper.novelping';
  name = 'NovelPing';
  site = site;
  version = '1.0.2';
  icon = '';

  async popularNovels(pageNo, { showLatestNovels }) {
    return rows(load(await text(`${site}sort/${showLatestNovels ? 'updates' : 'hot'}?page=${pageNo}`)));
  }

  async searchNovels(searchTerm, pageNo) {
    return rows(load(await text(`${site}search?keyword=${encodeURIComponent(searchTerm)}&page=${pageNo}`)));
  }

  async parseNovel(novelPath) {
    const path = relative(novelPath).replace(/\/$/, '');
    const $ = load(await text(site + path));
    const meta = p => $(`meta[property="${p}"]`).attr('content');
    const slug = $('#rating').attr('data-novel-id') || path.split('/').pop();
    // The archive is a few MB for a long novel, so it is read with a pattern
    // rather than parsed whole.
    const archive = await text(`${site}ajax/chapter-archive?novelId=${encodeURIComponent(slug)}`);
    const chapters = [];
    const seen = new Set();
    for (const m of archive.matchAll(CHAPTER)) {
      const chapterPath = relative(decode(m[1]));
      if (seen.has(chapterPath)) continue;
      seen.add(chapterPath);
      chapters.push({ name: decode(m[2]).trim(), path: chapterPath, chapterNumber: chapters.length + 1 });
    }
    const status = (meta('og:novel:status') || '').toLowerCase();
    return {
      name: meta('og:novel:novel_name') || $('h3.title').first().text().trim(),
      path,
      cover: meta('og:image') || $('.book img').first().attr('src'),
      author: meta('og:novel:author'),
      genres: (meta('og:novel:genre') || '').split(',').map(g => g.trim().toLowerCase().replace(/\b\w/g, c => c.toUpperCase())).filter(Boolean).join(', '),
      summary: summary($) || meta('og:description'),
      status: status === 'completed' ? NovelStatus.Completed : status === 'ongoing' ? NovelStatus.Ongoing : NovelStatus.Unknown,
      chapters,
    };
  }

  async parseChapter(chapterPath) {
    const $ = load(await text(site + relative(chapterPath)));
    const body = $('#chr-content').first();
    if (!body.length || body.text().trim().length < 50) throw new Error('No chapter text on the page');
    body.find('script, style, ins, iframe, .ads, [class*="ad-"], [id*="pf-"]').remove();
    return body.html();
  }

  resolveUrl = (path, isNovel) => site + relative(path);
}

exports.default = new NovelPing();
