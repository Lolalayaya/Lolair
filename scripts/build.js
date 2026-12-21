const fs = require("fs");
const path = require("path");
const http = require("http");

const root = path.resolve(__dirname, "..");
const contentDir = path.join(root, "content");
const postsDir = path.join(root, "posts");
const blogDir = path.join(root, "blog");
const port = Number(process.env.PORT || 5173);
const isWatch = process.argv.includes("--watch");
const isServe = process.argv.includes("--serve");

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function slugify(value) {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^\p{Letter}\p{Number}]+/gu, "-")
    .replace(/^-+|-+$/g, "") || "section";
}

function parseFrontmatter(raw) {
  const match = raw.replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return { data: {}, body: raw };
  const data = {};
  match[1].split("\n").forEach((line) => {
    if (!line.trim()) return;
    const idx = line.indexOf(":");
    if (idx === -1) return;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    data[key] = value;
  });
  return { data, body: match[2] || "" };
}

function inline(value) {
  const tokens = [];
  const stash = (html) => {
    tokens.push(html);
    // \0 delimiter: a byte that can never occur in real markdown prose,
    // so it can't collide with plain numbers like "3" in the text.
    return `\0${tokens.length - 1}\0`;
  };

  let html = String(value);
  html = html.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]+)")?\)/g, (_, alt, src, title) => {
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
    return stash(`<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"${titleAttr}>`);
  });
  html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, href) => {
    const externalAttrs = /^https?:\/\//i.test(href) ? ` target="_blank" rel="noopener noreferrer"` : "";
    return stash(`<a href="${escapeHtml(href)}"${externalAttrs}>${inline(label)}</a>`);
  });
  html = escapeHtml(html);
  html = html.replace(/\0(\d+)\0/g, (_, index) => tokens[Number(index)] || "");
  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
  return html;
}

function parseBlocks(markdown) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const text = heading[2].trim();
      blocks.push({ type: "heading", level: heading[1].length, text, id: slugify(text) });
      i += 1;
      continue;
    }

    if (line.startsWith(">")) {
      const quote = [];
      while (i < lines.length && lines[i].startsWith(">")) {
        quote.push(lines[i].replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({ type: "quote", text: quote.join(" ") });
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ""));
        i += 1;
      }
      blocks.push({ type: "list", ordered: false, items });
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i += 1;
      }
      blocks.push({ type: "list", ordered: true, items });
      continue;
    }

    const paragraph = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,4})\s+/.test(lines[i]) &&
      !lines[i].startsWith(">") &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      paragraph.push(lines[i].trim());
      i += 1;
    }
    blocks.push({ type: "paragraph", text: paragraph.join(" ") });
  }

  return blocks;
}

function renderBlock(block) {
  if (block.type === "heading") return `<h${block.level} id="${block.id}">${inline(block.text)}</h${block.level}>`;
  if (block.type === "quote") return `<blockquote>${inline(block.text)}</blockquote>`;
  if (block.type === "paragraph") {
    const onlyImage = block.text.match(/^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]+)")?\)$/);
    if (onlyImage) return `<figure>${inline(block.text)}</figure>`;
    return `<p>${inline(block.text)}</p>`;
  }
  if (block.type === "list") {
    const tag = block.ordered ? "ol" : "ul";
    return `<${tag}>${block.items.map((item) => `<li>${inline(item)}</li>`).join("")}</${tag}>`;
  }
  return "";
}

function renderMarkdown(markdown) {
  if (!markdown || !markdown.trim()) return "";
  return parseBlocks(markdown).map(renderBlock).join("\n");
}

function buildToc(markdown) {
  const headings = parseBlocks(markdown).filter((block) => block.type === "heading" && (block.level === 2 || block.level === 3));
  if (!headings.length) return "";
  return `<ul class="toc">${headings.map((h) => `<li class="toc-level-${h.level}"><a href="#${h.id}">${inline(h.text)}</a></li>`).join("")}</ul>`;
}

