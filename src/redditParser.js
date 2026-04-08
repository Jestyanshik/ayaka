import Snoowrap from 'snoowrap';
import { get } from 'node:https';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { readdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { files } from './config.js';

if (!existsSync(files.mediaFolder)) {
  mkdirSync(files.mediaFolder, { recursive: true });
}

function loadLastPosts() {
  if (!existsSync(files.lastPosts)) {
    return {};
  }

  try {
    return JSON.parse(readFileSync(files.lastPosts, 'utf8'));
  } catch (error) {
    console.error('Ошибка чтения last_posts.json:', error.message);
    return {};
  }
}

async function saveLastPosts(lastPosts) {
  try {
    mkdirSync(path.dirname(files.lastPosts), { recursive: true });
    await writeFile(files.lastPosts, JSON.stringify(lastPosts, null, 2), 'utf8');
  } catch (error) {
    console.error('Ошибка сохранения last_posts.json:', error.message);
  }
}

function downloadFile(url) {
  return new Promise((resolve, reject) => {
    get(url, (res) => {
      const data = [];
      res.on('data', (chunk) => data.push(chunk));
      res.on('end', () => {
        try {
          resolve(Buffer.concat(data));
        } catch (error) {
          reject(error);
        }
      });
    }).on('error', reject);
  });
}

async function clearMediaFolder() {
  try {
    const folderExists = existsSync(files.mediaFolder);
    if (!folderExists) {
      return;
    }

    const mediaFiles = await readdir(files.mediaFolder);
    await Promise.all(
      mediaFiles.map((file) => unlink(path.join(files.mediaFolder, file))),
    );
  } catch (error) {
    console.error('Ошибка очистки медиа:', error.message);
  }
}

function escapeLinks(text) {
  return text.replace(/(https?:\/\/[^\s]+)/g, (url) => {
    if (/https?:\/\/(www\.)?(youtube\.com|youtu\.be)\//i.test(url)) {
      return url;
    }

    if (/https?:\/\/www\.vxreddit\.com\//i.test(url)) {
      return url;
    }

    return `<${url}>`;
  });
}

function sanitizeUrlForMarkdown(url) {
  if (!url) {
    return url;
  }

  try {
    url = decodeURI(url);
  } catch {}

  return url
    .replace(/ /g, '%20')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/_/g, '%5F')
    .replace(/\*/g, '%2A')
    .replace(/~/g, '%7E')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E');
}

function cleanTag(tag) {
  if (!tag) {
    return null;
  }

  return tag.replace(/:[^:\s]+:/g, '').trim();
}

async function buildPostFiles(post, isSpoiler) {
  const filesToSend = [];

  if (post.is_gallery && post.gallery_data && post.media_metadata) {
    for (const item of post.gallery_data.items) {
      const mediaId = item.media_id;
      const mediaInfo = post.media_metadata[mediaId];

      if (!mediaInfo?.s?.u) {
        continue;
      }

      const url = mediaInfo.s.u.replace(/&amp;/g, '&');
      const ext = path.extname(url).split('?')[0] || '.jpg';
      const baseName = `${post.id}_${mediaId}${ext}`;
      const fileName = isSpoiler ? `SPOILER_${baseName}` : baseName;
      const filePath = path.join(files.mediaFolder, fileName);
      const buffer = await downloadFile(url);
      await writeFile(filePath, buffer);
      filesToSend.push(filePath);
    }
  } else if (post.url && /\.(jpg|jpeg|png|gif)$/i.test(post.url)) {
    const ext = path.extname(post.url).split('?')[0];
    const baseName = `${post.id}${ext}`;
    const fileName = isSpoiler ? `SPOILER_${baseName}` : baseName;
    const filePath = path.join(files.mediaFolder, fileName);
    const buffer = await downloadFile(post.url);
    await writeFile(filePath, buffer);
    filesToSend.push(filePath);
  }

  return filesToSend;
}

