"use strict";
var axios = require("axios");
var CryptoJs = require("crypto-js");

// 默认 123pan WebDAV 地址，可在插件用户变量中覆盖
var DEFAULT_DAV_BASE = "https://webdav.123pan.cn/webdav";
var DEFAULT_PATH = "/";
var MAX_DEPTH = 5;
var MAX_FOLDERS = 500;
var CONCURRENCY = 3;
var ALL_SHEET_ID = "webdav123://all";
var SHEET_PAGE_SIZE = 100;

var AUDIO_EXTS = [
    ".mp3", ".flac", ".m4a", ".aac", ".wav", ".ogg", ".ape", ".wma", ".opus",
];

var PROPFIND_BODY =
    '<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:allprop/></D:propfind>';

var cachedData = {};

function getUserVariables() {
    return (typeof env !== "undefined" && env && env.getUserVariables && env.getUserVariables()) || {};
}

function getBaseUrl() {
    var raw = (getUserVariables().url || DEFAULT_DAV_BASE).trim();
    return raw.replace(/\/+$/, "");
}

function getBasePath(baseUrl) {
    var m = baseUrl.match(/^https?:\/\/[^\/]+(\/.*)$/i);
    return m ? m[1].replace(/\/+$/, "") : "";
}

function authHeader(username, password) {
    var token = CryptoJs.enc.Base64.stringify(
        CryptoJs.enc.Utf8.parse(String(username) + ":" + String(password))
    );
    return "Basic " + token;
}

function encodeDavPath(path) {
    return ("/" + String(path || "").replace(/^\/+/, ""))
        .split("/")
        .map(function (seg) { return encodeURIComponent(seg); })
        .join("/");
}

function normalizePath(path) {
    var p = "/" + String(path || "").trim().replace(/^\/+|\/+$/g, "");
    return p === "/" ? "/" : p;
}

