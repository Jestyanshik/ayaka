import Snoowrap from "snoowrap";
import { get } from "https";
import { existsSync, mkdirSync, readFileSync } from "fs";
import { writeFile, readdir, unlink } from "fs/promises";
import path from "path";

// 📂 Папка для медиа
const mediaFolder = "E:\\user\\videos\\RedditMediaBot";
if (!existsSync(mediaFolder)) mkdirSync(mediaFolder, { recursive: true });

// 📄 Файл с последними постами
const LAST_POSTS_FILE = "C:\\Users\\gotya\\AppData\\Local\\last_posts.json";

// 📦 Загрузка сохранённых постов
function loadLastPosts() {
  if (!existsSync(LAST_POSTS_FILE)) return {};
  try {
    return JSON.parse(readFileSync(LAST_POSTS_FILE, "utf8"));
  } catch (err) {
    console.error("Ошибка чтения last_posts.json:", err.message);
    return {};
  }
}

// 💾 Сохранение JSON
async function saveLastPosts(lastPosts) {
  try {
    await writeFile(LAST_POSTS_FILE, JSON.stringify(lastPosts, null, 2), "utf8");
  } catch (err) {
    console.error("Ошибка сохранения last_posts.json:", err.message);
  }
}

// 🔽 Скачивание файла
function downloadFile(url, filePath) {
  return new Promise((resolve, reject) => {
    get(url, (res) => {
      const data = [];
      res.on("data", chunk => data.push(chunk));
      res.on("end", () => {
        try { resolve(Buffer.concat(data)); } 
        catch (e) { reject(e); }
      });
    }).on("error", reject);
  });
}

// 🧹 Очистка папки медиа
async function clearMediaFolder() {
  try {
    const files = await readdir(mediaFolder);
    for (const file of files) {
      await unlink(path.join(mediaFolder, file));
    }
  } catch (err) {
    console.error("Ошибка очистки медиа:", err.message);
  }
}

