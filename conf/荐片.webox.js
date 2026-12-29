"use strict";
const API_HOST = "https://api.ztcgi.com";
const IMG_HOST = "https://img.ztfgh.com";
const USER_AGENT =
  "Mozilla/5.0 (Linux; Android 9; V2196A Build/PQ3A.190705.08211809; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/91.0.4472.114 Mobile Safari/537.36;webank/h5face;webank/1.0;netType:NETWORK_WIFI;appVersion:416;packageName:com.jp3.xg3";

const CATEGORIES = Object.freeze([
  { label: "电影", value: "1" },
  { label: "电视剧", value: "2" },
  { label: "动漫", value: "3" },
  { label: "综艺", value: "4" }
]);

function cleanText(v) {
  return String(v == null ? "" : v).replace(/\s+/g, " ").trim();
}

function stripHtml(v) {
  return cleanText(String(v == null ? "" : v).replace(/<[^>]+>/g, " "));
}

function truncateText(s, maxLen) {
  const str = String(s == null ? "" : s);
  return str.length > maxLen ? str.slice(0, maxLen) : str;
}

function isValidHttpUrl(raw) {
  const m = /^(https?):\/\/([^/?#]+)(?:\/[^#]*)?(?:#.*)?$/i.exec(String(raw || "").trim());
  return Boolean(m && m[2].indexOf("@") === -1);
}

function normalizeImageUrl(raw) {
  const input = String(raw == null ? "" : raw).trim();
  if (!input) return "";
  let candidate = input;
  if (input.indexOf("//") === 0) {
    candidate = "https:" + input;
  } else if (!/^https?:\/\//i.test(input)) {
    candidate = IMG_HOST + (input.charAt(0) === "/" ? input : "/" + input);
  }
  return isValidHttpUrl(candidate) ? candidate : "";
}

function normalizePlayUrl(raw) {
  const input = String(raw == null ? "" : raw).trim();
  if (!input) return "";
  const candidate = input.indexOf("//") === 0 ? "https:" + input : input;
  return isValidHttpUrl(candidate) ? candidate : "";
}

function apiHeaders() {
  return {
    "User-Agent": USER_AGENT,
    Referer: API_HOST,
    Accept: "application/json"
  };
}

function parseCursor(ctx, cursor) {
  if (cursor === null || cursor === undefined) return 1;
  if (typeof cursor !== "string" || !/^[1-9][0-9]*$/.test(cursor)) {
    ctx.fail("INVALID_RESPONSE", "分页游标无效");
  }
  const page = Number(cursor);
  if (!Number.isSafeInteger(page) || page < 1) {
    ctx.fail("INVALID_RESPONSE", "分页游标无效");
  }
  return page;
}

function inferKindFromCategory(categoryId) {
  if (categoryId === "1") return "movie";
  if (categoryId === "2" || categoryId === "3" || categoryId === "4") return "series";
  return "unknown";
}

function inferKindFromMeta(typeText, maskText) {
  const t = cleanText(typeText);
  const m = cleanText(maskText);
  if (/电影/.test(t) && !/电视剧|剧|动漫|综艺/.test(t)) return "movie";
  if (/电视剧|剧|动漫|番|综艺/.test(t) || /集|期|更新/.test(m)) return "series";
  return "unknown";
}

function guessMime(url) {
  if (/\.m3u8(?:[?#]|$)/i.test(url)) return "application/vnd.apple.mpegurl";
  if (/\.mp4(?:[?#]|$)/i.test(url)) return "video/mp4";
  if (/\.mpd(?:[?#]|$)/i.test(url)) return "application/dash+xml";
  if (/\.mkv(?:[?#]|$)/i.test(url)) return "video/x-matroska";
  if (/\.flv(?:[?#]|$)/i.test(url)) return "video/x-flv";
  if (/\.ts(?:[?#]|$)/i.test(url)) return "video/mp2t";
  return "";
}

function parseSourceGroups(rawBlocks) {
  const blocks = Array.isArray(rawBlocks) ? rawBlocks : [];
  const groups = [];
  const seenGroupIds = new Set();

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!block || typeof block !== "object") continue;
    const fromName = truncateText(
      cleanText(block.name || block.source_name) || ("线路" + (i + 1)),
      240
    );
    if (fromName === "常规线路") continue;

    const rawEpisodes = Array.isArray(block.source_list) ? block.source_list : [];
    const episodes = [];
    for (let j = 0; j < rawEpisodes.length; j++) {
      const item = rawEpisodes[j];
      const epUrl = String((item && (item.url || item.play_url)) || "").trim();
      if (!epUrl) continue;
      const epName = truncateText(
        cleanText(item && (item.source_name || item.name)) || ("第" + (j + 1) + "集"),
        240
      );
      episodes.push({
        index: j,
        id: truncateText(String(j) + ":" + epName, 512),
        name: epName,
        url: epUrl
      });
    }
    if (episodes.length === 0) continue;

    let groupId = truncateText(fromName, 1024);
    if (seenGroupIds.has(groupId)) {
      groupId = truncateText(fromName + "_" + (i + 1), 1024);
    }
    seenGroupIds.add(groupId);

    groups.push({
      id: groupId,
      name: fromName,
      episodes
    });
  }
  return groups;
}

function parseEpisodeId(ctx, episodeId) {
  const raw = String(episodeId || "");
  const sep = raw.indexOf(":");
  if (sep <= 0) {
    ctx.fail("NOT_FOUND", "选集标识无效，请重新打开详情");
  }
  const idxStr = raw.slice(0, sep);
  if (!/^(0|[1-9]\d*)$/.test(idxStr)) {
    ctx.fail("NOT_FOUND", "选集标识无效，请重新打开详情");
  }
  return {
    index: Number(idxStr),
    name: raw.slice(sep + 1)
  };
}

async function getApiJson(ctx, path, query) {
  ctx.signal.throwIfAborted();
  const resp = await ctx.http.get(API_HOST + path, {
    query: query || {},
    headers: apiHeaders(),
    responseType: "text",
    timeoutMs: 15000
  });
  if (resp.status === 429) {
    ctx.fail("RATE_LIMITED", "荐片请求过于频繁，请稍后重试", {
      httpStatus: 429,
      recoverable: true
    });
  }
  if (resp.status < 200 || resp.status >= 300) {
    ctx.fail("NETWORK", "荐片接口请求失败（HTTP " + resp.status + "）", {
      httpStatus: resp.status,
      recoverable: true
    });
  }
  const raw = resp.data;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (_) {
      ctx.fail("INVALID_RESPONSE", "荐片返回数据格式无效");
    }
  }
  return raw && typeof raw === "object" ? raw : {};
}

WeBox.define({
  api: "1.5",
  id: "dev.webox.source.jianpian",
  name: "荐片",
  version: "1.0.0",
  allowHttp: true,
  cache: { list: 120, detail: 60, filters: 3600 },

  async filters() {
    return [
      {
        key: "category",
        label: "分类",
        type: "select",
        default: "1",
        options: CATEGORIES.map(function (c) {
          return { label: c.label, value: c.value };
        })
      }
    ];
  },

  async list(ctx, req) {
    const page = parseCursor(ctx, req.cursor);
    const categoryId = String((req.filters && req.filters.category) || "1");
    const json = await getApiJson(ctx, "/api/crumb/list", {
      fcate_pid: categoryId,
      category_id: "",
      area: "",
      year: "",
      type: "",
      sort: "",
      page: String(page)
    });

    const rows = Array.isArray(json.data) ? json.data : [];
    const items = [];
    const seen = new Set();
    const kind = inferKindFromCategory(categoryId);

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const id = cleanText(row && row.id);
      const title = truncateText(cleanText(row && row.title), 240);
      if (!id || !title || seen.has(id)) continue;
      seen.add(id);

      const card = {
        id: truncateText(id, 1024),
        title,
        kind
      };
      const poster = normalizeImageUrl(row && row.path);
      if (poster) card.poster = poster;
      const mask = cleanText(row && row.mask);
      if (mask) card.subtitle = truncateText(mask, 1024);

      items.push(card);
    }

    const perPage = Number(json.per_page || 0) || items.length || 20;
    const total = Number(json.total || 0);
    const lastPage = Number(json.last_page || 0);
    let nextCursor = null;
    if (Number.isFinite(lastPage) && lastPage > 0) {
      nextCursor = page < lastPage ? String(page + 1) : null;
    } else if (Number.isFinite(total) && total > 0) {
      nextCursor = page * perPage < total && items.length > 0 ? String(page + 1) : null;
    } else if (items.length > 0) {
      nextCursor = String(page + 1);
    }

    return { items, nextCursor };
  },

  async search(ctx, req) {
    const keyword = cleanText(req.query);
    if (!keyword) return { items: [], nextCursor: null };
    const page = parseCursor(ctx, req.cursor);

    const json = await getApiJson(ctx, "/api/v2/search/videoV2", {
      key: keyword,
      category_id: "88",
      page: String(page),
      pageSize: "20"
    });

    const rows = Array.isArray(json.data) ? json.data : [];
    const items = [];
    const seen = new Set();

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const id = cleanText(row && row.id);
      const title = truncateText(cleanText(row && row.title), 240);
      if (!id || !title || seen.has(id)) continue;
      seen.add(id);

      const mask = cleanText(row && row.mask);
      const card = {
        id: truncateText(id, 1024),
        title,
        kind: inferKindFromMeta("", mask)
      };
      const poster = normalizeImageUrl((row && row.thumbnail) || (row && row.path));
      if (poster) card.poster = poster;
      if (mask) card.subtitle = truncateText(mask, 1024);

      items.push(card);
    }

    const total = Number(json.total || 0);
    let nextCursor = null;
    if (Number.isFinite(total) && total > 0) {
      nextCursor = page * 20 < total && items.length > 0 ? String(page + 1) : null;
    } else if (items.length > 0) {
      nextCursor = String(page + 1);
    }

    return { items, nextCursor };
  },

  async detail(ctx, req) {
    const id = cleanText(req.id);
    if (!id) {
      ctx.fail("NOT_FOUND", "内容不存在");
    }

    const json = await getApiJson(ctx, "/api/video/detailv2", { id });
    const res = json && json.data;
    if (!res || typeof res !== "object") {
      ctx.fail("NOT_FOUND", "内容不存在");
    }

    const parsedGroups = parseSourceGroups(res.source_list_source);
    let maxEpisodes = 0;
    const groups = parsedGroups.map(function (g) {
      if (g.episodes.length > maxEpisodes) maxEpisodes = g.episodes.length;
      return {
        id: g.id,
        name: g.name,
        episodes: g.episodes.map(function (ep) {
          return { id: ep.id, name: ep.name };
        })
      };
    });

    const typeNames = Array.isArray(res.types)
      ? res.types.map(function (t) { return cleanText(t && t.name); }).filter(Boolean).join("/")
      : "";

    let kind = inferKindFromMeta(typeNames, res.mask);
    if (maxEpisodes > 1) {
      kind = "series";
    }

    const detailObj = {
      id: req.id,
      kind,
      groups
    };

    const title = truncateText(cleanText(res.title), 240);
    if (title) detailObj.title = title;

    const poster = normalizeImageUrl(res.thumbnail || res.path || res.tvimg);
    if (poster) detailObj.poster = poster;

    const subParts = [
      cleanText(res.year),
      cleanText(res.area),
      typeNames,
      cleanText(res.mask)
    ].filter(Boolean);
    if (subParts.length > 0) {
      detailObj.subtitle = truncateText(subParts.join(" · "), 1024);
    }

    const directors = Array.isArray(res.directors)
      ? res.directors.map(function (d) { return cleanText(d && d.name); }).filter(Boolean).join("/")
      : "";
    const actors = Array.isArray(res.actors)
      ? res.actors.map(function (a) { return cleanText(a && a.name); }).filter(Boolean).join("/")
      : "";
    const summaryLines = [];
    if (directors) summaryLines.push("导演：" + directors);
    if (actors) summaryLines.push("主演：" + actors);
    const desc = stripHtml(res.description);
    if (desc) summaryLines.push(desc);
    if (summaryLines.length > 0) {
      detailObj.summary = truncateText(summaryLines.join("\n"), 65536);
    }

    return detailObj;
  },

  async play(ctx, req) {
    const contentId = cleanText(req.contentId);
    const groupId = cleanText(req.groupId);
    if (!contentId || !groupId) {
      ctx.fail("NOT_FOUND", "选集参数无效，请重新打开详情");
    }
    const target = parseEpisodeId(ctx, req.episodeId);

    const json = await getApiJson(ctx, "/api/video/detailv2", { id: contentId });
    const res = json && json.data;
    if (!res || typeof res !== "object") {
      ctx.fail("NOT_FOUND", "内容不存在或已下架");
    }

    const groups = parseSourceGroups(res.source_list_source);
    const matchedGroup = groups.find(function (g) {
      return g.id === groupId;
    });
    if (!matchedGroup) {
      ctx.fail("NOT_FOUND", "该线路已失效，请刷新详情");
    }

    let matchedEp = matchedGroup.episodes.find(function (ep) {
      return ep.index === target.index && ep.name === target.name;
    });
    if (!matchedEp) {
      const byName = matchedGroup.episodes.filter(function (ep) {
        return ep.name === target.name;
      });
      if (byName.length === 1) matchedEp = byName[0];
    }
    if (!matchedEp) {
      ctx.fail("NOT_FOUND", "选集已变化，请重新打开详情");
    }

    const playUrl = normalizePlayUrl(matchedEp.url);
    if (!playUrl) {
      ctx.fail("NOT_FOUND", "该剧集暂无可用播放地址");
    }

    const mime = guessMime(playUrl);
    const source = {
      id: matchedGroup.id,
      name: matchedGroup.name,
      url: playUrl,
      headers: apiHeaders(),
      downloadable: mime !== "application/dash+xml"
    };
    if (mime) source.mime = mime;

    return { sources: [source] };
  }
});