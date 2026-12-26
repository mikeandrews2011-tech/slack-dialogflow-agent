export const GEOCODING_API_URL =
  'https://geocoding-api.open-meteo.com/v1/search';
export const FORECAST_API_URL = 'https://api.open-meteo.com/v1/forecast';
export const FORECAST_FALLBACK_API_URLS = [
  'https://previous-runs-api.open-meteo.com/v1/forecast',
  'https://historical-forecast-api.open-meteo.com/v1/forecast',
];
export const WTTR_API_URL = 'https://wttr.in';
export const PHONE_WEATHER_TIMEOUT_MS = 2500;
export const DEFAULT_WEATHER_CITY = 'Minneapolis';

export const PHONE_WEATHER_FAILED_REPLY =
  'Sorry, I could not get the weather right now. Please try again in a moment.';

// Common cities skip the geocoding request. Minneapolis is the default city.
const KNOWN_LOCATIONS = new Map([
  ['minneapolis', { place: 'Minneapolis', latitude: 44.9778, longitude: -93.265 }],
  ['minneapolis mn', { place: 'Minneapolis', latitude: 44.9778, longitude: -93.265 }],
  [
    'minneapolis minnesota',
    { place: 'Minneapolis', latitude: 44.9778, longitude: -93.265 },
  ],
]);

const WEATHER_HEADERS = {
  Accept: 'application/json',
  'User-Agent': 'slack-dialogflow-bot (weather lookup)',
};

/**
 * Map a WMO weather code from Open-Meteo to a short plain phrase.
 */
export function weatherCodeToPhrase(code) {
  const value = Number(code);
  if (!Number.isFinite(value)) {
    return '';
  }
  if (value === 0) {
    return 'clear';
  }
  if (value === 1 || value === 2) {
    return 'partly cloudy';
  }
  if (value === 3) {
    return 'cloudy';
  }
  if (value === 45 || value === 48) {
    return 'fog';
  }
  if (value >= 51 && value <= 57) {
    return 'drizzle';
  }
  if (
    (value >= 61 && value <= 67) ||
    (value >= 80 && value <= 82)
  ) {
    return 'rain';
  }
  if (
    (value >= 71 && value <= 77) ||
    value === 85 ||
    value === 86
  ) {
    return 'snow';
  }
  if (value >= 95 && value <= 99) {
    return 'thunderstorm';
  }
  return '';
}

export function formatWeatherReply({ temperature, phrase, place, stale } = {}) {
  const temp = Math.round(Number(temperature));
  if (!Number.isFinite(temp)) {
    return PHONE_WEATHER_FAILED_REPLY;
  }
  const city =
    String(place ?? '')
      .replace(/\s+/g, ' ')
      .trim() || DEFAULT_WEATHER_CITY;
  const condition = String(phrase ?? '').trim();
  if (stale) {
    return condition
      ? `As of my last check, it is ${temp} degrees and ${condition} in ${city}.`
      : `As of my last check, it is ${temp} degrees in ${city}.`;
  }
  return condition
    ? `It is ${temp} degrees and ${condition} in ${city} right now.`
    : `It is ${temp} degrees in ${city} right now.`;
}

async function getJson(url, fetchImpl, timeoutMs) {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: WEATHER_HEADERS,
    signal: AbortSignal.timeout(Math.max(1, Math.round(timeoutMs))),
  });
  if (!response.ok) {
    try {
      await response.body?.cancel?.();
    } catch {
      // The body is not needed.
    }
    throw new Error(`Weather API returned HTTP ${response.status}.`);
  }
  const data = await response.json().catch(() => null);
  if (!data || typeof data !== 'object') {
    throw new Error('Weather API returned no data.');
  }
  return data;
}

function knownLocation(query) {
  const key = query.toLowerCase().replace(/\s+/g, ' ').trim();
  return KNOWN_LOCATIONS.get(key) ?? null;
}

async function geocodeCity(query, fetchImpl, timeoutMs) {
  const geocodeUrl = new URL(GEOCODING_API_URL);
  geocodeUrl.searchParams.set('name', query);
  geocodeUrl.searchParams.set('count', '1');
  geocodeUrl.searchParams.set('language', 'en');
  geocodeUrl.searchParams.set('format', 'json');

  const geo = await getJson(geocodeUrl.toString(), fetchImpl, timeoutMs);
  const match = Array.isArray(geo.results) ? geo.results[0] : null;
  const latitude = Number(match?.latitude);
  const longitude = Number(match?.longitude);
  if (!match || !Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new Error(`No weather location found for ${query}.`);
  }
  const place =
    String(match.name ?? '')
      .replace(/\s+/g, ' ')
      .trim() || query;
  return { latitude, longitude, place };
}