// --- Shared page shell -------------------------------------------------

function baseHead(title) {
  return `<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)}</title>`;
}

function renderNav(depth, portfolioUrl) {
  const prefix = depth === 0 ? "" : "../";
  const blogHref = depth === 0 ? "blog/index.html" : "index.html";
  return `<nav><div class="wrap">
<a class="brand" href="${prefix}index.html">Lolair</a>
<ul class="navlinks">
<li><a href="${prefix}index.html">首頁</a></li>
<li><a href="${prefix}about.html">關於我</a></li>
<li><a href="${blogHref}">Blog</a></li>
<li><a href="${escapeHtml(portfolioUrl)}" target="_blank" rel="noopener noreferrer">Portfolio</a></li>
</ul>
<div class="nav-controls"><button class="theme-switch" type="button" aria-label="切換深色模式">☾</button></div>
</div></nav>`;
}

function renderFooter() {
  return `<footer><div class="wrap">Lolair — Lola 的小窩</div></footer>`;
}

function pageShell({ title, depth, portfolioUrl, bodyHtml, cssPrefix }) {
  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
${baseHead(title)}
<script>(function(){try{var t=localStorage.getItem("theme");if(t==="dark"||t==="light")document.documentElement.setAttribute("data-theme",t);}catch(e){}})();</script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;600&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<link rel="stylesheet" href="${cssPrefix}styles/site.css">
</head>
<body>
${renderNav(depth, portfolioUrl)}
<main>
${bodyHtml}
</main>
${renderFooter()}
<script src="${cssPrefix}scripts/theme.js"></script>
<script src="${cssPrefix}scripts/reveal.js"></script>
<script src="${cssPrefix}scripts/cursor-glow.js"></script>
<script src="${cssPrefix}scripts/ripple.js"></script>
</body>
</html>
`;
}

// --- Home page (name card) ----------------------------------------------

function renderHomePage(data) {
  const tags = (data.tags || "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

  const contactEntries = [
    { key: "email", label: "Email", href: data.email ? `mailto:${data.email}` : "" },
    { key: "line", label: "Line", href: data.line || "" },
    { key: "ig", label: "IG", href: data.ig || "" },
    { key: "fb", label: "FB", href: data.fb || "" },
  ];

  const contactHtml = contactEntries
    .filter((entry) => entry.href)
    .map((entry) => (entry.href ? `<a class="contact-link rippleable" href="${escapeHtml(entry.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(entry.label)}</a>` : `<span class="contact-link placeholder">${escapeHtml(entry.label)}</span>`))
    .join("");

  const body = `<section class="card">
<div class="wrap">
<h1>${inline(data.name || "[稱呼]")}</h1>
<p class="tagline">${inline(data.tagline || "[一句話自我介紹]")}</p>
<p class="status"><span class="label">目前在忙/探索：</span>${inline(data.status || "[目前在忙/探索的事]")}</p>
<div class="tags">${(tags.length ? tags : ["[標籤]"]).map((tag) => `<span class="tag-pill">${inline(tag)}</span>`).join("")}</div>
<div class="contact">${contactHtml}</div>
<div class="cta"><a class="btn solid rippleable" href="${escapeHtml(data.portfolio || "#")}" target="_blank" rel="noopener noreferrer">看看我的 Portfolio</a></div>
</div>
</section>`;

  return pageShell({ title: "Lolair — Lola 的小窩", depth: 0, portfolioUrl: data.portfolio || "#", bodyHtml: body, cssPrefix: "" });
}

// --- About page -----------------------------------------------------------

function renderAboutPage(bodyMarkdown, portfolioUrl) {
  const body = `<section class="about">
<div class="wrap">
<h1>關於我</h1>
${renderMarkdown(bodyMarkdown) || "<p class=\"placeholder\">（這裡之後會放我的故事。）</p>"}
</div>
</section>`;
  return pageShell({ title: "關於我 · Lolair", depth: 0, portfolioUrl, bodyHtml: body, cssPrefix: "" });
}

