/** Processes already obtained list responses. Self-contained for browser injection. */
export function createCtripPageAccumulator() {
  const seen = new Set();
  const rows = [];
  let invalidRows = 0;
  let filteredRows = 0;
  let duplicateRows = 0;
  let countyRows = 0;          // 本市下辖县/县级市的酒店（携程给它们独立的 cityId，但属于本城范围）
  let destProvinceId = 0;      // 目的地城市酒店所属的省（从 cityId === geo.cityId 的酒店里学到）
  const pending = [];          // 非本市 cityId 的候选：等学到 destProvinceId 后再判断是「下辖县」还是「外地酒店」
  const filteredCities = {};   // 被地理过滤掉（非本城）的酒店按城市计数
  const filteredSample = [];   // 前几条被过滤酒店的原始位置字段（诊断用）
  let termination = '';
  let complete = false;
  let finalized = false;

  const pushRow = (it) => {
    rows.push(it.row);
    if (it.county) countyRows++;
  };

  const consume = (payload, page, geo = {}) => {
    const data = payload && payload.data;
    const list = Array.isArray(data?.hotelList) ? data.hotelList
      : Array.isArray(data?.hotelInfoList) ? data.hotelInfoList : null;
    if (!list) {
      termination = 'invalid-response';
      return { stop: true, valid: false };
    }
    const gCity = Number(geo.cityId) || 0;
    const gProv = Number(geo.provinceId) || 0;
    if (gProv > 0 && !destProvinceId) destProvinceId = gProv;
    let newIds = 0;
    for (const h of list) {
      const hi = h?.hotelInfo || h;
      const su = hi?.summary || {};
      const id = String(su.hotelId ?? hi?.hotelId ?? '').trim();
      if (!/^\d+$/.test(id) || Number(id) <= 0) { invalidRows++; continue; }
      if (seen.has(id)) { duplicateRows++; continue; }
      seen.add(id);
      newIds++;
      const n = hi.nameInfo || {}, po = hi.positionInfo || {}, pr = hi.priceInfo || {}, cm = hi.commentInfo || {};
      const pCity = Number(po.cityId) || 0;
      const pProv = Number(po.provinceId) || 0;
      const star = hi.hotelStarInfo || {};
      const quoted = pr.price !== undefined && pr.price !== null && pr.price !== '';
      const base = { id, name: n.name || su.name || hi.hotelName || hi.name || '',
        star: star.star ?? star.starLevel ?? '', score: cm.commentScore ?? '', comments: cm.commentCount ?? '',
        price: quoted ? pr.price : '', status: quoted ? '有报价' : '未报价',
        cityId: po.cityId ?? '', cityName: po.cityName || '', provinceName: po.provinceName || '',
        address: po.address || '', position: [po.districtName, po.positionDesc].filter(Boolean).join(' '), page };
      const rec = { id, name: base.name, cityId: po.cityId, cityName: po.cityName, provinceId: po.provinceId, provinceName: po.provinceName, districtName: po.districtName };

      // 明确省份不一致 → 外地酒店；明确 cityId 相同 → 本市市区，同时记住本省 provinceId
      if (gProv > 0 && pProv > 0 && gProv !== pProv) {
        filteredRows++;
        const cn = String(po.cityName || '').trim() || ('city' + (po.cityId == null ? '?' : po.cityId));
        filteredCities[cn] = (filteredCities[cn] || 0) + 1;
        if (filteredSample.length < 5) filteredSample.push(rec);
        continue;
      }
      if (gCity > 0 && pCity > 0 && gCity !== pCity) {
        // 携程的「市」目的地会把本市下辖县/县级市（子长/洛川/吴起/志丹/黄陵/宜川/延川/富县/延长/甘泉/黄龙/安塞…）
        // 一起返回：它们有独立 cityId，但属于同一个省/同一个市。先挂起，学到本省 provinceId 后按省判断。
        if (pProv > 0 && destProvinceId > 0) {
          if (pProv === destProvinceId) { pushRow({ row: base, county: true }); continue; }
          filteredRows++;
          const cn = String(po.cityName || '').trim() || ('city' + (po.cityId == null ? '?' : po.cityId));
          filteredCities[cn] = (filteredCities[cn] || 0) + 1;
          if (filteredSample.length < 5) filteredSample.push(rec);
          continue;
        }
        pending.push({ row: base, rec, county: false });
        continue;
      }
      if (gCity > 0 && pCity === gCity && pProv > 0 && !destProvinceId) destProvinceId = pProv;
      pushRow({ row: base, county: false });
    }
    if (!list.length) { termination = 'empty-page'; complete = invalidRows === 0; }
    else if (!newIds) { termination = 'no-progress'; }
    // A short page alone is not proof of exhaustion: providers may vary page size.
    return { stop: !!termination, valid: true };
  };

  // 把挂起的候选按「同省 = 本市下辖县」/「外省 = 外地酒店」定性（幂等）
  const finalizePending = () => {
    if (finalized) return;
    finalized = true;
    for (const it of pending) {
      const pProv = Number(it.rec.provinceId) || 0;
      const sameProv = destProvinceId > 0 && pProv > 0 ? pProv === destProvinceId : false;
      // 没学到本省（这一片全是县/县级市酒店）→ 没有「外省」证据，按本市下辖县保留
      if (sameProv || destProvinceId === 0) {
        rows.push(it.row);
        if (pProv > 0 || sameProv) countyRows++;
      } else {
        filteredRows++;
        const cn = String(it.rec.cityName || '').trim() || ('city' + (it.rec.cityId == null ? '?' : it.rec.cityId));
        filteredCities[cn] = (filteredCities[cn] || 0) + 1;
        if (filteredSample.length < 5) filteredSample.push(it.rec);
      }
    }
    pending.length = 0;
  };

  return { consume, result: () => {
    finalizePending();
    return { rows, invalidRows, filteredRows, duplicateRows, countyRows, filteredCities, filteredSample,
      termination: termination || 'page-limit', complete };
  } };
}