function buildForecastUrl(baseUrl, latitude, longitude) {
  const forecastUrl = new URL(baseUrl);
  forecastUrl.searchParams.set('latitude', String(latitude));
  forecastUrl.searchParams.set('longitude', String(longitude));
  forecastUrl.searchParams.set(
    'current',
    'temperature_2m,apparent_temperature,precipitation,weather_code',
  );
  forecastUrl.searchParams.set('temperature_unit', 'fahrenheit');
  forecastUrl.searchParams.set('timezone', 'auto');
  return forecastUrl.toString();
}

/**
 * Free, keyless current weather. Open-Meteo is tried first over three hosts
 * because its free API shares one limit per host and Render's outbound
 * address is often rate-limited. If every Open-Meteo host fails, wttr.in
 * supplies a real reading without geocoding.
 */
export async function lookupPhoneWeather(
  city = DEFAULT_WEATHER_CITY,
  { fetchImpl = fetch, timeoutMs = PHONE_WEATHER_TIMEOUT_MS } = {},
) {
  const query = String(city ?? '').trim() || DEFAULT_WEATHER_CITY;
  const totalBudget =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : PHONE_WEATHER_TIMEOUT_MS;
  const deadline = Date.now() + totalBudget;
  const remainingMs = () => Math.max(1, deadline - Date.now());
  // Leave part of the phone budget for the backup provider.
  const openMeteoDeadline = Date.now() + Math.max(1, Math.floor(totalBudget * 0.55));
  const openMeteoRemainingMs = () =>
    Math.max(1, Math.min(openMeteoDeadline - Date.now(), deadline - Date.now()));

  const failures = [];
  let location = knownLocation(query);

  if (!location && openMeteoDeadline > Date.now()) {
    try {
      location = await geocodeCity(query, fetchImpl, openMeteoRemainingMs());
    } catch (error) {
      failures.push(`Open-Meteo geocoding: ${error?.message ?? error}`);
    }
  }

  if (location) {
    const forecastUrls = [FORECAST_API_URL, ...FORECAST_FALLBACK_API_URLS];
    for (const baseUrl of forecastUrls) {
      if (openMeteoDeadline - Date.now() <= 5) {
        failures.push('Open-Meteo forecast: time budget used');
        break;
      }
      try {
        const forecast = await getJson(
          buildForecastUrl(baseUrl, location.latitude, location.longitude),
          fetchImpl,
          openMeteoRemainingMs(),
        );
        const current = forecast.current ?? {};
        const temperature = Number(current.temperature_2m);
        if (!Number.isFinite(temperature)) {
          throw new Error('Weather API returned no temperature.');
        }
        return {
          temperature,
          phrase: weatherCodeToPhrase(current.weather_code),
          place: location.place,
        };
      } catch (error) {
        failures.push(
          `Open-Meteo ${new URL(baseUrl).host}: ${error?.message ?? error}`,
        );
      }
    }
  }

  try {
    if (deadline - Date.now() <= 5) {
      throw new Error('time budget used');
    }
    const wttrUrl = new URL(`${WTTR_API_URL}/${encodeURIComponent(query)}`);
    wttrUrl.searchParams.set('format', 'j1');
    const data = await getJson(wttrUrl.toString(), fetchImpl, remainingMs());
    const current = Array.isArray(data.current_condition)
      ? data.current_condition[0]
      : null;
    const temperature = Number(current?.temp_F);
    if (!Number.isFinite(temperature)) {
      throw new Error('Weather API returned no temperature.');
    }
    const phrase = String(current?.weatherDesc?.[0]?.value ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    const area = String(data.nearest_area?.[0]?.areaName?.[0]?.value ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    return {
      temperature,
      phrase,
      place: area || location?.place || query,
    };
  } catch (error) {
    failures.push(`wttr.in: ${error?.message ?? error}`);
  }

  throw new Error(
    `Weather lookup failed for ${query}: ${failures.join('; ') || 'no provider answered'}`,
  );
}