// 🔗 Экранирование ссылок кроме YouTube и vxreddit
function escapeLinks(text) {
  return text.replace(/(https?:\/\/[^\s]+)/g, (url) => {
    if (/https?:\/\/(www\.)?(youtube\.com|youtu\.be)\//i.test(url)) return url;
    if (/https?:\/\/www\.vxreddit\.com\//i.test(url)) return url;
    return `<${url}>`;
  });
}

// 🔒 Безопасное экранирование URL для Markdown
function sanitizeUrlForMarkdown(url) {
  if (!url) return url;
  try { url = decodeURI(url); } catch {}
  return url
    .replace(/ /g, "%20")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29")
    .replace(/_/g, "%5F")
    .replace(/\*/g, "%2A")
    .replace(/~/g, "%7E")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E");
}

// 🏷️ Очистка тегов от эмодзи и лишних символов
function cleanTag(tag) {
  if (!tag) return null;
  return tag.replace(/:[^:\s]+:/g, "").trim();
}

export function startRedditPoster(client) {
  client.once("ready", () => {
    console.log(`✅ Бот запущен: ${client.user.tag}`);

    const reddit = new Snoowrap({
      userAgent: "discord-bot by /u/" + process.env.REDDIT_USERNAME,
      clientId: process.env.REDDIT_CLIENT_ID,
      clientSecret: process.env.REDDIT_CLIENT_SECRET,
      username: process.env.REDDIT_USERNAME,
      password: process.env.REDDIT_PASSWORD,
    });

    const subreddits = [
      { subreddit: "Genshin_Impact_Leaks", channelId: "1431357930501832855" },
      { subreddit: "HonkaiStarRail_leaks", channelId: "1431357978535002212" },
      { subreddit: "Zenlesszonezeroleaks_", channelId: "1431358027898032281" },
    ];

    const lastPostIds = loadLastPosts();

    subreddits.forEach(({ subreddit, channelId }) => {
      if (!lastPostIds[subreddit]) lastPostIds[subreddit] = {};
      const sentIds = lastPostIds[subreddit];

      async function sendRedditPosts() {
        let posts = [];
        try {
          posts = await reddit.getSubreddit(subreddit).getNew({ limit: 10 });
          console.log(`[${subreddit}] Загружено ${posts.length} постов`);
        } catch (err) {
          console.error(`[${subreddit}] Ошибка Reddit API:`, err.message);
        }
        if (!posts.length) return;

        const newPosts = [];
        for (const post of posts.reverse()) {
          if (!sentIds[post.id]) {
            newPosts.push(post);
            sentIds[post.id] = true;
            lastPostIds[subreddit] = sentIds;
            await saveLastPosts(lastPostIds);
          }
        }

        console.log(`[${subreddit}] Новых постов к отправке: ${newPosts.length}`);

        const channel = await client.channels.fetch(channelId).catch(err => {
          console.error(`[${subreddit}] Не удалось получить канал:`, err.message);
        });
        if (!channel) return;

        for (const post of newPosts) {
          const isSpoiler = post.spoiler === true;
          const tag = cleanTag(post.link_flair_text);

          let content = `📰 ${isSpoiler ? `||${post.title}||` : post.title}\n`;

          if (post.selftext && post.selftext.trim().length > 0) {
            let text = escapeLinks(post.selftext);
            if (isSpoiler) text = `||${text}||`;
            if (text.length > 1800) text = text.slice(0, 1800) + "...";
            content += `${text}\n`;
          }

          // 🏷️ Добавляем тег
          if (tag) content += `🏷️ Тег: ${tag}\n`;

          // 👤 Автор и ссылки
          const redditUrl = sanitizeUrlForMarkdown(`https://reddit.com${post.permalink}`);
          const vxUrl = sanitizeUrlForMarkdown(`https://www.vxreddit.com${post.permalink}`);

          content += `👤 Автор: ${post.author?.name ?? "неизвестен"}\n`;
          content += `🔗 Пост: <${redditUrl}>\n`;

          if (post.is_video)
            content += `🎬 Видео: [Click](${vxUrl})\n`;

          // YouTube-превью
          if (post.url && /https?:\/\/(www\.)?(youtube\.com|youtu\.be)\//i.test(post.url)) {
            const ytUrl = sanitizeUrlForMarkdown(post.url);
            content += `🎥 YouTube: ${ytUrl}\n`;
          }

          content += `——————————————`;

          const files = [];
          try {
            if (post.is_gallery && post.gallery_data && post.media_metadata) {
              for (const item of post.gallery_data.items) {
                const mediaId = item.media_id;
                const mediaInfo = post.media_metadata[mediaId];
                if (mediaInfo?.s?.u) {
                  let url = mediaInfo.s.u.replace(/&amp;/g, "&");
                  const ext = path.extname(url).split("?")[0] || ".jpg";
                  const baseName = `${post.id}_${mediaId}${ext}`;
                  const fileName = isSpoiler ? `SPOILER_${baseName}` : baseName;
                  const filePath = path.join(mediaFolder, fileName);
                  const buffer = await downloadFile(url, filePath);
                  await writeFile(filePath, buffer);
                  files.push(filePath);
                }
              }
            } else if (post.url && /\.(jpg|jpeg|png|gif)$/i.test(post.url)) {
              const url = post.url;
              const ext = path.extname(url).split("?")[0];
              const baseName = `${post.id}${ext}`;
              const fileName = isSpoiler ? `SPOILER_${baseName}` : baseName;
              const filePath = path.join(mediaFolder, fileName);
              const buffer = await downloadFile(url, filePath);
              await writeFile(filePath, buffer);
              files.push(filePath);
            }
          } catch (err) {
            console.error(`[${subreddit}] Ошибка загрузки медиа: ${err.message}`);
          }

          try {
            await channel.send({ content, files });
            console.log(`[${subreddit}] ✅ Отправлен пост: ${post.title}`);
          } catch (err) {
            console.error(`[${subreddit}] Ошибка отправки поста: ${err.message}`);
          }

          await clearMediaFolder();
          await new Promise(res => setTimeout(res, 10000)); // задержка 10 сек
        }
      }

      setInterval(async () => {
        console.log(`[${subreddit}] Проверка новых постов...`);
        await sendRedditPosts();
      }, 5 * 60 * 1000);

      console.log(`📡 Reddit-постер для r/${subreddit} запущен → канал ${channelId}`);
    });
  });
}
