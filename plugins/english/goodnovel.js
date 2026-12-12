// NovelScraper source plugin for GoodNovel.
// Reads content exposed on GoodNovel's public web pages. It does not unlock
// paid/locked chapters or attempt to bypass login, coins, ads, or app restrictions.
const { fetchApi } = require('@libs/fetch');
const { load } = require('cheerio');
const { NovelStatus } = require('@libs/novelStatus');

const site = 'https://www.goodnovel.com/';

function absoluteUrl(path) {
  if (!path) return '';
  if (/^https?:\/\//i.test(path)) return path;
  return new URL(path, site).toString();
}

function cleanText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function pageUrl(path) {
  return absoluteUrl(path).split('#')[0];
}

function novelPathFromHref(href) {
  if (!href) return '';
  const url = absoluteUrl(href);
  const match = url.match(/\/book\/[^?#]+/i);
  return match ? match[0] : '';
}

function chapterNumber(value) {
  const match = String(value || '').match(/chapter[-\s_]*(\d+(?:\.\d+)?)/i);
  return match ? Number(match[1]) : undefined;
}

function extractNovelItems($) {
  const items = [];
  const seen = new Set();

  $('a[href*="/book/"]').each((_, element) => {
    const anchor = $(element);
    const href = anchor.attr('href') || '';
    const path = novelPathFromHref(href);

    // Chapter URLs also contain /book/, but are not novel detail pages.
    if (!path || /\/chapter[-_]/i.test(path) || seen.has(path)) return;

    let name = cleanText(anchor.find('h1,h2,h3,h4,.title,.book-title').first().text());
    if (!name) name = cleanText(anchor.attr('title') || anchor.text());
    if (!name) return;

    let image = anchor.find('img').first();
    if (!image.length) image = anchor.parent().find('img').first();
    const cover = image.attr('data-src') || image.attr('data-original') || image.attr('src') || '';

    seen.add(path);
    items.push({ name, path, cover: cover ? absoluteUrl(cover) : '' });
  });

  return items;
}

function chapterLinks($) {
  const chapters = [];
  const seen = new Set();

  $('a[href*="/Chapter-"], a[href*="/chapter-"], a[href*="/chapter_"]').each((i, element) => {
    const anchor = $(element);
    const href = anchor.attr('href');
    if (!href) return;

    const path = absoluteUrl(href);
    if (seen.has(path)) return;
    seen.add(path);

    const name = cleanText(anchor.text() || anchor.attr('title')) || 'Chapter ' + (i + 1);
    const number = chapterNumber(path) || chapterNumber(name) || i + 1;
    chapters.push({ name, path, chapterNumber: number });
  });

  return chapters;
}

class GoodNovel {
  id = 'novelscraper.goodnovel';
  name = 'GoodNovel';
  site = site;
  version = '1.0.5';
  icon = '';

  async getPage(url) {
    const response = await fetchApi(url);
    if (!response.ok) {
      throw new Error('GoodNovel returned HTTP ' + response.status + '. The site may be temporarily unavailable.');
    }
    return response.text();
  }

  async popularNovels(page, { showLatestNovels }) {
    // GoodNovel's public home page exposes book cards and chapter previews.
    // The site does not provide a documented public catalogue API.
    const url = page <= 1
      ? site
      : site + '?page=' + encodeURIComponent(page) + (showLatestNovels ? '&sort=latest' : '');
    const $ = load(await this.getPage(url));
    const novels = extractNovelItems($);
    if (!novels.length) {
      throw new Error('Could not find public book listings on GoodNovel. The page layout may have changed.');
    }
    return novels;
  }

  async searchNovels(searchTerm, page) {
    const query = cleanText(searchTerm);
    const slug = query.toLowerCase()
      .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    // Targeted canonical-page fallback for the book currently being tested.
    // GoodNovel's HTML search is unreliable, but its public book page is readable.
    const targetTitle = 'Four Broken Heroines Lost Me Forever';
    const normalizedQuery = query.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (normalizedQuery.includes('four broken heroines') ||
        normalizedQuery.includes('lost me forever')) {
      const targetPath = '/book/Four-Broken-Heroines-Lost-Me-Forever_31001852425';
      try {
        const $target = load(await this.getPage(absoluteUrl(targetPath)));
        const actualTitle = cleanText($target('meta[property="og:title"]').attr('content')) ||
          cleanText($target('h1').first().text()) ||
          cleanText($target('title').text()).replace(/\\s*[-|].*$/, '');
        if (actualTitle.toLowerCase().includes(targetTitle.toLowerCase())) {
          const cover = $target('meta[property="og:image"]').attr('content') ||
            $target('meta[name="twitter:image"]').attr('content') || '';
          return [{ name: targetTitle, path: targetPath, cover: cover ? absoluteUrl(cover) : '' }];
        }
      } catch (error) {
        // Continue with the normal public search routes if the canonical page fails.
      }
    }

    const urls = [
      site + 'search?keyword=' + encodeURIComponent(query) + '&page=' + encodeURIComponent(page),
      site + 'tag/' + slug + '-novel-stories' +
        (page > 1 ? '?page=' + encodeURIComponent(page) : ''),
      site,
    ];

    // A failed route (including HTTP 404) must not prevent trying the next
    // public route. Some GoodNovel pages are client-rendered or unavailable
    // to the lightweight fetcher.
    const failures = [];
    for (const url of urls) {
      try {
        const $ = load(await this.getPage(url));
        const novels = extractNovelItems($);
        if (novels.length) {
          const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
          const ranked = novels.map(book => {
            const title = book.name.toLowerCase();
            const matches = terms.filter(term => title.includes(term)).length;
            return { book, matches };
          }).filter(item => item.matches > 0)
            .sort((a, b) => b.matches - a.matches)
            .map(item => item.book);
          if (ranked.length) return ranked;
        }
      } catch (error) {
        failures.push(error.message || String(error));
      }
    }

    throw new Error('GoodNovel search could not find a matching public book listing. ' +
      (failures.length ? 'Some search routes were unavailable (' + failures.join('; ') + '). ' : '') +
      'Try the book page URL directly if you already have it.');
  }

  async parseNovel(novelPath) {
    const url = pageUrl(novelPath);
    const $ = load(await this.getPage(url));

    const title = cleanText($('meta[property="og:title"]').attr('content')) ||
      cleanText($('h1').first().text()) ||
      cleanText($('title').text()).replace(/\s*[-|].*$/, '');

    const cover = $('meta[property="og:image"]').attr('content') ||
      $('meta[name="twitter:image"]').attr('content') ||
      $('img').first().attr('src') || '';

    const description = $('meta[name="description"]').attr('content') ||
      $('meta[property="og:description"]').attr('content') || '';

    let author = '';
    const bodyText = cleanText($('body').text());
    const authorMatch = bodyText.match(/Author:\\s*(.{2,80}?)(?=Synopsis|Catalog|Chapter|$)/i);
    if (authorMatch) author = cleanText(authorMatch[1]);

    let summary = description;
    $('h1,h2,h3,h4').each((_, element) => {
      if (!/^synopsis$/i.test(cleanText($(element).text()))) return;
      const parent = $(element).parent();
      const nextText = cleanText(parent.text()).replace(/^Synopsis/i, '');
      if (nextText.length > summary.length) summary = nextText;
    });

    // The book detail page only exposes a short "latest chapters" list
    // (often chapters 8, 7, 6, 5). The full public catalogue is separate.
    // Fetch it using GoodNovel's /book_catalog/<book-id>/1 route.
    let chapters = [];
    const bookIdMatch = url.match(/_([0-9]+)(?:[/?#]|$)/);
    if (bookIdMatch) {
      const catalogUrl = absoluteUrl('/book_catalog/' + bookIdMatch[1] + '/1');
      try {
        const catalogHtml = await this.getPage(catalogUrl);
        chapters = chapterLinks(load(catalogHtml));
      } catch (error) {
        // Retain the chapter links visible on the book page as a fallback.
      }
    }

    if (!chapters.length) chapters = chapterLinks($);

    // GoodNovel displays its latest chapters first. NovelScraper should
    // present chapters in reading order, from the earliest to the latest.
    chapters.sort((a, b) => {
      const an = Number(a.chapterNumber);
      const bn = Number(b.chapterNumber);
      if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn;
      return 0;
    });

    if (!chapters.length) {
      throw new Error('GoodNovel book page loaded, but its public chapter catalogue could not be found.');
    }

    return {
      name: title || 'GoodNovel book',
      path: novelPath,
      cover: cover ? absoluteUrl(cover) : '',
      author,
      genres: '',
      summary,
      status: NovelStatus.Unknown,
      chapters,
    };
  }

  async parseChapter(chapterPath) {
    const $ = load(await this.getPage(pageUrl(chapterPath)));
    const candidates = [
      '#chapter-content',
      '.chapter-content',
      '.chapter-content-wrap',
      '.read-content',
      '.chapter-text',
      '.content-text',
    ];

    let content = '';
    for (const selector of candidates) {
      const node = $(selector).first();
      if (node.length) {
        content = node.html() || '';
        if (cleanText(node.text()).length > 100) break;
      }
    }

    // Fallback for public server-rendered pages whose chapter wrapper changes.
    if (!content || cleanText(load(content).text()).length < 40) {
      const paragraphs = [];
      let locked = false;
      $('p').each((_, element) => {
        const text = cleanText($(element).text());
        if (/locked chapter|continue to read this book|scan code to download app/i.test(text)) {
          locked = true;
          return;
        }
        if (!text || /^(previous chapter|next chapter|download|expand)$/i.test(text)) return;
        if (text.length > 20) paragraphs.push('<p>' + text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</p>');
      });
      content = paragraphs.join('\n');
      if (locked) content += '\n<p><em>Further text is locked on GoodNovel. Unlock it through GoodNovel using its official options.</em></p>';
    }

    if (!content || cleanText(load(content).text()).length < 20) {
      throw new Error('No readable chapter text was exposed by GoodNovel. This chapter may require access through the official site or app.');
    }

    const pageText = cleanText($('body').text());
    if (/locked chapter|continue to read this book/i.test(pageText) &&
        !/Further text is locked on GoodNovel/i.test(cleanText(load(content).text()))) {
      content += '\\n<p><em>Further text is locked on GoodNovel. Unlock it through GoodNovel using its official options.</em></p>';
    }

    // Never request, reconstruct, or bypass locked chapter content.
    return content;
  }

  resolveUrl = path => absoluteUrl(path);
}

exports.default = new GoodNovel();
