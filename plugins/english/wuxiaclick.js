// NovelScraper source plugin (LNReader plugin format): wuxia.click, a site of
// the WuxiaWorld.eu family. Its pages are rendered on the server and carry
// their data as JSON (__NEXT_DATA__), which is read instead of the markup. The
// chapter list comes 100 to a page, so it is paged (totalPages + parsePage).
const { fetchApi } = require('@libs/fetch');
const { load } = require('cheerio');
const { NovelStatus } = require('@libs/novelStatus');

const site = 'https://wuxia.click/';
const COVERS = 'https://cdn.wuxiaworld.eu/';

/** A page's data (its pageProps). */
async function data(path) {
  const res = await fetchApi(site + path);
  if (!res.ok) throw new Error(`wuxia.click answered ${res.status}`);
  const json = load(await res.text())('script#__NEXT_DATA__').html();
  if (!json) throw new Error('No page data on wuxia.click');
  return JSON.parse(json).props.pageProps;
}

const coverOf = n => (n.coverKey ? `${COVERS}${n.coverKey}-480.webp` : undefined);
const toItem = n => ({ name: n.title, path: `novel/${n.slug}`, cover: coverOf(n) });
const slugOf = path => path.replace(/^\/?novel\//, '').replace(/[/?#].*$/, '');

const STATUS = {
  ONGOING: NovelStatus.Ongoing,
  COMPLETED: NovelStatus.Completed,
  HIATUS: NovelStatus.OnHiatus,
  DROPPED: NovelStatus.Cancelled,
  CANCELLED: NovelStatus.Cancelled,
};

const escape = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const chaptersOf = (slug, toc) =>
  toc.items.map(c => ({
    name: c.title || `Chapter ${c.number}`,
    path: `chapter/${slug}-${c.number}`,
    releaseTime: c.createdAt,
    chapterNumber: c.number,
  }));

class WuxiaClick {
  id = 'novelscraper.wuxiaclick';
  name = 'Wuxia Click';
  site = site;
  version = '2.0.0';
  icon = '';

  async popularNovels(page, { showLatestNovels }) {
    const order = showLatestNovels ? 'order_by=new&' : '';
    const props = await data(`browse?${order}page=${page}`);
    return props.listing.items.map(toItem);
  }

  async searchNovels(searchTerm, page) {
    const props = await data(`search/${encodeURIComponent(searchTerm)}?page=${page}`);
    return props.result.items.map(toItem);
  }

  async parseNovel(novelPath) {
    const slug = slugOf(novelPath);
    const { novel, toc } = await data(`novel/${slug}`);
    return {
      name: novel.title,
      path: `novel/${slug}`,
      cover: coverOf(novel),
      author: novel.author ? novel.author.name : undefined,
      genres: (novel.genres || []).map(g => g.name).join(', '),
      summary: novel.description,
      status: STATUS[novel.status] || NovelStatus.Unknown,
      totalPages: Math.max(1, (toc.ranges || []).length),
      chapters: chaptersOf(slug, toc),
    };
  }

  async parsePage(novelPath, page) {
    const slug = slugOf(novelPath);
    const { toc } = await data(`novel/${slug}?page=${page}`);
    return { chapters: chaptersOf(slug, toc) };
  }

  async parseChapter(chapterPath) {
    const props = await data(chapterPath.replace(/^\//, ''));
    const paragraphs = (props.data && props.data.chapter && props.data.chapter.paragraphs) || [];
    if (!paragraphs.length) throw new Error('No chapter text on the page');
    return paragraphs.map(p => `<p>${escape(p)}</p>`).join('\n');
  }

  resolveUrl = (path, isNovel) => site + path.replace(/^\//, '');
}

exports.default = new WuxiaClick();
