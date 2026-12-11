import { DisasterArticle } from '../types/disaster';
import { classifyDisaster } from '../utils/disasterClassifier';
import { extractLocationAndGeocode } from '../utils/locationGeocoder';

const GDELT_API_URL = 'https://api.gdeltproject.org/api/v2/doc/doc?query=' + 
  encodeURIComponent('(flood OR earthquake OR cyclone OR hurricane OR wildfire OR landslide OR tsunami OR drought OR "heat wave" OR cloudburst OR disaster) India sourcelang:english') +
  '&mode=ArtList&maxrecords=50&format=json&sort=DateDesc';

export interface RssFetchResponse {
  articles: DisasterArticle[];
  lastFetched: string;
  feedTitle: string;
}

/**
 * Strict English validator to filter out foreign Chinese/Asian non-English news.
 */
function isStrictEnglishArticle(title: string, domain: string = ''): boolean {
  if (!title || title.trim().length < 8) return false;

  // Filter CJK (Chinese, Japanese, Korean), Cyrillic, and Arabic characters
  if (/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af\u0600-\u06ff\u0400-\u04ff]/.test(title)) {
    return false;
  }

  // Filter non-English domains
  const blockedDomains = ['.cn', '163.com', 'sina.com', 'qq.com', 'sohu.com', 'xinhuanet', 'people.com.cn', 'baidu.com'];
  if (blockedDomains.some(b => domain.toLowerCase().includes(b))) {
    return false;
  }

  // Ensure high ASCII character ratio (>= 85% English letters & symbols)
  const asciiCount = title.split('').filter(c => /^[\x20-\x7E]$/.test(c)).length;
  return (asciiCount / title.length) >= 0.85;
}

let activeFeedPromise: Promise<RssFetchResponse> | null = null;

/**
 * Direct client-side GDELT DOC 2.0 API fetch when backend proxy is unreachable.
 * Retries once on 429 rate-limit so first load succeeds reliably.
 */
async function fetchGdeltFallback(): Promise<RssFetchResponse> {
  let response = await fetch(GDELT_API_URL);
  if (response.status === 429) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    response = await fetch(GDELT_API_URL);
  }
  
  if (!response.ok) {
    throw new Error(`HTTP error fetching GDELT API! status: ${response.status}`);
  }

  const data = await response.json();
  const rawItems = data.articles || [];
  const items = rawItems.filter((item: any) => isStrictEnglishArticle(item.title || '', item.domain || ''));

  const articles: DisasterArticle[] = items.map((item: any, index: number) => {
    const title = item.title || 'Untitled Disaster Incident';
    const link = item.url || '#';
    const pubDateStr = item.seendate || new Date().toISOString();
    const source = item.domain || item.source || 'Global News';
    const imageUrl = item.socialimage || null;
    
    // Classify using rule-based fallback if backend offline
    const classification = classifyDisaster(title, title);
    
    // Extract exact State, District, and Geocoordinates via Spatial NER
    const geo = extractLocationAndGeocode(title, title, index, classification.category, classification.confidence);

    return {
      id: item.url || `gdelt-fb-${index}-${Date.now()}`,
      title,
      link,
      pubDate: pubDateStr,
      isoDate: new Date().toISOString(),
      source,
      creator: source,
      description: title,
      imageUrl,
      disasterType: classification.category,
      disaster_type: classification.category,
      matchedKeywords: classification.matchedKeywords,
      confidenceScore: classification.confidence,
      confidence_percent: Math.round(classification.confidence * 100),
      location: geo.location,
      state: geo.state,
      district: geo.district,
      latitude: geo.latitude,
      longitude: geo.longitude,
      severity: geo.severity,
    };
  });

  return {
    articles,
    lastFetched: new Date().toISOString(),
    feedTitle: 'GDELT 2.0 Live Disaster Intelligence Feed',
  };
}

/**
 * Main service method to fetch real-time disaster news from GDELT (via backend /api/gdelt or direct GDELT API).
 * Deduplicates concurrent in-flight calls (e.g., React StrictMode double-mount) to prevent GDELT 429 errors.
 */
export async function fetchDisasterFeed(): Promise<RssFetchResponse> {
  if (activeFeedPromise) {
    return activeFeedPromise;
  }

  activeFeedPromise = (async () => {
    try {
      // Fetch from backend GDELT endpoint (/api/gdelt)
      const response = await fetch('/api/gdelt', {
        headers: {
          'Accept': 'application/json',
        },
      });

    if (response.ok) {
      const data = await response.json();
      if (data.status === 'ok' && Array.isArray(data.items)) {
        // Filter strict English titles
        const validItems = data.items.filter((item: any) => isStrictEnglishArticle(item.title || '', item.source || ''));

        const articles: DisasterArticle[] = validItems.map((item: any, idx: number) => {
          const hasBackendClassification = Boolean(item.disasterType || item.disaster_type);
          const fallbackClassification = hasBackendClassification
            ? null
            : classifyDisaster(item.title || '', item.description || item.title || '');

          const bertClass = item.disasterType || item.disaster_type || fallbackClassification!.category;
          const confidence = item.confidenceScore !== undefined
            ? item.confidenceScore
            : (item.confidence !== undefined ? item.confidence : fallbackClassification!.confidence);
          const confidencePct = item.confidence_percent !== undefined ? item.confidence_percent : Math.round(confidence * 100);
          
          // If backend didn't geocode or returned general coordinates, compute precise state/district geocoding
          let lat = item.latitude;
          let lng = item.longitude;
          let loc = item.location;
          let state = item.state;
          let district = item.district;
          let severity = item.severity;

          if (!lat || !lng || !loc || loc === 'India' || !severity) {
            const geo = extractLocationAndGeocode(item.title || '', item.description || '', idx, bertClass, confidence);
            lat = lat || geo.latitude;
            lng = lng || geo.longitude;
            loc = loc && loc !== 'India' ? loc : geo.location;
            state = state && state !== 'India' ? state : geo.state;
            district = district || geo.district;
            severity = severity || geo.severity;
          }

          return {
            id: item.id,
            title: item.title,
            link: item.link || item.url || '#',
            pubDate: item.pubDate,
            isoDate: item.isoDate,
            source: item.source,
            creator: item.creator,
            description: item.description || item.title,
            imageUrl: item.imageUrl,
            disasterType: bertClass,
            disaster_type: bertClass,
            matchedKeywords: item.matchedKeywords || (hasBackendClassification
              ? [`BERT AI (${confidencePct}%)`]
              : fallbackClassification!.matchedKeywords),
            confidenceScore: confidence,
            confidence_percent: confidencePct,
            location: loc,
            state: state,
            district: district,
            latitude: lat,
            longitude: lng,
            severity: severity,
            isDuplicate: item.isDuplicate
          };
        });

        return {
          articles,
          lastFetched: data.lastFetched || new Date().toISOString(),
          feedTitle: data.feedTitle || 'GDELT 2.0 Live Disaster Intelligence Feed',
        };
      }
    }
    
      console.warn('Backend GDELT proxy unreachable. Switching to direct GDELT API...');
      return await fetchGdeltFallback();
    } catch (err) {
      console.warn('Error connecting to backend GDELT proxy:', err);
      return await fetchGdeltFallback();
    }
  })().finally(() => {
    activeFeedPromise = null;
  });

  return activeFeedPromise;
}