// --- Blog list page ---------------------------------------------------

function renderBlogIndexPage(introMarkdown, posts, categories, portfolioUrl) {
  const categoryOptions = categories.length
    ? categories.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("")
    : `<option value="" disabled selected>尚無分類</option>`;

  const listHtml = posts.length
    ? `<div class="post-grid">${posts
        .map(
          (post) => `<article class="post-card" data-category="${escapeHtml(post.category || "")}" data-title="${escapeHtml((post.title || "").toLowerCase())}">
<a class="rippleable" href="${post.slug}.html">
<div class="post-thumb">${post.cover ? `<img src="${escapeHtml(post.cover)}" alt="">` : "封面圖"}</div>
<div class="post-body">
<span class="post-date">${escapeHtml(post.date || "")}</span>
<h3>${inline(post.title || "未命名文章")}</h3>
<span class="tag-pill">${inline(post.category || "未分類")}</span>
</div>
</a>
</article>`
        )
        .join("")}</div>`
    : `<p class="placeholder">目前還沒有文章，敬請期待。</p>`;

  const body = `<section class="blog-index">
<div class="wrap">
<h1>Blog</h1>
${renderMarkdown(introMarkdown) || "<p class=\"placeholder\">（這裡會放 Blog 的開場白。）</p>"}
<div class="blog-controls">
<select id="category-filter" ${categories.length ? "" : "disabled"}>
<option value="">全部分類</option>
${categoryOptions}
</select>
<input id="search-input" type="search" placeholder="搜尋文章…" ${posts.length ? "" : "disabled"}>
</div>
<div id="post-list">${listHtml}</div>
</div>
</section>
<script>
(function () {
  var filter = document.getElementById("category-filter");
  var search = document.getElementById("search-input");
  var cards = Array.prototype.slice.call(document.querySelectorAll(".post-card"));
  function applyFilters() {
    var category = filter ? filter.value : "";
    var query = search ? search.value.trim().toLowerCase() : "";
    cards.forEach(function (card) {
      var matchesCategory = !category || card.dataset.category === category;
      var matchesQuery = !query || card.dataset.title.indexOf(query) !== -1;
      card.style.display = matchesCategory && matchesQuery ? "" : "none";
    });
  }
  if (filter) filter.addEventListener("change", applyFilters);
  if (search) search.addEventListener("input", applyFilters);
})();
</script>`;

  return pageShell({ title: "Blog · Lolair", depth: 1, portfolioUrl, bodyHtml: body, cssPrefix: "../" });
}

// --- Blog post template ------------------------------------------------

function renderPostPage(post, portfolioUrl) {
  const toc = buildToc(post.body);
  const body = `<section class="post">
<div class="wrap">
<header class="post-header">
${post.cover ? `<div class="post-cover"><img src="${escapeHtml(post.cover)}" alt=""></div>` : ""}
<span class="post-date">${escapeHtml(post.date || "")}</span>
<h1>${inline(post.title || "未命名文章")}</h1>
<span class="tag-pill">${inline(post.category || "未分類")}</span>
</header>
${toc ? `<nav class="post-toc"><span class="label">目錄</span>${toc}</nav>` : `<p class="placeholder toc-empty">（尚無內容，目錄會在加入小標題後自動產生。）</p>`}
<div class="post-body">${renderMarkdown(post.body) || "<p class=\"placeholder\">此文章尚未撰寫。</p>"}</div>
<div class="back-row"><a class="btn-outline rippleable" href="index.html">回 Blog 列表</a></div>
</div>
</section>`;

  return pageShell({ title: `${post.title || "未命名文章"} · Lolair`, depth: 1, portfolioUrl, bodyHtml: body, cssPrefix: "../" });
}

// --- Build --------------------------------------------------------------

