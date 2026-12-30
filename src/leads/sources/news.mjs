import {
  cleanText, idOf, extractPhones, extractHotelName, detectOpeningEvidence, stripHtml,
} from '../normalize.mjs';
import { attachCursor, CURSOR_VERSION } from '../cursor.mjs';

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
  // 默认查询词轮换（每轮查 1 个，查完一圈回绕）：前 3 个是酒店开业阶段，后面扩展住宿类型，避免很快回到同一批
  return [
    `${place} 酒店 新开业`,
    `${place} 酒店 试营业`,
    `${place} 酒店 开业筹备`,
    `${place} 酒店 开业`,
    `${place} 民宿 开业`,
    `${place} 公寓 开业`,
    `${place} 宾馆 开业`,
    `${place} 客栈 开业`,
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
  city = '', province = '', queries = null, pages = 1, limit = 0,
  fetchImpl = fetch, now = new Date(), log = () => {},
  cursor = null, maxQueries = 0,
} = {}) {
  const qs = buildNewsQueries({ city, province, queries });
  const all = [], failures = [];
  let successful=0;
  // 续爬游标：queryIndex = 本轮从第几个查询词开始（Google News RSS 无翻页，靠查询词轮换推进）；
  // maxQueries=0（默认）一次把全部查询词跑完；>0 才会截断，下次从下一个查询词继续
  const cp = cursor && typeof cursor === 'object' ? cursor : {};
  const startIdx = qs.length ? Math.min(Math.max(0, Math.floor(Number(cp.queryIndex) || 0)), qs.length - 1) : 0;
  const startRound = Math.max(1, Math.floor(Number(cp.round) || 1));
  const loopCount = maxQueries > 0 ? Math.min(maxQueries, qs.length) : qs.length;
  let failedIdx = -1;
  let failedKey = '';
  let stoppedEarly = false;
  let processed = 0;
  for (let qi = 0; qi < loopCount; qi++) {
    const idx = (startIdx + qi) % qs.length;
    const q = qs[idx];
    for (let page = 0; page < Math.max(1, pages); page++) {
      // Google News RSS（Bing 的 RSS 入口已重定向到首页，不可用于程序化采集）。
      const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=zh-CN&gl=CN&ceid=CN:zh-Hans`;
      let xml = '';
      try {
        const r = await fetchImpl(url, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) HotelLeadCollector/1.1' },
        });
        if (!r.ok) throw Error("HTTP "+r.status);
        xml = await r.text();
          if(!/<channel[\s>]/i.test(xml))throw Error("未返回 RSS 内容");
          successful++;
      } catch (e) {
          failures.push(e.message);
          if (failedIdx < 0) { failedIdx = idx; failedKey = `queryIndex:${idx}:${page + 1}`; }
        log(`新闻源请求失败（${q}）：${e.message}`);
        continue;
      }
      const items = parseRss(xml);
      const obs = newsItemsToObservations(items, { city, province, now });
      log(`新闻查询「${q}」第 ${page + 1} 页：抓取 ${items.length} 条，开业相关 ${obs.length} 条`);
      all.push(...obs);
      if (limit > 0 && all.length >= limit) { stoppedEarly = true; break; }
    }
    processed += 1;
    if (stoppedEarly) break;
  }
  if(!successful && failures.length)throw Error("新闻请求全部失败，"+failures[0]);
  const seen = new Set();
  const unique = [];
  for (const o of all) {
    if (seen.has(o.sourceItemId)) continue;
    seen.add(o.sourceItemId);
    unique.push(o);
    if (limit > 0 && unique.length >= limit) break;
  }
  if(failures.length)unique.partialFailure=failures.length+" 个新闻请求失败，"+failures[0];
  // 游标：有失败 → 下次从失败的查询词重试（同一查询词连续失败超过 2 次则跳过它）；
  // 否则推进到本轮之后的那个查询词（查完一圈回绕并从下一轮开始）
  const nowIso = new Date().toISOString();
  const base = { version: CURSOR_VERSION, totalQueries: qs.length, updatedAt: nowIso };
  let nextCursor;
  if (failedIdx >= 0) {
    const count = (cp.stuckKey === failedKey ? Number(cp.stuckCount) || 0 : 0) + 1;
    if (count > 2) {
      const skipIdx = qs.length ? (failedIdx + 1) % qs.length : 0;
      const skipRound = startRound + (skipIdx === 0 && failedIdx === qs.length - 1 ? 1 : 0);
      nextCursor = { ...base, queryIndex: skipIdx, round: skipRound, wrapped: skipIdx === 0, skipped: true, skippedKey: failedKey };
    } else {
      nextCursor = { ...base, queryIndex: failedIdx, round: startRound, wrapped: false, stuckKey: failedKey, stuckCount: count };
    }
  } else {
    const used = processed || loopCount;
    const wrapped = qs.length > 0 && startIdx + used >= qs.length;
    const nextIdx = wrapped ? 0 : (qs.length ? (startIdx + used) % qs.length : 0);
    nextCursor = { ...base, queryIndex: nextIdx, round: startRound + (wrapped ? 1 : 0), wrapped };
  }
  attachCursor(unique, nextCursor);
  return unique;
}
