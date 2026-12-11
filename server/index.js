import express from 'express';
import cors from 'cors';
import https from 'node:https';
import dns from 'node:dns';

// Prefer IPv4 first on Windows to avoid Node undici/IPv6 "fetch failed" timeouts
dns.setDefaultResultOrder('ipv4first');

const app = express();
const PORT = process.env.PORT || 3001;

const GDELT_API_URL = 'https://api.gdeltproject.org/api/v2/doc/doc?query=' + 
  encodeURIComponent('(flood OR earthquake OR cyclone OR hurricane OR wildfire OR landslide OR tsunami OR drought OR "heat wave" OR cloudburst OR disaster) India sourcelang:english') +
  '&mode=ArtList&maxrecords=50&format=json&sort=DateDesc';

const CACHE_TTL_MS = 60 * 1000;
let gdeltCache = {
  payload: null,
  timestamp: 0,
};
let inFlightGdeltPromise = null;

app.use(cors());
app.use(express.json());

/**
 * Strict English validator to filter non-English content and foreign domains.
 */
function isStrictEnglish(title = '', domain = '') {
  if (!title || title.trim().length < 8) return false;
  // CJK, Cyrillic, Arabic check
  if (/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af\u0600-\u06ff\u0400-\u04ff]/.test(title)) {
    return false;
  }
  const blocked = ['.cn', '163.com', 'sina.com', 'qq.com', 'sohu.com', 'xinhuanet', 'people.com.cn', 'baidu.com'];
  if (blocked.some(b => domain.toLowerCase().includes(b))) {
    return false;
  }
  const asciiCount = title.split('').filter(c => /^[\x20-\x7E]$/.test(c)).length;
  return (asciiCount / title.length) >= 0.85;
}

function parseGdeltDate(dateStr) {
  if (!dateStr || dateStr.length < 8) {
    const now = new Date();
    return { pubDate: now.toUTCString(), isoDate: now.toISOString() };
  }
  try {
    const year = dateStr.slice(0, 4);
    const month = dateStr.slice(4, 6);
    const day = dateStr.slice(6, 8);
    const hour = dateStr.slice(9, 11) || '00';
    const min = dateStr.slice(11, 13) || '00';
    const sec = dateStr.slice(13, 15) || '00';
    const iso = `${year}-${month}-${day}T${hour}:${min}:${sec}Z`;
    const d = new Date(iso);
    return { pubDate: d.toUTCString(), isoDate: d.toISOString() };
  } catch (e) {
    const now = new Date();
    return { pubDate: now.toUTCString(), isoDate: now.toISOString() };
  }
}

function requestGdeltJson(url, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        family: 4,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'application/json',
        },
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(JSON.parse(raw));
            } catch (parseErr) {
              reject(new Error(`Invalid JSON from GDELT: ${parseErr.message}`));
            }
          } else {
            const err = new Error(`GDELT API responded with HTTP status ${res.statusCode}`);
            err.statusCode = res.statusCode;
            reject(err);
          }
        });
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`GDELT request timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
  });
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchGdeltArticlesWithDedup() {
  const now = Date.now();
  if (gdeltCache.payload && now - gdeltCache.timestamp < CACHE_TTL_MS) {
    return gdeltCache.payload;
  }

  if (inFlightGdeltPromise) {
    return inFlightGdeltPromise;
  }

  inFlightGdeltPromise = (async () => {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (attempt > 0) {
          await delay(attempt === 1 ? 1200 : 2500);
        }

        const data = await requestGdeltJson(GDELT_API_URL);
        const rawArticles = data.articles || [];
        const filtered = rawArticles.filter((a) => isStrictEnglish(a.title || '', a.domain || a.source || ''));

        const articles = filtered.map((item, index) => {
          const title = item.title || 'Untitled Disaster Incident';
          const source = item.domain || item.source || 'Global News';
          const dates = parseGdeltDate(item.seendate);

          return {
            id: item.url || `gdelt-node-${index}-${Date.now()}`,
            title,
            link: item.url || '#',
            pubDate: dates.pubDate,
            isoDate: dates.isoDate,
            source,
            creator: source,
            description: title,
            imageUrl: item.socialimage || null,
            contentRaw: title,
          };
        });

        const payload = {
          status: 'ok',
          feedTitle: 'GDELT 2.0 Live Disaster Intelligence Feed',
          lastFetched: new Date().toISOString(),
          totalArticles: articles.length,
          items: articles,
        };

        gdeltCache = { payload, timestamp: Date.now() };
        return payload;
      } catch (err) {
        lastError = err;
      }
    }

    if (gdeltCache.payload) {
      return gdeltCache.payload;
    }
    throw lastError || new Error('Unknown GDELT fetch error');
  })().finally(() => {
    inFlightGdeltPromise = null;
  });

  return inFlightGdeltPromise;
}

async function handleGdeltFeed(req, res) {
  try {
    const payload = await fetchGdeltArticlesWithDedup();
    res.json(payload);
  } catch (error) {
    const detail = error?.cause?.message || error?.message || 'Unknown error';
    console.error('[server] Error fetching GDELT feed:', detail);
    res.status(502).json({
      status: 'error',
      message: 'Failed to fetch live disaster feed from GDELT',
      error: detail,
    });
  }
}

app.get('/api/gdelt', handleGdeltFeed);
app.get('/api/rss', handleGdeltFeed);

app.get('/api/health', (req, res) => {
  res.json({ status: 'healthy', service: 'GDELT 2.0 Feed Proxy', timestamp: new Date().toISOString() });
});

app.listen(PORT, () => {
  console.log(`[GDELT Server] Listening on http://localhost:${PORT}`);
  console.log(`[GDELT Server] Live Stream: GDELT 2.0 Global Intelligence Feed`);
});
