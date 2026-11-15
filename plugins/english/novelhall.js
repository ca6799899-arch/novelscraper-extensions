// NovelScraper source plugin (LNReader plugin format): novelhall.com.
// Based on LNReader's "novelhall" plugin (lnreader-plugins, built at plugins/v3.0.0),
// with the plugin id changed to this repository's, and fixed for the site as it
// is now: the title, the summary, chapters in reading order, list titles the
// site cuts short, and covers for its lists (coverOf).
//
// lnreader-plugins, MIT License, Copyright (c) 2021 Rajarshee Chatterjee
// https://github.com/lnreader/lnreader-plugins/blob/master/LICENSE
const { load } = require('cheerio');
const { fetchApi } = require('@libs/fetch');

const site = 'https://novelhall.com/';

// Paths keep the site's leading slash, as they always have (a novel already in a
// library is matched by its path); a URL is built without doubling it.
const urlOf = path => site + path.replace(/^\//, '');

async function page(path) {
  const res = await fetchApi(urlOf(path));
  return load(await res.text());
}

/** "Your Spell Version is Too Lo..." from "/your-spell-version-is-too-low-44203/". */
function titleOf(name, path) {
  if (!name.endsWith('...')) return name;
  const words = path.replace(/^\/|\/$/g, '').replace(/-\d+$/, '').split('-').filter(Boolean);
  return words.length ? words.map(w => w[0].toUpperCase() + w.slice(1)).join(' ') : name;
}

const idOf = path => Number((path.match(/\/(\d+)\.html$/) || [])[1]);

class NovelHall {
  id = 'novelscraper.novelhall';
  name = 'Novel Hall';
  version = '1.0.6';
  icon = 'src/en/novelhall/icon.png';
  site = site;

  async popularNovels(pageNo) {
    const $ = await page(`all2022-${pageNo}.html`);
    return $('li.btm a')
      .map((_, a) => {
        const path = $(a).attr('href');
        return path ? { name: titleOf($(a).text().trim(), path), cover: undefined, path } : null;
      })
      .get();
  }

  async parseNovel(novelPath) {
    const $ = await page(novelPath);
    const tags = $('.total');
    tags.find('p').remove();
    const field = label => tags.find(`span:contains("${label}")`).text().replace(`${label}：`, '').trim();
    const intro = $('.intro .js-close-wrap').clone();
    intro.find('.blue').remove();
    const summary = intro.text().trim();
    // The site lists one chapter out of place at times (first, ahead of
    // chapter 1); chapter ids follow the order they were added.
    const chapters = $('#morelist ul > li a')
      .map((_, a) => ({ name: $(a).text().trim(), path: $(a).attr('href') }))
      .get()
      .filter(c => c.path);
    if (chapters.every(c => idOf(c.path))) chapters.sort((a, b) => idOf(a.path) - idOf(b.path));
    return {
      path: novelPath,
      name: $('.book-info h1').first().text().trim() || 'Untitled',
      cover: $('meta[property="og:image"]').attr('content'),
      summary: summary === 'No detail more' ? '' : summary,
      author: field('Author'),
      status: field('Status').replace('Active', 'Ongoing'),
      genres: tags.find('a').map((_, a) => $(a).text()).get().join(','),
      chapters,
    };
  }

  // A NovelScraper addition to the format. The site's lists and search show no
  // covers, only each novel's own page does; the app asks for the novels on
  // screen, one at a time.
  // The one tag is read straight from the text: parsing a whole novel page
  // took several times as long as fetching it.
  async coverOf(novelPath) {
    const html = await (await fetchApi(urlOf(novelPath))).text();
    const tag = html.match(/<meta[^>]+property=["']og:image["'][^>]*>/i);
    const url = tag && tag[0].match(/content=["']([^"']+)["']/i);
    return url ? url[1] : load(html)('meta[property="og:image"]').attr('content') || undefined;
  }

  async parseChapter(chapterPath) {
    const $ = await page(chapterPath);
    return $('#htmlContent').html() || '';
  }

  async searchNovels(searchTerm) {
    const $ = await page(`index.php?s=so&module=book&keyword=${encodeURIComponent(searchTerm)}`);
    return $('table tr')
      .map((_, tr) => {
        const a = $(tr).find('td:nth-child(2) a');
        const path = a.attr('href');
        return path ? { name: a.text().replace(/\s+/g, ' ').trim(), cover: undefined, path } : null;
      })
      .get();
  }
}

exports.default = new NovelHall();
