import {
  cleanText, idOf, extractPhones, extractHotelName, detectOpeningEvidence, stripHtml,
} from '../normalize.mjs';

export function decodeXml(s) {
  let out = String(s || '');
  out = out.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  out = out.replace(/&#x([0-9a-f]+);/gi, (_, h) => {
    try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ''; }
  });
  out = out.replace(/&#(\d+);/g, (_, n) => {
    try { return String.fromCodePoint(Number(n)); } catch { return ''; }
  });
  return out
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function tag(block, name) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'i'));
  return m ? cleanText(decodeXml(m[1])) : '';
}

export function parseRss(xml) {
  const items = [];
  const blocks = String(xml || '').match(/<item\b[\s\S]*?<\/item>/gi) || [];
  for (const b of blocks) {
    const title = tag(b, 'title');
    let link = tag(b, 'link');
    if (!link) {
      const g = b.match(/<guid[^>]*>([\s\S]*?)<\/guid>/i);
      if (g) link = cleanText(decodeXml(g[1]));
    }
    const description = tag(b, 'description');
    const pubDate = tag(b, 'pubDate');
    if (!title && !link) continue;
    items.push({ title, link, description, pubDate });
  }
  return items;
}

export function buildNewsQueries({ city = '', province = '', queries = null } = {}) {
  if (queries) {
    const arr = Array.isArray(queries) ? queries : String(queries).split('|');
    return arr.map((x) => cleanText(x)).filter(Boolean);
  }
  const place = cleanText(city || province || '全国');
  return [
    `${place} 酒店 新开业`,
    `${place} 酒店 试营业`,
    `${place} 酒店 开业筹备`,
  ];
}

export function newsItemsToObservations(items, { city = '', province = '', now = new Date() } = {}) {
  const out = [];
  for (const it of items) {
    const title = cleanText(it.title);
    const snippet = cleanText(stripHtml(it.description || '')).slice(0, 400);
    const evidence = detectOpeningEvidence(`${title} ${snippet}`, { now });
    if (!evidence) continue;
    const link = cleanText(it.link);
    const name = extractHotelName(title, city);
    if (!name) continue;
    const pub = it.pubDate ? new Date(it.pubDate) : null;
    if(!pub||!Number.isFinite(pub.getTime())||now-pub>180*86400000||pub-now>86400000)continue
    const location=cleanText(city||province).replace(/[市省]$/,'')
    if(location&&!title.includes(location))continue
    if(!/(酒店|宾馆|民宿|度假村|公寓|客栈|旅社|招待所)([（(][^）)]{1,14}[）)])?$/.test(name))continue
    if(name===location+'酒店'||name===location+'宾馆'||/酒店\s*\d+\s*间/.test(title))continue
    if(/酒店用品|酒店管理公司|开业酒店|酒店合集|盘点|[0-9]+家酒店|酒店[0-9]+家|开业周年|开业一年/.test(title))continue
    if(!detectOpeningEvidence(title,{now}))continue
    out.push({
      source: 'news',
      sourceItemId: idOf('news', link || title),
      name,
      city,
      province,
      address: '',
      phones: extractPhones(title, snippet),
      sourceUrl: link,
      publishedAt: pub && !Number.isNaN(pub.getTime()) ? pub.toISOString() : '',
      observedAt: now.toISOString(),
      snippet,
      openingEvidence: evidence,
      raw: it,
    });
  }
  return out;
}

export async function collectNews({
  city = '', province = '', queries = null, pages = 1, limit = 60,
  fetchImpl = fetch, now = new Date(), log = () => {},
} = {}) {
  const qs = buildNewsQueries({ city, province, queries });
  const all = [], failures = [];
  let successful=0;
  for (const q of qs) {
    for (let page = 0; page < Math.max(1, pages); page++) {
      // Google News RSS（Bing 的 RSS 入口已重定向到首页，不可用于程序化采集）。
      const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=zh-CN&gl=CN&ceid=CN:zh-Hans`;
      let xml = '';
      try {
        const r = await fetchImpl(url, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) HotelLeadCollector/1.1' },
          signal: AbortSignal.timeout(20000),
        });
        if (!r.ok) throw Error("HTTP "+r.status);
        xml = await r.text();
          if(!/<channel[\s>]/i.test(xml))throw Error("未返回 RSS 内容");
          successful++;
      } catch (e) {
          failures.push(e.message);
        log(`新闻源请求失败（${q}）：${e.message}`);
        continue;
      }
      const items = parseRss(xml);
      const obs = newsItemsToObservations(items, { city, province, now });
      log(`新闻查询「${q}」第 ${page + 1} 页：抓取 ${items.length} 条，开业相关 ${obs.length} 条`);
      all.push(...obs);
      if (all.length >= limit) break;
    }
    if (all.length >= limit) break;
  }
  if(!successful && failures.length)throw Error("新闻请求全部失败，"+failures[0]);
  const seen = new Set();
  const unique = [];
  for (const o of all) {
    if (seen.has(o.sourceItemId)) continue;
    seen.add(o.sourceItemId);
    unique.push(o);
    if (unique.length >= limit) break;
  }
  if(failures.length)unique.partialFailure=failures.length+" 个新闻请求失败，"+failures[0];
  return unique;
}