function readPosts() {
  if (!fs.existsSync(postsDir)) return [];
  return fs
    .readdirSync(postsDir)
    .filter((file) => file.endsWith(".md") && !file.startsWith("_"))
    .sort()
    .map((file) => {
      const raw = fs.readFileSync(path.join(postsDir, file), "utf8");
      const { data, body } = parseFrontmatter(raw);
      return {
        slug: path.basename(file, ".md"),
        title: data.title,
        date: data.date,
        category: data.category,
        cover: data.cover,
        body,
      };
    })
    .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
}

function build() {
  const homeRaw = fs.readFileSync(path.join(contentDir, "home.md"), "utf8");
  const { data: homeData } = parseFrontmatter(homeRaw);
  const portfolioUrl = homeData.portfolio || "#";

  const aboutBody = fs.existsSync(path.join(contentDir, "about.md")) ? fs.readFileSync(path.join(contentDir, "about.md"), "utf8") : "";
  const blogIntro = fs.existsSync(path.join(contentDir, "blog-intro.md")) ? fs.readFileSync(path.join(contentDir, "blog-intro.md"), "utf8") : "";

  const posts = readPosts();
  const categories = Array.from(new Set(posts.map((p) => p.category).filter(Boolean)));

  fs.writeFileSync(path.join(root, "index.html"), renderHomePage(homeData), "utf8");
  console.log(`[build] content/home.md -> index.html`);

  fs.writeFileSync(path.join(root, "about.html"), renderAboutPage(aboutBody, portfolioUrl), "utf8");
  console.log(`[build] content/about.md -> about.html`);

  fs.mkdirSync(blogDir, { recursive: true });
  fs.writeFileSync(path.join(blogDir, "index.html"), renderBlogIndexPage(blogIntro, posts, categories, portfolioUrl), "utf8");
  console.log(`[build] content/blog-intro.md + posts/*.md -> blog/index.html`);

  fs.writeFileSync(
    path.join(blogDir, "search-index.json"),
    JSON.stringify(posts.map((p) => ({ title: p.title, slug: p.slug, category: p.category, date: p.date })), null, 2),
    "utf8"
  );
  console.log(`[build] posts/*.md -> blog/search-index.json (${posts.length} entr${posts.length === 1 ? "y" : "ies"})`);

  posts.forEach((post) => {
    fs.writeFileSync(path.join(blogDir, `${post.slug}.html`), renderPostPage(post, portfolioUrl), "utf8");
    console.log(`[build] posts/${post.slug}.md -> blog/${post.slug}.html`);
  });

  console.log(`[build] done ${new Date().toLocaleTimeString()}`);
}

build();

function watchPath(target, label) {
  let timer;
  fs.watch(target, () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        build();
        notifyReload();
      } catch (error) {
        console.error(error);
      }
    }, 120);
  });
  console.log(`[watch] ${label}`);
}

let clients = [];

function notifyReload() {
  clients.forEach((response) => response.write("data: reload\n\n"));
}

function startServer() {
  const server = http.createServer((request, response) => {
    if (request.url === "/__reload") {
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      clients.push(response);
      request.on("close", () => {
        clients = clients.filter((client) => client !== response);
      });
      return;
    }

    const requested = request.url === "/" ? "index.html" : decodeURIComponent(request.url.split("?")[0].slice(1));
    const filePath = path.resolve(root, requested);
    if (!filePath.startsWith(root)) {
      response.writeHead(403);
      response.end("Forbidden");
      return;
    }
    fs.readFile(filePath, (error, data) => {
      if (error) {
        response.writeHead(404);
        response.end("Not found");
        return;
      }
      const ext = path.extname(filePath);
      const types = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".json": "application/json", ".jpg": "image/jpeg", ".png": "image/png", ".svg": "image/svg+xml" };
      response.writeHead(200, { "Content-Type": types[ext] || "application/octet-stream" });
      response.end(data);
    });
  });

  server.listen(port, () => {
    console.log(`[serve] http://localhost:${port}`);
  });
}

if (isWatch) {
  watchPath(contentDir, "content/*.md");
  watchPath(postsDir, "posts/*.md");
}

if (isServe) startServer();
