// Shared, dependency-free platform guidance used by the desktop renderer.
globalThis.platformGuide = {
  isPlatform: source => ['fliggy', 'dianping', 'ctrip'].includes(source),
  loginLabel(source, cfg) {
    const key = {boss:'hasBossCookie', fliggy:'hasFliggyCookie', dianping:'hasDianpingCookie', ctrip:'hasCtripCookie'}[source]
    return cfg[key] ? '已保存（有效性以平台响应为准）' : '尚未保存'
  },
  validate(source, value) {
    const domain = {fliggy:'fliggy.com', dianping:'dianping.com', ctrip:'ctrip.com'}[source]
    if (!domain) return ''
    try {
      const u = new URL(value.trim())
      if (u.protocol === 'https:' && !u.username && !u.password && (u.hostname === domain || u.hostname.endsWith('.'+domain))) return ''
    } catch {}
    return '请填写平台官方 HTTPS 酒店列表网址'
  },
  /** 把后端/采集日志里的技术错误翻译成用户能看懂、知道为什么和点哪里的提示。 */
  humanError(message, source) {
    const m = String(message == null ? '' : message).trim()
    if (!m) return ''
    const label = {boss:'BOSS 直聘', fliggy:'飞猪', dianping:'大众点评', amap:'高德', ctrip:'携程', news:'新闻', osm:'OSM', import:'本地导入'}[source] || '平台'
    if (/未检测到.{0,8}登录态|缺少 wt2|没有捕获到.{0,8}Cookie/.test(m))
      return label + '还没登录成功：点「打开官网登录」，在弹出窗口完成登录和验证，回到面板点「我已登录完成」后再试。'
    if (/城市编号|cityId|未能获取「|未能识别城市|城市页未解析/.test(m))
      return label + ' 没有取到城市编号（cityId）：通常是城市页被重定向到验证/下载页，或本机网络/代理拦截了 www.dianping.com/<城市拼音>。请先确认浏览器能打开该城市页，稍后重试；若仍失败，可把日志里的城市页地址发给技术排查。'
    if (/重定向到下载页|下载页或异常页面|app-m-user-growth/.test(m))
      return label + ' 被重定向到客户端下载页或异常页：请先把客户端升级到最新版本，并把「列表网址」留空（新版会自动改用关键词搜索列表；旧城市页 /xxx/hotel 会跳下载页），再重新点「开始」。'
    if (/code=37|BOSS.{0,12}环境存在异常/.test(m))
      return label + ' 遇到平台安全校验（code=37）：会自动刷新登录态并继续；若刷新后仍被拦截，已抓取的页面会保留入库并标为部分失败。可稍等几分钟再试，或点「打开官网登录」重新扫码登录，登录后点「我已登录完成」。'
    if (/访问频繁|punish|人机验证/.test(m))
      return label + ' 遇到平台访问频繁/人机验证：会自动切换公开列表或等待后重试；仍被拦截时会保留已抓取的页面数据（部分失败）。可稍等几分钟再试，或点「打开官网登录」完成验证/重新登录，登录后点「我已登录完成」。'
    if (/被登录\/安全校验拦截|已保留前|部分失败|刷新登录态|刷新安全令牌/.test(m))
      return label + ' 遇到登录或安全校验：会自动刷新登录态重试；仍被拦截时会保留已抓取的页面数据（部分失败）。可稍等几分钟再试，或点「打开官网登录」重新登录，登录后点「我已登录完成」。'
    if (/登录态.{0,6}(过期|失效)|登录已过期|需要(重新)?登录|需要验证|重新登录/.test(m))
      return label + ' 登录态已过期或需要验证：点「打开官网登录」在弹出窗口重新登录/完成验证，回到面板点「我已登录完成」，再点「开始」。'
    if (/会话轮换次数用尽|引擎退出码 3|携程限流/.test(m))
      return label + ' 访问受限或需要验证：稍等几分钟再点「开始」；若页面要求登录/验证，点「打开官网登录」重新登录，回到面板点「我已登录完成」后再试。'
    if (/要求登录|登录\/验证|环境存在异常|环境异常|验证码|滑块验证|人机验证|访问受限|AUTH_REQUIRED|CAPTCHA_REQUIRED/.test(m))
      return label + '要求重新登录或人工验证：点「打开官网登录」在弹出窗口完成登录/验证，回到面板点「我已登录完成」，再点「开始」。'
    if (/请先填写高德|请先配置高德|AMAP_KEY|INVALID_USER_KEY|USERKEY_PLAT_NOMATCH|INVALID_USER_SCODE|Key 无效/.test(m))
      return '高德 Key 还没配好：在下方点「去申请高德 Key」，申请「Web服务」类型 Key 并粘贴，点「测试 Key」通过后再点「开始」。'
    if (/DAILY_QUERY_OVER_LIMIT|今日调用量/.test(m))
      return '高德今日调用量已用完：明天再试，或登录高德开放平台查看配额。'
    if (/ACCESS_TOO_FREQUENT|请求太频繁/.test(m))
      return '请求太频繁：等一两分钟再点「开始」。'
    if (/INVALID_USER_IP|白名单/.test(m))
      return '当前网络 IP 不在高德 Key 白名单内：到高德开放平台把 IP 白名单改为当前网络，或新建一个不限制 IP 的「Web服务」Key。'
    if (/请先停止|已有任务运行中/.test(m))
      return '任务正在运行：先点「停止」，等状态变回「空闲」后再改设置或重新开始。'
    if (/超时|timeout|timed out/i.test(m))
      return label + ' 请求超时：检查网络或代理后重试；如果平台要求登录或验证，先点「打开官网登录」完成验证。'
    if (/fetch failed|ECONNRESET|ENOTFOUND|EAI_AGAIN/i.test(m))
      return '网络连接失败：检查网络或代理后重试。'
    if (/请填写官方 HTTPS|官方 HTTPS 列表网址/.test(m))
      return '列表网址须是平台官方 HTTPS 地址（飞猪 fliggy.com、大众点评 dianping.com）。'
    if (/未解析到酒店/.test(m))
      return label + ' 页面里没识别到酒店：请确认客户端是最新版、已完成登录，并把列表网址留空（旧的城市页/频道页会跳下载页）；仍失败请把日志里的页面地址和标题发给技术排查。'
    if (/列表网址|列表 URL|\{city\}|平台列表网址/.test(m))
      return '列表网址格式不对：大众点评/飞猪列表网址可以留空自动按城市生成；自己填的须是官方 HTTPS 酒店列表页，且不要填旧版城市页/频道页；多城市轮换才需要 {city} 占位符。'
    if (/找不到「|无法识别地域|未填城市|请设置至少|不存在的城市/.test(m) || (/城市/.test(m) && /找不到|识别|请设置|未填|无法/.test(m)))
      return '城市填写有误：检查上方「省份」「城市」是否填写正确（如 河南 / 郑州）后重试。'
    return m
  }
}