function buildPostContent(post, isSpoiler) {
  const tag = cleanTag(post.link_flair_text);
  const redditUrl = sanitizeUrlForMarkdown(`https://reddit.com${post.permalink}`);
  const vxUrl = sanitizeUrlForMarkdown(`https://www.vxreddit.com${post.permalink}`);

  let content = `📰 ${isSpoiler ? `||${post.title}||` : post.title}\n`;

  if (post.selftext?.trim()) {
    let text = escapeLinks(post.selftext);
    if (isSpoiler) {
      text = `||${text}||`;
    }

    if (text.length > 1800) {
      text = `${text.slice(0, 1800)}...`;
    }

    content += `${text}\n`;
  }

  if (tag) {
    content += `🏷️ Тег: ${tag}\n`;
  }

  content += `👤 Автор: ${post.author?.name ?? 'неизвестен'}\n`;
  content += `🔗 Пост: <${redditUrl}>\n`;

  if (post.is_video) {
    content += `🎬 Видео: [Click](${vxUrl})\n`;
  }

  if (post.url && /https?:\/\/(www\.)?(youtube\.com|youtu\.be)\//i.test(post.url)) {
    content += `🎥 YouTube: ${sanitizeUrlForMarkdown(post.url)}\n`;
  }

  return `${content}──────────────`;
}

export function startRedditPoster(client) {
  client.once('ready', () => {
    console.log(`✅ Бот запущен: ${client.user.tag}`);

    const reddit = new Snoowrap({
      userAgent: `discord-bot by /u/${process.env.REDDIT_USERNAME}`,
      clientId: process.env.REDDIT_CLIENT_ID,
      clientSecret: process.env.REDDIT_CLIENT_SECRET,
      username: process.env.REDDIT_USERNAME,
      password: process.env.REDDIT_PASSWORD,
    });

    const subreddits = [
      { subreddit: 'Genshin_Impact_Leaks', channelId: '1431357930501832855' },
      { subreddit: 'HonkaiStarRail_leaks', channelId: '1431357978535002212' },
      { subreddit: 'Zenlesszonezeroleaks_', channelId: '1431358027898032281' },
    ];

    const lastPostIds = loadLastPosts();

    for (const { subreddit, channelId } of subreddits) {
      if (!lastPostIds[subreddit]) {
        lastPostIds[subreddit] = {};
      }

      const sentIds = lastPostIds[subreddit];

      const sendRedditPosts = async () => {
        let posts = [];

        try {
          posts = await reddit.getSubreddit(subreddit).getNew({ limit: 10 });
          console.log(`[${subreddit}] Загружено ${posts.length} постов`);
        } catch (error) {
          console.error(`[${subreddit}] Ошибка Reddit API:`, error.message);
          return;
        }

        if (posts.length === 0) {
          return;
        }

        const newPosts = posts.reverse().filter((post) => !sentIds[post.id]);
        console.log(`[${subreddit}] Новых постов к отправке: ${newPosts.length}`);

        if (newPosts.length === 0) {
          return;
        }

        const channel = await client.channels.fetch(channelId).catch((error) => {
          console.error(`[${subreddit}] Не удалось получить канал:`, error.message);
          return null;
        });

        if (!channel) {
          return;
        }

        for (const post of newPosts) {
          const isSpoiler = post.spoiler === true;
          const content = buildPostContent(post, isSpoiler);
          let postFiles = [];

          try {
            postFiles = await buildPostFiles(post, isSpoiler);
          } catch (error) {
            console.error(`[${subreddit}] Ошибка загрузки медиа: ${error.message}`);
          }

          try {
            await channel.send({ content, files: postFiles });
            sentIds[post.id] = true;
            await saveLastPosts(lastPostIds);
            console.log(`[${subreddit}] ✅ Отправлен пост: ${post.title}`);
          } catch (error) {
            console.error(`[${subreddit}] Ошибка отправки поста: ${error.message}`);
          } finally {
            await clearMediaFolder();
          }

          await new Promise((resolve) => setTimeout(resolve, 10_000));
        }
      };

      void sendRedditPosts();

      setInterval(async () => {
        console.log(`[${subreddit}] Проверка новых постов...`);
        await sendRedditPosts();
      }, 5 * 60 * 1000);

      console.log(`📡 Reddit-постер для r/${subreddit} запущен -> канал ${channelId}`);
    }
  });
}