function basenameOf(path) {
    var trimmed = String(path || "").replace(/\/+$/, "");
    var idx = trimmed.lastIndexOf("/");
    return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function hasAudioExt(name) {
    var lower = String(name || "").toLowerCase();
    return AUDIO_EXTS.some(function (ext) { return lower.endsWith(ext); });
}

function isAudio(file) {
    return (
        file.type === "file" &&
        ((file.mime && file.mime.startsWith("audio")) || hasAudioExt(file.basename))
    );
}

function decodeXml(str) {
    return String(str || "")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'");
}

function parsePropfind(xml, basePath, reqPath) {
    var items = [];
    if (typeof xml !== "string" || !xml) {
        return items;
    }
    var respRe = /<(?:\w+:)?response\b[^>]*>([\s\S]*?)<\/(?:\w+:)?response>/gi;
    var normReq = normalizePath(reqPath);
    var m;
    while ((m = respRe.exec(xml))) {
        var block = m[1];
        var hrefM = block.match(/<(?:\w+:)?href\b[^>]*>([\s\S]*?)<\/(?:\w+:)?href>/i);
        if (!hrefM) continue;
        var rawHref = hrefM[1].trim();
        var href = decodeXml(rawHref);
        href = href.replace(/^https?:\/\/[^\/]+/i, "");
        try {
            href = decodeURIComponent(href);
        } catch (_) {}
        var rel = href;
        if (basePath && rel.toLowerCase().indexOf(basePath.toLowerCase()) === 0) {
            rel = rel.slice(basePath.length);
        }
        rel = normalizePath(rel);
        if (rel === normReq) continue;
        var isDir = /<(?:\w+:)?collection\b/i.test(block) || /\/$/.test(rawHref);
        var mimeM = block.match(/<(?:\w+:)?getcontenttype\b[^>]*>([\s\S]*?)<\/(?:\w+:)?getcontenttype>/i);
        var mime = mimeM ? decodeXml(mimeM[1].trim()) : "";
        items.push({
            filename: rel,
            basename: basenameOf(rel),
            type: isDir ? "directory" : "file",
            mime: mime,
        });
    }
    return items;
}

function getConfig() {
    var vars = getUserVariables();
    var baseUrl = getBaseUrl();
    var username = (vars.username || "").trim();
    var password = (vars.password || "").trim();
    var searchPath = vars.searchPath || "";
    if (!(baseUrl && username && password)) {
        return null;
    }
    if (
        cachedData.url !== baseUrl ||
        cachedData.username !== username ||
        cachedData.password !== password ||
        cachedData.searchPath !== searchPath
    ) {
        cachedData = {
            url: baseUrl,
            username: username,
            password: password,
            searchPath: searchPath,
            searchPathList: searchPath
                .split(",")
                .map(function (it) { return it.trim(); })
                .filter(Boolean)
                .map(normalizePath),
            fileList: null,
            lyricCache: {},
            sheetCache: {},
        };
    }
    return {
        baseUrl: baseUrl,
        basePath: getBasePath(baseUrl),
        username: username,
        password: password,
        auth: authHeader(username, password),
    };
}

function getSearchPathList() {
    return cachedData.searchPathList && cachedData.searchPathList.length
        ? cachedData.searchPathList
        : [DEFAULT_PATH];
}

function propfind(cfg, dirPath, depth) {
    var norm = normalizePath(dirPath);
    var url = cfg.baseUrl + (norm === "/" ? "/" : encodeDavPath(norm) + "/");
    return axios({
        method: "PROPFIND",
        url: url,
        headers: {
            Authorization: cfg.auth,
            Depth: String(depth || "1"),
            "Content-Type": "application/xml; charset=utf-8",
        },
        data: PROPFIND_BODY,
        responseType: "text",
        transformResponse: [function (d) { return d; }],
        timeout: String(depth) === "infinity" ? 60000 : 25000,
    }).then(function (res) {
        return parsePropfind(res.data, cfg.basePath, norm);
    });
}

function mapPool(items, limit, fn) {
    var results = new Array(items.length);
    var cursor = 0;
    var count = Math.min(limit, items.length);
    var workers = [];
    for (var i = 0; i < count; i++) {
        workers.push(
            (function run() {
                if (cursor >= items.length) return Promise.resolve();
                var idx = cursor++;
                return Promise.resolve()
                    .then(function () { return fn(items[idx], idx); })
                    .then(function (val) {
                        results[idx] = val;
                        return run();
                    });
            })()
        );
    }
    return Promise.all(workers).then(function () { return results; });
}

function scanFolder(cfg, root) {
    var normRoot = normalizePath(root);
    // 优先尝试 Depth: infinity（123pan 支持，单次请求快很多）
    return propfind(cfg, normRoot, "infinity")
        .then(function (all) {
            var files = all.filter(isAudio);
            var rootPrefix = normRoot === "/" ? "/" : normRoot + "/";
            var hasNested = files.some(function (f) {
                var rest = f.filename.indexOf(rootPrefix) === 0
                    ? f.filename.slice(rootPrefix.length)
                    : f.filename;
                return rest.indexOf("/") >= 0;
            });
            if (files.length && (hasNested || !all.some(function (f) { return f.type === "directory"; }))) {
                return files;
            }
            return bfsScan(cfg, normRoot);
        })
        .catch(function () {
            return bfsScan(cfg, normRoot);
        });
}

function bfsScan(cfg, root) {
    var result = [];
    var level = [root];
    var depth = 0;
    var visited = 0;

    function next() {
        if (!level.length || visited >= MAX_FOLDERS) {
            return Promise.resolve(result);
        }
        var batch = level.slice(0, MAX_FOLDERS - visited);
        visited += batch.length;
        return mapPool(batch, CONCURRENCY, function (dir) {
            return propfind(cfg, dir, "1").catch(function () { return []; });
        }).then(function (listings) {
            var nextLevel = [];
            for (var i = 0; i < listings.length; i++) {
                var entries = listings[i] || [];
                for (var j = 0; j < entries.length; j++) {
                    var entry = entries[j];
                    if (entry.type === "directory") {
                        if (depth < MAX_DEPTH) {
                            nextLevel.push(entry.filename);
                        }
                    } else if (isAudio(entry)) {
                        result.push(entry);
                    }
                }
            }
            level = nextLevel;
            depth++;
            return next();
        });
    }
    return next();
}

function flattenFiles(fileGroups) {
    var seen = {};
    var list = [];
    for (var i = 0; i < fileGroups.length; i++) {
        var files = fileGroups[i] || [];
        for (var j = 0; j < files.length; j++) {
            var f = files[j];
            if (!seen[f.filename]) {
                seen[f.filename] = true;
                list.push({ id: f.filename, basename: f.basename });
            }
        }
    }
    return list;
}

function getNameOrder() {
    var s = String(getUserVariables().nameOrder || "")
        .trim()
        .toLowerCase()
        .replace(/\s/g, "");
    if (s === "标题-歌手" || s === "title-artist" || s.indexOf("标题") === 0) {
        return "title-artist";
    }
    return "artist-title";
}

function splitName(nameNoExt) {
    var m = nameNoExt.match(/^(.*?)\s+[-–—]\s+(.*)$/);
    if (m && m[1].trim() && m[2].trim()) {
        return [m[1].trim(), m[2].trim()];
    }
    m = nameNoExt.match(/^(.*?)[-–—](.*)$/);
    if (m && m[1].trim() && m[2].trim()) {
        return [m[1].trim(), m[2].trim()];
    }
    return null;
}

function parseName(basename, order) {
    var dot = basename.lastIndexOf(".");
    var nameNoExt = dot > 0 ? basename.slice(0, dot) : basename;
    var parts = splitName(nameNoExt);
    if (!parts) {
        return { artist: "未知作者", title: nameNoExt };
    }
    return order === "title-artist"
        ? { title: parts[0], artist: parts[1] }
        : { artist: parts[0], title: parts[1] };
}

function toMusicItem(file, order) {
    var parsed = parseName(file.basename, order);
    return {
        id: file.id,
        title: parsed.title,
        artist: parsed.artist,
        album: "未知专辑",
    };
}

function byArtistTitle(a, b) {
    var ar = (a.artist || "").localeCompare(b.artist || "");
    return ar !== 0 ? ar : (a.title || "").localeCompare(b.title || "");
}

function loadFileList() {
    var cfg = getConfig();
    if (!cfg) return Promise.resolve([]);
    if (cachedData.fileList && cachedData.fileList.length) {
        return Promise.resolve(cachedData.fileList);
    }
    var roots = getSearchPathList();
    return mapPool(roots, 1, function (r) { return scanFolder(cfg, r); }).then(function (groups) {
        var files = flattenFiles(groups);
        if (files.length) {
            cachedData.fileList = files;
        }
        return files;
    });
}

function buildSheetMusicList(cfg, sheetId) {
    var roots = sheetId === ALL_SHEET_ID ? getSearchPathList() : [sheetId];
    var order = getNameOrder();
    return mapPool(roots, 1, function (r) { return scanFolder(cfg, r); }).then(function (groups) {
        var list = flattenFiles(groups).map(function (f) { return toMusicItem(f, order); });
        list.sort(byArtistTitle);
        return list;
    });
}

function loadLyric(musicItem) {
    if (!musicItem || !musicItem.id) return Promise.resolve(null);
    var cfg = getConfig();
    if (!cfg) return Promise.resolve(null);
    var cache = cachedData.lyricCache || (cachedData.lyricCache = {});
    var id = musicItem.id;
    if (Object.prototype.hasOwnProperty.call(cache, id)) {
        return Promise.resolve(cache[id] ? { rawLrc: cache[id] } : null);
    }
    var dot = id.lastIndexOf(".");
    var lrcPath = (dot > 0 ? id.slice(0, dot) : id) + ".lrc";
    return axios
        .get(cfg.baseUrl + encodeDavPath(lrcPath), {
            headers: { Authorization: cfg.auth },
            timeout: 10000,
            responseType: "text",
            transformResponse: [function (d) { return d; }],
        })
        .then(function (res) {
            var text = typeof res.data === "string" ? res.data.trim() : "";
            cache[id] = text || null;
            return text ? { rawLrc: text } : null;
        })
        .catch(function () {
            cache[id] = null;
            return null;
        });
}

function formatErr(e) {
    if (!e) return "未知错误";
    if (e.response && e.response.status) {
        return "HTTP " + e.response.status;
    }
    return String(e.message || e).slice(0, 60);
}

module.exports = {
    platform: "WebDAV-123pan",
    author: "east & adapted for 123pan",
    version: "0.1.1",
    description: "123pan / 通用 WebDAV 音乐源（纯 axios 实现，无 webdav 库兼容问题；支持无 MIME 识别、递归扫描、302 直链播放与同名 .lrc 歌词）。注意：123pan 若已授权具体音乐目录，歌曲根目录请留空。",
    cacheControl: "no-cache",
    supportedSearchType: ["music"],
    hints: {
        importMusicSheet: ["输入要导入的目录路径，留空则导入配置的根目录"],
    },
    userVariables: [
        {
            key: "url",
            name: "WebDAV地址",
            hint: "默认 https://webdav.123pan.cn/webdav",
        },
        {
            key: "username",
            name: "用户名",
            hint: "123pan 账号（手机号或邮箱）",
        },
        {
            key: "password",
            name: "密码",
            type: "password",
            hint: "WebDAV 专用应用密码（非登录密码）",
        },
        {
            key: "searchPath",
            name: "歌曲根目录",
            hint: "123pan 授权了子目录时请留空；多个目录用英文逗号分隔",
        },
        {
            key: "nameOrder",
            name: "文件名顺序",
            hint: "填“歌手-标题”(默认) 或“标题-歌手”",
        },
    ],

    search: function (query, page, type) {
        if (type !== "music") return undefined;
        return loadFileList().then(function (fileList) {
            var order = getNameOrder();
            var library = fileList.map(function (f) { return toMusicItem(f, order); });
            var q = String(query || "").toLowerCase();
            var data = q
                ? library.filter(function (it) {
                    return (
                        it.title.toLowerCase().indexOf(q) >= 0 ||
                        it.artist.toLowerCase().indexOf(q) >= 0
                    );
                })
                : library;
            return { isEnd: true, data: data };
        });
    },

    getTopLists: function () {
        var cfg = getConfig();
        if (!cfg) {
            return Promise.reject(new Error("请先在插件设置中填写用户名与密码"));
        }
        var roots = getSearchPathList();
        var groups = [];
        return mapPool(roots, 1, function (root) {
            var allCard = {
                id: root,
                title: (root === "/" ? "根目录" : basenameOf(root)) + "（全部）",
            };
            return propfind(cfg, root, "1")
                .then(function (entries) {
                    var folders = entries.filter(function (e) { return e.type === "directory"; });
                    allCard.description = folders.length
                        ? folders.length + " 个文件夹"
                        : "未识别到子文件夹（返回 " + entries.length + " 项）";
                    var data = [allCard].concat(
                        folders.map(function (f) {
                            return { id: f.filename, title: f.basename };
                        })
                    );
                    groups.push({ title: root === "/" ? "WebDAV" : root, data: data });
                })
                .catch(function (e) {
                    groups.push({
                        title: "连接失败(" + root + ")",
                        data: [
                            {
                                id: root,
                                title: "⚠️ " + formatErr(e),
                                description: "点此直接扫描该目录",
                            },
                        ],
                    });
                });
        }).then(function () {
            return groups;
        });
    },

    getTopListDetail: function (topListItem) {
        var cfg = getConfig();
        if (!cfg) {
            return Promise.resolve(Object.assign({}, topListItem, { musicList: [] }));
        }
        return scanFolder(cfg, topListItem.id).then(function (files) {
            var slim = flattenFiles([files]);
            var order = getNameOrder();
            return Object.assign({}, topListItem, {
                musicList: slim.map(function (f) { return toMusicItem(f, order); }),
            });
        });
    },

    getMediaSource: function (musicItem) {
        var cfg = getConfig();
        if (!cfg || !musicItem || !musicItem.id) {
            return Promise.resolve(null);
        }
        var fileUrl = cfg.baseUrl + encodeDavPath(musicItem.id);
        // 优先预解 123pan 的 302 跳转到免鉴权 CDN 直链；若未返回 302 则回退带 Authorization 头的 WebDAV 地址
        return axios({
            method: "GET",
            url: fileUrl,
            headers: {
                Authorization: cfg.auth,
                Range: "bytes=0-0",
            },
            maxRedirects: 0,
            validateStatus: function (s) { return s >= 200 && s < 400; },
            timeout: 10000,
        })
            .then(function (res) {
                if ((res.status === 301 || res.status === 302 || res.status === 307) && res.headers && res.headers.location) {
                    return { url: res.headers.location };
                }
                return {
                    url: fileUrl,
                    headers: { Authorization: cfg.auth },
                };
            })
            .catch(function () {
                return {
                    url: fileUrl,
                    headers: { Authorization: cfg.auth },
                };
            });
    },

    getLyric: function (musicItem) {
        return loadLyric(musicItem);
    },

    getRecommendSheetTags: function () {
        return Promise.resolve({ pinned: [{ id: "webdav123", title: "WebDAV-123pan" }] });
    },

    getRecommendSheetsByTag: function () {
        var cfg = getConfig();
        if (!cfg) return Promise.resolve({ isEnd: true, data: [] });
        return Promise.resolve({
            isEnd: true,
            data: [
                {
                    id: ALL_SHEET_ID,
                    platform: "WebDAV-123pan",
                    title: "全部歌曲",
                },
            ],
        });
    },

    getMusicSheetInfo: function (sheetItem, page) {
        var sheetId = (sheetItem && sheetItem.id) || ALL_SHEET_ID;
        var cfg = getConfig();
        if (!cfg) return Promise.resolve(null);
        var cache = cachedData.sheetCache || (cachedData.sheetCache = {});
        var listPromise =
            !page || page <= 1
                ? buildSheetMusicList(cfg, sheetId).then(function (list) {
                    cache[sheetId] = list;
                    return list;
                })
                : Promise.resolve(cache[sheetId] || []);
        return listPromise.then(function (list) {
            var start = ((page || 1) - 1) * SHEET_PAGE_SIZE;
            var pageData = list.slice(start, start + SHEET_PAGE_SIZE);
            return {
                isEnd: start + SHEET_PAGE_SIZE >= list.length,
                sheetItem: Object.assign({}, sheetItem, {
                    id: sheetId,
                    platform: "WebDAV-123pan",
                    worksNum: list.length,
                }),
                musicList: pageData,
            };
        });
    },

    importMusicSheet: function (urlLike) {
        var cfg = getConfig();
        if (!cfg) return Promise.resolve(null);
        var roots = urlLike && urlLike.trim() ? [normalizePath(urlLike)] : getSearchPathList();
        return mapPool(roots, 1, function (r) { return scanFolder(cfg, r); }).then(function (groups) {
            var order = getNameOrder();
            return flattenFiles(groups).map(function (f) { return toMusicItem(f, order); });
        });
    },
};
